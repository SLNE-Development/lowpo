// The nearest point of a triangle mesh, and how far two surfaces are apart. DOM-free.
import type { PolyMesh, Vec3 } from '../types';
import { triangulateFace } from './polymesh';

const LEAF = 6;

/** All faces of a mesh as vertex index triples, and the face every triangle belongs to. */
export function meshTriangles(mesh: PolyMesh): { triangles: number[]; faceOf: number[] } {
  const triangles: number[] = [];
  const faceOf: number[] = [];
  mesh.faces.forEach((face, f) => {
    triangulateFace(mesh, face, triangles);
    while (faceOf.length * 3 < triangles.length) faceOf.push(f);
  });
  return { triangles, faceOf };
}

/** Nearest-point queries against a set of triangles. The result of a query is in the fields until the next one. */
export class NearestSurface {
  private readonly nodes: number[] = []; // 6 bounds, first / left child, count (0 = inner node, children at first and first + 1)
  private readonly order: Int32Array;
  private readonly stack: number[] = [];
  /** The nearest point, its distance, its triangle and the barycentric factors of the triangle's corners. */
  x = 0;
  y = 0;
  z = 0;
  distance = Infinity;
  triangle = -1;
  readonly factors: [number, number, number] = [1, 0, 0];

  constructor(
    readonly positions: ArrayLike<number>,
    readonly triangles: ArrayLike<number>,
  ) {
    const p = positions;
    const n = triangles.length / 3;
    this.order = Int32Array.from({ length: n }, (_, i) => i);
    const centers = new Float64Array(n * 3);
    for (let t = 0; t < n; t++) for (let a = 0; a < 3; a++) centers[t * 3 + a] = p[triangles[t * 3] * 3 + a] + p[triangles[t * 3 + 1] * 3 + a] + p[triangles[t * 3 + 2] * 3 + a];
    if (n > 0) {
      this.nodes.length = 8;
      this.build(0, 0, n, centers);
    }
  }

  private build(node: number, start: number, end: number, centers: Float64Array): void {
    const { positions: p, triangles, order, nodes } = this;
    const lo = [Infinity, Infinity, Infinity];
    const hi = [-Infinity, -Infinity, -Infinity];
    const clo = [Infinity, Infinity, Infinity];
    const chi = [-Infinity, -Infinity, -Infinity];
    for (let i = start; i < end; i++) {
      const t = order[i];
      for (let a = 0; a < 3; a++) {
        for (let k = 0; k < 3; k++) {
          const v = p[triangles[t * 3 + k] * 3 + a];
          if (v < lo[a]) lo[a] = v;
          if (v > hi[a]) hi[a] = v;
        }
        const c = centers[t * 3 + a];
        if (c < clo[a]) clo[a] = c;
        if (c > chi[a]) chi[a] = c;
      }
    }
    const o = node * 8;
    for (let a = 0; a < 3; a++) {
      nodes[o + a] = lo[a];
      nodes[o + 3 + a] = hi[a];
    }
    if (end - start <= LEAF) {
      nodes[o + 6] = start;
      nodes[o + 7] = end - start;
      return;
    }
    let axis = 0;
    for (let a = 1; a < 3; a++) if (chi[a] - clo[a] > chi[axis] - clo[axis]) axis = a;
    const middle = (clo[axis] + chi[axis]) / 2;
    let i = start;
    let j = end - 1;
    while (i <= j) {
      if (centers[order[i] * 3 + axis] < middle) i++;
      else {
        const swap = order[i];
        order[i] = order[j];
        order[j--] = swap;
      }
    }
    if (i === start || i === end) i = (start + end) >> 1;
    const left = nodes.length / 8;
    nodes.length += 16;
    nodes[o + 6] = left;
    nodes[o + 7] = 0;
    this.build(left, start, i, centers);
    this.build(left + 1, i, end, centers);
  }

