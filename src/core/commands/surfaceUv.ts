// UVs measured in metres (uv.project_world, uv.density, uv.set_density, uv.align_faces) and images on faces
// (uv.place_image, uv.check_text).
import { z } from 'zod';
import { shownFaceMaterial, withFaceMaterials } from '../mesh/faceMaterials';
import { transformUvs, uvCharts } from '../mesh/uv';
import { evaluateObject } from '../modifiers/evaluate';
import { globMatcher, resolveMaterialId, resolveObjectIds } from '../refs';
import { own } from '../state';
import { cornerTriangles, dryRunParam, facesParam, faceTargets, idsParam, materialParam, pointOf, requirePixels, round, shortList, withMeshes, worldMeshOf, type FaceTarget, type WorldMesh } from '../surface/common';
import { heatColor, renderTriangles, type ColoredTriangles } from '../surface/heatmap';
import {
  alignedAxes,
  faceDensity,
  faceDirections,
  fitImage,
  flatPieces,
  mapPiece,
  pieceDirection,
  pieceExtent,
  pieceNormal,
  projectionAxes,
  projectUvs,
  readingOf,
  scaledMesh,
  turnedAxes,
  uprightAxes,
  uvGradients,
  withUvs,
  type FaceDirection,
} from '../surface/mapping';
import type { DocState, PolyMesh, Texture, Vec3 } from '../types';
import { defineCommand, docState, updateDocState, vec3, withWarnings } from './registry';

const target = { ids: idsParam, faces: facesParam, materialId: materialParam };
const KEEPS = 'Only UVs change; materials, marked edges, vertex colours, modifiers and the geometry stay. Placed assets and cuboid elements are refused. One undo step; no edit mode or selection needed.';

/** The image a face shows first of all: the base colour map of its material, or any other map. */
export function shownTexture(state: DocState, materialId: string | null): Texture | null {
  const material = materialId === null ? undefined : own(state.materials, materialId);
  const id = material && (material.maps.baseColor ?? Object.values(material.maps).find((x) => x !== undefined));
  return (id !== undefined && own(state.textures, id)) || null;
}

export function requireObjectUvs(t: FaceTarget): NonNullable<PolyMesh['uvs']> {
  const { mesh, name } = t.object;
  if (!mesh.uvs) throw new Error(`"${name}" has no UVs. Give it some first: uv.project_world (metres) or uv.unwrap.`);
  return mesh.uvs;
}

/** Groups faces by the material they show. */
function byMaterial(t: FaceTarget): Map<string | null, number[]> {
  const out = new Map<string | null, number[]>();
  for (const f of t.faces) {
    const id = shownFaceMaterial(t.object.mesh, f, t.object.materialId);
    (out.get(id) ?? out.set(id, []).get(id)!).push(f);
  }
  return out;
}

interface DensityRow {
  objectId: string;
  object: string;
  material: string | null;
  texture: string | null;
  faces: number;
  /** Square meters. */
  area: number;
  tilesPerMeter: number;
  metersPerTile: number;
  pixelsPerMeter: number | null;
  minPixelsPerMeter: number | null;
  maxPixelsPerMeter: number | null;
  /** Worst difference between two directions on a face; 1 = undistorted. */
  stretch: number;
  noUvArea?: number;
}

