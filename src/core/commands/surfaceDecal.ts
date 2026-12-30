// Decals (scene.add_decal) and trim sheets with named regions (uv.trim_*).
import { z } from 'zod';
import { colorSchema, defaultMaterial, withoutAlphaDefaults } from '../materials';
import { shownFaceMaterial, withFaceMaterials } from '../mesh/faceMaterials';
import { evaluateObject } from '../modifiers/evaluate';
import { globMatcher, resolveMaterialId, resolveObjectId } from '../refs';
import { newId, own, uniqueName } from '../state';
import { dryRunParam, facesParam, faceTargets, idsParam, makeTexture, materialParam, newImage, readTexture, round, shortList, withMeshes, worldMeshOf } from '../surface/common';
import { buildDecal, firstHit, nearestPoint } from '../surface/decal';
import { alignedAxes, faceDirections, flatPieces, mapPiece, pieceDirection, pieceExtent, pieceNormal, turnedAxes, uprightAxes, withUvs, type FaceDirection } from '../surface/mapping';
import { matrixEuler, roundVec3 } from '../transformMath';
import type { DocState, Material, PolyMesh, SceneObject, Texture, TextureRegion, Vec3 } from '../types';
import { defineCommand, docState, updateDocState, vec3, withWarnings } from './registry';
import { imageRect, shownTexture, uvRect } from './surfaceUv';

/** One texture by id or name (exact or a glob that matches one). */
export function resolveTexture(state: DocState, ref: string): Texture {
  const direct = own(state.textures, ref);
  if (direct) return direct;
  const all = Object.values(state.textures);
  const exact = all.filter((t) => t.name === ref);
  const matcher = globMatcher(ref);
  const found = exact.length > 0 ? exact : all.filter((t) => matcher(t.name));
  if (found.length === 1) return found[0];
  throw new Error(found.length === 0 ? `Texture "${ref}" does not exist` : `"${ref}" matches ${found.length} textures, but exactly one is needed here`);
}

const regionShape = z.object({
  name: z.string().min(1),
  rect: z.tuple([z.number().min(0), z.number().min(0), z.number().positive(), z.number().positive()]).describe('[x, y, width, height] in pixels from the TOP left corner of the image.'),
});

