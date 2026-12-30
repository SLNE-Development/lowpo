// Curve objects (core/curve.ts): add them, change their points, read them, convert them.
import { z } from 'zod';
import { newId, uniqueName } from '../state';
import { curveHandles, curveMesh, MAX_CURVE_SAMPLES, polylineLength, resample, sampleCurve, withCurve, withoutCurve } from '../curve';
import type { Vec2 } from '../mesh/outline2d';
import { add3, meshSurface, sub3 } from '../mesh/solid';
import { uvModes } from '../mesh/sweep';
import { relativeMatrix, transformMatrix, type Mat } from '../modifiers/boolean';
import { resolveObjectId } from '../refs';
import { applyMat } from '../transformMath';
import { curveKinds, type Curve, type CurvePoint, type CurveSurface, type DocState, type SceneObject, type Services, type Transform, type Vec3 } from '../types';
import { addShape, dryRunParam, finiteVec3, placementParams } from './addShape';
import { profileParam, resolveProfile } from './profileParams';
import { defineCommand, docState, updateDocState, withWarnings } from './registry';
import { boundsResult } from './results';

const IDENTITY: Transform = { position: [0, 0, 0], rotation: [0, 0, 0], scale: [1, 1, 1] };
const tidy = (v: Vec3): Vec3 => [Math.round(v[0] * 1e9) / 1e9 + 0, Math.round(v[1] * 1e9) / 1e9 + 0, Math.round(v[2] * 1e9) / 1e9 + 0];

const pointFields = {
  in: finiteVec3.optional().describe('Bézier handle towards the previous point, as an offset from this point. Default: smooth.'),
  out: finiteVec3.optional().describe('Bézier handle towards the next point, as an offset. Default: smooth.'),
  scale: z.number().positive().finite().optional().describe('Size of the surface at this point, default 1.'),
  tilt: z.number().finite().optional().describe('Turn of the profile at this point in degrees, default 0.'),
};
const pointParam = z.union([finiteVec3, z.object({ position: finiteVec3, ...pointFields })]);
type PointParam = z.infer<typeof pointParam>;
const pointOf = (p: PointParam): CurvePoint => (Array.isArray(p) ? { position: p } : p);

const surfaceParam = z
  .object({
    type: z.enum(['tube', 'profile']),
    radius: z.number().positive().finite().default(0.05).describe('For tube, in meters.'),
    segments: z.number().int().min(3).max(256).default(12).describe('For tube: sides of the round section.'),
    profile: profileParam.optional().describe('For profile: the cross-section, as in scene.add_sweep.'),
    caps: z.boolean().default(true),
    uv: z.enum(uvModes).default('meters'),
  })
  .describe('What is built along the curve. The mesh is made anew whenever the curve changes.');

const kindParam = z.enum(curveKinds).describe('bezier = curve with a handle on both sides of every point; spline = smooth through all points; poly = straight pieces.');
const resolutionParam = z.number().int().min(1).max(256).describe('Pieces per segment between two points.');
const curveRef = z.string().describe('The curve object: id, exact name or a glob pattern that matches exactly one object.');
const spaceParam = z.enum(['world', 'local']).default('world').describe('The space of all points and handles in this call.');

async function buildSurface(services: Services, p: z.infer<typeof surfaceParam>): Promise<{ surface: CurveSurface; warnings: string[] }> {
  const common = { ...(p.caps ? {} : { caps: false as const }), ...(p.uv === 'meters' ? {} : { uv: p.uv }) };
  if (p.type === 'tube') {
    if (p.profile) throw new Error('A surface of type "tube" is round; use type "profile" for a cross-section of your own');
    return { surface: { type: 'tube', radius: p.radius, segments: p.segments, ...common }, warnings: [] };
  }
  if (!p.profile) throw new Error('A surface of type "profile" needs a profile');
  const { profiles, warnings } = await resolveProfile(services, p.profile);
  const lines = profiles.flatMap((q) => ('line' in q ? [q.line] : []));
  const shapes = profiles.flatMap((q) => ('shape' in q ? [q.shape] : []));
  return { surface: { type: 'profile', ...(lines.length > 0 ? { line: lines[0] as Vec2[] } : { shapes }), ...common }, warnings };
}

