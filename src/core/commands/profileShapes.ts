// Objects made from profiles: sweep, lathe, loft and extrusion (core/mesh/sweep.ts).
import { z } from 'zod';
import { sampleCurve } from '../curve';
import { makeShape, type Shape2D, type Vec2 } from '../mesh/outline2d';
import { anchorProfiles, profileAnchors } from '../mesh/profiles2d';
import { add3, allSlots, joinSolids, mapSolid, sub3 } from '../mesh/solid';
import { createExtrusion, createLathe, createLoft, createSweep, sweepFrames, uvModes, type SweepResult } from '../mesh/sweep';
import { transformMatrix } from '../modifiers/boolean';
import { resolveObjectId } from '../refs';
import { applyMat } from '../transformMath';
import type { PolyMesh, Vec3 } from '../types';
import { addShape, dryRunParam, finiteVec2, finiteVec3, placementParams, shadingParams, transformParams } from './addShape';
import { profileParam, readSvg, resolveOutline, resolveProfile, svgFields } from './profileParams';
import { defineCommand, docState } from './registry';

const size2 = z.union([z.number().positive().finite(), z.tuple([z.number().positive().finite(), z.number().positive().finite()])]);
const both = (v: number | readonly [number, number]): Vec2 => (typeof v === 'number' ? [v, v] : v);
const uvParam = z.enum(uvModes).default('meters').describe('Texture coordinates: meters (1 unit = 1 m, so a tiling texture keeps its size), unit (0..1 over each side, the caps fitted into 0..1) or none.');
const RESULT = 'Returns id, name, transform, world bounds { min, max, center, size }, closed, area (m²) and, when closed, volume (m³) of the mesh, and the vertex and face counts. dryRun reports the same without adding anything.';

const joined = (meshes: readonly PolyMesh[]): PolyMesh => {
  if (meshes.length === 1) return meshes[0];
  const { mesh } = joinSolids(meshes.map((m) => allSlots(m, '')));
  if (meshes[0].uvs) return mesh;
  return { positions: mesh.positions, faces: mesh.faces };
};

