// A moving sheet as a few bones: control points spread over the mesh, up to four of them per vertex, and per frame the
// position and turn of every one that bring the skinned vertices closest to the simulated ones. DOM-free, deterministic.
import type { Mat3 } from '../transformMath';
import type { Vec3 } from '../types';
import { fromRotationVector, IDENTITY3, mul3, orthonormal } from '../rig/rotation';

/** `count` vertices spread evenly (each new one is the farthest from those before); starts at the vertex farthest from the middle. */
export function spreadPoints(points: Float64Array, count: number, usable: (v: number) => boolean = () => true): number[] {
  const n = points.length / 3;
  const middle = [0, 0, 0];
  for (let i = 0; i < points.length; i++) middle[i % 3] += points[i] / n;
  const away = new Float64Array(n).fill(Infinity);
  const picked: number[] = [];
  const gap = (v: number, p: ArrayLike<number>, o: number) => Math.hypot(points[v * 3] - p[o], points[v * 3 + 1] - p[o + 1], points[v * 3 + 2] - p[o + 2]);
  let next = -1;
  for (let v = 0, far = -1; v < n; v++) if (usable(v) && gap(v, middle, 0) > far) {
    far = gap(v, middle, 0);
    next = v;
  }
  while (next >= 0 && picked.length < count) {
    picked.push(next);
    let far = 1e-9;
    const last = next;
    next = -1;
    for (let v = 0; v < n; v++) {
      if (!usable(v)) continue;
      away[v] = Math.min(away[v], gap(v, points, last * 3));
      if (away[v] > far) {
        far = away[v];
        next = v;
      }
    }
  }
  return picked;
}

export type Influence = readonly (readonly [bone: number, weight: number])[];

/** Smooth weights to the nearest four control points; `distances[b][v]` are ways along the mesh. */
export function controlWeights(distances: readonly Float64Array[], vertices: number): Influence[] {
  return Array.from({ length: vertices }, (_, v) => {
    const near = distances.map((d, b) => [b, d[v]] as const).filter(([, d]) => d < Infinity).sort((a, b) => a[1] - b[1] || a[0] - b[0]);
    if (near.length === 0) return [];
    // The fifth is where influence ends, so that weights fade to nothing instead of jumping.
    const edge = near.length > 4 ? near[4][1] : near[near.length - 1][1] * 1.5 + 1e-9;
    const list = near.slice(0, 4).map(([b, d]) => [b, Math.max(0, 1 - d / Math.max(edge, 1e-12)) ** 2 / Math.max(d, edge * 0.02) ] as [number, number]).filter(([, w]) => w > 0);
    const kept = list.length > 0 ? list : [[near[0][0], 1] as [number, number]];
    const sum = kept.reduce((a, [, w]) => a + w, 0);
    return kept.map(([b, w]) => [b, w / sum] as const);
  });
}

/** Ways along the edges from a vertex to all others (Dijkstra). */
export function waysFrom(start: number, neighbours: readonly (readonly (readonly [vertex: number, length: number])[])[]): Float64Array {
  const out = new Float64Array(neighbours.length).fill(Infinity);
  out[start] = 0;
  const heap: [number, number][] = [[0, start]];
  const swap = (i: number, j: number) => ([heap[i], heap[j]] = [heap[j], heap[i]]);
  while (heap.length > 0) {
    const [d, v] = heap[0];
    const tail = heap.pop()!;
    if (heap.length > 0) {
      heap[0] = tail;
      for (let i = 0; ; ) {
        let least = i;
        for (const c of [2 * i + 1, 2 * i + 2]) if (c < heap.length && heap[c][0] < heap[least][0]) least = c;
        if (least === i) break;
        swap(i, least);
        i = least;
      }
    }
    if (d > out[v]) continue;
    for (const [w, l] of neighbours[v]) {
      if (d + l >= out[w]) continue;
      out[w] = d + l;
      heap.push([d + l, w]);
      for (let i = heap.length - 1; i > 0; ) {
        const up = (i - 1) >> 1;
        if (heap[up][0] <= heap[i][0]) break;
        swap(i, up);
        i = up;
      }
    }
  }
  return out;
}

/** The rotation nearest to a 3x3 moment matrix, starting from a guess (Müller et al., "A robust method to extract the rotational part of deformations"). */
export function nearestRotation(m: ArrayLike<number>, guess: Mat3): Mat3 {
  let r = guess;
  for (let k = 0; k < 30; k++) {
    const w = [0, 0, 0];
    let dot = 0;
    for (let c = 0; c < 3; c++) {
      const [rx, ry, rz] = [r[c], r[3 + c], r[6 + c]];
      const [ax, ay, az] = [m[c], m[3 + c], m[6 + c]];
      w[0] += ry * az - rz * ay;
      w[1] += rz * ax - rx * az;
      w[2] += rx * ay - ry * ax;
      dot += rx * ax + ry * ay + rz * az;
    }
    const f = 1 / (Math.abs(dot) + 1e-12);
    const v = [w[0] * f, w[1] * f, w[2] * f];
    if (Math.hypot(v[0], v[1], v[2]) < 1e-9) break;
    r = mul3(fromRotationVector(v), r);
  }
  return orthonormal(r);
}