  private boxDistance(node: number, x: number, y: number, z: number): number {
    const n = this.nodes;
    const o = node * 8;
    const dx = x < n[o] ? n[o] - x : x > n[o + 3] ? x - n[o + 3] : 0;
    const dy = y < n[o + 1] ? n[o + 1] - y : y > n[o + 4] ? y - n[o + 4] : 0;
    const dz = z < n[o + 2] ? n[o + 2] - z : z > n[o + 5] ? z - n[o + 5] : 0;
    return dx * dx + dy * dy + dz * dz;
  }

  /** Finds the nearest point within `limit`; false when there is none (the fields then hold no result). */
  find(x: number, y: number, z: number, limit = Infinity, accept?: (triangle: number) => boolean): boolean {
    this.triangle = -1;
    if (this.nodes.length === 0) return false;
    let best = limit * limit;
    const { nodes, order, stack } = this;
    stack.length = 0;
    stack.push(0);
    while (stack.length > 0) {
      const node = stack.pop()!;
      if (this.boxDistance(node, x, y, z) > best) continue;
      const first = nodes[node * 8 + 6];
      const count = nodes[node * 8 + 7];
      if (count === 0) {
        const near = this.boxDistance(first, x, y, z) <= this.boxDistance(first + 1, x, y, z) ? first : first + 1;
        stack.push(near === first ? first + 1 : first, near);
        continue;
      }
      for (let i = first; i < first + count; i++) {
        const t = order[i];
        if (accept && !accept(t)) continue;
        const d = this.closest(t, x, y, z);
        // The lower index wins a tie, so the result does not depend on the shape of the tree.
        if (d < best || (d === best && (this.triangle === -1 || t < this.triangle))) {
          best = d;
          this.triangle = t;
          this.x = cx;
          this.y = cy;
          this.z = cz;
          this.factors[0] = 1 - cv - cw;
          this.factors[1] = cv;
          this.factors[2] = cw;
        }
      }
    }
    this.distance = Math.sqrt(best);
    return this.triangle !== -1;
  }

  /** Whether any point is within `limit`: quicker than `find`, as the first one ends the search. */
  within(x: number, y: number, z: number, limit: number, accept?: (triangle: number) => boolean): boolean {
    if (this.nodes.length === 0) return false;
    const best = limit * limit;
    const { nodes, order, stack } = this;
    stack.length = 0;
    stack.push(0);
    while (stack.length > 0) {
      const node = stack.pop()!;
      const first = nodes[node * 8 + 6];
      const count = nodes[node * 8 + 7];
      if (count === 0) {
        const [a, b] = [this.boxDistance(first, x, y, z), this.boxDistance(first + 1, x, y, z)];
        if (a <= b) {
          if (b <= best) stack.push(first + 1);
          if (a <= best) stack.push(first);
        } else {
          if (a <= best) stack.push(first);
          if (b <= best) stack.push(first + 1);
        }
        continue;
      }
      for (let i = first; i < first + count; i++) if ((!accept || accept(order[i])) && this.closest(order[i], x, y, z) <= best) return true;
    }
    return false;
  }

  /** Squared distance to triangle t (Ericson, Real-Time Collision Detection 5.1.5); the point goes to the module variables. */
  private closest(t: number, x: number, y: number, z: number): number {
    const { positions, triangles } = this;
    return triangleDistance2(positions, triangles[t * 3] * 3, triangles[t * 3 + 1] * 3, triangles[t * 3 + 2] * 3, x, y, z);
  }
}

let cx = 0;
let cy = 0;
let cz = 0;
let cv = 0;
let cw = 0;