/** Density of the faces of a target that show one material. */
function densityRow(state: DocState, t: FaceTarget, w: WorldMesh, uvs: NonNullable<PolyMesh['uvs']>, materialId: string | null, faces: readonly number[]): DensityRow {
  const texture = shownTexture(state, materialId);
  const pixels = texture ? Math.sqrt(texture.width * texture.height) : null;
  let area = 0;
  let uvArea = 0;
  let low = Infinity;
  let high = 0;
  let stretch = 1;
  let without = 0;
  for (const f of faces) {
    area += w.areas[f];
    const d = faceDensity(w, uvs, f);
    if (!d) {
      if (w.areas[f] > 0) without++;
      continue;
    }
    uvArea += d.tiles ** 2 * w.areas[f];
    low = Math.min(low, d.tiles);
    high = Math.max(high, d.tiles);
    stretch = Math.max(stretch, d.stretch);
  }
  const tiles = area > 0 ? Math.sqrt(uvArea / area) : 0;
  const inPixels = (x: number) => (pixels === null ? null : round(x * pixels, 1));
  return {
    objectId: t.object.id,
    object: t.object.name,
    material: materialId === null ? null : (own(state.materials, materialId)?.name ?? null),
    texture: texture?.name ?? null,
    faces: faces.length,
    area: round(area),
    tilesPerMeter: round(tiles, 5),
    metersPerTile: tiles > 0 ? round(1 / tiles, 5) : 0,
    pixelsPerMeter: inPixels(tiles),
    minPixelsPerMeter: low === Infinity ? null : inPixels(low),
    maxPixelsPerMeter: high === 0 ? null : inPixels(high),
    stretch: Number.isFinite(stretch) ? round(stretch, 3) : 9999,
    ...(without > 0 ? { noUvArea: without } : {}),
  };
}

const directionParam = z
  .union([z.enum(faceDirections), vec3])
  .default('longest')
  .describe("'longest' / 'shortest' side of each flat piece, a world axis x, y or z, or a world direction [x, y, z] (projected into the face).");

