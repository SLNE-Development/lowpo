// Levels of detail of a model that may consist of several meshes: pure, so that it can run in a worker. DOM-free.
//
// All meshes are simplified together, in one run that leaves a level behind at every goal: the triangles go where they are
// needed most, and what lies against another object stays there.
import { Bvh } from '../../bake/bvh';
import type { Mat } from '../modifiers/boolean';
import { bakeMatrix } from '../placement';
import { determinant } from '../transformMath';
import type { MeshWeights, PolyMesh, Vec3 } from '../types';
import { concatMeshes } from './attributes';
import { pickFaces } from './faceMaterials';
import { decimateSteps, extent, looseParts, triangleCount, untangle, type Goal, type Snapshot } from './decimate';
import { meshTriangles, NearestSurface, spreadPoints } from './nearest';

export interface LodSource {
  mesh: PolyMesh;
  /** From the space of the mesh to the world (meters). */
  matrix: Mat;
  /** What faces without a material of their own show; only compared. */
  material: string | null;
}

export interface LodGoal {
  /** Triangles of all meshes together. */
  triangles?: number;
  /** Share of the triangles that stays (0-1). */
  ratio?: number;
  /** Largest distance to the original in meters. */
  maxError?: number;
  /** Connected parts with a smaller bounding box diagonal (meters) are left out, all others stay; default: whatever is smaller than the detail the level loses, or covered by other parts. */
  minPart?: number;
}

export interface LodLevel {
  /** One per source; null: it is left out as a whole. */
  meshes: (PolyMesh | null)[];
  before: number;
  triangles: number;
  /** Whether the number of triangles was reached. */
  reached: boolean;
  /** Largest and mean distance in meters between the level and what it keeps of the original. */
  deviation: number;
  meanDeviation: number;
  parts: number;
  droppedParts: number;
  /** Diagonal in meters of the largest part that was left out. */
  largestDropped: number;
}

export const scaled = (mesh: PolyMesh, [x, y, z]: Vec3): PolyMesh => {
  if (x === 1 && y === 1 && z === 1) return mesh;
  const f = [x, y, z];
  return { ...mesh, positions: mesh.positions.map((v, i) => v * f[i % 3]) };
};

export const unscaled = (mesh: PolyMesh, scale: Vec3): PolyMesh => scaled(mesh, scale.map((v) => 1 / (v || 1)) as unknown as Vec3);

/** The inverse of a matrix, or null when it flattens everything. */
function inverse(m: Mat): Mat | null {
  const det = determinant(m);
  if (!(Math.abs(det) > 1e-18)) return null;
  const c = [m[5] * m[10] - m[6] * m[9], m[2] * m[9] - m[1] * m[10], m[1] * m[6] - m[2] * m[5], m[6] * m[8] - m[4] * m[10], m[0] * m[10] - m[2] * m[8], m[2] * m[4] - m[0] * m[6], m[4] * m[9] - m[5] * m[8], m[1] * m[8] - m[0] * m[9], m[0] * m[5] - m[1] * m[4]].map((v) => v / det);
  const row = (i: number) => [c[i], c[i + 1], c[i + 2], -(c[i] * m[3] + c[i + 1] * m[7] + c[i + 2] * m[11])];
  return [...row(0), ...row(3), ...row(6)];
}

interface Box {
  lo: number[];
  hi: number[];
}

function boxOf(positions: ArrayLike<number>, vertices: Iterable<number>): Box {
  const lo = [Infinity, Infinity, Infinity];
  const hi = [-Infinity, -Infinity, -Infinity];
  for (const v of vertices) {
    for (let a = 0; a < 3; a++) {
      const x = positions[v * 3 + a];
      if (x < lo[a]) lo[a] = x;
      if (x > hi[a]) hi[a] = x;
    }
  }
  return { lo, hi };
}

/** What the materials of the joint mesh number: the object and the material a face had there. */
interface Tag {
  source: number;
  own: string | null;
  /** The material that is seen: its own or that of the object. */
  shown: string | null;
}

interface Part {
  faces: number[];
  vertices: number[];
  size: number;
}

