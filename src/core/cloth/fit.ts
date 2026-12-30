// Fitting clothes to a body: every place of the garment is brought to at least a minimum distance from the skin (and on
// request to at most a maximum one). The way vertices move is spread over their neighbours, so that folds, seams and hems
// keep their shape instead of being pressed flat onto the body. DOM-free, deterministic.
import type { Vec3 } from '../types';
import { cross, dot, length, madd, mulS, sub, unit } from '../rig/rotation';
import { Surface } from './surface';

export interface FitOptions {
  /** Meters the garment stays away from the skin. */
  minDistance: number;
  /** Pull parts that are farther away than this in to it; undefined = leave loose parts loose. */
  maxDistance?: number;
  /** How far inside the body a vertex may lie and still be found. */
  reach: number;
  /** How often the movement is spread to the neighbours (0 = every vertex on its own). */
  smoothing: number;
  /** Rounds of pushing and spreading. */
  iterations: number;
}

export interface FitResult {
  points: Float64Array;
  /** Vertices that moved more than a hundredth of a millimeter. */
  moved: number;
  maxMove: number;
  /** Vertices closer to the skin than the minimum (or inside) before and after, by more than a tenth of a millimeter. */
  before: number;
  after: number;
  /** The smallest signed distance of a garment vertex before and after. */
  closestBefore: number;
  closestAfter: number;
}

const SLACK = 1e-4;

/** Neighbours over edges, for welded vertices. */
function neighbours(surface: Surface): number[][] {
  const sets = new Map<number, Set<number>>();
  const { corners, welded } = surface;
  for (let c = 0; c < corners.length; c++) {
    const a = welded[corners[c]];
    const b = welded[corners[c % 3 === 2 ? c - 2 : c + 1]];
    if (a === b) continue;
    if (!sets.has(a)) sets.set(a, new Set());
    if (!sets.has(b)) sets.set(b, new Set());
    sets.get(a)!.add(b);
    sets.get(b)!.add(a);
  }
  return Array.from(welded, (_, v) => [...(sets.get(v) ?? [])].sort((x, y) => x - y));
}

/** Edges with a triangle on one side only, as "lower:higher" welded vertices. */
function borders(surface: Surface): Set<string> {
  const count = new Map<string, number>();
  const { corners, welded } = surface;
  for (let c = 0; c < corners.length; c++) {
    const [a, b] = [welded[corners[c]], welded[corners[c % 3 === 2 ? c - 2 : c + 1]]];
    const key = a < b ? `${a}:${b}` : `${b}:${a}`;
    count.set(key, (count.get(key) ?? 0) + 1);
  }
  return new Set([...count].filter(([, n]) => n === 1).map(([k]) => k));
}

