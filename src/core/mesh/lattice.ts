// A mesh seen on a regular grid of points: where the grid lines pass through its surface, and which points are inside. Works
// for overlapping and slightly open meshes too: a point is inside when most of the six directions along the axes say so. DOM-free.
import type { PolyMesh, Vec3 } from '../types';
import { meshTriangles } from './nearest';

/** Where one grid line passes through the surface, sorted along it. */
export interface Crossing {
  /** Coordinate along the line. */
  at: number;
  /** 1: the line leaves the solid here, -1: it enters it. */
  side: 1 | -1;
  triangle: number;
}

export interface Lattice {
  origin: Vec3;
  step: number;
  /** Points along x, y, z. */
  size: [number, number, number];
  /** 1 for points inside, by `x + size[0] * (y + size[1] * z)`. */
  inside: Uint8Array;
  /** Per axis, by the point numbers on the other two axes (a = next axis, b = the one after): `a + size[a] * b`. */
  lines: (Crossing[] | undefined)[][];
  triangles: number[];
  faceOf: number[];
}

export const MAX_LATTICE_POINTS = 12_000_000;

/** Unusual fractions of a step, so that grid lines hardly ever pass exactly through edges of modelled shapes. */
const SHIFT = [0.3819, 0.4142, 0.4495];

/** The grid over the mesh with points `step` apart and at least one layer of points around it. */
export function latticeOf(mesh: PolyMesh, step: number): Lattice {
  const p = mesh.positions;
  const lo = [Infinity, Infinity, Infinity];
  const hi = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < p.length; i++) {
    if (p[i] < lo[i % 3]) lo[i % 3] = p[i];
    if (p[i] > hi[i % 3]) hi[i % 3] = p[i];
  }
  const origin = lo.map((v, a) => v - step * (1 + SHIFT[a])) as Vec3;
  const size = hi.map((v, a) => Math.floor((v - origin[a]) / step) + 3) as [number, number, number];
  const points = size[0] * size[1] * size[2];
  if (!(points <= MAX_LATTICE_POINTS)) throw new Error(`A grid of ${size.join(' x ')} points is too fine for this model; use a larger size`);

  const { triangles, faceOf } = meshTriangles(mesh);
  const lines = [0, 1, 2].map((axis) => crossings(p, triangles, axis, origin, step, size));
  const votes = new Uint8Array(points);
  const strideOf = [1, size[0], size[0] * size[1]];
  for (let axis = 0; axis < 3; axis++) {
    const a = (axis + 1) % 3;
    const b = (axis + 2) % 3;
    lines[axis].forEach((line, n) => {
      if (!line) return;
      const start = (n % size[a]) * strideOf[a] + Math.floor(n / size[a]) * strideOf[b];
      // The turns of the surface around the point, counted to both ends of the line: 1 or more is inside a closed surface.
      let ahead = 0;
      for (const c of line) ahead += c.side;
      let behind = 0;
      let i = 0;
      for (let k = 0; k < size[axis]; k++) {
        const at = origin[axis] + k * step;
        for (; i < line.length && line[i].at < at; i++) {
          ahead -= line[i].side;
          behind -= line[i].side;
        }
        const point = start + k * strideOf[axis];
        if (ahead > 0) votes[point]++;
        if (behind > 0) votes[point]++;
      }
    });
  }
  const inside = votes.map((n) => (n >= 4 ? 1 : 0));
  return { origin, step, size, inside, lines, triangles, faceOf };
}

function crossings(p: readonly number[], triangles: readonly number[], axis: number, origin: Vec3, step: number, size: readonly number[]): (Crossing[] | undefined)[] {
  const a = (axis + 1) % 3;
  const b = (axis + 2) % 3;
  const lines = new Array<Crossing[] | undefined>(size[a] * size[b]);
  for (let t = 0; t < triangles.length; t += 3) {
    const [i, j, k] = [triangles[t] * 3, triangles[t + 1] * 3, triangles[t + 2] * 3];
    const [ua, ub] = [p[j + a] - p[i + a], p[j + b] - p[i + b]];
    const [va, vb] = [p[k + a] - p[i + a], p[k + b] - p[i + b]];
    // Twice the area seen along the axis: positive when the triangle faces along it.
    const area = ua * vb - ub * va;
    if (area === 0) continue;
    const from = (c: number) => Math.max(0, Math.ceil((Math.min(p[i + c], p[j + c], p[k + c]) - origin[c]) / step));
    const to = (c: number) => Math.min(size[c] - 1, Math.floor((Math.max(p[i + c], p[j + c], p[k + c]) - origin[c]) / step));
    for (let y = from(b); y <= to(b); y++) {
      const wb = origin[b] + y * step - p[i + b];
      for (let x = from(a); x <= to(a); x++) {
        const wa = origin[a] + x * step - p[i + a];
        const s = (wa * vb - wb * va) / area;
        const r = (ua * wb - ub * wa) / area;
        if (s < 0 || r < 0 || s + r > 1) continue;
        const at = p[i + axis] + s * (p[j + axis] - p[i + axis]) + r * (p[k + axis] - p[i + axis]);
        (lines[x + size[a] * y] ??= []).push({ at, side: area > 0 ? 1 : -1, triangle: t / 3 });
      }
    }
  }
  for (const line of lines) line?.sort((x, y) => x.at - y.at || y.side - x.side || x.triangle - y.triangle);
  return lines;
}

/** Whether a box (centre, half size) and triangle t touch (separating axes, Akenine-Moeller). */
export function boxMeetsTriangle(p: ArrayLike<number>, triangles: ArrayLike<number>, t: number, cx: number, cy: number, cz: number, h: number): boolean {
  const v: number[] = [];
  for (let k = 0; k < 3; k++) {
    const o = triangles[t * 3 + k] * 3;
    v.push(p[o] - cx, p[o + 1] - cy, p[o + 2] - cz);
  }
  for (let a = 0; a < 3; a++) if (Math.min(v[a], v[3 + a], v[6 + a]) > h || Math.max(v[a], v[3 + a], v[6 + a]) < -h) return false;
  const e = [v[3] - v[0], v[4] - v[1], v[5] - v[2], v[6] - v[3], v[7] - v[4], v[8] - v[5], v[0] - v[6], v[1] - v[7], v[2] - v[8]];
  const apart = (x: number, y: number, z: number) => {
    const d0 = v[0] * x + v[1] * y + v[2] * z;
    const d1 = v[3] * x + v[4] * y + v[5] * z;
    const d2 = v[6] * x + v[7] * y + v[8] * z;
    const r = h * (Math.abs(x) + Math.abs(y) + Math.abs(z));
    return Math.min(d0, d1, d2) > r || Math.max(d0, d1, d2) < -r;
  };
  if (apart(e[1] * e[5] - e[2] * e[4], e[2] * e[3] - e[0] * e[5], e[0] * e[4] - e[1] * e[3])) return false;
  for (let i = 0; i < 9; i += 3) if (apart(0, -e[i + 2], e[i + 1]) || apart(e[i + 2], 0, -e[i]) || apart(-e[i + 1], e[i], 0)) return false;
  return true;
}