export const uvWorldCommands = [
  defineCommand({
    id: 'uv.project_world',
    title: 'UV in Metern projizieren',
    description:
      'Map a tiling texture at a fixed real size: one repetition covers `metersPerTile` meters on every object, whatever its size and scale, so a brick is the same brick everywhere. The UVs come from the position of the surface, so walls in one plane continue each other across objects, and they run over 0..1 (the texture repeats). ' +
      "`axis`: 'box' (default) projects every face along the world axis it faces most, never mirrored, upright on walls; 'face' projects every face onto its own plane, which keeps slanted faces (roofs, ramps) undistorted; 'x', 'y', 'z' projects everything along that axis. " +
      "`space`: 'world' (default), or 'object' measures from the object's own origin and axes but still in real meters (its scale counts), so that a door or a prop looks the same wherever it stands and however it is turned. " +
      `Faces that a projection stretches by more than a third are reported (use 'face' for them). ${KEEPS} UVs are not packed: for a baked texture use uv.unwrap or material.bake_atlas. Returns { metersPerTile, objects: { items: [{ id, name, faces, slanted }], total } }.`,
    params: z.object({
      ...target,
      metersPerTile: z.union([z.number().positive(), z.tuple([z.number().positive(), z.number().positive()])]).describe('Size of one repetition of the texture in meters: one number, or [across, up] for a texture that is not square.'),
      axis: z.enum(projectionAxes).default('box'),
      offset: z.tuple([z.number(), z.number()]).default([0, 0]).describe('Moves the texture on the surface by [across, up] meters.'),
      rotation: z.number().default(0).describe('Turns the texture, degrees counter-clockwise.'),
      space: z.enum(['world', 'object']).default('world'),
      dryRun: dryRunParam,
    }),
    run(ctx, p) {
      const targets = faceTargets(docState(ctx), p);
      const metersPerTile: [number, number] = typeof p.metersPerTile === 'number' ? [p.metersPerTile, p.metersPerTile] : p.metersPerTile;
      const meshes = new Map<string, PolyMesh>();
      let slantedTotal = 0;
      const objects = targets.map((t) => {
        const w = p.space === 'world' ? worldMeshOf(t.object, t.object.mesh) : scaledMesh(t.object);
        const { uvs, slanted } = projectUvs(w, t.faces, { axis: p.axis, metersPerTile, offset: p.offset, rotation: p.rotation });
        meshes.set(t.object.id, withUvs(t.object.mesh, uvs));
        slantedTotal += slanted.length;
        return { id: t.object.id, name: t.object.name, faces: t.faces.length, slanted: slanted.length, ...(slanted.length > 0 ? { slantedFaces: slanted.slice(0, 20) } : {}) };
      });
      if (!p.dryRun) updateDocState(ctx, (s) => withMeshes(s, meshes));
      return {
        metersPerTile,
        objects: shortList(objects),
        ...(p.dryRun ? { dryRun: true } : {}),
        ...withWarnings(slantedTotal > 0 && p.axis !== 'face' ? [`${slantedTotal} slanted face(s) show the texture stretched by more than a third; axis "face" maps those undistorted`] : []),
      };
    },
  }),

  defineCommand({
    id: 'uv.density',
    title: 'Texturdichte messen',
    description:
      'Measure the texel density of objects in real units, per object and material: pixelsPerMeter (from the base colour map, or the first map of the material), tilesPerMeter and metersPerTile, the smallest and largest value of a single face, and stretch (how much more one direction is stretched than the other on the worst face; 1 = undistorted). Scale counts. Objects without UVs are listed in `withoutUvs`. ' +
      'With `target` (pixels per meter) and `tolerance` only the rows that are off are listed. Changes nothing. Returns { rows: { items, total }, average (pixelsPerMeter weighted by area), withoutUvs }.',
    params: z.object({
      ids: idsParam,
      target: z.number().positive().optional().describe('Wanted pixels per meter: only list what differs by more than `tolerance`.'),
      tolerance: z.number().min(0).default(0.25).describe('Allowed relative difference from target, 0.25 = 25 %.'),
    }),
    history: false,
    run(ctx, p) {
      const state = docState(ctx);
      const rows: DensityRow[] = [];
      const withoutUvs: string[] = [];
      let sum = 0;
      let area = 0;
      for (const id of resolveObjectIds(state, p.ids)) {
        const object = state.objects[id];
        const mesh = evaluateObject(state, id).mesh;
        if (mesh.faces.length === 0) continue;
        if (!mesh.uvs) {
          withoutUvs.push(object.name);
          continue;
        }
        const t: FaceTarget = { object: { ...object, mesh }, faces: mesh.faces.map((_, f) => f) };
        const w = worldMeshOf(object, mesh);
        for (const [materialId, faces] of byMaterial(t)) {
          const row = densityRow(state, t, w, mesh.uvs, materialId, faces);
          if (row.pixelsPerMeter !== null) {
            sum += row.pixelsPerMeter * row.area;
            area += row.area;
          }
          const off = p.target === undefined || row.pixelsPerMeter === null || Math.abs(row.pixelsPerMeter / p.target - 1) > p.tolerance;
          if (off) rows.push(row);
        }
      }
      return { rows: shortList(rows, 100), average: area > 0 ? round(sum / area, 1) : null, withoutUvs: shortList(withoutUvs) };
    },
  }),

  defineCommand({
    id: 'uv.density_map',
    title: 'Texturdichte als Farbkarte',
    description:
      'A picture of the texel density: every face coloured from blue (a quarter of the target density) over green (right) to red (four times as dense), grey without UVs. Drawn by the command itself, so it also works for files that are not open and does not move the viewport. `target` is pixels per meter (tiles per meter for faces without a texture); default: the average. Changes nothing. Returns the image and { target, unit, legend }.',
    params: z.object({
      ids: idsParam,
      target: z.number().positive().optional(),
      size: z.number().int().min(64).max(2048).default(768),
      direction: vec3.default([0.6, 0.5, 0.8]).describe('Direction from the objects towards the viewer.'),
    }),
    history: false,
    async run(ctx, p) {
      const state = docState(ctx);
      const service = requirePixels(ctx.services);
      const triangles: ColoredTriangles = { positions: [], colors: [] };
      const values: (number | null)[] = [];
      let sum = 0;
      let area = 0;
      let textured = false;
      const objects = resolveObjectIds(state, p.ids).map((id) => ({ object: state.objects[id], mesh: evaluateObject(state, id).mesh }));
      const pixelsOf = (object: (typeof objects)[number]['object'], mesh: PolyMesh, f: number) => {
        const texture = shownTexture(state, shownFaceMaterial(mesh, f, object.materialId));
        return texture ? Math.sqrt(texture.width * texture.height) : null;
      };
      for (const { object, mesh } of objects) if (mesh.uvs && mesh.faces.some((_, f) => pixelsOf(object, mesh, f) !== null)) textured = true;
      for (const { object, mesh } of objects) {
        const w = worldMeshOf(object, mesh);
        mesh.faces.forEach((face, f) => {
          const density = mesh.uvs ? faceDensity(w, mesh.uvs, f) : null;
          const pixels = textured ? pixelsOf(object, mesh, f) : 1;
          const value = density && pixels !== null ? density.tiles * pixels : null;
          if (value !== null) {
            sum += value * w.areas[f];
            area += w.areas[f];
          }
          for (const c of cornerTriangles(mesh, f)) triangles.positions.push(...pointOf(w, face[c]));
          for (let k = 0; k < face.length - 2; k++) values.push(value);
        });
      }
      if (triangles.positions.length === 0) throw new Error('These objects have no faces to draw');
      const target = p.target ?? (area > 0 ? sum / area : 1);
      for (const value of values) triangles.colors.push(...(value === null ? [150, 150, 150] : heatColor(0.5 + Math.log2(value / target) / 4)));
      const image = renderTriangles(triangles, p.size, p.direction as Vec3);
      return {
        image: { mimeType: 'image/png', base64: await service.encode(image.pixels, image.width, image.height) },
        target: round(target, 2),
        unit: textured ? 'pixels per meter' : 'tiles per meter',
        legend: 'blue = a quarter of the target or less, green = the target, red = four times the target or more, grey = no UVs or no texture',
      };
    },
  }),

  defineCommand({
    id: 'uv.set_density',
    title: 'Texturdichte angleichen',
    description:
      'Scale the UVs of objects so that they all have the same texel density. Give `pixelsPerMeter` (each material by the size of its own texture), or `metersPerTile` (the real size of one repetition), or neither: then everything gets the average the objects have now. ' +
      "`per`: 'object' (default) scales all faces of an object that show one material together, which keeps their layout; 'island' brings every UV island to the density, for layouts whose islands differ. Islands grow and shrink around their centre. A layout packed into 0..1 for a baked texture can leave the square; a warning says so (pack it again with uv.pack, or do not equalise it). " +
      `${KEEPS} Returns { objects: { items: [{ id, name, material, factor, before, after }] } }; before and after are pixelsPerMeter, or tiles per meter without a texture.`,
    params: z.object({
      ...target,
      pixelsPerMeter: z.number().positive().optional(),
      metersPerTile: z.number().positive().optional(),
      per: z.enum(['object', 'island']).default('object'),
      dryRun: dryRunParam,
    }),
    run(ctx, p) {
      if (p.pixelsPerMeter !== undefined && p.metersPerTile !== undefined) throw new Error('Give pixelsPerMeter or metersPerTile, not both');
      const state = docState(ctx);
      const targets = faceTargets(state, p);
      const groups = targets.flatMap((t) => {
        const uvs = requireObjectUvs(t);
        const w = worldMeshOf(t.object, t.object.mesh);
        return [...byMaterial(t)].map(([materialId, faces]) => ({ t, uvs, w, faces, materialId, texture: shownTexture(state, materialId) }));
      });
      const areaOf = (w: WorldMesh, uvs: NonNullable<PolyMesh['uvs']>, faces: readonly number[]) => {
        let uv = 0;
        let area = 0;
        for (const f of faces) {
          const d = faceDensity(w, uvs, f);
          if (!d) continue;
          uv += d.tiles ** 2 * w.areas[f];
          area += w.areas[f];
        }
        return { tiles: area > 0 ? Math.sqrt(uv / area) : 0, area };
      };
      const measured = groups.map((g) => ({ ...g, ...areaOf(g.w, g.uvs, g.faces), pixels: g.texture ? Math.sqrt(g.texture.width * g.texture.height) : null }));
      const byPixels = p.metersPerTile === undefined;
      if (byPixels && p.pixelsPerMeter !== undefined) {
        const bare = measured.find((m) => m.pixels === null);
        if (bare) throw new Error(`"${bare.t.object.name}" has faces whose material has no texture, so pixels per meter mean nothing there. Use metersPerTile, or limit the faces with materialId.`);
      }
      // The average in pixels if everything has a texture, else in repetitions.
      const inPixels = byPixels && measured.every((m) => m.pixels !== null);
      const total = measured.reduce((n, m) => n + m.area, 0);
      if (!(total > 0)) throw new Error('These faces have no UV area to scale. Map them first (uv.project_world or uv.unwrap).');
      const average = measured.reduce((n, m) => n + m.tiles * (inPixels ? m.pixels! : 1) * m.area, 0) / total;
      const meshes = new Map(targets.map((t) => [t.object.id, t.object.mesh]));
      const left: string[] = [];
      const objects = measured.map((m) => {
        const wanted = p.metersPerTile !== undefined ? 1 / p.metersPerTile : (p.pixelsPerMeter ?? average) / (inPixels || p.pixelsPerMeter !== undefined ? m.pixels! : 1);
        let mesh = meshes.get(m.t.object.id)!;
        if (m.tiles > 0) {
          const pieces = p.per === 'island' ? uvCharts(m.t.object.mesh, m.faces) : [m.faces];
          for (const piece of pieces) {
            const now = p.per === 'island' ? areaOf(m.w, m.uvs, piece).tiles : m.tiles;
            if (now > 0) mesh = { ...mesh, uvs: transformUvs(mesh, piece, { scale: wanted / now }).uvs };
          }
        }
        meshes.set(m.t.object.id, mesh);
        const outside = (uvs: NonNullable<PolyMesh['uvs']>) => m.faces.some((f) => uvs[f].some((x) => x < -1e-6 || x > 1 + 1e-6));
        if (!outside(m.uvs) && outside(mesh.uvs!)) left.push(m.t.object.name);
        const unit = m.pixels ?? 1;
        return {
          id: m.t.object.id,
          name: m.t.object.name,
          material: m.materialId === null ? null : (own(state.materials, m.materialId)?.name ?? null),
          factor: m.tiles > 0 ? round(wanted / m.tiles, 4) : null,
          before: round(m.tiles * unit, 3),
          after: round(wanted * unit, 3),
        };
      });
      if (!p.dryRun) updateDocState(ctx, (s) => withMeshes(s, meshes));
      return {
        objects: shortList(objects),
        ...(p.dryRun ? { dryRun: true } : {}),
        ...withWarnings(left.length > 0 ? [`The UVs of ${left.slice(0, 5).map((n) => `"${n}"`).join(', ')}${left.length > 5 ? ` and ${left.length - 5} more` : ''} now reach outside 0..1, where the texture repeats: right for a tiling texture, wrong for a baked one`] : []),
      };
    },
  }),

  defineCommand({
    id: 'uv.align_faces',
    title: 'Texturrichtung je Fläche',
    description:
      'Turn the texture on faces so that its grain runs in a direction, e.g. wood grain lengthwise along every plank and beam. Faces that lie in one plane and hang together are turned as one piece, each around its centre; the size of the texture on them stays and it is not mirrored. ' +
      "`grain`: the direction of the grain in the image: 'u' (default) = it runs left to right, 'v' = bottom to top. " +
      `Needs UVs (uv.project_world first). ${KEEPS} Returns { pieces, turned, objects }; pieces that the direction stands upright on are left alone and counted in skipped.`,
    params: z.object({ ...target, direction: directionParam, grain: z.enum(['u', 'v']).default('u'), dryRun: dryRunParam }),
    run(ctx, p) {
      const targets = faceTargets(docState(ctx), p);
      const meshes = new Map<string, PolyMesh>();
      const sum = { pieces: 0, turned: 0, skipped: 0 };
      for (const t of targets) {
        const uvs = requireObjectUvs(t);
        const w = worldMeshOf(t.object, t.object.mesh);
        const next = new Map<number, number[]>();
        for (const piece of flatPieces(w, t.faces)) {
          sum.pieces++;
          const n = pieceNormal(w, piece);
          const along = pieceDirection(w, piece, n, p.direction as FaceDirection);
          const g = uvGradients(w, uvs, piece);
          if (!along || !g) {
            sum.skipped++;
            continue;
          }
          const was = p.grain === 'u' ? g.u : g.v;
          const axes = alignedAxes(n, along, p.grain, was);
          const scale: [number, number] = [Math.hypot(...g.u), Math.hypot(...g.v)];
          // The centre keeps the point of the texture it shows.
          const [x0, x1, y0, y1] = pieceExtent(w, piece, axes);
          let [u, v, corners] = [0, 0, 0];
          for (const f of piece) for (let i = 0; i < uvs[f].length; i += 2) [u, v, corners] = [u + uvs[f][i], v + uvs[f][i + 1], corners + 1];
          const shift: [number, number] = [u / corners - ((x0 + x1) / 2) * scale[0], v / corners - ((y0 + y1) / 2) * scale[1]];
          let moved = false;
          for (const [f, uv] of mapPiece(w, piece, axes, scale, shift)) {
            next.set(f, uv);
            if (uv.some((x, i) => Math.abs(x - uvs[f][i]) > 1e-5)) moved = true;
          }
          if (moved) sum.turned++;
        }
        if (next.size > 0) meshes.set(t.object.id, withUvs(t.object.mesh, next));
      }
      if (!p.dryRun && sum.turned > 0) updateDocState(ctx, (s) => withMeshes(s, meshes));
      return { ...sum, objects: targets.length, ...(p.dryRun ? { dryRun: true } : {}) };
    },
  }),

  defineCommand({
    id: 'uv.place_image',
    title: 'Bild auf Fläche legen',
    description:
      'Put a picture, or a rectangle of a texture, onto faces the right way round: upright, not mirrored and without distortion, centred. For signs, posters, screens and labels. Every flat piece of the given faces shows the picture once. ' +
      "`rect` picks the part of the image in PIXELS from the top left corner [x, y, width, height], `region` a named one (uv.trim_define); default: the whole image. `fit`: 'cover' (default) fills the face and crops what does not fit, 'contain' shows the whole picture; where the face is larger it then shows what lies next to the rectangle in the texture. " +
      '`up` is the world direction the top of the picture points to (default up; on floors away from a viewer who looks from +z), `rotation` turns it further. `assignMaterialId` also gives the faces that material. ' +
      `The image size comes from the material the faces show. ${KEEPS} For a picture smaller than the face use scene.add_decal. Returns { pieces: { items: [{ faces, face (meters), image (meters), cropped, outside }] } }; cropped is the share of the picture that is cut off, outside the share of the face that shows something else.`,
    params: z.object({
      ...target,
      rect: z.tuple([z.number(), z.number(), z.number().positive(), z.number().positive()]).optional(),
      region: z.string().optional(),
      fit: z.enum(['cover', 'contain']).default('cover'),
      up: vec3.optional(),
      rotation: z.number().default(0).describe('Degrees counter-clockwise, seen from the front.'),
      assignMaterialId: z.string().optional().describe('Material (id or name) the faces get.'),
      dryRun: dryRunParam,
    }),
    run(ctx, p) {
      const state = docState(ctx);
      const targets = faceTargets(state, p);
      const materialId = p.assignMaterialId === undefined ? undefined : resolveMaterialId(state, p.assignMaterialId);
      const meshes = new Map<string, PolyMesh>();
      const pieces: { object: string; faces: number[]; face: number[]; image: number[]; cropped: number; outside: number }[] = [];
      for (const t of targets) {
        const w = worldMeshOf(t.object, t.object.mesh);
        const next = new Map<number, number[]>();
        for (const piece of flatPieces(w, t.faces)) {
          const texture = shownTexture(state, materialId ?? shownFaceMaterial(t.object.mesh, piece[0], t.object.materialId));
          if (!texture) throw new Error(`Face ${piece[0]} of "${t.object.name}" shows no texture, so there is no picture to place. Give it a material with a base colour map first, or pass assignMaterialId.`);
          const pixels = imageRect(texture, p.rect, p.region);
          const n = pieceNormal(w, piece);
          const axes = turnedAxes(uprightAxes(n, p.up as Vec3 | undefined), p.rotation);
          const fitted = fitImage(w, piece, axes, uvRect(texture, pixels), pixels[2] / pixels[3], p.fit);
          for (const [f, uv] of fitted.uvs) next.set(f, uv);
          pieces.push({ object: t.object.name, faces: piece.slice(0, 20), face: fitted.face.map((x) => round(x)), image: fitted.image.map((x) => round(x)), cropped: round(fitted.cropped, 3), outside: round(fitted.outside, 3) });
        }
        let mesh = withUvs(t.object.mesh, next);
        if (materialId !== undefined) {
          const list = [...(mesh.faceMaterials ?? mesh.faces.map(() => null))];
          for (const f of t.faces) list[f] = materialId === t.object.materialId ? null : materialId;
          mesh = withFaceMaterials(mesh, list);
        }
        meshes.set(t.object.id, mesh);
      }
      if (!p.dryRun) updateDocState(ctx, (s) => withMeshes(s, meshes));
      const beside = pieces.filter((x) => x.outside > 0.001).length;
      return {
        pieces: shortList(pieces),
        ...(p.dryRun ? { dryRun: true } : {}),
        ...withWarnings(beside > 0 ? [`${beside} face(s) are larger than the whole picture and show what lies beside it in the texture; fit "cover" or a face of the picture's proportions avoids that`] : []),
      };
    },
  }),

  defineCommand({
    id: 'uv.check_text',
    title: 'Schilder prüfen',
    description:
      'Find pictures that cannot be read: textured faces that show their image mirrored, upside down or on its side, as seen from the front. Checks all faces with a texture, or only those of the materials in `materials` (name patterns such as "Sign*"): on tiling materials like bricks a mirrored face usually does not matter, so name the signs. Faces lying flat are only checked for mirroring. ' +
      '`fix` turns the findings right: mirrored pictures are flipped, turned ones rotated, in place, within the same part of the texture (a picture on its side only if its rectangle on the face is square; others are reported as not fixed). ' +
      'Changes nothing without fix. Returns { checked, mirrored, upsideDown, sideways, findings: { items: [{ object, objectId, material, faces, problem, fixed }], total } }.',
    params: z.object({
      ids: idsParam,
      materials: z.array(z.string()).optional().describe('Only these materials: ids, exact names or glob patterns such as "Sign*".'),
      fix: z.boolean().default(false),
      dryRun: dryRunParam,
    }),
    run(ctx, p) {
      const state = docState(ctx);
      const wanted = p.materials && new Set(p.materials.flatMap((ref) => matchMaterials(state, ref)));
      const findings: { object: string; objectId: string; material: string; faces: number[]; problem: string; fixed?: boolean }[] = [];
      const sum = { checked: 0, mirrored: 0, upsideDown: 0, sideways: 0 };
      const meshes = new Map<string, PolyMesh>();
      for (const id of resolveObjectIds(state, p.ids)) {
        const object = state.objects[id];
        const uvs = object.mesh.uvs;
        if (!uvs) continue;
        const w = worldMeshOf(object, object.mesh);
        const next = new Map<number, number[]>();
        for (const [materialId, faces] of byMaterial({ object, faces: object.mesh.faces.map((_, f) => f) })) {
          if (materialId === null || (wanted && !wanted.has(materialId)) || !shownTexture(state, materialId)) continue;
          for (const piece of flatPieces(w, faces)) {
            const reading = readingOf(w, uvs, piece);
            if (!reading) continue;
            sum.checked++;
            const problems = [...(reading.mirrored ? ['mirrored'] : []), ...(reading.top === 'down' ? ['upside down'] : reading.top === 'left' || reading.top === 'right' ? ['on its side'] : [])];
            if (problems.length === 0) continue;
            if (reading.mirrored) sum.mirrored++;
            if (reading.top === 'down') sum.upsideDown++;
            if (reading.top === 'left' || reading.top === 'right') sum.sideways++;
            let fixed = false;
            if (p.fix && !object.asset && !object.cuboid) {
              const righted = rightedUvs(uvs, piece, reading);
              if (righted) {
                for (const [f, uv] of righted) next.set(f, uv);
                fixed = true;
              }
            }
            findings.push({ object: object.name, objectId: id, material: state.materials[materialId].name, faces: piece.slice(0, 20), problem: problems.join(' and '), ...(p.fix ? { fixed } : {}) });
          }
        }
        if (next.size > 0) meshes.set(id, withUvs(object.mesh, next));
      }
      if (p.fix && !p.dryRun && meshes.size > 0) updateDocState(ctx, (s) => withMeshes(s, meshes));
      return { ...sum, findings: shortList(findings), ...(p.dryRun ? { dryRun: true } : {}) };
    },
  }),
];