export interface Placement {
  /** Turn from the rest shape. */
  turn: Mat3;
  /** Where the control point is now. */
  position: Vec3;
}

/** Keeps the best placement of every control point from frame to frame. */
export class BoneFitter {
  private readonly rest: Float64Array;
  private readonly heads: Vec3[];
  private readonly weights: readonly Influence[];
  private readonly members: { v: number; w: number }[][];
  private last: Placement[];

  constructor(rest: Float64Array, heads: Vec3[], weights: readonly Influence[]) {
    this.rest = rest;
    this.heads = heads;
    this.weights = weights;
    this.members = heads.map(() => []);
    weights.forEach((list, v) => list.forEach(([b, w]) => this.members[b].push({ v, w })));
    this.last = heads.map((position) => ({ turn: IDENTITY3, position }));
  }

  private moved(b: number, v: number, at: Placement): Vec3 {
    const [x, y, z] = [this.rest[v * 3] - this.heads[b][0], this.rest[v * 3 + 1] - this.heads[b][1], this.rest[v * 3 + 2] - this.heads[b][2]];
    const t = at.turn;
    return [t[0] * x + t[1] * y + t[2] * z + at.position[0], t[3] * x + t[4] * y + t[5] * z + at.position[1], t[6] * x + t[7] * y + t[8] * z + at.position[2]];
  }

  /** The placements for one frame, and how far skinned vertices are from the wanted ones. */
  fit(target: Float64Array, rounds = 6): { bones: Placement[]; mean: number; max: number } {
    const bones = [...this.last];
    const { rest, heads, members, weights } = this;
    /** Best rigid fit of a bone to wanted points of its vertices. */
    const solve = (b: number, wanted: (v: number, w: number) => ArrayLike<number>, share: (w: number) => number) => {
      const list = members[b];
      if (list.length === 0) return;
      let sum = 0;
      const [c, d] = [[0, 0, 0], [0, 0, 0]];
      const goals = list.map(({ v, w }) => wanted(v, w));
      list.forEach(({ v, w }, i) => {
        const s = share(w);
        sum += s;
        for (let a = 0; a < 3; a++) {
          c[a] += rest[v * 3 + a] * s;
          d[a] += goals[i][a] * s;
        }
      });
      for (let a = 0; a < 3; a++) {
        c[a] /= sum;
        d[a] /= sum;
      }
      const m = new Float64Array(9);
      list.forEach(({ v, w }, i) => {
        const s = share(w);
        for (let r = 0; r < 3; r++) for (let k = 0; k < 3; k++) m[r * 3 + k] += s * (goals[i][r] - d[r]) * (rest[v * 3 + k] - c[k]);
      });
      const turn = nearestRotation(m, bones[b].turn);
      const o = [heads[b][0] - c[0], heads[b][1] - c[1], heads[b][2] - c[2]];
      bones[b] = { turn, position: [0, 1, 2].map((r) => d[r] + turn[r * 3] * o[0] + turn[r * 3 + 1] * o[1] + turn[r * 3 + 2] * o[2]) as Vec3 };
    };
    for (let b = 0; b < heads.length; b++) solve(b, (v) => target.subarray(v * 3, v * 3 + 3), (w) => w);
    // Then every bone in turn for what the others leave over.
    for (let k = 0; k < rounds; k++) {
      for (let b = 0; b < heads.length; b++) {
        solve(
          b,
          (v, w) => {
            const left = [target[v * 3], target[v * 3 + 1], target[v * 3 + 2]];
            for (const [other, share] of weights[v]) {
              if (other === b) continue;
              const p = this.moved(other, v, bones[other]);
              for (let a = 0; a < 3; a++) left[a] -= p[a] * share;
            }
            return [left[0] / w, left[1] / w, left[2] / w];
          },
          (w) => w * w,
        );
      }
    }
    let mean = 0;
    let max = 0;
    weights.forEach((list, v) => {
      const p = [0, 0, 0];
      for (const [b, w] of list) this.moved(b, v, bones[b]).forEach((x, a) => (p[a] += x * w));
      const off = Math.hypot(p[0] - target[v * 3], p[1] - target[v * 3 + 1], p[2] - target[v * 3 + 2]);
      mean += off / weights.length;
      max = Math.max(max, off);
    });
    this.last = bones;
    return { bones, mean, max };
  }
}