/** The parts of every object by itself; `mesh` has the faces of all of them in a row. */
function partsOf(mesh: PolyMesh, objects: readonly PolyMesh[]): Part[] {
  let first = 0;
  const lists = objects.flatMap((object) => {
    const start = first;
    first += object.faces.length;
    return looseParts(object).map((faces) => faces.map((f) => f + start));
  });
  return lists.map((faces) => {
    const vertices = [...new Set(faces.flatMap((f) => mesh.faces[f]))];
    const { lo, hi } = boxOf(mesh.positions, vertices);
    return { faces, vertices, size: Math.hypot(hi[0] - lo[0], hi[1] - lo[1], hi[2] - lo[2]) };
  });
}

/** Open edges that lie on each other, of one mesh or of two: their vertices get one representative. Undefined without any. */
function weldEdges(mesh: PolyMesh, tolerance: number): Int32Array | undefined {
  const count = mesh.positions.length / 3;
  const p = mesh.positions;
  const open = new Map<number, [number, number]>();
  for (const face of mesh.faces) {
    face.forEach((a, i) => {
      const b = face[(i + 1) % face.length];
      const key = Math.min(a, b) * count + Math.max(a, b);
      if (!open.delete(key)) open.set(key, [a, b]);
    });
  }
  if (open.size === 0) return undefined;
  // Vertices in the same place, found over a grid.
  const place = new Int32Array(count).fill(-1);
  const cells = new Map<string, number[]>();
  const cell = (v: number, a: number) => Math.floor(p[v * 3 + a] / (tolerance * 2));
  for (const [a, b] of open.values()) {
    for (const v of [a, b]) {
      if (place[v] !== -1) continue;
      const [x, y, z] = [cell(v, 0), cell(v, 1), cell(v, 2)];
      search: for (let i = -1; i <= 1; i++) {
        for (let j = -1; j <= 1; j++) {
          for (let k = -1; k <= 1; k++) {
            for (const w of cells.get(`${x + i},${y + j},${z + k}`) ?? []) {
              if (Math.hypot(p[v * 3] - p[w * 3], p[v * 3 + 1] - p[w * 3 + 1], p[v * 3 + 2] - p[w * 3 + 2]) > tolerance) continue;
              place[v] = w;
              break search;
            }
          }
        }
      }
      if (place[v] !== -1) continue;
      place[v] = v;
      const key = `${x},${y},${z}`;
      const list = cells.get(key);
      if (list) list.push(v);
      else cells.set(key, [v]);
    }
  }
  const at = new Map<string, [number, number][]>();
  for (const edge of open.values()) {
    const key = `${place[edge[0]]},${place[edge[1]]}`;
    const list = at.get(key);
    if (list) list.push(edge);
    else at.set(key, [edge]);
  }
  const weld = Int32Array.from({ length: count }, (_, v) => v);
  const root = (v: number): number => (weld[v] === v ? v : (weld[v] = root(weld[v])));
  let found = false;
  for (const [key, list] of at) {
    const [a, b] = key.split(',');
    const back = at.get(`${b},${a}`);
    // Exactly two sides, or it stays open.
    if (a >= b || a === b || list.length !== 1 || back?.length !== 1) continue;
    found = true;
    for (const [v, w] of [[list[0][0], back[0][1]], [list[0][1], back[0][0]]]) {
      const [r, s] = [root(v), root(w)];
      weld[Math.max(r, s)] = Math.min(r, s);
    }
  }
  if (!found) return undefined;
  for (let v = 0; v < count; v++) weld[v] = root(v);
  return weld;
}

/** Points of a part that decide whether other parts cover it. */
const COVER_POINTS = 64;
/** Within this share of the model's size objects count as lying against each other. */
const CONTACT = 0.01;
/** Points a deviation is measured at, per direction and level. */
const MEASURED = 60_000;

