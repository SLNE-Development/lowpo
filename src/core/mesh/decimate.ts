// Fewer triangles for the same shape: edge collapses in the order of their quadric error (Garland/Heckbert). DOM-free.
//
// Edges that must stay visible are "lines": the outline of an open mesh, material and colour borders, UV seams, marked seams and
// sharp edges. A vertex on a line only slides along it, a corner of lines stays, and nothing collapses across. Where that
// keeps a target out of reach, corners may move along their lines too (never across a face, so no border opens).
import type { Edge, PolyMesh } from '../types';
import { carry, copiedSources, type MeshSources, type VertexSource } from './attributes';
import { colorsDiffer, patchedColors } from './colorPatches';
import { pickFaces } from './faceMaterials';
import { deviation, meshTriangles, NearestSurface, triangleDistance2 } from './nearest';

const BOUNDARY = 1;
const MATERIAL = 2;
const UV_SEAM = 4;
const SEAM = 8;
const SHARP = 16;
const LOCKED = 32;
const COLOR = 64;

/** How strongly a line keeps its course, relative to the surface. */
const LINE_WEIGHT = 8;
/** Most old vertices a new one is mixed from. */
const MAX_BLEND = 8;

export interface DecimateOptions {
  /** Stop at this many triangles. */
  triangles?: number;
  /** Share of the triangles that stay (0-1); the smaller of the two counts. */
  ratio?: number;
  /** Largest distance between the old and the new surface, in units of the mesh. Checked on the finished mesh. */
  maxError?: number;
  /**
   * When the count cannot be reached otherwise, small holes and tunnels may close and thin places fold together (a woven hat
   * seen from afar). The result can then have edges with more than two faces.
   */
  force?: boolean;
}

export interface Decimated {
  mesh: PolyMesh;
  before: number;
  triangles: number;
  /** Whether the target count was reached (always true without one). */
  reached: boolean;
}

export const triangleCount = (mesh: PolyMesh): number => mesh.faces.reduce((n, face) => n + face.length - 2, 0);

/** The number of triangles the options ask for. */
export function targetTriangles(count: number, { triangles, ratio }: DecimateOptions): number {
  return Math.max(0, Math.round(Math.min(triangles ?? Infinity, ratio === undefined ? Infinity : count * ratio, count)));
}

/** The simplified mesh; the very same mesh when there is nothing to take away. Data at vertices, corners, edges and faces is kept. */
export function decimate(mesh: PolyMesh, options: DecimateOptions): Decimated {
  const before = triangleCount(mesh);
  const target = options.triangles === undefined && options.ratio === undefined ? 0 : targetTriangles(before, options);
  if (before <= target || before === 0) return { mesh, before, triangles: before, reached: true };
  const separate = untangle(mesh);
  const attempt = (goal: number): Decimated => {
    const result = collapse(separate, [{ triangles: goal, error: Infinity }], options.force === true)[0].mesh ?? mesh;
    const triangles = triangleCount(result);
    return { mesh: result, before, triangles, reached: target === 0 || triangles <= target };
  };
  let result = attempt(target);
  if (options.maxError === undefined) return result;
  // The quadric error is a mean over the surface, so finished meshes are measured, and the count is narrowed down on them.
  const allowed = Math.max(options.maxError, 1e-7 * extent(mesh));
  let best: Decimated = { mesh, before, triangles: before, reached: target === 0 };
  let fails = 0;
  for (let round = 0; round < 10; round++) {
    const found = result.mesh === mesh ? 0 : result.triangles === 0 ? Infinity : deviation(mesh, result.mesh).max;
    if (found <= allowed) {
      best = result;
      if (fails === 0 || found > allowed * 0.85) break;
    } else fails = Math.max(fails, result.triangles);
    if (best.triangles - fails < Math.max(2, best.triangles * 0.03)) break;
    result = attempt(Math.floor(Math.sqrt(best.triangles * Math.max(2, fails))));
  }
  return best;
}

/** Length of the diagonal of the bounding box. */
export function extent(mesh: PolyMesh): number {
  const p = mesh.positions;
  const lo = [Infinity, Infinity, Infinity];
  const hi = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < p.length; i++) {
    if (p[i] < lo[i % 3]) lo[i % 3] = p[i];
    if (p[i] > hi[i % 3]) hi[i % 3] = p[i];
  }
  return p.length === 0 ? 0 : Math.hypot(hi[0] - lo[0], hi[1] - lo[1], hi[2] - lo[2]);
}

/** Union-find over 0 .. n - 1. */
function groups(n: number) {
  const parent = Int32Array.from({ length: n }, (_, i) => i);
  const root = (i: number) => {
    while (parent[i] !== i) i = parent[i] = parent[parent[i]];
    return i;
  };
  return { root, join: (a: number, b: number) => void (parent[root(b)] = root(a)) };
}

/** The faces at every edge; vertices are numbered by `of`. */
function facesAtEdges(mesh: PolyMesh, of: (v: number) => number): Map<number, number[]> {
  const count = mesh.positions.length / 3;
  const at = new Map<number, number[]>();
  mesh.faces.forEach((face, f) => {
    face.forEach((v, i) => {
      const [a, b] = [of(v), of(face[(i + 1) % face.length])];
      if (a === b) return;
      const key = Math.min(a, b) * count + Math.max(a, b);
      const list = at.get(key);
      if (list) list.push(f);
      else at.set(key, [f]);
    });
  });
  return at;
}

/**
 * The faces of every connected part, in the order of their first face. Faces are connected by an edge that only two of them
 * have, also when its vertices are double: bodies that merely touch each other stay parts of their own.
 */
export function looseParts(mesh: PolyMesh): number[][] {
  const places = new Map<string, number>();
  const first = Array.from({ length: mesh.positions.length / 3 }, (_, v) => {
    const place = `${mesh.positions[v * 3]},${mesh.positions[v * 3 + 1]},${mesh.positions[v * 3 + 2]}`;
    const known = places.get(place);
    if (known === undefined) places.set(place, v);
    return known ?? v;
  });
  const { root, join } = groups(mesh.faces.length);
  for (const list of facesAtEdges(mesh, (v) => first[v]).values()) if (list.length === 2) join(list[0], list[1]);
  const parts = new Map<number, number[]>();
  mesh.faces.forEach((_, f) => {
    const r = root(f);
    const list = parts.get(r);
    if (list) list.push(f);
    else parts.set(r, [f]);
  });
  return [...parts.values()];
}

/**
 * Bodies that share an edge get vertices of their own there, so that each can be simplified like a closed body. Where three
 * faces meet in an edge (a fin on a surface) nothing changes. The same mesh when there is nothing to take apart.
 */
