// The filled surface where a plane cuts a model: per object the cut lines are joined into closed outlines and filled.
// Needs the geometry engine (`initManifold`). DOM-free.
import { manifoldModule } from '../modifiers/boolean';
import type { Vec3 } from '../types';
import type { SectionPlane } from './service';
import type { ModelSoup } from './soup';

export interface SectionCap {
  /** Triangles in the plane (9 numbers each), their front towards the half that is cut away. */
  triangles: Float32Array;
  /** The cut lines, 6 numbers each. */
  lines: Float32Array;
  /** m² of the filled surface; objects that overlap count each. */
  area: number;
  /** Cut lines whose outline does not close because the mesh is open there. */
  openLines: number;
  /** Outlines with a small gap, filled as if a straight line closed it. */
  closedGaps: number;
}

const dot = (a: Vec3, b: Vec3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a: Vec3, b: Vec3): Vec3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];

export function unitNormal(normal: Vec3): Vec3 {
  const length = Math.hypot(...normal);
  if (!(length > 0)) throw new Error('The normal of a section plane must not be [0, 0, 0]');
  return [normal[0] / length, normal[1] / length, normal[2] / length];
}

/** Two directions in the plane that make a right-handed system with its normal. */
export function planeAxes(n: Vec3): { u: Vec3; v: Vec3 } {
  const helper: Vec3 = Math.abs(n[1]) < 0.9 ? [0, 1, 0] : [1, 0, 0];
  const u = unitNormal(cross(helper, n));
  return { u, v: cross(n, u) };
}

export function sectionCap(soup: ModelSoup, plane: SectionPlane): SectionCap {
  const n = unitNormal(plane.normal);
  const offset = dot(n, plane.point);
  const { u, v } = planeAxes(n);
  const p = soup.positions;
  const size = soup.bounds ? Math.max(...soup.bounds.max.map((c, i) => c - soup.bounds!.min[i])) : 1;
  /** Ends of cut lines closer together than this are one point. */
  const weld = Math.max(size * 2e-6, 1e-6);

  // Cut lines per object, in plane coordinates.
  const segments = new Map<number, [number, number, number, number][]>();
  const lines: number[] = [];
  const at = (x: number, y: number): Vec3 => [0, 1, 2].map((i) => u[i] * x + v[i] * y + n[i] * offset) as Vec3;
  for (let t = 0; t < soup.count; t++) {
    const i = t * 9;
    // A corner in the plane counts as in front of it, so every triangle is cut in none or exactly two edges.
    const d = [0, 3, 6].map((k) => p[i + k] * n[0] + p[i + k + 1] * n[1] + p[i + k + 2] * n[2] - offset);
    const front = d.map((value) => value >= 0);
    if (front[0] === front[1] && front[1] === front[2]) continue;
    // Walked along the winding: the cut enters the back half on one edge and leaves it on another.
    let from: [number, number] | null = null;
    let to: [number, number] | null = null;
    for (let k = 0; k < 3; k++) {
      const next = (k + 1) % 3;
      if (front[k] === front[next]) continue;
      // Measured from the front corner either way, so both triangles at an edge get the same point.
      const [a, b] = front[k] ? [k, next] : [next, k];
      const s = d[a] / (d[a] - d[b]);
      const point = [0, 1, 2].map((c) => p[i + a * 3 + c] + (p[i + b * 3 + c] - p[i + a * 3 + c]) * s) as Vec3;
      const flat: [number, number] = [dot(point, u), dot(point, v)];
      if (front[k]) to = flat;
      else from = flat;
    }
    if (!from || !to || Math.hypot(from[0] - to[0], from[1] - to[1]) < weld * 0.5) continue;
    let list = segments.get(soup.object[t]);
    if (!list) segments.set(soup.object[t], (list = []));
    list.push([from[0], from[1], to[0], to[1]]);
    lines.push(...at(from[0], from[1]), ...at(to[0], to[1]));
  }

  const triangles: number[] = [];
  let area = 0;
  const fill = (loops: [number, number][][]) => {
    if (loops.length === 0) return;
    const m = manifoldModule();
    // Shells that overlap merge, a shell turned inwards is a hollow.
    const outline = m.CrossSection.nonZero(loops);
    try {
      if (outline.isEmpty()) return;
      area += outline.area();
      const polygons = outline.toPolygons();
      const points = polygons.flat();
      for (const triangle of m.triangulate(polygons, weld)) for (const index of triangle) triangles.push(...at(points[index][0], points[index][1]));
    } finally {
      outline.delete();
    }
  };
  const rest: Segment[] = [];
  for (const list of segments.values()) {
    const joined = joinLoops(list, weld);
    fill(joined.loops);
    rest.push(...joined.open);
  }
  // Models split by material: what is left of one object goes on in another, not always to the last digit.
  const across = joinLoops(rest, Math.max(weld, 1e-3), MAX_GAP);
  fill(across.loops);
  return { triangles: new Float32Array(triangles), lines: new Float32Array(lines), area, openLines: across.open.length, closedGaps: across.closed };
}