/** One level of detail per goal. `diagonal`: size of the whole model in meters. */
export function buildLods(sources: readonly LodSource[], goals: readonly LodGoal[], diagonal: number): LodLevel[] {
  const before = sources.reduce((n, { mesh }) => n + triangleCount(mesh), 0);
  const inverses = sources.map(({ matrix }) => inverse(matrix));
  // The faces of all objects in one mesh in the world; their materials say which object they are of.
  const materials: Tag[] = [];
  const world = sources.map(({ mesh, matrix, material }, source): PolyMesh => {
    const tags = new Map<string | null, string>();
    const tag = (own: string | null) => {
      let known = tags.get(own);
      if (known === undefined) {
        tags.set(own, (known = String(materials.length)));
        materials.push({ source, own, shown: own ?? material });
      }
      return known;
    };
    // A mesh squeezed flat by its object cannot be taken back: it stays as it is.
    if (!inverses[source]) return { positions: [], faces: [] };
    return { ...bakeMatrix(mesh, matrix), normals: undefined, faceMaterials: mesh.faces.map((_, f) => tag(mesh.faceMaterials?.[f] ?? null)) };
  });
  const fixed = sources.reduce((n, { mesh }, i) => n + (inverses[i] ? 0 : triangleCount(mesh)), 0);
  const joint = untangle(concatMeshes(world));
  const material = joint.faces.map((_, f) => materials[Number(joint.faceMaterials![f])]);
  const parts = partsOf(joint, world);
  const size = Math.max(diagonal, extent(joint), 1e-9);

  const { triangles, faceOf } = meshTriangles(joint);
  const ofSource: number[][] = sources.map(() => []);
  for (let t = 0; t < faceOf.length; t++) ofSource[material[faceOf[t]].source].push(triangles[t * 3], triangles[t * 3 + 1], triangles[t * 3 + 2]);
  const surfaces = ofSource.map((list) => new NearestSurface(joint.positions, list));
  const gap = gapsBetween(joint, ofSource, surfaces, size * CONTACT);
  const weld = weldEdges(joint, size * 1e-6);

  const wanted = goals.map((goal) => (goal.triangles === undefined && goal.ratio === undefined ? 0 : Math.max(0, Math.round(Math.min(goal.triangles ?? Infinity, before * (goal.ratio ?? Infinity))) - fixed)));
  const results = new Array<{ snapshot: Snapshot; left: Set<number>; measured: Measured }>(goals.length);
  // Levels that leave parts out by the same rule come out of one run.
  const rules = new Map<number | undefined, number[]>();
  goals.forEach((goal, i) => rules.set(goal.minPart, [...(rules.get(goal.minPart) ?? []), i]));
  for (const [minPart, members] of rules) {
    const steps: (Goal & { goal: number })[] = members.flatMap((goal) => {
      const error = goals[goal].maxError;
      const triangles = wanted[goal];
      // Only the way from the original to the level is watched during the run; where the way back is longer, a smaller allowance is taken.
      return error === undefined ? [{ goal, triangles, error: Infinity }] : [1, 0.7, 0.45, 0.2].map((f) => ({ goal, triangles, error: error * f }));
    });
    const leave = minPart === undefined ? leaver(joint, parts, material.map((m) => m.shown), triangles, faceOf) : bySize(parts, minPart);
    const snapshots = decimateSteps(joint, steps, true, { size, gap, weld, leave });
    for (const goal of members) {
      const limit = goals[goal].maxError ?? Infinity;
      for (const [i, step] of steps.entries()) {
        if (step.goal !== goal) continue;
        const left = new Set(snapshots[i].gone);
        const measured = measure(joint, parts, left, snapshots[i], material, materials, surfaces);
        results[goal] = { snapshot: snapshots[i], left, measured };
        if (measured.max <= limit) break;
        results[goal] = { snapshot: { mesh: null, triangles: triangleCount(joint), intact: new Uint8Array(joint.faces.length).fill(1), gone: [] }, left: new Set(), measured: { max: 0, mean: 0 } };
      }
    }
  }

  return results.map(({ snapshot, left, measured }, i): LodLevel => {
    const count = snapshot.triangles + fixed;
    return {
      meshes: apart(snapshot, material, materials, sources, inverses),
      before,
      triangles: count,
      reached: (goals[i].triangles === undefined && goals[i].ratio === undefined) || snapshot.triangles <= Math.max(wanted[i], 1),
      deviation: measured.max,
      meanDeviation: measured.mean,
      parts: parts.length,
      droppedParts: left.size,
      largestDropped: Math.max(0, ...[...left].map((n) => parts[n].size)),
    };
  });
}

