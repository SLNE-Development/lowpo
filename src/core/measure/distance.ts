// Shortest distance between two triangle soups, with the two places. DOM-free.
import { addScaled, cross, dot, sub, type Soup } from './soup';
import type { Vec3 } from '../types';

const LEAF = 4;

/** A box tree over triangles: per node 6 numbers of bounds and either two children or a range of `order`. */
export interface TriTree {
  bounds: Float64Array;
  left: Int32Array;
  right: Int32Array;
  first: Int32Array;
  count: Int32Array;
  order: Uint32Array;
}

export function triTree(positions: ArrayLike<number>): TriTree {
  const n = Math.floor(positions.length / 9);
  const order = Uint32Array.from({ length: n }, (_, i) => i);
  const size = Math.max(1, 2 * n);
  const tree: TriTree = {
    bounds: new Float64Array(size * 6),
    left: new Int32Array(size).fill(-1),
    right: new Int32Array(size).fill(-1),
    first: new Int32Array(size),
    count: new Int32Array(size),
    order,
  };
  const centre = (t: number, a: number) => positions[t * 9 + a] + positions[t * 9 + 3 + a] + positions[t * 9 + 6 + a];
  let nodes = 0;
  const build = (start: number, end: number): number => {
    const node = nodes++;
    const b = tree.bounds;
    const o = node * 6;
    b.fill(Infinity, o, o + 3);
    b.fill(-Infinity, o + 3, o + 6);
    const low = [Infinity, Infinity, Infinity];
    const high = [-Infinity, -Infinity, -Infinity];
    for (let i = start; i < end; i++) {
      for (let a = 0; a < 3; a++) {
        for (let k = 0; k < 3; k++) {
          const v = positions[order[i] * 9 + k * 3 + a];
          if (v < b[o + a]) b[o + a] = v;
          if (v > b[o + 3 + a]) b[o + 3 + a] = v;
        }
        const c = centre(order[i], a);
        low[a] = Math.min(low[a], c);
        high[a] = Math.max(high[a], c);
      }
    }
    if (end - start <= LEAF) {
      tree.first[node] = start;
      tree.count[node] = end - start;
      return node;
    }
    const spans = [0, 1, 2].map((a) => high[a] - low[a]);
    const axis = spans.indexOf(Math.max(...spans));
    order.subarray(start, end).sort((p, q) => centre(p, axis) - centre(q, axis) || p - q);
    const mid = (start + end) >> 1;
    tree.left[node] = build(start, mid);
    tree.right[node] = build(mid, end);
    return node;
  };
  if (n > 0) build(0, n);
  return tree;
}

function boxDistance2(a: Float64Array, i: number, b: Float64Array, j: number): number {
  let sum = 0;
  for (let k = 0; k < 3; k++) {
    const gap = Math.max(a[i + k] - b[j + 3 + k], b[j + k] - a[i + 3 + k], 0);
    sum += gap * gap;
  }
  return sum;
}

const corner = (p: ArrayLike<number>, t: number, k: number): Vec3 => [p[t * 9 + k * 3], p[t * 9 + k * 3 + 1], p[t * 9 + k * 3 + 2]];
const clamp01 = (v: number) => (v < 0 ? 0 : v > 1 ? 1 : v);
const length2 = (v: readonly number[]) => dot(v, v);

/** The closest points of the segments p1-q1 and p2-q2 (either may be a point). */
function segments(p1: Vec3, q1: Vec3, p2: Vec3, q2: Vec3): [Vec3, Vec3] {
  const d1 = sub(q1, p1);
  const d2 = sub(q2, p2);
  const r = sub(p1, p2);
  const a = length2(d1);
  const e = length2(d2);
  const f = dot(d2, r);
  let s = 0;
  let t = 0;
  if (a <= 1e-30) t = e <= 1e-30 ? 0 : clamp01(f / e);
  else {
    const c = dot(d1, r);
    if (e <= 1e-30) s = clamp01(-c / a);
    else {
      const b = dot(d1, d2);
      const denominator = a * e - b * b;
      s = denominator > 1e-14 * a * e ? clamp01((b * f - c * e) / denominator) : 0;
      t = (b * s + f) / e;
      if (t < 0) {
        t = 0;
        s = clamp01(-c / a);
      } else if (t > 1) {
        t = 1;
        s = clamp01((b - c) / a);
      }
    }
  }
  return [addScaled(p1, d1, s), addScaled(p2, d2, t)];
}

/** The point where `p` projects into the triangle, or null if that is outside of it (its edges are then nearer). */
function inside(p: Vec3, a: Vec3, b: Vec3, c: Vec3, n: Vec3): Vec3 | null {
  const nn = length2(n);
  if (!(nn > 0)) return null;
  const q = addScaled(p, n, -dot(sub(p, a), n) / nn);
  return dot(cross(sub(b, a), sub(q, a)), n) >= 0 && dot(cross(sub(c, b), sub(q, b)), n) >= 0 && dot(cross(sub(a, c), sub(q, c)), n) >= 0 ? q : null;
}