/** An outline is closed over a gap of at most this share of its length. */
const MAX_GAP = 0.3;

type Segment = readonly [number, number, number, number];

/**
 * Joins directed segments end to end into closed loops. `closed`: how many of them had a gap (at most `maxGap` of their
 * length) that a straight line closes; `open`: the segments that belong to no loop.
 */
export function joinLoops(segments: readonly Segment[], weld: number, maxGap = 0): { loops: [number, number][][]; open: Segment[]; closed: number } {
  // Points on a grid of the weld distance; a neighbouring cell counts too, for points next to a cell border.
  const cells = new Map<string, number>();
  const points: [number, number][] = [];
  const idOf = (x: number, y: number): number => {
    const cx = Math.round(x / weld);
    const cy = Math.round(y / weld);
    for (let dx = -1; dx <= 1; dx++) {
      for (let dy = -1; dy <= 1; dy++) {
        const id = cells.get(`${cx + dx},${cy + dy}`);
        if (id !== undefined && Math.hypot(points[id][0] - x, points[id][1] - y) <= weld) return id;
      }
    }
    points.push([x, y]);
    cells.set(`${cx},${cy}`, points.length - 1);
    return points.length - 1;
  };
  const ends = segments.map(([x0, y0, x1, y1]) => [idOf(x0, y0), idOf(x1, y1)] as const);
  const leaving = new Map<number, number[]>();
  ends.forEach(([a, b], i) => {
    if (a === b) return;
    const list = leaving.get(a);
    if (list) list.push(i);
    else leaving.set(a, [i]);
  });
  const used = new Set<number>();
  const loops: [number, number][][] = [];
  const open: Segment[] = [];
  let closed = 0;
  // Open outlines are walked from their beginning, so they stay in one piece: those first, then the closed ones.
  const balance = new Map<number, number>();
  for (const [a, b] of ends) {
    balance.set(a, (balance.get(a) ?? 0) + 1);
    balance.set(b, (balance.get(b) ?? 0) - 1);
  }
  const order = ends.map((_, i) => i).sort((a, b) => Number(balance.get(ends[b][0])! > 0) - Number(balance.get(ends[a][0])! > 0) || a - b);
  for (const start of order) {
    if (used.has(start) || ends[start][0] === ends[start][1]) continue;
    const path: number[] = [];
    // Position of each point on the path, to cut off a loop as soon as the path meets itself.
    const seen = new Map<number, number>([[ends[start][0], 0]]);
    let current: number | undefined = start;
    while (current !== undefined) {
      used.add(current);
      path.push(current);
      const end: number = ends[current][1];
      const loopStart = seen.get(end);
      if (loopStart !== undefined) {
        const loop = path.splice(loopStart);
        if (loop.length >= 3) loops.push(loop.map((i) => points[ends[i][0]]));
        for (const i of loop) if (ends[i][0] !== end) seen.delete(ends[i][0]);
      } else seen.set(end, path.length);
      current = leaving.get(end)?.find((i) => !used.has(i));
    }
    if (path.length === 0) continue;
    // The end of a wall left out where it meets another: a straight line closes what is all but closed.
    const chain = [...path.map((i) => points[ends[i][0]]), points[ends[path[path.length - 1]][1]]];
    const length = chain.reduce((sum, p, i) => (i ? sum + Math.hypot(p[0] - chain[i - 1][0], p[1] - chain[i - 1][1]) : 0), 0);
    const gap = Math.hypot(chain[0][0] - chain[chain.length - 1][0], chain[0][1] - chain[chain.length - 1][1]);
    if (chain.length >= 3 && gap <= length * maxGap) {
      loops.push(chain);
      closed++;
    } else for (const i of path) open.push(segments[i]);
  }
  return { loops, open, closed };
}