/** Per vertex how far the nearest other object is, up to `reach`; undefined when none come close. */
function gapsBetween(joint: PolyMesh, ofSource: readonly number[][], surfaces: readonly NearestSurface[], reach: number): Float32Array | undefined {
  if (surfaces.length < 2) return undefined;
  const p = joint.positions;
  const vertices = ofSource.map((list) => [...new Set(list)]);
  const boxes = vertices.map((list) => boxOf(p, list));
  const gap = new Float32Array(p.length / 3).fill(Infinity);
  let any = false;
  vertices.forEach((list, i) => {
    const near = boxes.flatMap((box, j) => (j !== i && [0, 1, 2].every((a) => box.lo[a] - reach <= boxes[i].hi[a] && box.hi[a] + reach >= boxes[i].lo[a]) ? [j] : []));
    if (near.length === 0) return;
    for (const v of list) {
      const [x, y, z] = [p[v * 3], p[v * 3 + 1], p[v * 3 + 2]];
      let best = reach;
      for (const j of near) {
        const { lo, hi } = boxes[j];
        if (x < lo[0] - best || x > hi[0] + best || y < lo[1] - best || y > hi[1] + best || z < lo[2] - best || z > hi[2] + best) continue;
        if (surfaces[j].find(x, y, z, best)) best = surfaces[j].distance;
      }
      if (best === reach) continue;
      gap[v] = best;
      any = true;
    }
  });
  return any ? gap : undefined;
}

type Leave = (allowance: number) => { faces: number[]; gone: number[] };

/** Leaves out all parts below a size, at once. The largest part always stays, so no level is empty. */
function bySize(parts: readonly Part[], minPart: number): Leave {
  const size = Math.min(minPart, Math.max(0, ...parts.map((p) => p.size)));
  let done = false;
  return () => {
    const gone = done ? [] : parts.flatMap((part, n) => (part.size < size ? [n] : []));
    done = true;
    return { gone, faces: gone.flatMap((n) => parts[n].faces) };
  };
}

const cornerOf = (p: ArrayLike<number>, triangles: readonly number[], t: number, c: number): Vec3 => {
  const v = triangles[t * 3 + c] * 3;
  return [p[v], p[v + 1], p[v + 2]];
};

/** The normal of a triangle, twice as long as its area. */
function normalOf(p: ArrayLike<number>, triangles: readonly number[], t: number): Vec3 {
  const [a, b, c] = [cornerOf(p, triangles, t, 0), cornerOf(p, triangles, t, 1), cornerOf(p, triangles, t, 2)];
  const [ux, uy, uz, vx, vy, vz] = [b[0] - a[0], b[1] - a[1], b[2] - a[2], c[0] - a[0], c[1] - a[1], c[2] - a[2]];
  return [uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx];
}

const dot = (a: Vec3, b: Vec3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];

/** Points between the corners of the largest of these triangles, their middles and those of their edges, with the unit normal. */
function insidePoints(p: ArrayLike<number>, triangles: readonly number[], list: readonly number[]): { normal: Vec3; points: Vec3[] }[] {
  const largest = list
    .map((t) => {
      const normal = normalOf(p, triangles, t);
      return { t, normal, area: Math.hypot(...normal) };
    })
    .filter(({ area }) => area > 0)
    .sort((x, y) => y.area - x.area || x.t - y.t)
    .slice(0, COVER_POINTS / 4);
  return largest.map(({ t, normal, area }) => {
    const [a, b, c] = [cornerOf(p, triangles, t, 0), cornerOf(p, triangles, t, 1), cornerOf(p, triangles, t, 2)];
    const mean = (...points: Vec3[]): Vec3 => [0, 1, 2].map((i) => points.reduce((sum, q) => sum + q[i], 0) / points.length) as Vec3;
    return { normal: [normal[0] / area, normal[1] / area, normal[2] / area], points: [mean(a, b, c), mean(a, b), mean(b, c), mean(c, a)] };
  });
}

/**
 * Leaves out what is smaller than the detail that is lost anyway, and parts whose place other parts of the same material
 * take (strands of straw, planks behind planks): they vanish as a whole instead of turning into splinters. What a part that
 * stays has taken over counts when it is its turn.
 */