/** Where the segment p-q goes through the triangle, or null. */
function pierce(p: Vec3, q: Vec3, a: Vec3, b: Vec3, c: Vec3, n: Vec3): Vec3 | null {
  const from = dot(sub(p, a), n);
  const to = dot(sub(q, a), n);
  if (from === to || from * to > 0) return null;
  return inside(addScaled(p, sub(q, p), from / (from - to)), a, b, c, n);
}

/** The closest points of two triangles, and their squared distance (0 when they touch or cross). */
function triangles(p: ArrayLike<number>, i: number, q: ArrayLike<number>, j: number): { d2: number; a: Vec3; b: Vec3; crossing: boolean } {
  const s = [corner(p, i, 0), corner(p, i, 1), corner(p, i, 2)];
  const t = [corner(q, j, 0), corner(q, j, 1), corner(q, j, 2)];
  const ns = cross(sub(s[1], s[0]), sub(s[2], s[0]));
  const nt = cross(sub(t[1], t[0]), sub(t[2], t[0]));
  let best = { d2: Infinity, a: s[0], b: t[0], crossing: false };
  const offer = (a: Vec3, b: Vec3) => {
    const d2 = length2(sub(a, b));
    if (d2 < best.d2) best = { d2, a, b, crossing: false };
  };
  for (let k = 0; k < 3; k++) {
    const hit = pierce(s[k], s[(k + 1) % 3], t[0], t[1], t[2], nt) ?? pierce(t[k], t[(k + 1) % 3], s[0], s[1], s[2], ns);
    if (hit) return { d2: 0, a: hit, b: hit, crossing: true };
  }
  for (let k = 0; k < 3; k++) {
    for (let l = 0; l < 3; l++) offer(...segments(s[k], s[(k + 1) % 3], t[l], t[(l + 1) % 3]));
    const onT = inside(s[k], t[0], t[1], t[2], nt);
    if (onT) offer(s[k], onT);
    const onS = inside(t[k], s[0], s[1], s[2], ns);
    if (onS) offer(onS, t[k]);
  }
  return best;
}

export interface Closest {
  distance: number;
  a: Vec3;
  b: Vec3;
  /** Triangle indices. */
  triangleA: number;
  triangleB: number;
}

/** The shortest distance between two soups; null if one has no triangles. `limit`: farther apart counts as nothing. */
export function closestPoints(a: Soup, b: Soup, limit = Infinity, trees: { a?: TriTree; b?: TriTree } = {}): Closest | null {
  if (a.owner.length === 0 || b.owner.length === 0) return null;
  const ta = trees.a ?? triTree(a.positions);
  const tb = trees.b ?? triTree(b.positions);
  let best: Closest | null = null;
  let best2 = limit * limit;
  const stack: [number, number, number][] = [[0, 0, boxDistance2(ta.bounds, 0, tb.bounds, 0)]];
  while (stack.length > 0 && best2 > 0) {
    const [i, j, d] = stack.pop()!;
    if (d > best2 || (d === best2 && best)) continue;
    const leafA = ta.left[i] < 0;
    const leafB = tb.left[j] < 0;
    if (leafA && leafB) {
      for (let x = 0; x < ta.count[i]; x++) {
        for (let y = 0; y < tb.count[j]; y++) {
          const triangleA = ta.order[ta.first[i] + x];
          const triangleB = tb.order[tb.first[j] + y];
          const hit = triangles(a.positions, triangleA, b.positions, triangleB);
          if (hit.d2 < best2 || (!best && hit.d2 <= best2)) {
            best2 = hit.d2;
            best = { distance: Math.sqrt(hit.d2), a: hit.a, b: hit.b, triangleA, triangleB };
          }
        }
      }
      continue;
    }
    const spread = (tree: TriTree, n: number) => Math.max(...[0, 1, 2].map((k) => tree.bounds[n * 6 + 3 + k] - tree.bounds[n * 6 + k]));
    const splitA = !leafA && (leafB || spread(ta, i) >= spread(tb, j));
    const pairs = (splitA ? [[ta.left[i], j], [ta.right[i], j]] : [[i, tb.left[j]], [i, tb.right[j]]]).map(
      ([m, n]): [number, number, number] => [m, n, boxDistance2(ta.bounds, m * 6, tb.bounds, n * 6)],
    );
    // The nearer pair is looked at first.
    pairs.sort((x, y) => y[2] - x[2]);
    stack.push(...pairs);
  }
  return best;
}