function requireCurve(state: DocState, ref: string): SceneObject & { readonly curve: Curve } {
  const obj = state.objects[resolveObjectId(state, ref)];
  if (!obj.curve) throw new Error(`"${obj.name}" is not a curve (add one with curve.add)`);
  return obj as SceneObject & { readonly curve: Curve };
}

/** Points of the curve through a matrix; handles are offsets, so only its linear part acts on them. */
function movePoint(m: Mat, p: CurvePoint): CurvePoint {
  const position = applyMat(m, ...p.position);
  const handle = (h: Vec3) => tidy(sub3(applyMat(m, ...add3(p.position, h)), position));
  return { ...p, position: tidy(position), ...(p.in ? { in: handle(p.in) } : {}), ...(p.out ? { out: handle(p.out) } : {}) };
}

const toLocal = (t: Transform, name: string): Mat => {
  const m = relativeMatrix(IDENTITY, t);
  if (!m) throw new Error(`"${name}" has a scale of 0, so world positions cannot be converted to its space; use space "local"`);
  return m;
};

const short = (v: number) => Number(v.toFixed(6));

/** What a result says about a curve; lengths are in the world. */
function describe(state: DocState, obj: SceneObject & { readonly curve: Curve }) {
  const { curve } = obj;
  const samples = sampleCurve(curve);
  const m = transformMatrix(obj.transform);
  const world = samples.points.map((p) => applyMat(m, ...p));
  const { surface } = curve;
  return {
    id: obj.id,
    name: obj.name,
    kind: curve.kind,
    closed: curve.closed,
    resolution: curve.resolution,
    pointCount: curve.points.length,
    length: short(polylineLength(world, curve.closed)),
    surface: !surface ? null : surface.type === 'tube' ? { type: 'tube', radius: surface.radius, segments: surface.segments } : { type: 'profile' },
    // A path has no vertices, so its box is that of its line.
    bounds: boundsResult(state, [obj.id]) ?? lineBounds(world),
    ...(surface ? meshSurface(obj.mesh) : {}),
    vertices: obj.mesh.positions.length / 3,
    faces: obj.mesh.faces.length,
  };
}

function lineBounds(points: readonly Vec3[]) {
  const side = (f: (...v: number[]) => number) => [0, 1, 2].map((i) => short(f(...points.map((p) => p[i])))) as Vec3;
  const [min, max] = [side(Math.min), side(Math.max)];
  return { min, max, center: max.map((v, i) => short((v + min[i]) / 2)), size: max.map((v, i) => short(v - min[i])) };
}

const foldWarning = (folds: number) => (folds > 0 ? [`The surface is wider than the curve allows and folds over itself in ${folds} place(s) (use a smaller section or a wider bend)`] : []);