export function untangle(mesh: PolyMesh): PolyMesh {
  const count = mesh.positions.length / 3;
  const edges = facesAtEdges(mesh, (v) => v);
  const tangled = new Map<number, number[][]>();
  for (const [key, list] of edges) {
    if (list.length < 3) continue;
    for (const v of [Math.floor(key / count), key % count]) {
      const lists = tangled.get(v);
      if (lists) lists.push(list);
      else tangled.set(v, [list]);
    }
  }
  if (tangled.size === 0) return mesh;
  const around = new Map<number, number[]>([...tangled.keys()].map((v) => [v, []]));
  mesh.faces.forEach((face, f) => face.forEach((v) => around.get(v)?.push(f)));
  const faces = mesh.faces.map((face) => [...face]);
  const origins = Array.from({ length: count }, (_, v) => v);
  for (const [v, list] of around) {
    const at = new Map(list.map((f, i) => [f, i]));
    const { root, join } = groups(list.length);
    for (const f of list) {
      const face = mesh.faces[f];
      const i = face.indexOf(v);
      for (const w of [face[(i + 1) % face.length], face[(i + face.length - 1) % face.length]]) {
        const both = edges.get(Math.min(v, w) * count + Math.max(v, w));
        if (both?.length === 2) join(at.get(both[0])!, at.get(both[1])!);
      }
    }
    // A sheet that has the shared edge only once would come open there.
    for (const shared of tangled.get(v)!) {
      const uses = new Map<number, number>();
      for (const f of shared) uses.set(root(at.get(f)!), (uses.get(root(at.get(f)!)) ?? 0) + 1);
      const odd = [...uses].filter(([, n]) => n !== 2).map(([r]) => r);
      for (const r of odd) join(odd[0], r);
    }
    const copies = new Map<number, number>([[root(0), v]]);
    list.forEach((f, i) => {
      const r = root(i);
      let copy = copies.get(r);
      if (copy === undefined) {
        copy = origins.length;
        copies.set(r, copy);
        origins.push(v);
      }
      if (copy !== v) faces[f][mesh.faces[f].indexOf(v)] = copy;
    });
  }
  if (origins.length === count) return mesh;
  const result: PolyMesh = { positions: origins.flatMap((v) => mesh.positions.slice(v * 3, v * 3 + 3)), faces, ...(mesh.uvs ? { uvs: mesh.uvs } : {}) };
  return carry(mesh, result, () => copiedSources(origins, mesh.faces.map((_, f) => f)));
}

/** Leaves out connected parts whose bounding box diagonal is below `size`. */
export function dropSmallParts(mesh: PolyMesh, size: number): { mesh: PolyMesh; parts: number; dropped: number } {
  const parts = looseParts(mesh);
  const p = mesh.positions;
  const kept = parts.filter((faces) => {
    const lo = [Infinity, Infinity, Infinity];
    const hi = [-Infinity, -Infinity, -Infinity];
    for (const f of faces) {
      for (const v of mesh.faces[f]) {
        for (let a = 0; a < 3; a++) {
          lo[a] = Math.min(lo[a], p[v * 3 + a]);
          hi[a] = Math.max(hi[a], p[v * 3 + a]);
        }
      }
    }
    return Math.hypot(hi[0] - lo[0], hi[1] - lo[1], hi[2] - lo[2]) >= size;
  });
  const dropped = parts.length - kept.length;
  if (dropped === 0) return { mesh, parts: parts.length, dropped };
  return { mesh: pickFaces(mesh, kept.flat().sort((a, b) => a - b)), parts: parts.length, dropped };
}

/** A binary heap of (cost, a, b, stamp of a, stamp of b); ties go to the lower vertex numbers. */
class EdgeHeap {
  private cost = new Float64Array(1 << 16);
  private data = new Int32Array(1 << 18);
  size = 0;

  private less(i: number, j: number): boolean {
    const { cost, data } = this;
    if (cost[i] !== cost[j]) return cost[i] < cost[j];
    if (data[i * 4] !== data[j * 4]) return data[i * 4] < data[j * 4];
    return data[i * 4 + 1] < data[j * 4 + 1];
  }

  private swap(i: number, j: number): void {
    const c = this.cost[i];
    this.cost[i] = this.cost[j];
    this.cost[j] = c;
    for (let k = 0; k < 4; k++) {
      const d = this.data[i * 4 + k];
      this.data[i * 4 + k] = this.data[j * 4 + k];
      this.data[j * 4 + k] = d;
    }
  }

  push(cost: number, a: number, b: number, sa: number, sb: number): void {
    if (this.size === this.cost.length) {
      const cost2 = new Float64Array(this.size * 2);
      cost2.set(this.cost);
      this.cost = cost2;
      const data2 = new Int32Array(this.size * 8);
      data2.set(this.data);
      this.data = data2;
    }
    let i = this.size++;
    this.cost[i] = cost;
    this.data[i * 4] = a;
    this.data[i * 4 + 1] = b;
    this.data[i * 4 + 2] = sa;
    this.data[i * 4 + 3] = sb;
    while (i > 0) {
      const up = (i - 1) >> 1;
      if (!this.less(i, up)) break;
      this.swap(i, up);
      i = up;
    }
  }

  /** Takes the cheapest entry into `out` (cost, a, b, stamps). */
  pop(out: [number, number, number, number, number]): void {
    out[0] = this.cost[0];
    for (let k = 0; k < 4; k++) out[k + 1] = this.data[k];
    this.size--;
    if (this.size === 0) return;
    this.swap(0, this.size);
    let i = 0;
    for (;;) {
      const l = i * 2 + 1;
      if (l >= this.size) break;
      const next = l + 1 < this.size && this.less(l + 1, l) ? l + 1 : l;
      if (!this.less(next, i)) break;
      this.swap(i, next);
      i = next;
    }
  }
}

/** When a result is taken: at this many triangles or, with a guard, before the surface moves further than `error`. */
export interface Goal {
  triangles: number;
  error: number;
}

export interface Snapshot {
  /** Null when nothing was collapsed or left out. */
  mesh: PolyMesh | null;
  triangles: number;
  /** Per face of the original: 1 = it is in the result as it was. */
  intact: Uint8Array;
  /** What `Guard.leave` had taken away. */
  gone: number[];
}

/**
 * Keeps the shape whatever the goal: points of the original surface may never be further from the new one than an allowance
 * that starts small and only grows when nothing is left to do within it. So all parts of a mesh lose detail evenly.
 */
export interface Guard {
  /** Length the allowances are derived from (diagonal of the model). */
  size: number;
  /** Per vertex the distance to a neighbouring object: surfaces that lie on each other are held tighter. */
  gap?: Float32Array;
  /** Vertices that are one while edges are collapsed (each names its representative), so that no crack opens between them. */
  weld?: Int32Array;
  /** Faces to leave out as a whole at an allowance, called with growing ones. */
  leave?: (allowance: number) => { faces: number[]; gone: number[] };
}

