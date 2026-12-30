// mesh.remesh, sculpt.stroke and mesh.soft_transform: shaping a mesh as a whole, without edit mode.
import { z } from 'zod';
import { assertOwnMesh } from '../assets/refs';
import { triangleCount } from '../mesh/decimate';
import { heavyWork } from '../mesh/heavy';
import { scaled, unscaled } from '../mesh/lod';
import { sizeForCount } from '../mesh/remesh';
import { brushes, falloffs, Places, softMove, stroke } from '../mesh/sculpt';
import { linearPart, shapedPositions, withShapes } from '../mesh/shapeKeys';
import { transformMatrix } from '../modifiers/boolean';
import { REFS_HINT, resolveObjectId, resolveObjectIds } from '../refs';
import { applyMat, determinant } from '../transformMath';
import type { DocState, PolyMesh, SceneObject, ShapeKey, Vec3 } from '../types';
import { defineCommand, docState, updateDocState, withWarnings, type CommandContext } from './registry';

const point = z.tuple([z.number().finite(), z.number().finite(), z.number().finite()]);
const round = (v: number, digits = 4) => Number(v.toPrecision(digits));

/** An object whose own mesh can be shaped; throws a clear error otherwise. */
export function ownMeshObject(state: DocState, ref: string): SceneObject {
  const obj = state.objects[resolveObjectId(state, ref)];
  assertOwnMesh(state, obj);
  if (obj.armature) throw new Error(`"${obj.name}" is an armature: it has no mesh`);
  if (obj.empty || obj.mesh.faces.length === 0) throw new Error(`"${obj.name}" has no faces`);
  return obj;
}

export function setMeshes(ctx: CommandContext, meshes: ReadonlyMap<string, PolyMesh>, facesChanged = false): void {
  updateDocState(ctx, (s) => {
    const objects = { ...s.objects };
    for (const [id, mesh] of meshes) objects[id] = { ...objects[id], mesh };
    return { ...s, objects, ...(facesChanged && s.edit && meshes.has(s.edit.objectId) ? { edit: null } : {}) };
  });
}

const shapeParam = z
  .string()
  .trim()
  .min(1)
  .max(200)
  .optional()
  .describe('Name of a shape key of the object: the change goes into that key instead of the basic shape. A key that does not exist is created with the value 1, so that the change is visible (see shape_key.set_values).');
const mirrorParam = z.enum(['x', 'y', 'z']).optional().describe('Do the same on the other side of the object: mirrored along this LOCAL axis of the object, through its origin.');
const connectedParam = z.boolean().default(true).describe('Reach only what is joined to the touched place by edges within the radius, so the other side of a gap (upper and lower lip, two fingers) stays. false: everything within the radius.');
const falloffParam = z.enum(falloffs).default('smooth').describe('How the effect fades out towards the radius: smooth (bell), sphere (round, broad), linear, sharp (pointed), constant (the same everywhere, hard edge).');

/**
 * Lets `change` move the vertices of an object in world space, as the object looks with its shape keys, and stores the
 * difference in its mesh or in one key.
 */
