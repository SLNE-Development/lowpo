// How far one soup can travel along a direction until it touches another (exact for flat triangles). DOM-free.
import { triTree } from './distance';
import { addScaled, cross, dot, unit, type Soup } from './soup';
import type { Vec3 } from '../types';

/** Two unit vectors perpendicular to `d` and to each other. */
export function basisOf(d: Vec3): { r: Vec3; u: Vec3 } {
  const helper: Vec3 = Math.abs(d[1]) < 0.9 ? [0, 1, 0] : [0, 0, 1];
  const r = unit(cross(helper, d));
  return { r, u: cross(d, r) };
}

export interface Contact {
  /** Travel until contact; negative when it is already beyond it. */
  travel: number;
  /** Where they touch, on the other soup. */
  point: Vec3;
  /** The triangle touched. */
  triangle: number;
}

type P2 = [number, number];

/** Convex polygon `subject` clipped to the triangle `clip` (counter-clockwise). */
function clipToTriangle(subject: P2[], clip: P2[]): P2[] {
  let out = subject;
  for (let e = 0; e < 3 && out.length > 0; e++) {
    const [ax, ay] = clip[e];
    const [bx, by] = clip[(e + 1) % 3];
    const side = (p: P2) => (bx - ax) * (p[1] - ay) - (by - ay) * (p[0] - ax);
    const next: P2[] = [];
    for (let i = 0; i < out.length; i++) {
      const p = out[i];
      const q = out[(i + 1) % out.length];
      const sp = side(p);
      const sq = side(q);
      if (sp >= 0) next.push(p);
      if ((sp > 0 && sq < 0) || (sp < 0 && sq > 0)) {
        const t = sp / (sp - sq);
        next.push([p[0] + (q[0] - p[0]) * t, p[1] + (q[1] - p[1]) * t]);
      }
    }
    out = next;
  }
  return out;
}

const area2 = (p: readonly P2[]) => {
  let sum = 0;
  for (let i = 0; i < p.length; i++) {
    const q = p[(i + 1) % p.length];
    sum += p[i][0] * q[1] - p[i][1] * q[0];
  }
  return sum;
};

export interface ClearanceOptions {
  /** Contacts with a smaller travel than this are passed over (default: none, so the outermost surface counts). */
  from?: number;
  /** Only the sides that face each other: what moves with its front, the target with the side it is approached from. */
  facing?: boolean;
}

/** The smallest travel of `moving` along `direction` (a unit vector) until it touches `target`; null if it never does. */
export function clearance(moving: Soup, target: Soup, direction: Vec3, options: ClearanceOptions = {}): Contact | null {
  const { r, u } = basisOf(direction);
  const { from = -Infinity, facing = false } = options;
  // In the frame (r, u, direction): x and y across, z along the way.
  const flat = (soup: Soup, keep: (along: number) => boolean) => {
    const out: number[] = [];
    const source: number[] = [];
    const p = soup.positions;
    for (let t = 0; t < soup.owner.length; t++) {
      const v = [0, 1, 2].map((k) => {
        const c = [p[t * 9 + k * 3], p[t * 9 + k * 3 + 1], p[t * 9 + k * 3 + 2]];
        return [dot(c, r), dot(c, u), dot(c, direction)];
      });
      // Along the way the winding tells which way it faces: r x u = direction.
      const winding = (v[1][0] - v[0][0]) * (v[2][1] - v[0][1]) - (v[1][1] - v[0][1]) * (v[2][0] - v[0][0]);
      const size = Math.max(...v.map((c) => Math.abs(c[0]) + Math.abs(c[1])), 1e-9);
      // Seen edge-on: its neighbours carry the contact.
      if (Math.abs(winding) <= 1e-12 * size * size) continue;
      if (facing && !keep(winding)) continue;
      const order = winding > 0 ? v : [v[0], v[2], v[1]];
      for (const c of order) out.push(c[0], c[1], c[2]);
      source.push(t);
    }
    return { positions: Float64Array.from(out), source };
  };
  const a = flat(moving, (w) => w > 0);
  const b = flat(target, (w) => w < 0);
  if (a.source.length === 0 || b.source.length === 0) return null;
  const ta = triTree(a.positions);
  const tb = triTree(b.positions);
  const heightOf = (p: Float64Array, t: number) => {
    const o = t * 9;
    const [x0, y0, z0] = [p[o], p[o + 1], p[o + 2]];
    const [x1, y1, z1] = [p[o + 3] - x0, p[o + 4] - y0, p[o + 5] - z0];
    const [x2, y2, z2] = [p[o + 6] - x0, p[o + 7] - y0, p[o + 8] - z0];
    const det = x1 * y2 - x2 * y1;
    return (x: number, y: number) => {
      const s = ((x - x0) * y2 - x2 * (y - y0)) / det;
      const t2 = (x1 * (y - y0) - (x - x0) * y1) / det;
      return z0 + s * z1 + t2 * z2;
    };
  };
  const loop = (p: Float64Array, t: number): P2[] => [0, 1, 2].map((k) => [p[t * 9 + k * 3], p[t * 9 + k * 3 + 1]]);
  let best: { travel: number; x: number; y: number; z: number; triangle: number } | null = null;
  const stack: [number, number][] = [[0, 0]];
  while (stack.length > 0) {
    const [i, j] = stack.pop()!;
    const [oa, ob] = [i * 6, j * 6];
    const [ba, bb] = [ta.bounds, tb.bounds];
    if (ba[oa] >= bb[ob + 3] || bb[ob] >= ba[oa + 3] || ba[oa + 1] >= bb[ob + 4] || bb[ob + 1] >= ba[oa + 4]) continue;
    // The travel lies between these two whatever the triangles are.
    if (best && bb[ob + 2] - ba[oa + 5] >= best.travel) continue;
    if (bb[ob + 5] - ba[oa + 2] < from) continue;
    const leafA = ta.left[i] < 0;
    const leafB = tb.left[j] < 0;
    if (!leafA && (leafB || ta.bounds[oa + 3] - ta.bounds[oa] >= tb.bounds[ob + 3] - tb.bounds[ob])) {
      stack.push([ta.left[i], j], [ta.right[i], j]);
      continue;
    }
    if (!leafB) {
      stack.push([i, tb.left[j]], [i, tb.right[j]]);
      continue;
    }
    for (let x = 0; x < ta.count[i]; x++) {
      const s = ta.order[ta.first[i] + x];
      const loopA = loop(a.positions, s);
      const heightA = heightOf(a.positions, s);
      for (let y = 0; y < tb.count[j]; y++) {
        const t = tb.order[tb.first[j] + y];
        const loopB = loop(b.positions, t);
        const shared = clipToTriangle(loopA, loopB);
        // Only meeting along an edge is passing by, not touching.
        if (shared.length < 3 || area2(shared) <= 1e-9 * Math.min(area2(loopA), area2(loopB))) continue;
        const heightB = heightOf(b.positions, t);
        for (const [px, py] of shared) {
          const z = heightB(px, py);
          const travel = z - heightA(px, py);
          if (travel < from || (best && travel >= best.travel)) continue;
          best = { travel, x: px, y: py, z, triangle: t };
        }
      }
    }
  }
  if (!best) return null;
  const { x, y, z } = best;
  return { travel: best.travel, point: addScaled(addScaled([r[0] * x, r[1] * x, r[2] * x], u, y), direction, z), triangle: b.source[best.triangle] };
}