/** Squared distance of a point to the triangle whose corners start at a, b and c in `p`. */
export function triangleDistance2(p: ArrayLike<number>, a: number, b: number, c: number, x: number, y: number, z: number): number {
  const ax = p[a];
  const ay = p[a + 1];
  const az = p[a + 2];
  const abx = p[b] - ax;
  const aby = p[b + 1] - ay;
  const abz = p[b + 2] - az;
  const acx = p[c] - ax;
  const acy = p[c + 1] - ay;
  const acz = p[c + 2] - az;
  const apx = x - ax;
  const apy = y - ay;
  const apz = z - az;
  const d1 = abx * apx + aby * apy + abz * apz;
  const d2 = acx * apx + acy * apy + acz * apz;
  let v = 0;
  let w = 0;
  if (!(d1 <= 0 && d2 <= 0)) {
    const bpx = x - p[b];
    const bpy = y - p[b + 1];
    const bpz = z - p[b + 2];
    const d3 = abx * bpx + aby * bpy + abz * bpz;
    const d4 = acx * bpx + acy * bpy + acz * bpz;
    const cpx = x - p[c];
    const cpy = y - p[c + 1];
    const cpz = z - p[c + 2];
    const d5 = abx * cpx + aby * cpy + abz * cpz;
    const d6 = acx * cpx + acy * cpy + acz * cpz;
    const vc = d1 * d4 - d3 * d2;
    const vb = d5 * d2 - d1 * d6;
    const va = d3 * d6 - d5 * d4;
    if (d3 >= 0 && d4 <= d3) v = 1;
    else if (d6 >= 0 && d5 <= d6) w = 1;
    else if (vc <= 0 && d1 >= 0 && d3 <= 0) v = d1 / (d1 - d3 || 1);
    else if (vb <= 0 && d2 >= 0 && d6 <= 0) w = d2 / (d2 - d6 || 1);
    else if (va <= 0 && d4 - d3 >= 0 && d5 - d6 >= 0) {
      w = (d4 - d3) / (d4 - d3 + (d5 - d6) || 1);
      v = 1 - w;
    } else {
      const sum = va + vb + vc || 1;
      v = vb / sum;
      w = vc / sum;
    }
  }
  cx = ax + abx * v + acx * w;
  cy = ay + aby * v + acy * w;
  cz = az + abz * v + acz * w;
  cv = v;
  cw = w;
  return (cx - x) ** 2 + (cy - y) ** 2 + (cz - z) ** 2;
}

/**
 * Up to about `budget` points spread over a surface: its vertices, and points inside triangles by their size. Quicker than
 * `oneSidedDeviation` on dense meshes and closer on coarse ones.
 */
export function spreadPoints(positions: ArrayLike<number>, triangles: ArrayLike<number>, budget: number, visit: (x: number, y: number, z: number) => void): void {
  const p = positions;
  const n = triangles.length / 3;
  const used = new Uint8Array(p.length / 3);
  let vertices = 0;
  for (let i = 0; i < triangles.length; i++) {
    if (!used[triangles[i]]) vertices++;
    used[triangles[i]] = 1;
  }
  const step = Math.max(1, Math.ceil(vertices / budget));
  let at = 0;
  for (let v = 0; v < used.length; v++) if (used[v] && at++ % step === 0) visit(p[v * 3], p[v * 3 + 1], p[v * 3 + 2]);
  const left = budget - vertices / step;
  if (left <= 0) return;
  const areas = new Float64Array(n);
  let all = 0;
  for (let t = 0; t < n; t++) all += areas[t] = triangleArea(p, triangles[t * 3] * 3, triangles[t * 3 + 1] * 3, triangles[t * 3 + 2] * 3);
  let owed = 0;
  for (let t = 0; t < n; t++) {
    owed += (left * areas[t]) / (all || 1);
    if (owed < 1) continue;
    const [a, b, c] = [triangles[t * 3] * 3, triangles[t * 3 + 1] * 3, triangles[t * 3 + 2] * 3];
    // Middles of the parts of a triangle cut into k * k.
    const k = Math.max(1, Math.round(Math.sqrt(owed)));
    owed -= k * k;
    for (let i = 0; i < k; i++) {
      for (let j = 0; j < 2 * (k - i) - 1; j++) {
        const u = (i + (j % 2 === 0 ? 1 : 2) / 3) / k;
        const w = (j / 2 + (j % 2 === 0 ? 1 / 3 : 1 / 6)) / k;
        visit(p[a] + (p[b] - p[a]) * u + (p[c] - p[a]) * w, p[a + 1] + (p[b + 1] - p[a + 1]) * u + (p[c + 1] - p[a + 1]) * w, p[a + 2] + (p[b + 2] - p[a + 2]) * u + (p[c + 2] - p[a + 2]) * w);
      }
    }
  }
}