function leaver(joint: PolyMesh, parts: readonly Part[], shown: readonly (string | null)[], triangles: readonly number[], faceOf: readonly number[]): Leave {
  const p = joint.positions;
  const partOf = new Int32Array(joint.faces.length);
  parts.forEach((part, n) => part.faces.forEach((f) => (partOf[f] = n)));
  const order = parts.map((_, n) => n).sort((a, b) => parts[a].size - parts[b].size || b - a);
  const largest = order.at(-1);
  const present = new Uint8Array(parts.length).fill(1);
  const owed = new Float64Array(parts.length);
  const surface = parts.length > 1 ? new NearestSurface(p, triangles) : null;
  let byPart: number[][] | null = null;
  const trianglesOf = (n: number) => {
    if (!byPart) {
      byPart = parts.map(() => []);
      for (let t = 0; t < faceOf.length; t++) byPart[partOf[faceOf[t]]].push(t);
    }
    return byPart[n];
  };
  let rays: Bvh | null = null;
  /** Whether what lies in front of the point is the inside of a surface, so that nobody sees the point. */
  const enclosed = ([x, y, z]: Vec3, normal: Vec3, offset: number) => {
    rays ??= new Bvh(Float32Array.from(triangles.flatMap((v) => [p[v * 3], p[v * 3 + 1], p[v * 3 + 2]])));
    return rays.closest(x, y, z, ...normal, offset, Infinity) && dot(normalOf(p, triangles, rays.hitTriangle), normal) > 0;
  };
  return (allowance) => {
    const gone: number[] = [];
    for (const n of order) {
      if (!present[n] || n === largest || !surface) continue;
      const { vertices, faces, size } = parts[n];
      if (size + owed[n] <= allowance * 2) {
        present[n] = 0;
        gone.push(n);
        continue;
      }
      const limit = allowance - owed[n];
      if (limit <= 0) continue;
      const own = shown[faces[0]];
      const supports = new Set<number>();
      let far = 0;
      const step = Math.max(1, vertices.length / COVER_POINTS);
      const covers = (x: number, y: number, z: number, normal?: Vec3) => {
        const stands = (t: number) => partOf[faceOf[t]] !== n && present[partOf[faceOf[t]]] === 1 && shown[faceOf[t]] === own && (!normal || dot(normalOf(p, triangles, t), normal) > 0);
        if (!surface.find(x, y, z, limit, stands)) return false;
        far = Math.max(far, surface.distance);
        supports.add(partOf[faceOf[surface.triangle]]);
        return true;
      };
      let covered = faces.every((f) => shown[f] === own);
      for (let i = 0; covered && i < vertices.length; i += step) {
        const v = vertices[Math.floor(i)];
        covered = covers(p[v * 3], p[v * 3 + 1], p[v * 3 + 2]);
      }
      // The rim alone says nothing: the bottom of a hull touches its sides all around and still closes a hole. Nor does a
      // surface that looks the other way: the inside of a pane or a roof does not replace its outside.
      if (covered) {
        covered = insidePoints(p, triangles, trianglesOf(n)).every(({ normal, points }) =>
          points.every((point) => covers(...point, normal) || (covers(...point) && enclosed(point, normal, size * 1e-4))),
        );
      }
      if (!covered) continue;
      present[n] = 0;
      gone.push(n);
      for (const s of supports) owed[s] = Math.max(owed[s], owed[n] + far);
    }
    return { gone, faces: gone.flatMap((n) => parts[n].faces) };
  };
}

interface Measured {
  max: number;
  mean: number;
}