function matchMaterials(state: DocState, ref: string): string[] {
  if (own(state.materials, ref)) return [ref];
  const matcher = globMatcher(ref);
  const ids = Object.values(state.materials).filter((m) => matcher(m.name)).map((m) => m.id);
  if (ids.length === 0) throw new Error(`No material matches "${ref}"`);
  return ids;
}

/** The part of a texture a command names, in pixels from the top left. */
export function imageRect(texture: Texture, rect: readonly number[] | undefined, region: string | undefined): [number, number, number, number] {
  if (rect && region !== undefined) throw new Error('Give rect or region, not both');
  if (region !== undefined) {
    const found = texture.regions?.find((r) => r.name === region);
    if (!found) throw new Error(`The texture "${texture.name}" has no region "${region}"${texture.regions?.length ? `; it has ${texture.regions.slice(0, 20).map((r) => `"${r.name}"`).join(', ')}` : ' (define some with uv.trim_define)'}`);
    return [...found.rect];
  }
  if (!rect) return [0, 0, texture.width, texture.height];
  const [x, y, width, height] = rect;
  if (x < 0 || y < 0 || x + width > texture.width || y + height > texture.height) throw new Error(`The rectangle [${rect.join(', ')}] reaches outside the texture "${texture.name}" (${texture.width} x ${texture.height} pixels)`);
  return [x, y, width, height];
}