export const profileShapeCommands = [
  defineCommand({
    id: 'scene.add_sweep',
    title: 'Profil entlang eines Weges hinzufügen',
    description:
      'Add an object made by carrying a cross-section along a path: skirting, handrails, kerbs, gutters, rails, frames, cables of any section. The path is a list of WORLD points (points) or an existing curve object (curveId); the new object\'s origin is at the first point, without rotation. Seen along the path, the profile\'s x points right and its y up. ' +
      'Corners are mitred, so every straight piece keeps the exact profile; cornerRadius rounds them instead. twist turns the profile evenly over the whole path, twists gives the turn per point; endScale grows or shrinks it evenly, scales gives the size per point (a factor or [across, up]). closed joins the end to the start without caps. ' +
      'frame: upright keeps the profile\'s y vertical (as a skirting needs it), minimal carries it along without twisting (for paths that go straight up), auto picks upright unless the path runs vertically somewhere. ' +
      'Fails for a path that turns back by 180 degrees in one point; "warnings" names places where the profile is too wide for a corner and folds over itself. ' + RESULT,
    params: z.object({
      points: z.array(finiteVec3).min(2).max(5000).optional().describe('The path: world positions [x, y, z] in meters.'),
      curveId: z.string().optional().describe('Instead of points: a curve object (id or name) whose path is followed; its closed, point sizes and tilts apply.'),
      profile: profileParam,
      closed: z.boolean().default(false).describe('Join the last point to the first (at least 3 points).'),
      frame: z.enum(sweepFrames).default('auto'),
      cornerRadius: z.number().min(0).finite().default(0).describe('Round the corners of the path with this radius in meters (0 = mitred).'),
      cornerSegments: z.number().int().min(1).max(64).default(6).describe('Pieces per rounded corner.'),
      twist: z.number().finite().default(0).describe('Turn of the profile from the start to the end in degrees, clockwise seen along the path. On a closed path a multiple of 360.'),
      twists: z.array(z.number().finite()).max(5000).optional().describe('Turn per point in degrees instead of twist.'),
      endScale: size2.default(1).describe('Size at the end relative to the start, growing evenly: a factor or [across, up]. Not for closed paths.'),
      scales: z.array(size2).max(5000).optional().describe('Size per point instead of endScale.'),
      caps: z.boolean().default(true).describe('Close both ends. false leaves an open shell.'),
      uv: uvParam,
      ...shadingParams(true),
      ...placementParams,
      dryRun: dryRunParam,
    }),
    async run(ctx, p) {
      if ((p.points === undefined) === (p.curveId === undefined)) throw new Error('Give either points or curveId as the path');
      let { closed } = p;
      let points: readonly Vec3[];
      let sizes: Vec2[] | undefined = p.scales?.map(both);
      let twists = p.twists;
      if (p.curveId !== undefined) {
        const state = docState(ctx);
        const obj = state.objects[resolveObjectId(state, p.curveId)];
        if (!obj.curve) throw new Error(`"${obj.name}" is not a curve`);
        const samples = sampleCurve(obj.curve);
        const m = transformMatrix(obj.transform);
        points = samples.points.map((v) => applyMat(m, ...v));
        closed = obj.curve.closed;
        if (samples.scales.some((s) => s !== 1)) sizes ??= samples.scales.map((s) => [s, s]);
        if (samples.tilts.some((t) => t !== 0)) twists ??= samples.tilts;
      } else points = p.points!;
      if (closed && (p.twist % 360 !== 0 || both(p.endScale).some((s) => s !== 1))) throw new Error('On a closed path the end meets the start: twist has to be a multiple of 360 and endScale 1 (use twists and scales per point)');
      const origin = points[0];
      const local = points.map((v) => sub3(v, origin));
      if (p.twist !== 0 || both(p.endScale).some((s) => s !== 1)) {
        // Spread evenly over the length of the path.
        const along = [0];
        for (let i = 1; i < local.length; i++) along.push(along[i - 1] + Math.hypot(...sub3(local[i], local[i - 1])));
        const total = along[along.length - 1] + (closed ? Math.hypot(...sub3(local[0], local[local.length - 1])) : 0);
        const [ex, ey] = both(p.endScale);
        if (total > 0) {
          if (p.twist !== 0) twists ??= along.map((d) => (p.twist * d) / total);
          if (ex !== 1 || ey !== 1) sizes ??= along.map((d) => [1 + ((ex - 1) * d) / total, 1 + ((ey - 1) * d) / total]);
        }
      }
      const { profiles, warnings } = await resolveProfile(ctx.services, p.profile);
      const parts = profiles.map((profile): SweepResult => createSweep(profile, { points: local, closed, scales: sizes, twists }, p));
      const folds = [...new Set(parts.flatMap((part) => part.folds))].sort((a, b) => a - b);
      if (folds.length > 0) warnings.push(`The profile is wider than the path allows and folds over itself at piece ${folds.slice(0, 10).join(', ')}${folds.length > 10 ? ', ...' : ''} (use a narrower profile, longer pieces or a larger cornerRadius)`);
      const result = addShape(ctx, p, { defaultName: 'Profil', mesh: joined(parts.map((part) => part.mesh)), transform: { position: origin, rotation: [0, 0, 0], scale: [1, 1, 1] } }, warnings);
      return { ...result, length: Number(parts[0].length.toFixed(6)) };
    },
  }),

  defineCommand({
    id: 'scene.add_lathe',
    title: 'Drehkörper hinzufügen',
    description:
      'Add an object made by turning a profile about its vertical (Y) axis: bottles, columns, wheels, lamps, bowls, vases. profile is a line of [radius, height] points in meters, from one end to the other in either direction; radius 0 lies on the axis. Ends that do not reach the axis are closed with a flat disc (caps), so an outer contour alone gives a solid. For a vessel with a wall, draw the inside as well and end on the axis. profileClosed takes the points as a closed outline that is carried around (a tyre, a ring). ' +
      'smoothProfile puts a smooth curve through the points. angle below 360 makes a slice; its cut faces are closed. Angles run from +X counter-clockwise seen from above. ' + RESULT,
    params: z.object({
      profile: z.array(finiteVec2).min(2).max(5000).describe('[radius, height] points in meters, radius >= 0.'),
      profileClosed: z.boolean().default(false).describe('The points form a closed outline.'),
      smoothProfile: z.number().int().min(1).max(32).default(1).describe('Pieces per gap between two points along a smooth curve through all of them; 1 = straight.'),
      segments: z.number().int().min(3).max(512).default(32).describe('Pieces around the axis.'),
      angle: z.number().positive().max(360).default(360).describe('Degrees; 360 = all the way round.'),
      startAngle: z.number().finite().default(0),
      caps: z.boolean().default(true),
      uv: uvParam,
      ...shadingParams(true),
      ...transformParams,
      ...placementParams,
      dryRun: dryRunParam,
    }),
    run(ctx, p) {
      let line: readonly Vec2[] = p.profile;
      if (p.smoothProfile > 1) {
        const { points } = sampleCurve({ kind: 'spline', closed: p.profileClosed, resolution: p.smoothProfile, points: line.map(([x, y]) => ({ position: [x, y, 0] })) });
        // A curve can swing a little past the axis next to a point that lies on it.
        line = points.map(([x, y]) => [Math.max(0, x), y]);
      }
      const mesh = createLathe(line, p);
      return addShape(ctx, p, { defaultName: 'Drehkörper', mesh, transform: { position: p.position, rotation: p.rotation, scale: p.scale } });
    },
  }),

  defineCommand({
    id: 'scene.add_loft',
    title: 'Querschnitte verbinden',
    description:
      'Add an object made by putting a skin over cross-sections, one after the other: hulls, car bodies, fuselages, wings, bottles with changing section. A section is either points (a closed ring of [x, y, z] in the object\'s space) or a flat profile placed by position, rotation (Euler XYZ degrees) and scale: the profile lies in its local XY plane and, unrotated, faces +Z. The first and the last section may be a single point (a tip: points with one entry). ' +
      'Sections may have different numbers of points: they are matched by their length around, keeping all corners. align turns the start of each section to fit the one before (switch it off when you number the points yourself). steps > 1 runs a smooth curve through all sections instead of straight pieces. closed joins the last section to the first. The faces point outwards whatever the direction of the sections. ' + RESULT,
    params: z.object({
      sections: z
        .array(
          z.object({
            points: z.array(finiteVec3).min(1).max(2000).optional().describe('Closed ring of points in the object\'s space, or a single point for a tip.'),
            profile: profileParam.optional(),
            position: finiteVec3.default([0, 0, 0]),
            rotation: finiteVec3.default([0, 0, 0]),
            scale: size2.default(1),
          }),
        )
        .min(2)
        .max(500),
      steps: z.number().int().min(1).max(64).default(1).describe('Rings per gap between two sections; more than 1 gives a smooth skin.'),
      closed: z.boolean().default(false),
      align: z.boolean().default(true),
      caps: z.boolean().default(true),
      uv: uvParam,
      ...shadingParams(true),
      ...transformParams,
      ...placementParams,
      dryRun: dryRunParam,
    }),
    async run(ctx, p) {
      const sections: Vec3[][] = [];
      for (const [i, s] of p.sections.entries()) {
        if ((s.points === undefined) === (s.profile === undefined)) throw new Error(`Section ${i}: give either points or profile`);
        const flat = s.points ?? (await resolveOutline(ctx.services, s.profile!, `The profile of section ${i}`)).map(([x, y]): Vec3 => [x, y, 0]);
        const [sx, sy] = both(s.scale);
        const m = transformMatrix({ position: s.position, rotation: s.rotation, scale: [sx, sy, 1] });
        sections.push(flat.map((v) => applyMat(m, ...v)));
      }
      const mesh = createLoft(sections, p);
      return addShape(ctx, p, { defaultName: 'Querschnittskörper', mesh, transform: { position: p.position, rotation: p.rotation, scale: p.scale } });
    },
  }),

  defineCommand({
    id: 'scene.add_extrusion',
    title: 'Umriss hinzufügen',
    description:
      'Add an object made by giving a flat outline a thickness: plates with cut-outs, signs, logos, gables, floor plans. The outline is points with optional holes ([x, y] in meters, any direction), or SVG: path data (all commands: lines, Bézier curves, arcs) or a whole .svg file (paths, rectangles, circles, ellipses, polygons, <use>, nested transforms, fill rules). From an SVG the filled areas are taken, overlapping ones united; elements with only a stroke, texts and images are left out and named in "warnings". SVG y points down in the drawing and up in the result. ' +
      'plane: front = the outline stands in the XY plane and grows along +Z; floor = it lies on the ground, x along +X and y along -Z (north), and grows upwards; side = it stands facing +X with its x along -Z. anchor moves that point of the outline\'s bounding box to the origin. Every separate shape is one closed solid. ' + RESULT,
    params: z.object({
      points: z.array(finiteVec2).min(3).max(20000).optional(),
      holes: z.array(z.array(finiteVec2).min(3).max(20000)).max(2000).optional(),
      ...svgFields,
      depth: z.number().positive().finite().default(0.1).describe('Thickness in meters.'),
      plane: z.enum(['front', 'floor', 'side']).default('front'),
      anchor: z.enum(profileAnchors).default('origin').describe('Default: origin = the 0, 0 of the outline or drawing.'),
      caps: z.boolean().default(true).describe('false leaves front and back open.'),
      uv: uvParam,
      ...shadingParams(false),
      ...transformParams,
      ...placementParams,
      dryRun: dryRunParam,
    }),
    async run(ctx, p) {
      let shapes: Shape2D[];
      let warnings: string[] = [];
      let svgScale: number | undefined;
      if (p.points) {
        if (p.path !== undefined || p.file !== undefined) throw new Error('Give either points or an SVG (path or file), not both');
        shapes = [makeShape(p.points, p.holes)];
      } else {
        if (p.holes) throw new Error('holes go with points; holes of an SVG are part of the drawing');
        const read = await readSvg(ctx.services, p);
        ({ shapes, warnings, scale: svgScale } = read);
      }
      shapes = anchorProfiles(shapes.map((shape) => ({ shape })), p.anchor).flatMap((v) => ('shape' in v ? [v.shape] : []));
      const flat = createExtrusion(shapes, p.depth, p);
      const turn: Record<typeof p.plane, (v: Vec3) => Vec3> = {
        front: (v) => v,
        floor: ([x, y, z]) => [x, z, -y + 0],
        side: ([x, y, z]) => [z, y, -x + 0],
      };
      const mesh = p.plane === 'front' ? flat : mapSolid(allSlots(flat, ''), (v) => add3(turn[p.plane](v), [0, 0, 0])).mesh;
      const result = addShape(ctx, p, { defaultName: 'Umriss', mesh, transform: { position: p.position, rotation: p.rotation, scale: p.scale } }, warnings);
      return { ...result, shapes: shapes.length, holes: shapes.reduce((n, s) => n + s.holes.length, 0), ...(svgScale !== undefined ? { metersPerSvgUnit: Number(svgScale.toPrecision(6)) } : {}) };
    },
  }),
];