/** The first allowance, its growth, and the last one: rather too many triangles than a shape that cannot be recognised. */
const FIRST_ALLOWANCE = 1e-4;
const GROWTH = 2.3;
export const LAST_ALLOWANCE = 0.015;
/** Most points of the surface that are watched. */
const WATCHED = 130_000;
/** Distance between points inside large triangles, as a share of the size. */
const SPACING = 0.015;

/** Several levels out of one run: the goals in any order, the results in the same one. */
export function decimateSteps(mesh: PolyMesh, goals: readonly Goal[], force: boolean, guard: Guard): Snapshot[] {
  return collapse(mesh, goals, force, guard);
}

/** Collapses edges until every goal is reached or no collapse is allowed any more. */
function collapse(mesh: PolyMesh, goals: readonly Goal[], force: boolean, guard?: Guard): Snapshot[] {
  const count = mesh.positions.length / 3;
  const { triangles: corners, faceOf } = meshTriangles(mesh);
  const weld = guard?.weld;
  const triangles = Int32Array.from(corners, weld ? (v) => weld[v] : undefined);
  const total = triangles.length / 3;
  /** Which corner of its face corner k of triangle t is. */
  const slot = (t: number, k: number) => mesh.faces[faceOf[t]].indexOf(corners[t * 3 + k]);
  const alive = new Uint8Array(total).fill(1);
  /** Triangles that are no longer what the mesh had. */
  const touched = new Uint8Array(total);

  // Centred, so that the quadrics keep their precision far from the origin.
  const center = [0, 0, 0];
  for (let i = 0; i < count * 3; i++) center[i % 3] += mesh.positions[i] / count;
  const P = new Float64Array(count * 3);
  for (let i = 0; i < P.length; i++) P[i] = mesh.positions[i] - center[i % 3];

  const uvs = mesh.uvs ? new Float64Array(total * 6) : null;
  const around: number[][] = Array.from({ length: count }, () => []);
  let left = 0;
  for (let t = 0; t < total; t++) {
    const [a, b, c] = [triangles[t * 3], triangles[t * 3 + 1], triangles[t * 3 + 2]];
    if (a === b || b === c || c === a) {
      alive[t] = 0;
      continue;
    }
    left++;
    around[a].push(t);
    around[b].push(t);
    around[c].push(t);
    if (uvs) {
      const uv = mesh.uvs![faceOf[t]];
      for (let k = 0; k < 3; k++) {
        const at = slot(t, k);
        uvs[t * 6 + k * 2] = uv[at * 2];
        uvs[t * 6 + k * 2 + 1] = uv[at * 2 + 1];
      }
    }
  }

  // ---- Lines ----
  const key = (a: number, b: number) => (a < b ? a * count + b : b * count + a);
  const lines = new Map<number, number>();
  {
    const first = new Map<number, number>(); // edge -> its first corner slot (triangle * 3 + corner)
    const used = new Map<number, number>();
    for (let t = 0; t < total; t++) {
      if (!alive[t]) continue;
      for (let k = 0; k < 3; k++) {
        const a = triangles[t * 3 + k];
        const b = triangles[t * 3 + ((k + 1) % 3)];
        const e = key(a, b);
        const other = first.get(e);
        if (other === undefined) {
          first.set(e, t * 3 + k);
          used.set(e, 1);
          continue;
        }
        const n = used.get(e)! + 1;
        used.set(e, n);
        const o = Math.floor(other / 3);
        let flags = 0;
        // More than two faces, or two that run the same way.
        if (n > 2 || triangles[other] === a) flags |= LOCKED;
        if (mesh.faceMaterials && (mesh.faceMaterials[faceOf[t]] ?? null) !== (mesh.faceMaterials[faceOf[o]] ?? null)) flags |= MATERIAL;
        if (mesh.colors && faceOf[t] !== faceOf[o]) {
          const same = triangles[other] === a;
          const [ka, kb] = [other % 3, ((other % 3) + 1) % 3];
          if (colorsDiffer(mesh.colors, faceOf[t], slot(t, k), faceOf[o], slot(o, same ? ka : kb)) || colorsDiffer(mesh.colors, faceOf[t], slot(t, (k + 1) % 3), faceOf[o], slot(o, same ? kb : ka))) flags |= COLOR;
        }
        if (uvs) {
          const i = t * 6 + k * 2;
          const j = t * 6 + ((k + 1) % 3) * 2;
          const ok = other % 3;
          const oa = o * 6 + ((ok + 1) % 3) * 2;
          const ob = o * 6 + ok * 2;
          if (uvs[i] !== uvs[oa] || uvs[i + 1] !== uvs[oa + 1] || uvs[j] !== uvs[ob] || uvs[j + 1] !== uvs[ob + 1]) flags |= UV_SEAM;
        }
        if (flags) lines.set(e, (lines.get(e) ?? 0) | flags);
      }
    }
    for (const [e, n] of used) if (n === 1) lines.set(e, (lines.get(e) ?? 0) | BOUNDARY);
    for (const [list, flag] of [[mesh.seams, SEAM], [mesh.sharp, SHARP]] as const) {
      for (const [v, w] of list ?? []) {
        const e = weld ? key(weld[v], weld[w]) : key(v, w);
        if (used.has(e)) lines.set(e, (lines.get(e) ?? 0) | flag);
      }
    }
  }
  /** 0 = inside a surface, 1 = on a line, 2 = where lines end, meet or change. */
  const kind = new Uint8Array(count);
  const classify = (v: number) => {
    let n = 0;
    let flags = -1;
    let mixed = false;
    mark++;
    for (const t of around[v]) {
      for (let k = 0; k < 3; k++) {
        const w = triangles[t * 3 + k];
        if (w === v || seen[w] === mark) continue;
        seen[w] = mark;
        const f = lines.get(key(v, w));
        if (f === undefined) continue;
        n++;
        if (f & LOCKED) mixed = true;
        if (flags === -1) flags = f;
        else if (flags !== f) mixed = true;
      }
    }
    kind[v] = n === 0 ? 0 : n === 2 && !mixed ? 1 : 2;
  };
  const seen = new Int32Array(count);
  let mark = 0;
  if (lines.size > 0) {
    const ends = new Set<number>();
    for (const e of lines.keys()) {
      ends.add(Math.floor(e / count));
      ends.add(e % count);
    }
    for (const v of ends) classify(v);
  }

  // ---- Quadrics ----
  const Q = new Float64Array(count * 10);
  const weight = new Float64Array(count);
  const plane = (v: number, x: number, y: number, z: number, d: number, w: number) => {
    const o = v * 10;
    Q[o] += w * x * x;
    Q[o + 1] += w * x * y;
    Q[o + 2] += w * x * z;
    Q[o + 3] += w * x * d;
    Q[o + 4] += w * y * y;
    Q[o + 5] += w * y * z;
    Q[o + 6] += w * y * d;
    Q[o + 7] += w * z * z;
    Q[o + 8] += w * z * d;
    Q[o + 9] += w * d * d;
    weight[v] += w;
  };
  for (let t = 0; t < total; t++) {
    if (!alive[t]) continue;
    const a = triangles[t * 3] * 3;
    const b = triangles[t * 3 + 1] * 3;
    const c = triangles[t * 3 + 2] * 3;
    let nx = (P[b + 1] - P[a + 1]) * (P[c + 2] - P[a + 2]) - (P[b + 2] - P[a + 2]) * (P[c + 1] - P[a + 1]);
    let ny = (P[b + 2] - P[a + 2]) * (P[c] - P[a]) - (P[b] - P[a]) * (P[c + 2] - P[a + 2]);
    let nz = (P[b] - P[a]) * (P[c + 1] - P[a + 1]) - (P[b + 1] - P[a + 1]) * (P[c] - P[a]);
    const length = Math.hypot(nx, ny, nz);
    if (!(length > 0)) continue;
    nx /= length;
    ny /= length;
    nz /= length;
    const d = -(nx * P[a] + ny * P[a + 1] + nz * P[a + 2]);
    for (let k = 0; k < 3; k++) plane(triangles[t * 3 + k], nx, ny, nz, d, length / 6);
    if (lines.size === 0) continue;
    for (let k = 0; k < 3; k++) {
      const v = triangles[t * 3 + k];
      const w = triangles[t * 3 + ((k + 1) % 3)];
      if (!lines.has(key(v, w))) continue;
      const ex = P[w * 3] - P[v * 3];
      const ey = P[w * 3 + 1] - P[v * 3 + 1];
      const ez = P[w * 3 + 2] - P[v * 3 + 2];
      let mx = ey * nz - ez * ny;
      let my = ez * nx - ex * nz;
      let mz = ex * ny - ey * nx;
      const m = Math.hypot(mx, my, mz);
      if (!(m > 0)) continue;
      mx /= m;
      my /= m;
      mz /= m;
      const e = -(mx * P[v * 3] + my * P[v * 3 + 1] + mz * P[v * 3 + 2]);
      plane(v, mx, my, mz, e, m * m * LINE_WEIGHT);
      plane(w, mx, my, mz, e, m * m * LINE_WEIGHT);
    }
  }

  const q = new Float64Array(10);
  const errorAt = (x: number, y: number, z: number) =>
    x * (q[0] * x + 2 * (q[1] * y + q[2] * z + q[3])) + y * (q[4] * y + 2 * (q[5] * z + q[6])) + z * (q[7] * z + 2 * q[8]) + q[9];

  // Result of `evaluate`: where the edge's vertex would go. `share` = how much of it is b, 0 and 1 = exactly a or b.
  let px = 0;
  let py = 0;
  let pz = 0;
  let share = 0;
  let relaxed = false;
  let forced = false;
  /** While forced: which vertices are one body, and the triangles each still has. */
  let bodies: ReturnType<typeof groups> | null = null;
  let bodyLeft: Int32Array | null = null;

  const evaluate = (a: number, b: number): number => {
    const ka = kind[a];
    const kb = kind[b];
    const line = ka > 0 && kb > 0 ? (lines.get(key(a, b)) ?? 0) : 0;
    if (ka > 0 && kb > 0 && (line === 0 || line & LOCKED) && !forced) return Infinity;
    if (ka === 2 && kb === 2 && !relaxed) return Infinity;
    for (let i = 0; i < 10; i++) q[i] = Q[a * 10 + i] + Q[b * 10 + i];
    const ax = P[a * 3];
    const ay = P[a * 3 + 1];
    const az = P[a * 3 + 2];
    const dx = P[b * 3] - ax;
    const dy = P[b * 3 + 1] - ay;
    const dz = P[b * 3 + 2] - az;
    const length2 = dx * dx + dy * dy + dz * dz;
    const ea = errorAt(ax, ay, az);
    const eb = errorAt(ax + dx, ay + dy, az + dz);
    let error: number;
    const choose = (end: number) => {
      share = end;
      px = P[(end ? b : a) * 3];
      py = P[(end ? b : a) * 3 + 1];
      pz = P[(end ? b : a) * 3 + 2];
      return end ? eb : ea;
    };
    if (ka !== kb) error = choose(kb > ka ? 1 : 0);
    else if (ka === 2 || (ka === 1 && line === 0)) error = choose(eb < ea ? 1 : 0);
    else {
      error = choose(eb < ea ? 1 : 0);
      const trace = q[0] + q[4] + q[7];
      // An end that is as good as anything else keeps the vertex as it is.
      if (error > 1e-14 * trace * length2) {
        const better = (x: number, y: number, z: number, t: number) => {
          const e = errorAt(x, y, z);
          if (e >= error * 0.98) return;
          error = e;
          [px, py, pz, share] = [x, y, z, t];
        };
        const dAd = dx * (q[0] * dx + 2 * (q[1] * dy + q[2] * dz)) + dy * (q[4] * dy + 2 * q[5] * dz) + q[7] * dz * dz;
        if (dAd > 1e-10 * trace * length2) {
          const gx = q[0] * ax + q[1] * ay + q[2] * az + q[3];
          const gy = q[1] * ax + q[4] * ay + q[5] * az + q[6];
          const gz = q[2] * ax + q[5] * ay + q[7] * az + q[8];
          const t = -(dx * gx + dy * gy + dz * gz) / dAd;
          if (t > 0 && t < 1) better(ax + dx * t, ay + dy * t, az + dz * t, t);
        }
        if (ka === 0) {
          const c00 = q[4] * q[7] - q[5] * q[5];
          const c01 = q[2] * q[5] - q[1] * q[7];
          const c02 = q[1] * q[5] - q[2] * q[4];
          const det = q[0] * c00 + q[1] * c01 + q[2] * c02;
          if (det > 1e-5 * (trace / 3) ** 3) {
            const x = -(c00 * q[3] + c01 * q[6] + c02 * q[8]) / det;
            const y = -(c01 * q[3] + (q[0] * q[7] - q[2] * q[2]) * q[6] + (q[1] * q[2] - q[0] * q[5]) * q[8]) / det;
            const z = -(c02 * q[3] + (q[1] * q[2] - q[0] * q[5]) * q[6] + (q[0] * q[4] - q[1] * q[1]) * q[8]) / det;
            const ox = x - ax - dx / 2;
            const oy = y - ay - dy / 2;
            const oz = z - az - dz / 2;
            if (ox * ox + oy * oy + oz * oz <= 2.25 * length2) {
              better(x, y, z, Math.min(1 - 1e-9, Math.max(1e-9, ((x - ax) * dx + (y - ay) * dy + (z - az) * dz) / length2)));
            }
          }
        }
      }
    }
    // A little for the length: flat areas lose their short edges first and keep good triangles.
    return Math.max(0, error) + 1e-6 * length2 * (weight[a] + weight[b]);
  };

  const heap = new EdgeHeap();
  const stamp = new Int32Array(count);
  const pushAround = (v: number, all: boolean) => {
    mark++;
    for (const t of around[v]) {
      for (let k = 0; k < 3; k++) {
        const w = triangles[t * 3 + k];
        if (w === v || seen[w] === mark || (all && w < v)) continue;
        seen[w] = mark;
        const a = Math.min(v, w);
        const b = Math.max(v, w);
        const cost = evaluate(a, b);
        if (cost < Infinity) heap.push(cost, a, b, stamp[a], stamp[b]);
      }
    }
  };

  /** Whether triangle t turns over or falls flat when its corner v moves to the new place. */
  const flips = (t: number, v: number): boolean => {
    const at = triangles[t * 3] === v ? 0 : triangles[t * 3 + 1] === v ? 1 : 2;
    const b = triangles[t * 3 + ((at + 1) % 3)] * 3;
    const c = triangles[t * 3 + ((at + 2) % 3)] * 3;
    const ex = P[c] - P[b];
    const ey = P[c + 1] - P[b + 1];
    const ez = P[c + 2] - P[b + 2];
    const ox = P[v * 3] - P[b];
    const oy = P[v * 3 + 1] - P[b + 1];
    const oz = P[v * 3 + 2] - P[b + 2];
    const nx = px - P[b];
    const ny = py - P[b + 1];
    const nz = pz - P[b + 2];
    const o0 = ey * oz - ez * oy;
    const o1 = ez * ox - ex * oz;
    const o2 = ex * oy - ey * ox;
    const n0 = ey * nz - ez * ny;
    const n1 = ez * nx - ex * nz;
    const n2 = ex * ny - ey * nx;
    const oldArea = Math.hypot(o0, o1, o2);
    const newArea = Math.hypot(n0, n1, n2);
    const longest = Math.max(ex * ex + ey * ey + ez * ez, nx * nx + ny * ny + nz * nz, (px - P[c]) ** 2 + (py - P[c + 1]) ** 2 + (pz - P[c + 2]) ** 2);
    const oldLongest = Math.max(ex * ex + ey * ey + ez * ez, ox * ox + oy * oy + oz * oz, (P[v * 3] - P[c]) ** 2 + (P[v * 3 + 1] - P[c + 1]) ** 2 + (P[v * 3 + 2] - P[c + 2]) ** 2);
    // Needles are only allowed where there was one already.
    if (newArea < 0.02 * longest && newArea * oldLongest < oldArea * longest) return true;
    if (!(oldArea > 1e-12 * oldLongest)) return false;
    return o0 * n0 + o1 * n1 + o2 * n2 < 0.25 * oldArea * newArea;
  };

  const from: (number[] | null)[] = new Array<number[] | null>(count).fill(null);
  const mixed = (a: number, b: number, t: number): number[] | null => {
    if (t === 0) return from[a];
    if (t === 1) return from[b] ?? [b, 1];
    const sum = new Map<number, number>();
    for (const [v, f] of [[a, 1 - t], [b, t]] as const) {
      const list = from[v] ?? [v, 1];
      for (let i = 0; i < list.length; i += 2) sum.set(list[i], (sum.get(list[i]) ?? 0) + list[i + 1] * f);
    }
    const best = [...sum].sort((x, y) => y[1] - x[1] || x[0] - y[0]).slice(0, MAX_BLEND);
    const all = best.reduce((s, [, f]) => s + f, 0);
    return best.flatMap(([v, f]) => [v, f / all]);
  };
  /** Vertices that are no longer an old one (moved). */
  const moved = new Uint8Array(count);

  /** The UV the new place has on the plane of triangle t. */
  const uvAt = (t: number, reach: number): [number, number] => {
    const a = triangles[t * 3] * 3;
    const b = triangles[t * 3 + 1] * 3;
    const c = triangles[t * 3 + 2] * 3;
    const ux = P[b] - P[a];
    const uy = P[b + 1] - P[a + 1];
    const uz = P[b + 2] - P[a + 2];
    const vx = P[c] - P[a];
    const vy = P[c + 1] - P[a + 1];
    const vz = P[c + 2] - P[a + 2];
    const wx = px - P[a];
    const wy = py - P[a + 1];
    const wz = pz - P[a + 2];
    const uu = ux * ux + uy * uy + uz * uz;
    const uv = ux * vx + uy * vy + uz * vz;
    const vv = vx * vx + vy * vy + vz * vz;
    const det = uu * vv - uv * uv;
    const o = t * 6;
    if (!(det > 1e-12 * uu * vv)) return [uvs![o], uvs![o + 1]];
    const wu = wx * ux + wy * uy + wz * uz;
    const wv = wx * vx + wy * vy + wz * vz;
    let f = [0, (vv * wu - uv * wv) / det, (uu * wv - uv * wu) / det];
    f[0] = 1 - f[1] - f[2];
    f = f.map((x) => Math.min(1 + reach, Math.max(-reach, x)));
    const sum = f[0] + f[1] + f[2];
    return [0, 1].map((i) => (f[0] * uvs![o + i] + f[1] * uvs![o + 2 + i] + f[2] * uvs![o + 4 + i]) / sum) as [number, number];
  };
  const cornerOf = (t: number, v: number) => (triangles[t * 3] === v ? 0 : triangles[t * 3 + 1] === v ? 1 : 2);

  // ---- Watched points of the original surface, each in the list of the triangle that stands for it now ----
  let allowance = Infinity;
  const watched = guard ? watchedPoints(triangles, alive, P, weld, guard.gap, guard.size * SPACING) : null;
  const original = guard ? new NearestSurface(P.slice(), triangles.slice()) : null;
  /** Per triangle its material as a number: a surface can only be stood for by one with the same. */
  const tag = new Int32Array(guard ? total : 0);
  if (guard && mesh.faceMaterials) {
    const tags = new Map<string | null, number>();
    for (let t = 0; t < total; t++) {
      const m = mesh.faceMaterials[faceOf[t]] ?? null;
      if (!tags.has(m)) tags.set(m, tags.size);
      tag[t] = tags.get(m)!;
    }
  }
  let ring = new Float64Array(9 * 64);
  let ringOf: number[] = [];
  const points: number[] = [];
  const tagsOf: number[] = [];
  const standIn: number[] = [];
  /** Whether a triangle of the ring lies on the original surface, so that nothing spans a gap or fills a corner. */
  const onOriginal = (r: number): boolean => {
    const o = r * 9;
    const like = tag[ringOf[r]];
    const same = (t: number) => tag[t] === like;
    let longest = 0;
    for (let k = 0; k < 3; k++) {
      const [i, j] = [o + k * 3, o + ((k + 1) % 3) * 3];
      longest = Math.max(longest, (ring[i] - ring[j]) ** 2 + (ring[i + 1] - ring[j + 1]) ** 2 + (ring[i + 2] - ring[j + 2]) ** 2);
    }
    if (longest < allowance * allowance) return true;
    const near = (a: number, b: number, c: number) =>
      original!.within(ring[o] * a + ring[o + 3] * b + ring[o + 6] * c, ring[o + 1] * a + ring[o + 4] * b + ring[o + 7] * c, ring[o + 2] * a + ring[o + 5] * b + ring[o + 8] * c, allowance, same);
    if (!near(1 / 3, 1 / 3, 1 / 3)) return false;
    // Closer points on long triangles: a slot may be narrower than half their length.
    const n = Math.min(10, Math.max(2, Math.ceil(Math.sqrt(longest) / Math.max(allowance * 3,guard!.size * SPACING))));
    for (let i = 0; i <= n; i++) {
      for (let j = 0; i + j <= n; j++) if (i !== n && j !== n && i + j !== 0 && !near(i / n, j / n, (n - i - j) / n)) return false;
    }
    return true;
  };
  /** The triangles that would lie on each other when b becomes a: back to back both go, else one. */
  const foldedBy = (a: number, b: number, shared: readonly number[]): Set<number> => {
    const folded = new Set<number>();
    const known = new Map<number, number>();
    for (const v of [a, b]) {
      for (const s of around[v]) {
        if (shared.includes(s)) continue;
        const at = cornerOf(s, v);
        const [x, y] = [triangles[s * 3 + ((at + 1) % 3)], triangles[s * 3 + ((at + 2) % 3)]];
        const back = known.get(y * count + x);
        if (back !== undefined) {
          folded.add(back).add(s);
          known.delete(y * count + x);
        } else if (known.has(x * count + y)) folded.add(s);
        else known.set(x * count + y, s);
      }
    }
    return folded;
  };
  /** Whether every watched point around a and b stays within the allowance when both go to the new place. */
  const covers = (a: number, b: number, shared: readonly number[]): boolean => {
    const { head, next, at, gap } = watched!;
    points.length = tagsOf.length = standIn.length = 0;
    const collect = (s: number) => {
      for (let i = head[s]; i !== -1; i = next[i]) {
        points.push(i);
        tagsOf.push(tag[s]);
      }
    };
    // The triangles that go away hold the points most in danger.
    shared.forEach(collect);
    ringOf = [];
    const folded = forced ? foldedBy(a, b, shared) : null;
    for (const v of [a, b]) {
      for (const s of around[v]) {
        if (shared.includes(s)) continue;
        collect(s);
        if (folded?.has(s)) continue;
        const o = ringOf.push(s) * 9 - 9;
        if (o + 9 > ring.length) {
          const wider = new Float64Array(ring.length * 2);
          wider.set(ring);
          ring = wider;
        }
        for (let k = 0; k < 3; k++) {
          const w = triangles[s * 3 + k];
          ring[o + k * 3] = w === v ? px : P[w * 3];
          ring[o + k * 3 + 1] = w === v ? py : P[w * 3 + 1];
          ring[o + k * 3 + 2] = w === v ? pz : P[w * 3 + 2];
        }
      }
    }
    if (ringOf.length === 0) return false;
    for (let n = 0; n < points.length; n++) {
      const i = points[n];
      const g = gap ? gap[i] : Infinity;
      const limit = (g < 2 * allowance ? Math.max(g / 2, allowance * 0.4) : allowance) ** 2;
      let best = Infinity;
      let nearest = 0;
      for (let r = 0; r < ringOf.length; r++) {
        if (tag[ringOf[r]] !== tagsOf[n]) continue;
        const d = triangleDistance2(ring, r * 9, r * 9 + 3, r * 9 + 6, at[i * 3], at[i * 3 + 1], at[i * 3 + 2]);
        if (d < best) {
          best = d;
          nearest = r;
        }
      }
      if (best > limit) return false;
      standIn.push(ringOf[nearest]);
    }
    if (!original!.within(px, py, pz, allowance)) return false;
    for (let r = 0; r < ringOf.length; r++) if (!onOriginal(r)) return false;
    return true;
  };
  /** Hands the points of the last `covers` over to their new triangles. */
  const handOver = (shared: readonly number[]) => {
    const { head, next } = watched!;
    for (const s of shared) head[s] = -1;
    for (const s of ringOf) head[s] = -1;
    points.forEach((i, n) => {
      const s = standIn[n];
      next[i] = head[s];
      head[s] = i;
    });
  };

  const tryCollapse = (first: number, second: number): boolean => {
    // The vertex that stays where it is keeps its number.
    const [a, b, t] = share === 1 ? [second, first, 0] : [first, second, share];
    const shared: number[] = [];
    for (const s of around[a]) if (triangles[s * 3] === b || triangles[s * 3 + 1] === b || triangles[s * 3 + 2] === b) shared.push(s);
    if (shared.length === 0 || (shared.length > 2 && !forced)) return false;
    // No body disappears as a whole: what is too small to stay is left out by its size before.
    if (forced && bodyLeft![bodies!.root(a)] <= 6) return false;
    if (shared.length !== 2 && !forced && !(lines.get(key(a, b))! & BOUNDARY)) return false;

    // The link condition: other common neighbours would fold two surfaces onto each other.
    mark++;
    for (const s of around[a]) for (let k = 0; k < 3; k++) seen[triangles[s * 3 + k]] = mark;
    seen[a] = seen[b] = 0;
    let common = 0;
    for (const s of around[b]) {
      for (let k = 0; k < 3; k++) {
        const v = triangles[s * 3 + k];
        if (seen[v] === mark) {
          common++;
          seen[v] = 0;
        }
      }
    }
    if (common !== shared.length && !forced) return false;
    const opposite = shared.map((s) => triangles[s * 3] + triangles[s * 3 + 1] + triangles[s * 3 + 2] - a - b);
    for (const c of forced ? [] : opposite) {
      if (around[c].length < 2) return false;
      if (around[c].length > 3) continue;
      const near = new Set<number>();
      for (const s of around[c]) for (let k = 0; k < 3; k++) near.add(triangles[s * 3 + k]);
      if (near.size - 1 === around[c].length) return false;
    }
    if (t !== 0) for (const s of around[a]) if (!shared.includes(s) && flips(s, a)) return false;
    for (const s of around[b]) if (!shared.includes(s) && flips(s, b)) return false;
    if (watched && !covers(a, b, shared)) return false;

    if (uvs) {
      // Old corner UVs of a and b, and what the new vertex has on their side of the edge.
      const changes: [number, number, number, number, number][] = [];
      for (const s of shared) {
        const ia = s * 6 + cornerOf(s, a) * 2;
        const ib = s * 6 + cornerOf(s, b) * 2;
        const [u, v] = t === 0 ? [uvs[ia], uvs[ia + 1]] : uvAt(s, 0.5);
        changes.push([a, uvs[ia], uvs[ia + 1], u, v], [b, uvs[ib], uvs[ib + 1], u, v]);
      }
      const values: [number, number, number][] = [];
      for (const v of t === 0 ? [b] : [a, b]) {
        for (const s of around[v]) {
          if (shared.includes(s)) continue;
          const i = s * 6 + cornerOf(s, v) * 2;
          let change = changes.find((c) => c[0] === v && c[1] === uvs[i] && c[2] === uvs[i + 1]);
          if (!change) changes.push((change = [v, uvs[i], uvs[i + 1], ...uvAt(s, 1)]));
          values.push([i, change[3], change[4]]);
        }
      }
      for (const [i, u, v] of values) {
        uvs[i] = u;
        uvs[i + 1] = v;
      }
    }

    from[a] = mixed(a, b, t);
    if (t !== 0) {
      moved[a] = 1;
      P[a * 3] = px;
      P[a * 3 + 1] = py;
      P[a * 3 + 2] = pz;
      for (const s of around[a]) touched[s] = 1;
    }
    for (let i = 0; i < 10; i++) Q[a * 10 + i] += Q[b * 10 + i];
    weight[a] += weight[b];

    const onLine = kind[a] > 0 || kind[b] > 0;
    if (kind[b] > 0) {
      for (const s of around[b]) {
        for (let k = 0; k < 3; k++) {
          const x = triangles[s * 3 + k];
          if (x === b) continue;
          const f = lines.get(key(b, x));
          if (f === undefined) continue;
          lines.delete(key(b, x));
          if (x !== a) lines.set(key(a, x), (lines.get(key(a, x)) ?? 0) | f);
        }
      }
    }
    const folded = forced ? foldedBy(a, b, shared) : [];
    const remove = (s: number) => {
      alive[s] = 0;
      left--;
      if (bodyLeft) bodyLeft[bodies!.root(a)]--;
      for (let k = 0; k < 3; k++) {
        const list = around[triangles[s * 3 + k]];
        list.splice(list.indexOf(s), 1);
      }
    };
    shared.forEach(remove);
    for (const s of around[b]) {
      triangles[s * 3 + cornerOf(s, b)] = a;
      touched[s] = 1;
      around[a].push(s);
    }
    around[b] = [];
    folded.forEach(remove);
    if (watched) handOver(shared);
    stamp[a]++;
    stamp[b]++;
    if (onLine) {
      classify(a);
      for (const c of opposite) if (kind[c] > 0) classify(c);
    }
    pushAround(a, false);
    return true;
  };

  const start = left;
  const gone: number[] = [];
  const results = new Array<Snapshot | undefined>(goals.length).fill(undefined);
  /** The largest count a goal still waits for. */
  let target = 0;
  const take = (reached: (goal: Goal) => boolean) => {
    const due = goals.flatMap((goal, i) => (!results[i] && reached(goal) ? [i] : []));
    if (due.length > 0) {
      const now = left === start ? { mesh: null, intact: new Uint8Array(mesh.faces.length).fill(1) } : build();
      for (const i of due) results[i] = { ...now, triangles: left, gone: [...gone] };
    }
    target = Math.max(-1, ...goals.filter((_, i) => !results[i]).map((goal) => goal.triangles));
    return target === -1;
  };
  const takeCounted = () => take((goal) => left <= goal.triangles);
  /** Collapses the cheapest edges until none is left; true when all goals are reached. */
  const entry: [number, number, number, number, number] = [0, 0, 0, 0, 0];
  const drain = (): boolean => {
    heap.size = 0;
    for (let v = 0; v < count; v++) if (around[v].length > 0) pushAround(v, true);
    while (heap.size > 0) {
      heap.pop(entry);
      const [cost, a, b, sa, sb] = entry;
      if (stamp[a] !== sa || stamp[b] !== sb) continue;
      const now = evaluate(a, b);
      if (now === Infinity) continue;
      if (now > cost * (1 + 1e-9)) {
        heap.push(now, a, b, sa, sb);
        continue;
      }
      if (tryCollapse(a, b) && left <= target && takeCounted()) return true;
    }
    return false;
  };
  const startForcing = () => {
    forced = true;
    bodies = groups(count);
    bodyLeft = new Int32Array(count);
    for (let t = 0; t < total; t++) if (alive[t]) for (const k of [1, 2]) bodies.join(triangles[t * 3], triangles[t * 3 + k]);
    for (let t = 0; t < total; t++) if (alive[t]) bodyLeft[bodies.root(triangles[t * 3])]++;
  };

  /** Takes whole faces away. */
  const leaveOut = (list: readonly number[]) => {
    const faces = new Set(list);
    const near = new Set<number>();
    for (let t = 0; t < total; t++) {
      if (!alive[t] || !faces.has(faceOf[t])) continue;
      alive[t] = 0;
      left--;
      for (let k = 0; k < 3; k++) {
        const v = triangles[t * 3 + k];
        const at = around[v].indexOf(t);
        if (at !== -1) around[v].splice(at, 1);
        near.add(v);
      }
    }
    for (const v of near) if (around[v].length > 0 && kind[v] > 0) classify(v);
  };

  const run = () => {
    if (takeCounted()) return;
    if (!guard) {
      for (;;) {
        const round = left;
        if (drain()) return;
        if (left <= round * 0.995) continue;
        if (forced || (relaxed && !force)) return;
        if (relaxed) startForcing();
        relaxed = true;
      }
    }
    relaxed = true;
    const last = guard.size * LAST_ALLOWANCE;
    const steps = goals.map((goal) => goal.error).filter((error) => error < last);
    for (let step = guard.size * FIRST_ALLOWANCE; step < last; step *= GROWTH) steps.push(step);
    // An error goal beyond the last allowance ends there.
    for (const step of [...new Set([...steps, last])].sort((a, b) => a - b)) {
      if (take((goal) => goal.error < step)) return;
      allowance = step;
      const leaving = guard.leave?.(step);
      if (leaving && leaving.faces.length > 0) {
        leaveOut(leaving.faces);
        gone.push(...leaving.gone);
        if (takeCounted()) return;
      }
      forced = false;
      bodyLeft = null;
      if (drain()) return;
      if (!force) continue;
      startForcing();
      if (drain()) return;
    }
  };
  // The new mesh as it is now; the state stays, so that the run can go on.
  const build = (): { mesh: PolyMesh; intact: Uint8Array } => {
    const intact = new Uint8Array(mesh.faces.length).fill(1);
    for (let t = 0; t < total; t++) if (touched[t] || !alive[t]) intact[faceOf[t]] = 0;
    const faces: number[][] = [];
    const origin: number[] = [];
    const newUvs: number[][] = [];
    for (let t = 0; t < total; t++) {
      const f = faceOf[t];
      if (!alive[t] || (intact[f] && origin.at(-1) === f)) continue;
      origin.push(f);
      if (intact[f]) {
        faces.push(weld ? mesh.faces[f].map((v) => weld[v]) : [...mesh.faces[f]]);
        if (uvs) newUvs.push([...mesh.uvs![f]]);
      } else {
        faces.push([triangles[t * 3], triangles[t * 3 + 1], triangles[t * 3 + 2]]);
        if (uvs) newUvs.push(Array.from(uvs.subarray(t * 6, t * 6 + 6)));
      }
    }
    // Welded vertices come apart again: every sheet of the original gets its own.
    const sheets = weld ? (sheetData ??= sheetsOf(mesh, weld)) : null;
    const places = faces.map((_, i) => (sheets ? sheets.of[mesh.faces[origin[i]][0]] : 0));
    const numbers = new Map<number, number>();
    faces.forEach((face, i) => face.forEach((v) => numbers.set(v * count + places[i], 0)));
    const kept = [...numbers.keys()].sort((a, b) => a - b);
    const outside = new Map<number, [sheet: number, vertex: number][]>();
    const positions: number[] = [];
    kept.forEach((place, i) => {
      numbers.set(place, i);
      const [v, sheet] = [Math.floor(place / count), place % count];
      const old = sheets ? sheets.member(v, sheet) : v;
      for (let k = 0; k < 3; k++) positions.push(moved[v] ? P[v * 3 + k] + center[k] : mesh.positions[old * 3 + k]);
      const list = outside.get(v);
      if (list) list.push([sheet, i]);
      else outside.set(v, [[sheet, i]]);
    });
    const marks: { seams: Edge[]; sharp: Edge[] } = { seams: [], sharp: [] };
    for (const [e, f] of lines) {
      if (!(f & (SEAM | SHARP))) continue;
      const ends = outside.get(e % count);
      for (const [sheet, a] of outside.get(Math.floor(e / count)) ?? []) {
        const b = ends?.find(([s]) => s === sheet)?.[1];
        if (b === undefined) continue;
        if (f & SEAM) marks.seams.push([a, b]);
        if (f & SHARP) marks.sharp.push([a, b]);
      }
    }
    const result: PolyMesh = { positions, faces: faces.map((face, i) => face.map((v) => numbers.get(v * count + places[i])!)), ...(uvs ? { uvs: newUvs } : {}) };
    const sources = (): MeshSources => ({
      vertices: kept.map((place): VertexSource => {
        const [v, sheet] = [Math.floor(place / count), place % count];
        const own = (w: number) => (sheets ? sheets.member(w, sheet) : w);
        const list = from[v];
        if (!list) return { from: [[own(v), 1]], on: true };
        return { from: Array.from({ length: list.length / 2 }, (_, i) => [own(list[i * 2]), list[i * 2 + 1]] as const), on: false };
      }),
      faces: origin,
    });
    return { mesh: carry(mesh, mesh.colors ? { ...result, colors: patchedColors(mesh, mesh.colors, result.faces, sources()) } : result, sources, marks), intact };
  };
  let sheetData: Sheets | undefined;

  run();
  take(() => true);
  return results as Snapshot[];
}