function reshape(ctx: CommandContext, obj: SceneObject, shape: string | undefined, mirror: 'x' | 'y' | 'z' | undefined, dryRun: boolean, change: (places: Places, flip: (p: Vec3) => Vec3) => number) {
  const { mesh } = obj;
  const m = transformMatrix(obj.transform);
  const det = determinant(m);
  if (Math.abs(det) < 1e-18) throw new Error(`"${obj.name}" has a scale of 0; give it a size first`);
  const L = linearPart(m);
  // prettier-ignore
  const inverse = [
    L[4] * L[8] - L[5] * L[7], L[2] * L[7] - L[1] * L[8], L[1] * L[5] - L[2] * L[4],
    L[5] * L[6] - L[3] * L[8], L[0] * L[8] - L[2] * L[6], L[2] * L[3] - L[0] * L[5],
    L[3] * L[7] - L[4] * L[6], L[1] * L[6] - L[0] * L[7], L[0] * L[4] - L[1] * L[3],
  ].map((v) => v / det);
  const toLocal = (d: ArrayLike<number>, o = 0): Vec3 => [0, 1, 2].map((r) => inverse[r * 3] * d[o] + inverse[r * 3 + 1] * d[o + 1] + inverse[r * 3 + 2] * d[o + 2]) as Vec3;

  const known = mesh.shapes?.find((s) => s.name === shape);
  const shown = mesh.shapes ? shapedPositions(mesh.positions, mesh.shapes.map((s) => (s === known ? { ...s, value: 1 } : s))) : mesh.positions;
  const world = new Float64Array(shown.length);
  for (let i = 0; i < shown.length; i += 3) world.set(applyMat(m, shown[i], shown[i + 1], shown[i + 2]), i);
  // Seen from outside also when the object is mirrored.
  const places = new Places(det < 0 ? { faces: mesh.faces.map((face) => [...face].reverse()) } : mesh, world);
  const start = Float64Array.from(places.at);

  let reached = change(places, (p) => p);
  if (mirror) {
    const axis = 'xyz'.indexOf(mirror);
    reached += change(places, (p) => {
      const local = toLocal([p[0] - m[3], p[1] - m[7], p[2] - m[11]]);
      local[axis] = -local[axis];
      return applyMat(m, ...local);
    });
  }

  let largest = 0;
  let moved = 0;
  const offsets = new Array<number>(mesh.positions.length).fill(0);
  const byPlace = new Map<number, Vec3>();
  for (let place = 0; place < places.count; place++) {
    const d = [0, 1, 2].map((k) => places.at[place * 3 + k] - start[place * 3 + k]);
    const length = Math.hypot(...d);
    if (!(length > 1e-12)) continue;
    largest = Math.max(largest, length);
    byPlace.set(place, toLocal(d));
  }
  places.of.forEach((place, v) => {
    const d = byPlace.get(place);
    if (!d) return;
    moved++;
    for (let k = 0; k < 3; k++) offsets[v * 3 + k] = d[k];
  });
  if (reached > 0 && !dryRun && moved > 0) {
    let next: PolyMesh;
    if (shape === undefined) next = { ...mesh, positions: mesh.positions.map((v, i) => v + offsets[i]) };
    else if (known) next = withShapes(mesh, mesh.shapes!.map((s): ShapeKey => (s === known ? { ...s, offsets: s.offsets.map((v, i) => v + offsets[i]) } : s)));
    else next = withShapes(mesh, [...(mesh.shapes ?? []), { name: shape, value: 1, offsets }]);
    setMeshes(ctx, new Map([[obj.id, next]]));
  }
  return { reached, moved, largest };
}

/** For a radius without vertices: what to do about it. */
function nothingReached(obj: SceneObject, distance: number): Error {
  return new Error(
    `No vertex of "${obj.name}" lies within the radius (the surface is ${round(distance, 3)} m away from the first point). Points are world positions; use a larger radius, or give the mesh more vertices first (mesh.remesh, or a subdivide modifier that is applied)`,
  );
}

const fewVertices = (moved: number): string[] => (moved < 8 ? [`Only ${moved} vertices moved, so the shape is coarse; mesh.remesh gives the mesh more vertices`] : []);