function triangleArea(p: ArrayLike<number>, a: number, b: number, c: number): number {
  const [ux, uy, uz] = [p[b] - p[a], p[b + 1] - p[a + 1], p[b + 2] - p[a + 2]];
  const [vx, vy, vz] = [p[c] - p[a], p[c + 1] - p[a + 1], p[c + 2] - p[a + 2]];
  return Math.hypot(uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx) / 2;
}

export function surfaceArea(mesh: PolyMesh): number {
  const { triangles } = meshTriangles(mesh);
  const p = mesh.positions;
  let area = 0;
  for (let t = 0; t < triangles.length; t += 3) {
    const [a, b, c] = [triangles[t] * 3, triangles[t + 1] * 3, triangles[t + 2] * 3];
    const [ux, uy, uz] = [p[b] - p[a], p[b + 1] - p[a + 1], p[b + 2] - p[a + 2]];
    const [vx, vy, vz] = [p[c] - p[a], p[c + 1] - p[a + 1], p[c + 2] - p[a + 2]];
    area += Math.hypot(uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx) / 2;
  }
  return area;
}

export const surfaceOf =(mesh: PolyMesh): NearestSurface => new NearestSurface(mesh.positions, meshTriangles(mesh).triangles);

export interface Deviation {
  /** Largest distance found between the surfaces. */
  max: number;
  /** Mean distance of the samples. */
  mean: number;
  /** Where the largest one is. */
  at: Vec3 | null;
}

/** Points on a surface: every vertex, and the middle of every triangle and edge. */
function samples(mesh: PolyMesh, visit: (x: number, y: number, z: number) => void): void {
  const p = mesh.positions;
  const used = new Uint8Array(p.length / 3);
  const { triangles } = meshTriangles(mesh);
  for (let i = 0; i < triangles.length; i += 3) {
    const t = [triangles[i] * 3, triangles[i + 1] * 3, triangles[i + 2] * 3];
    for (let k = 0; k < 3; k++) {
      const a = t[k];
      const b = t[(k + 1) % 3];
      if (!used[a / 3]) {
        used[a / 3] = 1;
        visit(p[a], p[a + 1], p[a + 2]);
      }
      if (a < b) visit((p[a] + p[b]) / 2, (p[a + 1] + p[b + 1]) / 2, (p[a + 2] + p[b + 2]) / 2);
    }
    visit((p[t[0]] + p[t[1]] + p[t[2]]) / 3, (p[t[0] + 1] + p[t[1] + 1] + p[t[2] + 1]) / 3, (p[t[0] + 2] + p[t[1] + 2] + p[t[2] + 2]) / 3);
  }
}

/** How far `from` is away from `to`, measured at the vertices, edge middles and triangle middles of `from`. */
export function oneSidedDeviation(from: PolyMesh, to: PolyMesh | NearestSurface): Deviation {
  const surface = to instanceof NearestSurface ? to : surfaceOf(to);
  let max = 0;
  let sum = 0;
  let count = 0;
  let where: Vec3 | null = null;
  samples(from, (x, y, z) => {
    if (!surface.find(x, y, z)) return;
    sum += surface.distance;
    count++;
    if (surface.distance > max) {
      max = surface.distance;
      where = [x, y, z];
    }
  });
  return { max, mean: count > 0 ? sum / count : 0, at: where };
}

/** The distance between two surfaces, measured in both directions. */
export function deviation(a: PolyMesh, b: PolyMesh): Deviation {
  const there = oneSidedDeviation(a, b);
  const back = oneSidedDeviation(b, a);
  const larger = back.max > there.max ? back : there;
  return { max: larger.max, mean: Math.max(there.mean, back.mean), at: larger.at };
}