interface Sheets {
  /** Per vertex the number of its sheet (faces that share vertices). */
  of: Int32Array;
  /** The vertex of a sheet that a welded one stands for; the vertex itself where the sheet has none. */
  member(welded: number, sheet: number): number;
}

function sheetsOf(mesh: PolyMesh, weld: Int32Array): Sheets {
  const count = weld.length;
  const { root, join } = groups(count);
  for (const face of mesh.faces) for (const v of face) join(face[0], v);
  const of = Int32Array.from({ length: count }, (_, v) => root(v));
  const members = new Map<number, number>();
  for (let v = count - 1; v >= 0; v--) members.set(weld[v] * count + of[v], v);
  return { of, member: (welded, sheet) => members.get(welded * count + sheet) ?? welded };
}

/** Vertices, and the middles of large triangles, linked into a list per triangle. */
function watchedPoints(triangles: Int32Array, alive: Uint8Array, P: Float64Array, weld: Int32Array | undefined, vertexGap: Float32Array | undefined, spacing: number) {
  const total = triangles.length / 3;
  const seen = new Uint8Array(P.length / 3);
  const at: number[] = [];
  const gap: number[] = [];
  const next: number[] = [];
  const head = new Int32Array(total).fill(-1);
  const gapOf = new Float32Array(seen.length).fill(Infinity);
  if (vertexGap) for (let v = 0; v < seen.length; v++) gapOf[weld ? weld[v] : v] = Math.min(gapOf[weld ? weld[v] : v], vertexGap[v]);
  const add = (t: number, x: number, y: number, z: number, g: number) => {
    at.push(x, y, z);
    gap.push(g);
    next.push(head[t]);
    head[t] = next.length - 1;
  };
  let vertices = 0;
  for (const v of triangles) {
    vertices += seen[v] ? 0 : 1;
    seen[v] = 1;
  }
  const step = Math.max(1, vertices / WATCHED);
  let n = 0;
  for (let t = 0; t < total; t++) {
    if (!alive[t]) continue;
    for (let k = 0; k < 3; k++) {
      const v = triangles[t * 3 + k];
      if (seen[v] === 2) continue;
      seen[v] = 2;
      if (Math.floor(n / step) !== Math.floor(++n / step)) add(t, P[v * 3], P[v * 3 + 1], P[v * 3 + 2], gapOf[v]);
    }
  }
  for (let t = 0; t < total; t++) {
    if (!alive[t]) continue;
    const corner = [triangles[t * 3], triangles[t * 3 + 1], triangles[t * 3 + 2]];
    const [a, b, c] = corner.map((v) => [P[v * 3], P[v * 3 + 1], P[v * 3 + 2]]);
    const longest = Math.max(...[[a, b], [b, c], [c, a]].map(([u, v]) => Math.hypot(u[0] - v[0], u[1] - v[1], u[2] - v[2])));
    // Large triangles get points inside as well, dense ones are held by their vertices.
    const cuts = Math.min(6, Math.floor(longest / spacing));
    if (cuts === 0 && vertices >= WATCHED / 2) continue;
    const g = Math.min(...corner.map((v) => gapOf[v]));
    const n = Math.max(1, cuts) + 2;
    for (let i = 1; i < n; i++) {
      for (let j = 1; i + j < n; j++) add(t, ...([0, 1, 2].map((k) => (a[k] * i + b[k] * j + c[k] * (n - i - j)) / n) as [number, number, number]), g);
    }
  }
  return { head, next: Int32Array.from(next), at: Float64Array.from(at), gap: vertexGap ? Float32Array.from(gap) : null };
}