export const sculptCommands = [
  defineCommand({
    id: 'mesh.remesh',
    title: 'Netz neu aufbauen',
    description:
      'Rebuild the mesh of objects with new faces of one size, for sculpting, smooth deformation or cleaning up. faces "quads" (default): a grid of squares fitted to the surface, one closed skin around everything that is inside, so overlapping and touching parts grow together and holes smaller than a cell close; needs a closed (or nearly closed) shape. faces "triangles": equal triangles laid over the surface as it is; parts stay separate and open edges stay open. ' +
      'Set the size with "size" (edge length in meters, as the object is scaled) or "count" (about how many faces). Edges sharper than sharpAngle stay edges. ' +
      'UVs, skin weights, face materials and shape keys are taken over from the nearest place of the old surface; marked seams and sharp edges are lost (the result names how many), and texture borders become as coarse as the new faces. Modifiers stay in place and act on the new mesh. ' +
      'Returns per object the faces before and after, the mean edge length, "even" (share of edges close to it) and maxDeviation (largest distance to the old surface in meters). dryRun only measures.',
    params: z.object({
      ids: z.array(z.string()).min(1).describe(`Objects to rebuild: ${REFS_HINT}.`),
      faces: z.enum(['quads', 'triangles']).default('quads'),
      size: z.number().positive().finite().optional().describe('Edge length in meters. Give this or count.'),
      count: z.number().int().min(12).max(500_000).optional().describe('About how many faces each object gets.'),
      sharpAngle: z.number().min(0).max(180).default(40).describe('Edges whose faces meet at more than this many degrees stay sharp; 180 rounds everything over.'),
      smooth: z.number().int().min(0).max(50).default(5).describe('Rounds of evening out the faces.'),
      dryRun: z.boolean().default(false),
    }),
    async run(ctx, p) {
      if ((p.size === undefined) === (p.count === undefined)) throw new Error('Give either size (edge length in meters) or count (number of faces)');
      const state = docState(ctx);
      const objects = resolveObjectIds(state, p.ids).map((id) => ownMeshObject(state, id));
      const meshes = new Map<string, PolyMesh>();
      const warnings: string[] = [];
      const results = [];
      for (const obj of objects) {
        const scale = obj.transform.scale.map((v) => Math.abs(v) || 1) as unknown as Vec3;
        const mesh = scaled(obj.mesh, scale);
        const size = p.size ?? sizeForCount(mesh, p.faces, p.count!);
        let done;
        try {
          done = await heavyWork(ctx.services, 'remesh', { mesh, options: { faces: p.faces, size, sharpAngle: p.sharpAngle, smooth: p.smooth } }, Math.max(mesh.faces.length, p.count ?? 0));
        } catch (error) {
          throw new Error(`"${obj.name}": ${error instanceof Error ? error.message : String(error)}`, { cause: error });
        }
        meshes.set(obj.id, unscaled(done.mesh, scale));
        const lost = [obj.mesh.seams?.length && `${obj.mesh.seams.length} seams`, obj.mesh.sharp?.length && `${obj.mesh.sharp.length} sharp edges`].filter(Boolean);
        if (lost.length > 0) warnings.push(`"${obj.name}": ${lost.join(' and ')} ${p.dryRun ? 'would be' : 'were'} lost`);
        results.push({
          id: obj.id,
          name: obj.name,
          facesBefore: obj.mesh.faces.length,
          faces: done.mesh.faces.length,
          triangles: triangleCount(done.mesh),
          edgeLength: round(done.edgeLength),
          even: round(done.even, 3),
          maxDeviation: round(done.deviation),
        });
      }
      if (docState(ctx) !== state) throw new Error('The document changed while the mesh was rebuilt; try again');
      if (!p.dryRun) setMeshes(ctx, meshes, true);
      return { dryRun: p.dryRun, objects: results, ...withWarnings(warnings) };
    },
  }),

  defineCommand({
    id: 'sculpt.stroke',
    title: 'Formpinsel',
    description:
      'Shape the mesh of an object with one brush stroke along a list of WORLD points (meters), like a sculpting brush: only vertices move, faces, UVs, weights and marks stay. No edit mode needed. Brushes: "grab" takes what lies around the first point and pulls it along to the last (needs 2 points; strength is the share, default 1); "draw" raises the surface along its own direction, "dent" pushes it in, "inflate" blows it up, every vertex along its own normal (strength in meters, default a quarter of the radius); "smooth" evens out bumps; "flatten" presses the surface towards its mean plane (strength 0-1, default 0.5). ' +
      'The whole stroke counts as one touch: where it crosses itself it does not get stronger; call it again for more. Points are moved onto the surface unless snap is false. The mesh needs vertices within the radius: use mesh.remesh on coarse meshes first. Works on the base mesh; modifiers act afterwards. ' +
      'Returns the number of vertices moved and the largest movement in meters. Example: { id: "Head", brush: "draw", points: [[0,1.7,0.1],[0,1.6,0.12]], radius: 0.03, strength: 0.01, mirror: "x" }.',
    params: z.object({
      id: z.string().describe('The object (id or exact name).'),
      brush: z.enum(brushes),
      points: z.array(point).min(1).max(1000).describe('The path of the brush: world positions [x, y, z].'),
      radius: z.number().positive().finite().describe('Radius of the brush in meters.'),
      strength: z.number().finite().min(0).max(1000).optional().describe('draw / inflate / dent: height in meters. grab / smooth / flatten: 0-1.'),
      falloff: falloffParam,
      connected: connectedParam,
      mirror: mirrorParam,
      snap: z.boolean().default(true).describe('Move the points onto the nearest place of the surface (for grab: the first point, the rest moves along with it).'),
      shape: shapeParam,
      dryRun: z.boolean().default(false),
    }),
    run(ctx, p) {
      const obj = ownMeshObject(docState(ctx), p.id);
      if (p.brush === 'grab' && p.points.length < 2) throw new Error('grab needs at least 2 points: where to take hold, and where to pull it');
      const share = p.brush === 'grab' || p.brush === 'smooth' || p.brush === 'flatten';
      const strength = p.strength ?? (p.brush === 'grab' ? 1 : share ? 0.5 : p.radius / 4);
      if (share && strength > 1) throw new Error(`The strength of ${p.brush} is a share from 0 to 1`);
      let away = 0;
      const result = reshape(ctx, obj, p.shape, p.mirror, p.dryRun, (places, flip) => {
        let points = p.points.map((q) => flip(q as Vec3));
        const first = places.snap(points[0]);
        away = Math.max(away, first.distance);
        if (p.snap) {
          if (p.brush === 'grab') {
            const from = points[0];
            points = points.map((q) => q.map((v, k) => v + first.point[k] - from[k]) as Vec3);
          } else points = points.map((q) => places.snap(q).point);
        }
        return stroke(places, { brush: p.brush, points, radius: p.radius, strength, falloff: p.falloff, connected: p.connected });
      });
      if (result.reached === 0) throw nothingReached(obj, away);
      const warnings = fewVertices(result.moved);
      if (p.snap && away > p.radius) warnings.push(`The first point was ${round(away, 3)} m away from the surface and was moved onto it`);
      return { id: obj.id, dryRun: p.dryRun, moved: result.moved, largestMove: round(result.largest), ...(p.shape !== undefined && { shape: p.shape }), ...withWarnings(warnings) };
    },
  }),

  defineCommand({
    id: 'mesh.soft_transform',
    title: 'Weich transformieren',
    description:
      'Move, rotate and/or scale a part of a mesh so that the surroundings follow softly (proportional editing): full effect at "center" (a world point) or at the given "vertices", fading out to nothing at "radius". Everything is in WORLD space: translate in meters, rotate Euler XYZ degrees, scale a factor per axis, about "pivot" (default: the centre). Only vertices move; faces, UVs, weights and marks stay. No edit mode needed. For exact moves of a selection use mesh.transform. ' +
      'Returns the number of vertices moved and the largest movement in meters.',
    params: z.object({
      id: z.string().describe('The object (id or exact name).'),
      center: point.optional().describe('World position with the full effect. Give this or vertices.'),
      vertices: z.array(z.number().int().min(0)).min(1).max(5000).optional().describe('Vertices of the base mesh with the full effect (see mesh.get_elements).'),
      radius: z.number().positive().finite().describe('Distance in meters at which the effect ends.'),
      translate: point.optional(),
      rotate: point.optional().describe('Euler XYZ in degrees.'),
      scale: point.optional(),
      pivot: point.optional().describe('World point for rotate and scale. Default: the centre, or the middle of the vertices.'),
      falloff: falloffParam,
      connected: connectedParam,
      mirror: mirrorParam,
      shape: shapeParam,
      dryRun: z.boolean().default(false),
    }),
    run(ctx, p) {
      const obj = ownMeshObject(docState(ctx), p.id);
      if ((p.center === undefined) === (p.vertices === undefined)) throw new Error('Give either center (a world point) or vertices');
      if (!p.translate && !p.rotate && !p.scale) throw new Error('Give at least one of translate, rotate or scale');
      const count = obj.mesh.positions.length / 3;
      const missing = p.vertices?.find((v) => v >= count);
      if (missing !== undefined) throw new Error(`Vertex ${missing} does not exist; "${obj.name}" has ${count} vertices`);
      const uneven = p.scale && (p.scale[0] !== p.scale[1] || p.scale[1] !== p.scale[2]);
      if (p.mirror && (p.rotate || uneven) && obj.transform.rotation.some((v) => v % 90 !== 0)) {
        throw new Error(`mirror with rotate or an uneven scale needs an object turned in steps of 90 degrees; "${obj.name}" is not. Do the other side with a second call`);
      }
      let away = 0;
      let seeds: Vec3[] | null = null;
      let pass = 0;
      const result = reshape(ctx, obj, p.shape, p.mirror, p.dryRun, (places, flip) => {
        seeds ??= p.vertices ? p.vertices.map((v) => Array.from(places.at.subarray(places.of[v] * 3, places.of[v] * 3 + 3)) as Vec3) : [p.center as Vec3];
        const pivot = (p.pivot as Vec3 | undefined) ?? ([0, 1, 2].map((k) => seeds!.reduce((s, q) => s + q[k], 0) / seeds!.length) as Vec3);
        const zero = flip([0, 0, 0]);
        const direction = (d: Vec3): Vec3 => flip(d).map((v, k) => v - zero[k]) as Vec3;
        away = Math.max(away, places.snap(flip(seeds[0])).distance);
        let rotate = p.rotate as Vec3 | undefined;
        // The world axis the local one points along; a mirrored turn runs the other way about the two others.
        if (rotate && pass > 0) {
          const e = direction([1, 1, 1]);
          rotate = mirroredTurn(rotate, e.findIndex((v) => v < 0));
        }
        pass++;
        return softMove(places, {
          seeds: seeds.map(flip),
          radius: p.radius,
          falloff: p.falloff,
          connected: p.connected,
          translate: p.translate && direction(p.translate as Vec3),
          rotate,
          scale: p.scale as Vec3 | undefined,
          pivot: flip(pivot),
        });
      });
      if (result.reached === 0) throw nothingReached(obj, away);
      return { id: obj.id, dryRun: p.dryRun, moved: result.moved, largestMove: round(result.largest), ...(p.shape !== undefined && { shape: p.shape }), ...withWarnings(fewVertices(result.moved)) };
    },
  }),
];

/** Euler XYZ angles of the turn as seen in a mirror across a world axis: the angles about the other two axes are reversed. */
const mirroredTurn = ([x, y, z]: Vec3, axis: number): Vec3 => (axis === 0 ? [x, -y, -z] : axis === 1 ? [-x, y, -z] : [-x, -y, z]);