export const curveCommands = [
  defineCommand({
    id: 'curve.add',
    title: 'Kurve hinzufügen',
    description:
      'Add an editable curve object and select it. points are positions in meters (WORLD space), each [x, y, z] or { position, in, out, scale, tilt }; the object\'s origin is at the first point. kind bezier uses the handles in / out (offsets from the point; left out = smooth), spline runs smoothly through all points, poly gives straight pieces. ' +
      'Without surface the curve is only a path: it has no faces, is shown as a line in the viewport and is not rendered or exported. With surface it carries a tube or a profile, whose mesh is made anew whenever the curve is changed with curve.update; the object is otherwise an ordinary one (materials, modifiers, export). ' +
      'Editing the mesh itself (mesh.*, scene.apply_transform, mirroring) turns it into an ordinary mesh and drops the curve. The curve is saved in the document. Returns id, name, kind, length (m), bounds and the size of the mesh.',
    formats: ['free'],
    params: z.object({
      points: z.array(pointParam).min(2).max(5000),
      kind: kindParam.default('spline'),
      closed: z.boolean().default(false),
      resolution: resolutionParam.default(12),
      surface: surfaceParam.optional(),
      smooth: z.boolean().default(true),
      autoSmooth: z.number().finite().min(0).max(180).default(30),
      ...placementParams,
      dryRun: dryRunParam,
    }),
    async run(ctx, p) {
      const points = p.points.map(pointOf);
      const origin = points[0].position;
      const built = p.surface ? await buildSurface(ctx.services, p.surface) : null;
      const curve: Curve = {
        kind: p.kind,
        points: points.map((q) => ({ ...q, position: tidy(sub3(q.position, origin)) })),
        closed: p.closed,
        resolution: p.resolution,
        ...(built ? { surface: built.surface } : {}),
      };
      const { mesh, folds, length } = curveMesh(curve);
      const transform: Transform = { position: origin, rotation: [0, 0, 0], scale: [1, 1, 1] };
      const warnings = [...(built?.warnings ?? []), ...foldWarning(folds)];
      const result = addShape(ctx, p, { defaultName: 'Kurve', mesh, transform, extra: { curve } }, warnings);
      if (p.dryRun) return { ...result, kind: curve.kind, length: short(length), bounds: result.bounds ?? lineBounds(sampleCurve(curve).points.map((v) => add3(v, origin))) };
      const state = docState(ctx);
      return { ...describe(state, requireCurve(state, result.id!)), ...withWarnings(warnings) };
    },
  }),

  defineCommand({
    id: 'curve.update',
    title: 'Kurve ändern',
    description:
      'Change a curve object; its mesh is made anew. points replaces all points. Or change single ones: set moves points or their handles, scale and tilt (null resets one of them), insert puts a point before the given index (index = number of points appends), remove deletes points; all indices are those before the call. kind, closed, resolution and surface (null = only a path) change the curve as a whole. ' +
      'The object keeps its id, name, transform, material, group, modifiers and animation. UVs belong to the surface and are made anew; edge marks and face materials stay as long as the number of faces stays the same. Returns the same as curve.get without the points. dryRun changes nothing.',
    formats: ['free'],
    params: z.object({
      id: curveRef,
      points: z.array(pointParam).min(2).max(5000).optional(),
      set: z
        .array(
          z.object({
            index: z.number().int().min(0),
            position: finiteVec3.optional(),
            in: finiteVec3.nullable().optional(),
            out: finiteVec3.nullable().optional(),
            scale: z.number().positive().finite().nullable().optional(),
            tilt: z.number().finite().nullable().optional(),
          }),
        )
        .max(5000)
        .optional(),
      insert: z.array(z.object({ index: z.number().int().min(0), point: pointParam })).max(5000).optional(),
      remove: z.array(z.number().int().min(0)).max(5000).optional(),
      space: spaceParam,
      kind: kindParam.optional(),
      closed: z.boolean().optional(),
      resolution: resolutionParam.optional(),
      surface: surfaceParam.nullable().optional(),
      dryRun: dryRunParam,
    }),
    async run(ctx, p) {
      const state = docState(ctx);
      const obj = requireCurve(state, p.id);
      if (state.edit?.objectId === obj.id) throw new Error(`"${obj.name}" is in edit mode; call edit.exit first`);
      if (p.points && (p.set || p.insert || p.remove)) throw new Error('points replaces all points, so it does not go together with set, insert or remove');
      const m = p.space === 'world' && (p.points || p.set || p.insert) ? toLocal(obj.transform, obj.name) : null;
      const local = (q: CurvePoint): CurvePoint => (m ? movePoint(m, q) : q);
      const old = obj.curve.points;
      const check = (index: number, end = old.length - 1) => {
        if (index > end) throw new Error(`Point ${index} does not exist: "${obj.name}" has ${old.length} points (0 to ${old.length - 1})`);
      };
      let points: CurvePoint[];
      if (p.points) points = p.points.map((q) => local(pointOf(q)));
      else {
        const edited = [...old];
        for (const change of p.set ?? []) {
          check(change.index);
          const before = edited[change.index];
          // Handles are offsets, so they are converted at the point they belong to.
          const linear = (h: Vec3): Vec3 => (m ? movePoint(m, { position: [0, 0, 0], in: h }).in! : h);
          const next: Record<string, unknown> = { ...before, ...(change.position ? { position: local({ position: change.position }).position } : {}) };
          for (const key of ['in', 'out', 'scale', 'tilt'] as const) {
            const value = change[key];
            if (value === null) delete next[key];
            else if (value !== undefined) next[key] = typeof value === 'number' ? value : linear(value);
          }
          edited[change.index] = next as unknown as CurvePoint;
        }
        const gone = new Set(p.remove);
        for (const index of gone) check(index);
        const added = new Map<number, CurvePoint[]>();
        for (const { index, point } of p.insert ?? []) {
          check(index, old.length);
          added.set(index, [...(added.get(index) ?? []), local(pointOf(point))]);
        }
        points = [...edited, null].flatMap((q, i) => [...(added.get(i) ?? []), ...(q && !gone.has(i) ? [q] : [])]);
      }
      const built = p.surface ? await buildSurface(ctx.services, p.surface) : null;
      const { surface: kept, ...rest } = obj.curve;
      const surface = p.surface === undefined ? kept : built?.surface;
      const curve: Curve = { ...rest, points, kind: p.kind ?? rest.kind, closed: p.closed ?? rest.closed, resolution: p.resolution ?? rest.resolution, ...(surface ? { surface } : {}) };
      const { folds } = curveMesh(curve);
      const next = withCurve(obj, curve);
      const put = (s: DocState): DocState => ({ ...s, objects: { ...s.objects, [obj.id]: next } });
      const notes = p.dryRun ? [] : updateDocState(ctx, put);
      if (obj.skin && !next.skin) notes.push(`"${obj.name}" is no longer bound to its armature, since its vertices are new ones (skin.bind binds it again)`);
      if (obj.mesh.faceMaterials && !next.mesh.faceMaterials) notes.push('Materials of single faces were dropped, since the faces are new ones');
      const now = p.dryRun ? put(state) : docState(ctx);
      return { ...(p.dryRun ? { dryRun: true } : {}), ...describe(now, requireCurve(now, obj.id)), ...withWarnings(built?.warnings, foldWarning(folds), notes) };
    },
  }),

  defineCommand({
    id: 'curve.get',
    title: 'Kurve lesen',
    description:
      'The control points of a curve object with their handles (offsets; smooth ones that were not given are marked auto), size and tilt, plus kind, closed, resolution, length in meters, surface and bounds. space world (default) or local.',
    history: false,
    formats: ['free'],
    params: z.object({ id: curveRef, space: spaceParam }),
    run(ctx, p) {
      const state = docState(ctx);
      const obj = requireCurve(state, p.id);
      const m = p.space === 'world' ? transformMatrix(obj.transform) : transformMatrix(IDENTITY);
      const handles = obj.curve.kind === 'bezier' ? curveHandles(obj.curve) : null;
      return {
        ...describe(state, obj),
        points: obj.curve.points.map((q, index) => {
          const { position, in: a, out: b } = movePoint(m, { ...q, ...(handles ? handles[index] : { in: undefined, out: undefined }) });
          const auto = handles ? [...(q.in ? [] : ['in']), ...(q.out ? [] : ['out'])] : [];
          return { index, position, ...(handles ? { in: a, out: b, ...(auto.length > 0 ? { auto } : {}) } : {}), ...(q.scale !== undefined ? { scale: q.scale } : {}), ...(q.tilt !== undefined ? { tilt: q.tilt } : {}) };
        }),
      };
    },
  }),

  defineCommand({
    id: 'curve.points',
    title: 'Punkte auf der Kurve',
    description:
      'World positions along a curve object, ready for the points of anim_follow_path, scene_add_sweep or for placing things: count evenly spaced ones, one every spacing meters (rounded so that both ends are met), or without either the points the curve is drawn with. A closed curve does not repeat its first point. directions adds the unit direction of travel at each point. Returns points, count, closed and length (m).',
    history: false,
    formats: ['free'],
    params: z.object({
      id: curveRef,
      count: z.number().int().min(2).max(MAX_CURVE_SAMPLES).optional(),
      spacing: z.number().positive().finite().optional(),
      directions: z.boolean().default(false),
    }),
    run(ctx, p) {
      if (p.count !== undefined && p.spacing !== undefined) throw new Error('Give either count or spacing, not both');
      const obj = requireCurve(docState(ctx), p.id);
      const { closed } = obj.curve;
      const m = transformMatrix(obj.transform);
      const line = sampleCurve(obj.curve).points.map((q) => applyMat(m, ...q));
      const length = polylineLength(line, closed);
      const count = p.count ?? (p.spacing !== undefined ? Math.max(closed ? 3 : 2, Math.round(length / p.spacing) + (closed ? 0 : 1)) : undefined);
      if (count !== undefined && count > MAX_CURVE_SAMPLES) throw new Error(`That would be ${count} points; at most ${MAX_CURVE_SAMPLES} are possible`);
      const points = (count === undefined ? line : resample(line, closed, count)).map((q) => q.map(short) as Vec3);
      const n = points.length;
      return {
        points,
        count: n,
        closed,
        length: short(length),
        ...(p.directions
          ? {
              directions: points.map((_, i) => {
                const d = sub3(points[closed ? (i + 1) % n : Math.min(n - 1, i + 1)], points[closed ? (i + n - 1) % n : Math.max(0, i - 1)]);
                const l = Math.hypot(...d) || 1;
                return d.map((v) => short(v / l));
              }),
            }
          : {}),
      };
    },
  }),

  defineCommand({
    id: 'curve.convert',
    title: 'Kurve umwandeln',
    description:
      'Turn a curve object into something else, in place. to mesh: the surface becomes an ordinary editable mesh and the curve is dropped (needs a surface; radius gives a path a tube first). to tube: the curve carries a round tube of radius and segments and stays editable. to path: the surface is dropped, the curve stays as a line without faces. keepOriginal works on a copy and leaves the curve as it is. Returns the object with bounds and mesh size. For the points of an animation path use curve.points.',
    formats: ['free'],
    params: z.object({
      id: curveRef,
      to: z.enum(['mesh', 'tube', 'path']),
      radius: z.number().positive().finite().optional().describe('Radius of the tube in meters. Default for tube: the present one, else 0.05.'),
      segments: z.number().int().min(3).max(256).optional().describe('Sides of the tube, default the present ones, else 12.'),
      keepOriginal: z.boolean().default(false),
      dryRun: dryRunParam,
    }),
    run(ctx, p) {
      const state = docState(ctx);
      const obj = requireCurve(state, p.id);
      if (state.edit?.objectId === obj.id) throw new Error(`"${obj.name}" is in edit mode; call edit.exit first`);
      const { surface: old, ...bare } = obj.curve;
      const tube = old?.type === 'tube' ? old : null;
      const round: Curve = { ...bare, surface: { type: 'tube', radius: p.radius ?? tube?.radius ?? 0.05, segments: p.segments ?? tube?.segments ?? 12, ...(old?.caps === false ? { caps: false } : {}), ...(old?.uv ? { uv: old.uv } : {}) } };
      let next: SceneObject;
      if (p.to === 'path') {
        if (p.radius !== undefined || p.segments !== undefined) throw new Error('radius and segments belong to a tube, not to a path');
        next = withCurve(obj, bare);
      } else if (p.to === 'tube') next = withCurve(obj, round);
      else {
        if (!old && p.radius === undefined) throw new Error(`"${obj.name}" is only a path without a surface: give radius to make a tube of it, or give it a surface with curve.update`);
        next = withoutCurve(p.radius !== undefined || p.segments !== undefined ? withCurve(obj, round) : obj);
      }
      const copy: SceneObject = p.keepOriginal ? { ...next, id: newId(), name: uniqueName(Object.values(state.objects).map((o) => o.name), obj.name) } : next;
      const put = (s: DocState): DocState => ({
        ...s,
        objects: { ...s.objects, [copy.id]: copy },
        ...(p.keepOriginal ? { order: [...s.order, copy.id], selection: [copy.id], activeId: copy.id } : {}),
      });
      const notes = p.dryRun ? [] : updateDocState(ctx, put);
      const now = p.dryRun ? put(state) : docState(ctx);
      const done = now.objects[copy.id];
      return {
        ...(p.dryRun ? { dryRun: true } : {}),
        ...(done.curve
          ? describe(now, done as SceneObject & { readonly curve: Curve })
          : { id: done.id, name: done.name, bounds: boundsResult(now, [done.id]), ...meshSurface(done.mesh), vertices: done.mesh.positions.length / 3, faces: done.mesh.faces.length }),
        ...withWarnings(notes),
      };
    },
  }),
];