export function fitCloth(cloth: Surface, body: Surface, options: FitOptions): FitResult {
  const { minDistance, maxDistance, reach } = options;
  const start = cloth.points;
  const n = start.length / 3;
  const { welded } = cloth;
  const own = Array.from({ length: n }, (_, v) => v).filter((v) => welded[v] === v);
  const around = neighbours(cloth);
  const rim = borders(cloth);
  const move = new Float64Array(start.length);
  const at = (v: number): Vec3 => [start[v * 3] + move[v * 3], start[v * 3 + 1] + move[v * 3 + 1], start[v * 3 + 2] + move[v * 3 + 2]];
  const push = (v: number, d: Vec3, f = 1) => {
    for (let a = 0; a < 3; a++) move[v * 3 + a] += d[a] * f;
  };
  const measure = () => {
    let bad = 0;
    let closest = Infinity;
    for (const v of own) {
      const near = body.nearest(at(v), Math.max(reach, minDistance));
      if (!near) continue;
      if (near.signed < minDistance - SLACK) bad++;
      closest = Math.min(closest, near.signed);
    }
    return { bad, closest: closest === Infinity ? 0 : closest };
  };

  // The outer layer of a garment with thickness rests on the inner one: it takes part in its movement.
  const inner = new Map<number, { corners: number[]; weights: Vec3 }>();
  for (const v of own) {
    const p = at(v);
    const near = body.nearest(p, 0.3 + reach);
    if (!near || near.signed <= 0 || dot(cloth.normalAt(v), near.normal) < 0.2) continue;
    const down = unit(sub(near.point, p), mulS(near.normal, -1));
    const hit = cloth.cast(p, down, 1e-5, Math.min(near.distance, 0.05));
    if (!hit) continue;
    const place = cloth.nearest(madd(p, down, hit.distance), 1e-3);
    if (!place) continue;
    const corners = [0, 1, 2].map((c) => welded[cloth.corners[place.triangle * 3 + c]]);
    if (!corners.includes(v)) inner.set(v, { corners, weights: place.weights });
  }

  const pushOut = () => {
    for (const v of own) {
      const p = at(v);
      const near = body.nearest(p, Math.max(reach, minDistance, maxDistance !== undefined ? 0.5 : 0));
      if (!near) continue;
      if (near.signed < minDistance) {
        // Straight away from the skin; from inside the way out is towards the nearest skin and on.
        const out = near.distance > 1e-7 ? mulS(sub(p, near.point), Math.sign(near.signed) / near.distance) : near.normal;
        push(v, out, minDistance - near.signed);
      } else if (maxDistance !== undefined && near.signed > maxDistance && !inner.has(v)) push(v, unit(sub(near.point, p)), near.signed - maxDistance);
    }
    for (const [v, { corners, weights }] of inner) {
      const p = at(v);
      const near = body.nearest(p, 0.3 + reach);
      if (!near) continue;
      const mean: Vec3 = [0, 0, 0];
      corners.forEach((c, k) => {
        for (let a = 0; a < 3; a++) mean[a] += move[c * 3 + a] * weights[k];
      });
      const lag = dot(sub(mean, [move[v * 3], move[v * 3 + 1], move[v * 3 + 2]]), near.normal);
      if (maxDistance !== undefined ? Math.abs(lag) > 1e-7 : lag > 0) push(v, near.normal, lag);
    }
  };

  /** Skin that reaches through the middle of large garment faces pushes their corners. */
  const pushFaces = () => {
    const moved = new Float64Array(start.length);
    for (const v of own) moved.set(at(v), v * 3);
    const corners = Uint32Array.from(cloth.corners, (c) => welded[c]);
    const now = new Surface(moved, corners);
    const deepest = new Map<number, { lack: number; normal: Vec3; weights: Vec3 }>();
    for (let b = 0; b < body.points.length / 3; b++) {
      if (body.welded[b] !== b) continue;
      const p: Vec3 = [body.points[b * 3], body.points[b * 3 + 1], body.points[b * 3 + 2]];
      const near = now.nearest(p, Math.max(reach, minDistance));
      if (!near) continue;
      const normal = body.normalAt(b);
      const o = near.triangle * 3;
      const face: Vec3 = [now.normals[o], now.normals[o + 1], now.normals[o + 2]];
      if (Math.abs(dot(face, normal)) < 0.35) continue;
      // The nearest place on a hem says nothing about what lies beyond it.
      const zero = [0, 1, 2].filter((c) => near.weights[c] < 1e-6);
      if (zero.length === 1) {
        const [i, j] = [corners[o + ((zero[0] + 1) % 3)], corners[o + ((zero[0] + 2) % 3)]];
        if (rim.has(i < j ? `${i}:${j}` : `${j}:${i}`)) continue;
      }
      const lack = minDistance - dot(sub(near.point, p), normal);
      if (lack <= SLACK / 2) continue;
      const old = deepest.get(near.triangle);
      if (!old || lack > old.lack) deepest.set(near.triangle, { lack, normal, weights: near.weights });
    }
    const change = new Map<number, Vec3>();
    for (const [t, { lack, normal, weights }] of deepest) {
      const total = weights[0] ** 2 + weights[1] ** 2 + weights[2] ** 2;
      for (let c = 0; c < 3; c++) {
        const v = corners[t * 3 + c];
        const d = mulS(normal, (lack * weights[c]) / total);
        const old = change.get(v);
        if (!old || length(d) > length(old)) change.set(v, d);
      }
    }
    for (const [v, d] of change) push(v, d);
    return deepest.size;
  };

  const spread = () => {
    for (let k = 0; k < options.smoothing; k++) {
      const next = move.slice();
      for (const v of own) {
        const list = around[v];
        if (list.length === 0) continue;
        for (let a = 0; a < 3; a++) {
          let sum = 0;
          for (const w of list) sum += move[w * 3 + a];
          next[v * 3 + a] = move[v * 3 + a] * 0.5 + (sum / list.length) * 0.5;
        }
      }
      move.set(next);
    }
  };

  const before = measure();
  for (let i = 0; i < options.iterations; i++) {
    pushOut();
    pushFaces();
    if (i < options.iterations - 1) spread();
  }
  // Spreading may have brought something back under the minimum: the last rounds only push.
  for (let i = 0; i < 12; i++) {
    pushOut();
    if (pushFaces() === 0) break;
  }
  const after = measure();
  const points = new Float64Array(start.length);
  let moved = 0;
  let maxMove = 0;
  for (let v = 0; v < n; v++) {
    points.set(at(welded[v]), v * 3);
    const d = Math.hypot(move[welded[v] * 3], move[welded[v] * 3 + 1], move[welded[v] * 3 + 2]);
    if (d > 1e-5) moved++;
    maxMove = Math.max(maxMove, d);
  }
  return { points, moved, maxMove, before: before.bad, after: after.bad, closestBefore: before.closest, closestAfter: after.closest };
}

/** The faces whose winding turned over between two shapes of the same triangles (a sign of a garment pushed through itself). */
export function flippedTriangles(before: Surface, points: Float64Array): number {
  let count = 0;
  const { corners } = before;
  for (let t = 0; t < before.count; t++) {
    const [a, b, c] = [0, 1, 2].map((k): Vec3 => {
      const v = corners[t * 3 + k] * 3;
      return [points[v], points[v + 1], points[v + 2]];
    });
    const n = cross(sub(b, a), sub(c, a));
    if (dot(n, [before.normals[t * 3], before.normals[t * 3 + 1], before.normals[t * 3 + 2]]) < 0) count++;
  }
  return count;
}
