// The nearest point on a triangle mesh, through a tree of boxes. DOM-free. (Rays: src/bake/bvh.ts.)
import type { Vec3 } from '../types';

export interface ClosestPoint {
  readonly point: Vec3;
  readonly distance: number;
  /** Index of the triangle in the soup. */
  readonly triangle: number;
  /** Unit normal of that triangle (its counter-clockwise side). */
  readonly normal: Vec3;
}

interface Node {
  readonly box: readonly number[];
  readonly triangles?: readonly number[];
  readonly halves?: readonly [Node, Node];
}

const LEAF = 6;

/** Point of the triangle a, a+ab, a+ac nearest to p (Ericson, Real-Time Collision Detection 5.1.5). */
function onTriangle(p: Vec3, t: ArrayLike<number>, o: number): Vec3 {
  const [ax, ay, az] = [t[o], t[o + 1], t[o + 2]];
  const [abx, aby, abz] = [t[o + 3] - ax, t[o + 4] - ay, t[o + 5] - az];
  const [acx, acy, acz] = [t[o + 6] - ax, t[o + 7] - ay, t[o + 8] - az];
  const at = (v: number, w: number): Vec3 => [ax + abx * v + acx * w, ay + aby * v + acy * w, az + abz * v + acz * w];
  const d1 = abx * (p[0] - ax) + aby * (p[1] - ay) + abz * (p[2] - az);
  const d2 = acx * (p[0] - ax) + acy * (p[1] - ay) + acz * (p[2] - az);
  if (d1 <= 0 && d2 <= 0) return at(0, 0);
  const [bx, by, bz] = [p[0] - t[o + 3], p[1] - t[o + 4], p[2] - t[o + 5]];
  const d3 = abx * bx + aby * by + abz * bz;
  const d4 = acx * bx + acy * by + acz * bz;
  if (d3 >= 0 && d4 <= d3) return at(1, 0);
  const vc = d1 * d4 - d3 * d2;
  if (vc <= 0 && d1 >= 0 && d3 <= 0) return at(d1 / (d1 - d3 || 1), 0);
  const [cx, cy, cz] = [p[0] - t[o + 6], p[1] - t[o + 7], p[2] - t[o + 8]];
  const d5 = abx * cx + aby * cy + abz * cz;
  const d6 = acx * cx + acy * cy + acz * cz;
  if (d6 >= 0 && d5 <= d6) return at(0, 1);
  const vb = d5 * d2 - d1 * d6;
  if (vb <= 0 && d2 >= 0 && d6 <= 0) return at(0, d2 / (d2 - d6 || 1));
  const va = d3 * d6 - d5 * d4;
  if (va <= 0 && d4 - d3 >= 0 && d5 - d6 >= 0) {
    const w = (d4 - d3) / (d4 - d3 + (d5 - d6) || 1);
    return at(1 - w, w);
  }
  const denominator = va + vb + vc || 1;
  return at(vb / denominator, vc / denominator);
}

export function triangleNormal(t: ArrayLike<number>, triangle: number): Vec3 {
  const o = triangle * 9;
  const u = [t[o + 3] - t[o], t[o + 4] - t[o + 1], t[o + 5] - t[o + 2]];
  const v = [t[o + 6] - t[o], t[o + 7] - t[o + 1], t[o + 8] - t[o + 2]];
  const n: Vec3 = [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]];
  const length = Math.hypot(...n) || 1;
  return [n[0] / length, n[1] / length, n[2] / length];
}

/**
 * A function that gives the point of the triangles (9 numbers each) nearest to a point, or null when none is within `max`.
 * Of triangles at the same distance (an edge, a corner) the one that faces the point most directly answers.
 */
export function closestPointFinder(t: ArrayLike<number>): (p: Vec3, max?: number) => ClosestPoint | null {
  const count = Math.floor(t.length / 9);
  const boxOf = (list: readonly number[]): number[] => {
    const box = [Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity];
    for (const i of list) {
      for (let k = 0; k < 9; k++) {
        const a = k % 3;
        const value = t[i * 9 + k];
        if (value < box[a]) box[a] = value;
        if (value > box[a + 3]) box[a + 3] = value;
      }
    }
    return box;
  };
  const middle = (i: number, a: number) => t[i * 9 + a] + t[i * 9 + 3 + a] + t[i * 9 + 6 + a];
  const build = (list: number[]): Node => {
    const box = boxOf(list);
    if (list.length <= LEAF) return { box, triangles: list };
    const axis = [0, 1, 2].reduce((best, a) => (box[a + 3] - box[a] > box[best + 3] - box[best] ? a : best), 0);
    list.sort((a, b) => middle(a, axis) - middle(b, axis) || a - b);
    const half = list.length >> 1;
    return { box, halves: [build(list.slice(0, half)), build(list.slice(half))] };
  };
  const root = count > 0 ? build(Array.from({ length: count }, (_, i) => i)) : null;

  const toBox = (p: Vec3, box: readonly number[]) => {
    let d = 0;
    for (let a = 0; a < 3; a++) {
      const away = Math.max(box[a] - p[a], 0, p[a] - box[a + 3]);
      d += away * away;
    }
    return d;
  };

  return (p, max = Infinity) => {
    if (!root) return null;
    let best = max * max;
    let found: { point: Vec3; triangle: number; normal: Vec3; facing: number } | null = null;
    const visit = (node: Node): void => {
      if (node.halves) {
        const [a, b] = node.halves;
        const [da, db] = [toBox(p, a.box), toBox(p, b.box)];
        const [first, second] = da <= db ? [a, b] : [b, a];
        if (Math.min(da, db) <= best * (1 + 1e-12)) visit(first);
        if (Math.max(da, db) <= best * (1 + 1e-12)) visit(second);
        return;
      }
      for (const i of node.triangles!) {
        const point = onTriangle(p, t, i * 9);
        const away: Vec3 = [p[0] - point[0], p[1] - point[1], p[2] - point[2]];
        const d = away[0] ** 2 + away[1] ** 2 + away[2] ** 2;
        const slack = best * 1e-9 + 1e-18;
        if (d > best + slack) continue;
        const normal = triangleNormal(t, i);
        const facing = Math.abs(away[0] * normal[0] + away[1] * normal[1] + away[2] * normal[2]);
        if (found && d >= best - slack && facing <= found.facing) continue;
        best = Math.min(best, d);
        found = { point, triangle: i, normal, facing };
      }
    };
    if (toBox(p, root.box) <= best) visit(root);
    const hit = found as { point: Vec3; triangle: number; normal: Vec3 } | null;
    return hit && { point: hit.point, triangle: hit.triangle, normal: hit.normal, distance: Math.hypot(p[0] - hit.point[0], p[1] - hit.point[1], p[2] - hit.point[2]) };
  };
}