export const decalCommands = [
  defineCommand({
    id: 'scene.add_decal',
    title: 'Aufkleber anbringen',
    description:
      'Stick a picture onto a surface that is already there: a label, stain, number, arrow or poster, as an object of its own. The decal is cut out of the surface under a `width` x `height` rectangle, so it follows bends and corners, keeps a fixed `distance` in front of it (no flicker), and never reaches over the edge: what would hang in the air is cut off (`coverage` below 1 says so). It is upright, not mirrored and undistorted. ' +
      '`position` is a world point on or near the surface (the closest surface point is taken); with `direction` it is the start of a ray, e.g. the eye of a viewer. ' +
      'Give a `materialId`, or a `textureId` for which a material is made (transparent if the picture is). `rect` ([x, y, width, height] in pixels from the top left) or `region` picks a part of the image. Without height it follows from the proportions of the picture. The surface is taken as displayed, after modifiers; the decal does not follow later changes of it. The decal is attached to the target (scene.set_parent), so it moves with it, unless `attach` is false. ' +
      'One undo step. Returns { id, name, position, normal, width, height, coverage, faces, materialId }.',
    params: z.object({
      targetId: z.string().describe('The object the decal sticks to (id or name).'),
      position: vec3,
      direction: vec3.optional(),
      width: z.number().positive().describe('Meters.'),
      height: z.number().positive().optional().describe('Meters. Default: from the proportions of the picture.'),
      materialId: z.string().optional(),
      textureId: z.string().optional().describe('Texture (id or name) to make a material of.'),
      rect: z.tuple([z.number(), z.number(), z.number().positive(), z.number().positive()]).optional(),
      region: z.string().optional(),
      up: vec3.optional().describe('World direction the top of the picture points to. Default: up; on flat surfaces away from a viewer who looks from +z.'),
      rotation: z.number().default(0).describe('Degrees counter-clockwise, seen from the front.'),
      distance: z.number().min(0.0001).max(1).default(0.002).describe('Distance from the surface in meters.'),
      depth: z.number().positive().optional().describe('How far (meters) the surface may bend away from the flat rectangle and still be covered. Default: half the larger side.'),
      name: z.string().min(1).optional(),
      attach: z.boolean().default(true),
      dryRun: dryRunParam,
    }),
    async run(ctx, p) {
      const state = docState(ctx);
      const target = state.objects[resolveObjectId(state, p.targetId)];
      if (target.instances) throw new Error(`"${target.name}" is an instance set; stick the decal to the original object`);
      if ((p.materialId === undefined) === (p.textureId === undefined)) throw new Error('Give either materialId or textureId');
      const material = p.materialId === undefined ? null : state.materials[resolveMaterialId(state, p.materialId)];
      const texture = p.textureId === undefined ? shownTexture(state, material!.id) : resolveTexture(state, p.textureId);
      if (!texture && (p.rect || p.region !== undefined)) throw new Error('The material has no texture to take a part of');
      if (!texture && p.height === undefined) throw new Error('The material has no texture, so the height cannot follow from it: give height');
      const pixels = texture && imageRect(texture, p.rect, p.region);
      const height = p.height ?? (p.width * pixels![3]) / pixels![2];

      const w = worldMeshOf(target, evaluateObject(state, target.id).mesh);
      const hit = p.direction ? firstHit(w, p.position as Vec3, p.direction as Vec3) : nearestPoint(w, p.position as Vec3);
      if (!hit) throw new Error(p.direction ? `The ray does not hit the front of "${target.name}"` : `"${target.name}" has no surface`);
      const normal = w.normals[hit.face];
      const axes = turnedAxes(uprightAxes(normal, p.up as Vec3 | undefined), p.rotation);
      const { mesh, coverage } = buildDecal(w, {
        center: hit.point,
        normal,
        axes,
        width: p.width,
        height,
        distance: p.distance,
        depth: p.depth ?? Math.max(p.width, height) / 2,
        rect: texture ? uvRect(texture, pixels!) : [0, 0, 1, 1],
        startFace: hit.face,
      });
      if (mesh.faces.length === 0) throw new Error('Nothing of the surface lies under the decal');

      let made: Material | null = null;
      if (!material) {
        const image = await readTexture(ctx.services, texture!);
        let clear = false;
        for (let i = 3; i < image.pixels.length && !clear; i += 4) clear = image.pixels[i] < 250;
        made = withoutAlphaDefaults({
          ...defaultMaterial,
          id: newId(),
          name: uniqueName(Object.values(state.materials).map((m) => m.name), texture!.name.replace(/\.(png|jpe?g|webp)$/i, '')),
          baseColor: '#ffffff',
          maps: { baseColor: texture!.id },
          ...(clear ? { alphaMode: 'blend' as const } : {}),
        });
      }
      // Columns right, up, normal; rows as the matrix functions want them.
      const matrix = [0, 1, 2].flatMap((k) => [axes.right[k], axes.up[k], normal[k]]);
      const object: SceneObject = {
        id: newId(),
        name: uniqueName(Object.values(state.objects).map((o) => o.name), p.name ?? `${target.name} Decal`),
        visible: true,
        transform: { position: roundVec3(hit.point), rotation: matrixEuler(matrix), scale: [1, 1, 1] },
        mesh,
        modifiers: [],
        smooth: false,
        groupId: target.groupId,
        materialId: made?.id ?? material!.id,
        ...(p.attach ? { parentId: target.id } : {}),
      };
      if (!p.dryRun) {
        updateDocState(ctx, (s) => ({
          ...s,
          materials: made ? { ...s.materials, [made.id]: made } : s.materials,
          objects: { ...s.objects, [object.id]: object },
          order: [...s.order, object.id],
        }));
      }
      return {
        id: p.dryRun ? null : object.id,
        name: object.name,
        position: object.transform.position,
        normal: normal.map((x) => round(x)),
        width: p.width,
        height: round(height),
        coverage: round(coverage, 3),
        faces: mesh.faces.length,
        materialId: made && p.dryRun ? null : object.materialId,
        ...(p.dryRun ? { dryRun: true } : {}),
        ...withWarnings(coverage < 0.995 ? [`Only ${Math.round(coverage * 100)} % of the picture lies on the surface; the rest was cut off at its edge. Move it or make it smaller to see all of it.`] : []),
      };
    },
  }),

  defineCommand({
    id: 'uv.trim_define',
    title: 'Streifentextur beschreiben',
    description:
      'Name rectangles of a texture, so that uv.trim_apply, uv.place_image, scene.add_decal can use them by name: the strips of a trim sheet (skirting board, pipe, cable), or the pictures of an atlas. The regions are saved with the texture. Regions of the same name are replaced; `replace` drops all others first. One undo step. Returns { textureId, regions }.',
    params: z.object({ textureId: z.string().describe('Texture (id or name).'), regions: z.array(regionShape).min(1).max(1000), replace: z.boolean().default(false), dryRun: dryRunParam }),
    run(ctx, p) {
      const texture = resolveTexture(docState(ctx), p.textureId);
      const names = new Set<string>();
      for (const region of p.regions) {
        if (names.has(region.name)) throw new Error(`The region "${region.name}" is given twice`);
        names.add(region.name);
        imageRect(texture, region.rect, undefined);
      }
      const regions: TextureRegion[] = [...(p.replace ? [] : (texture.regions ?? []).filter((r) => !names.has(r.name))), ...p.regions];
      if (!p.dryRun) updateDocState(ctx, (s) => ({ ...s, textures: { ...s.textures, [texture.id]: { ...s.textures[texture.id], regions } } }));
      return { textureId: texture.id, regions, ...(p.dryRun ? { dryRun: true } : {}) };
    },
  }),

  defineCommand({
    id: 'uv.trim_list',
    title: 'Streifentexturen auflisten',
    description: 'List the named regions of textures (uv.trim_define). Without textureId: every texture that has some. Changes nothing. Returns { textures: [{ textureId, name, width, height, regions: [{ name, rect }] }] }.',
    params: z.object({ textureId: z.string().optional() }),
    history: false,
    run(ctx, p) {
      const state = docState(ctx);
      const list = p.textureId !== undefined ? [resolveTexture(state, p.textureId)] : Object.values(state.textures).filter((t) => t.regions?.length);
      return { textures: list.map((t) => ({ textureId: t.id, name: t.name, width: t.width, height: t.height, regions: t.regions ?? [] })) };
    },
  }),

  defineCommand({
    id: 'uv.trim_template',
    title: 'Streifentextur anlegen',
    description:
      'Create a trim sheet to start from: a texture with one full-width strip per entry, from top to bottom, each filled with its colour and named as a region, and a material that uses it. `height` of a strip is in pixels; between strips `gap` pixels belong half to each neighbour, so that filtering does not mix them. Paint the strips (paint.*, or replace the image) and map faces with uv.trim_apply. One undo step. Returns { textureId, materialId, regions }.',
    params: z.object({
      name: z.string().min(1).default('Trim Sheet'),
      width: z.number().int().min(16).max(8192).default(1024),
      height: z.number().int().min(16).max(8192).default(1024),
      strips: z.array(z.object({ name: z.string().min(1), height: z.number().int().positive(), color: colorSchema('color').default('#808080') })).min(1).max(200),
      gap: z.number().int().min(0).max(64).default(4),
      dryRun: dryRunParam,
    }),
    async run(ctx, p) {
      const state = docState(ctx);
      if (new Set(p.strips.map((s) => s.name)).size !== p.strips.length) throw new Error('Two strips have the same name');
      const needed = p.strips.reduce((n, s) => n + s.height + p.gap, 0);
      if (needed > p.height) throw new Error(`The strips need ${needed} pixels with their gaps, but the texture is ${p.height} high`);
      const image = newImage(p.width, p.height, [128, 128, 128, 255]);
      const regions: TextureRegion[] = [];
      let y = 0;
      for (const strip of p.strips) {
        const n = parseInt(strip.color.slice(1), 16);
        const top = y + Math.floor(p.gap / 2);
        regions.push({ name: strip.name, rect: [0, top, p.width, strip.height] });
        for (let row = y; row < y + strip.height + p.gap; row++) for (let x = 0; x < p.width; x++) image.pixels.set([n >> 16, (n >> 8) & 255, n & 255], (row * p.width + x) * 4);
        y += strip.height + p.gap;
      }
      if (p.dryRun) return { textureId: null, materialId: null, regions, dryRun: true };
      const texture: Texture = { ...(await makeTexture(ctx.services, image, p.name, Object.values(state.textures).map((t) => t.name))), regions };
      const material: Material = { ...defaultMaterial, id: newId(), name: uniqueName(Object.values(state.materials).map((m) => m.name), p.name), baseColor: '#ffffff', maps: { baseColor: texture.id } };
      updateDocState(ctx, (s) => ({ ...s, textures: { ...s.textures, [texture.id]: texture }, materials: { ...s.materials, [material.id]: material } }));
      return { textureId: texture.id, materialId: material.id, regions };
    },
  }),

  defineCommand({
    id: 'uv.trim_apply',
    title: 'Streifen auf Flächen legen',
    description:
      'Map faces onto a named strip of a trim sheet: the strip fills each flat piece exactly across, and runs along it undistorted, repeating with the width of the texture. `direction` is the way the strip runs (default: the longest side of each piece). `flip` turns top and bottom of the strip around. ' +
      'The texture is that of the material the faces show, or of `assignMaterialId`, which the faces then get. Regions that do not span the full width of the texture cannot repeat: the strip is then stretched to the length of the piece, with a warning. Placed assets are refused; geometry, marks and colours stay. One undo step. Returns { pieces, stretched, region }.',
    params: z.object({
      ids: idsParam,
      faces: facesParam,
      materialId: materialParam,
      region: z.string(),
      direction: z.union([z.enum(faceDirections), vec3]).default('longest'),
      flip: z.boolean().default(false),
      offset: z.number().default(0).describe('Moves the strip along its direction, in meters.'),
      assignMaterialId: z.string().optional(),
      dryRun: dryRunParam,
    }),
    run(ctx, p) {
      const state = docState(ctx);
      const targets = faceTargets(state, p);
      const assigned = p.assignMaterialId === undefined ? undefined : resolveMaterialId(state, p.assignMaterialId);
      const meshes = new Map<string, PolyMesh>();
      let count = 0;
      let stretched = 0;
      for (const t of targets) {
        const w = worldMeshOf(t.object, t.object.mesh);
        const next = new Map<number, number[]>();
        for (const piece of flatPieces(w, t.faces)) {
          const texture = shownTexture(state, assigned ?? shownFaceMaterial(t.object.mesh, piece[0], t.object.materialId));
          if (!texture) throw new Error(`Face ${piece[0]} of "${t.object.name}" shows no texture; pass assignMaterialId`);
          const pixels = imageRect(texture, undefined, p.region);
          const rect = uvRect(texture, pixels);
          const n = pieceNormal(w, piece);
          const along = pieceDirection(w, piece, n, p.direction as FaceDirection);
          if (!along) throw new Error(`The direction stands upright on face ${piece[0]} of "${t.object.name}"`);
          // The top of the strip points up where it can.
          let axes = alignedAxes(n, along, 'u', uprightAxes(n).right);
          if (p.flip) axes = turnedAxes(axes, 180);
          const [x0, x1, y0, y1] = pieceExtent(w, piece, axes);
          const across = (rect[3] - rect[1]) / (y1 - y0);
          const repeats = pixels[2] >= texture.width - 0.5;
          // The same pixels per meter along as across.
          const scale = repeats ? (across * texture.height) / texture.width : (rect[2] - rect[0]) / (x1 - x0);
          if (!repeats) stretched++;
          for (const [f, uv] of mapPiece(w, piece, axes, [scale, across], [rect[0] - (x0 + (repeats ? p.offset : 0)) * scale, rect[1] - y0 * across])) next.set(f, uv);
          count++;
        }
        let mesh = withUvs(t.object.mesh, next);
        if (assigned !== undefined) {
          const list = [...(mesh.faceMaterials ?? mesh.faces.map(() => null))];
          for (const f of t.faces) list[f] = assigned === t.object.materialId ? null : assigned;
          mesh = withFaceMaterials(mesh, list);
        }
        meshes.set(t.object.id, mesh);
      }
      if (!p.dryRun) updateDocState(ctx, (s) => withMeshes(s, meshes));
      return {
        region: p.region,
        pieces: count,
        stretched,
        objects: shortList(targets.map((t) => t.object.name)),
        ...(p.dryRun ? { dryRun: true } : {}),
        ...withWarnings(stretched > 0 ? [`The region "${p.region}" does not span the width of the texture, so it was stretched along ${stretched} piece(s) instead of repeated`] : []),
      };
    },
  }),
];