/** A pixel rectangle as u0, v0, u1, v1 (v up). */
export const uvRect = (texture: Pick<Texture, 'width' | 'height'>, [x, y, width, height]: readonly [number, number, number, number]): [number, number, number, number] => [
  x / texture.width,
  1 - (y + height) / texture.height,
  (x + width) / texture.width,
  1 - y / texture.height,
];

/** UVs of a piece turned upright within the rectangle they cover, or null if a quarter turn does not fit it. */
function rightedUvs(uvs: NonNullable<PolyMesh['uvs']>, piece: readonly number[], reading: { mirrored: boolean; top: string }): Map<number, number[]> | null {
  let [u0, u1, v0, v1] = [Infinity, -Infinity, Infinity, -Infinity];
  for (const f of piece) {
    for (let i = 0; i < uvs[f].length; i += 2) {
      [u0, u1] = [Math.min(u0, uvs[f][i]), Math.max(u1, uvs[f][i])];
      [v0, v1] = [Math.min(v0, uvs[f][i + 1]), Math.max(v1, uvs[f][i + 1])];
    }
  }
  const quarter = reading.top === 'left' || reading.top === 'right';
  if (quarter && Math.abs(u1 - u0 - (v1 - v0)) > 0.01 * (u1 - u0)) return null;
  const [cu, cv] = [(u0 + u1) / 2, (v0 + v1) / 2];
  const out = new Map<number, number[]>();
  for (const f of piece) {
    const uv: number[] = [];
    for (let i = 0; i < uvs[f].length; i += 2) {
      let [x, y] = [uvs[f][i] - cu, uvs[f][i + 1] - cv];
      // Mirroring along u leaves the top where it is.
      if (reading.mirrored) x = -x;
      if (reading.top === 'down') [x, y] = [-x, -y];
      // The top points right: what lies to the right on the face has to become the image's right.
      else if (reading.top === 'right') [x, y] = [y, -x];
      else if (reading.top === 'left') [x, y] = [-y, x];
      uv.push(x + cu, y + cv);
    }
    out.set(f, uv);
  }
  return out;
}