/** Both ways, object by object: the original without the parts that were left out, and the level. */
function measure(joint: PolyMesh, parts: readonly Part[], left: ReadonlySet<number>, { mesh }: Snapshot, material: readonly Tag[], materials: readonly Tag[], surfaces: readonly NearestSurface[]): Measured {
  if (!mesh) return { max: 0, mean: 0 };
  const missing = new Uint8Array(joint.faces.length);
  for (const n of left) for (const f of parts[n].faces) missing[f] = 1;
  const old = trianglesBySource(joint, (f) => (missing[f] ? -1 : material[f].source), surfaces.length);
  const now = trianglesBySource(mesh, (f) => materials[Number(mesh.faceMaterials![f])].source, surfaces.length);
  const all = Math.max(1, old.reduce((n, list) => n + list.length, 0));
  let max = 0;
  let mean = 0;
  old.forEach((list, i) => {
    if (list.length === 0 || now[i].length === 0) return;
    const budget = Math.max(200, (MEASURED * list.length) / all);
    const way = (positions: readonly number[], from: readonly number[], to: NearestSurface) => {
      let sum = 0;
      let n = 0;
      spreadPoints(positions, from, budget, (x, y, z) => {
        if (!to.find(x, y, z)) return;
        max = Math.max(max, to.distance);
        sum += to.distance;
        n++;
      });
      return n > 0 ? sum / n : 0;
    };
    const there = way(joint.positions, list, new NearestSurface(mesh.positions, now[i]));
    mean += (Math.max(there, way(mesh.positions, now[i], surfaces[i])) * list.length) / all;
  });
  return { max, mean };
}

function trianglesBySource(mesh: PolyMesh, sourceOf: (face: number) => number, count: number): number[][] {
  const out: number[][] = Array.from({ length: count }, () => []);
  const { triangles, faceOf } = meshTriangles(mesh);
  for (let t = 0; t < faceOf.length; t++) {
    const source = sourceOf(faceOf[t]);
    if (source !== -1) out[source].push(triangles[t * 3], triangles[t * 3 + 1], triangles[t * 3 + 2]);
  }
  return out;
}

/** The level taken apart into the objects again, each in its own space and with the kinds of data it had. */
function apart({ mesh, intact }: Snapshot, material: readonly Tag[], materials: readonly Tag[], sources: readonly LodSource[], inverses: readonly (Mat | null)[]): (PolyMesh | null)[] {
  const whole = new Uint8Array(sources.length).fill(1);
  material.forEach((m, f) => (whole[m.source] &= intact[f]));
  if (!mesh) return sources.map((s) => s.mesh);
  const faces: number[][] = sources.map(() => []);
  mesh.faceMaterials!.forEach((tag, f) => faces[materials[Number(tag)].source].push(f));
  return sources.map((source, i) => {
    if (whole[i] || !inverses[i]) return source.mesh;
    if (faces[i].length === 0) return null;
    const { uvs, colors, weights, shapes, selections, faceMaterials, ...bare } = bakeMatrix(pickFaces(mesh, faces[i]), inverses[i]!);
    const old = source.mesh;
    const keys = shapes?.filter((s) => old.shapes?.some((o) => o.name === s.name));
    const chosen = Object.entries(selections ?? {}).filter(([name]) => old.selections && Object.hasOwn(old.selections, name));
    return {
      ...bare,
      ...(uvs && old.uvs ? { uvs } : {}),
      ...(colors && old.colors ? { colors } : {}),
      ...(weights && old.weights ? { weights: ownBones(weights, old.weights) } : {}),
      ...(keys?.length ? { shapes: keys.map((s) => ({ ...s, value: old.shapes!.find((o) => o.name === s.name)!.value })) } : {}),
      ...(chosen.length > 0 ? { selections: Object.fromEntries(chosen) } : {}),
      ...(old.faceMaterials ? { faceMaterials: faceMaterials!.map((tag) => materials[Number(tag)].own) } : {}),
    };
  });
}

/** Weights of the joint mesh with the bone list of the object. */
function ownBones(weights: MeshWeights, old: MeshWeights): MeshWeights {
  const at = weights.bones.map((id) => old.bones.indexOf(id));
  return {
    bones: old.bones,
    vertices: weights.vertices.map((list) => {
      const out: number[] = [];
      let sum = 0;
      for (let i = 0; i < list.length; i += 2) {
        if (at[list[i]] === -1) continue;
        out.push(at[list[i]], list[i + 1]);
        sum += list[i + 1];
      }
      return sum > 0 && sum !== 1 ? out.map((v, i) => (i % 2 === 1 ? v / sum : v)) : out;
    }),
  };
}
