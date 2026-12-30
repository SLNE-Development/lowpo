// Flat outlines: cleaning, nesting into shapes with holes, and triangulation that uses only the outline's own points
// (so caps close with the sides without extra vertices). DOM-free, deterministic.

export type Vec2 = readonly [number, number];

/** One filled region: the outer contour counter-clockwise, the holes clockwise. */
export interface Shape2D {
  readonly outer: readonly Vec2[];
  readonly holes: readonly (readonly Vec2[])[];
}

/** Signed area; positive = counter-clockwise (y up). */
export function polygonArea(points: readonly Vec2[]): number {
  let sum = 0;
  for (let i = 0; i < points.length; i++) {
    const [a, b] = [points[i], points[(i + 1) % points.length]];
    sum += a[0] * b[1] - b[0] * a[1];
  }
  return sum / 2;
}

export const shapeArea = (shape: Shape2D): number => Math.abs(polygonArea(shape.outer)) - shape.holes.reduce((sum, hole) => sum + Math.abs(polygonArea(hole)), 0);

const extentOf = (points: readonly Vec2[]) => points.reduce((m, p) => Math.max(m, Math.abs(p[0]), Math.abs(p[1])), 0);

/** The contour without repeated points (also a last one that repeats the first of a closed contour). */
export function cleanContour(points: readonly Vec2[], closed = true): Vec2[] {
  const eps = 1e-9 * Math.max(1, extentOf(points));
  const same = (a: Vec2, b: Vec2) => Math.hypot(a[0] - b[0], a[1] - b[1]) <= eps;
  const out: Vec2[] = [];
  for (const p of points) if (out.length === 0 || !same(out[out.length - 1], p)) out.push([p[0] + 0, p[1] + 0]);
  while (closed && out.length > 1 && same(out[0], out[out.length - 1])) out.pop();
  return out;
}

const cross = (a: Vec2, b: Vec2, c: Vec2) => (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);

/** Whether the segments ab and cd cross or touch anywhere but in a common end. */
function segmentsMeet(a: Vec2, b: Vec2, c: Vec2, d: Vec2, eps: number): boolean {
  if (Math.max(a[0], b[0]) < Math.min(c[0], d[0]) - eps || Math.max(c[0], d[0]) < Math.min(a[0], b[0]) - eps) return false;
  if (Math.max(a[1], b[1]) < Math.min(c[1], d[1]) - eps || Math.max(c[1], d[1]) < Math.min(a[1], b[1]) - eps) return false;
  const [la, lc] = [Math.hypot(b[0] - a[0], b[1] - a[1]) || 1, Math.hypot(d[0] - c[0], d[1] - c[1]) || 1];
  // Distances of the ends from the other line.
  const [d1, d2, d3, d4] = [cross(a, b, c) / la, cross(a, b, d) / la, cross(c, d, a) / lc, cross(c, d, b) / lc];
  if (((d1 > eps && d2 < -eps) || (d1 < -eps && d2 > eps)) && ((d3 > eps && d4 < -eps) || (d3 < -eps && d4 > eps))) return true;
  // An end lying on the other segment (T contact, overlap).
  const on = (p: Vec2, s: Vec2, e: Vec2, distance: number, length: number) => {
    if (Math.abs(distance) > eps) return false;
    const t = ((p[0] - s[0]) * (e[0] - s[0]) + (p[1] - s[1]) * (e[1] - s[1])) / length;
    return t > eps && t < length - eps;
  };
  return on(c, a, b, d1, la) || on(d, a, b, d2, la) || on(a, c, d, d3, lc) || on(b, c, d, d4, lc);
}

/** The first place where contours cross or touch themselves or each other, or null. */
export function contourCrossing(contours: readonly (readonly Vec2[])[]): Vec2 | null {
  const eps = 1e-9 * Math.max(1e-3, ...contours.map(extentOf));
  const segments = contours.flatMap((contour, c) => contour.map((p, i) => ({ a: p, b: contour[(i + 1) % contour.length], c, i, n: contour.length })));
  // Sweep over x: only segments whose x ranges overlap are compared.
  const order = segments.map((s) => ({ ...s, min: Math.min(s.a[0], s.b[0]), max: Math.max(s.a[0], s.b[0]) })).sort((p, q) => p.min - q.min);
  for (let i = 0; i < order.length; i++) {
    for (let k = i + 1; k < order.length && order[k].min <= order[i].max + eps; k++) {
      const [s, t] = [order[i], order[k]];
      const neighbours = s.c === t.c && ((s.i + 1) % s.n === t.i || (t.i + 1) % t.n === s.i);
      if (neighbours) {
        // Neighbours share a point; they only clash when one folds back over the other.
        const [p, q] = (s.i + 1) % s.n === t.i ? [s, t] : [t, s];
        const back = (q.b[0] - p.b[0]) * (p.a[0] - p.b[0]) + (q.b[1] - p.b[1]) * (p.a[1] - p.b[1]) > 0;
        if (back && Math.abs(cross(p.a, p.b, q.b)) <= eps * Math.hypot(p.b[0] - p.a[0], p.b[1] - p.a[1])) return p.b;
        continue;
      }
      if (segmentsMeet(s.a, s.b, t.a, t.b, eps)) return [(t.a[0] + t.b[0]) / 2, (t.a[1] + t.b[1]) / 2];
      if ((s.a[0] === t.a[0] && s.a[1] === t.a[1]) || (s.b[0] === t.a[0] && s.b[1] === t.a[1])) return t.a;
    }
  }
  return null;
}

export function pointInPolygon(p: Vec2, polygon: readonly Vec2[]): boolean {
  let inside = false;
  for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
    const [a, b] = [polygon[i], polygon[j]];
    if (a[1] > p[1] !== b[1] > p[1] && p[0] < ((b[0] - a[0]) * (p[1] - a[1])) / (b[1] - a[1]) + a[0]) inside = !inside;
  }
  return inside;
}

export type FillRule = 'nonzero' | 'evenodd';

const oriented = (points: readonly Vec2[], ccw: boolean): readonly Vec2[] => (polygonArea(points) > 0 === ccw ? points : [...points].reverse());

/**
 * Contours that do not cross each other as shapes with holes, by the fill rule (nesting depth, or for "nonzero" the
 * winding: a contour inside another that runs the same way fills nothing new and is dropped).
 */
export function nestContours(contours: readonly (readonly Vec2[])[], rule: FillRule): Shape2D[] {
  const items = contours.map((points) => ({ points, area: polygonArea(points) })).filter((c) => c.points.length >= 3 && Math.abs(c.area) > 1e-14);
  // Every contour's surroundings, largest first.
  const parents = items.map((c, i) => items.flatMap((o, k) => (k !== i && Math.abs(o.area) > Math.abs(c.area) && pointInPolygon(innerPoint(c.points), o.points) ? [k] : [])));
  const filled = (list: readonly number[]) => (rule === 'evenodd' ? list.length % 2 === 1 : list.reduce((sum, k) => sum + Math.sign(items[k].area), 0) !== 0);
  const outers: { index: number; holes: (readonly Vec2[])[] }[] = [];
  const holes: number[] = [];
  items.forEach((_, i) => {
    const [around, within] = [filled(parents[i]), filled([...parents[i], i])];
    if (around === within) return;
    if (within) outers.push({ index: i, holes: [] });
    else holes.push(i);
  });
  for (const h of holes) {
    // The smallest filled contour around it.
    const owner = outers.filter((o) => parents[h].includes(o.index)).sort((a, b) => Math.abs(items[a.index].area) - Math.abs(items[b.index].area))[0];
    owner?.holes.push(oriented(items[h].points, false));
  }
  return outers.map((o) => ({ outer: oriented(items[o.index].points, true), holes: o.holes }));
}

/** A point inside a simple polygon. */
function innerPoint(points: readonly Vec2[]): Vec2 {
  const ccw = polygonArea(points) > 0;
  // An ear's centroid lies inside; the lowest leftmost corner is always convex.
  let k = 0;
  points.forEach((p, i) => {
    if (p[0] < points[k][0] || (p[0] === points[k][0] && p[1] < points[k][1])) k = i;
  });
  const n = points.length;
  const [a, b, c] = [points[(k + n - 1) % n], points[k], points[(k + 1) % n]];
  // The corner inside the triangle farthest from ac limits how deep the triangle is empty.
  let best: Vec2 | null = null;
  let depth = -1;
  const s = ccw ? 1 : -1;
  for (let i = 0; i < n; i++) {
    const p = points[i];
    if (p === a || p === b || p === c) continue;
    if (s * cross(a, b, p) > 0 && s * cross(b, c, p) > 0 && s * cross(c, a, p) > 0) {
      const d = s * cross(c, a, p);
      if (d > depth) [best, depth] = [p, d];
    }
  }
  if (best) return [(b[0] + best[0]) / 2, (b[1] + best[1]) / 2];
  return [(a[0] + b[0] + c[0]) / 3, (a[1] + b[1] + c[1]) / 3];
}

/** A shape from an outline and holes in any direction. Throws a readable error when they cross or do not nest. */
export function makeShape(outer: readonly Vec2[], holes: readonly (readonly Vec2[])[] = [], what = 'The outline'): Shape2D {
  const contour = cleanContour(outer);
  const inner = holes.map((hole) => cleanContour(hole));
  const flat = (points: readonly Vec2[]) => points.length < 3 || Math.abs(polygonArea(points)) < 1e-14;
  const crossing = contour.length < 3 ? null : contourCrossing([contour, ...inner]);
  if (crossing) throw new Error(`${what} crosses or touches itself${inner.length > 0 ? ' or a hole' : ''} near (${crossing.map((v) => Number(v.toFixed(4))).join(', ')})`);
  if (flat(contour)) throw new Error(`${what} needs at least 3 points that enclose an area`);
  const thin = inner.findIndex(flat);
  if (thin >= 0) throw new Error(`Hole ${thin} needs at least 3 points that enclose an area`);
  inner.forEach((hole, i) => {
    if (!pointInPolygon(innerPoint(hole), contour)) throw new Error(`Hole ${i} lies outside the outline`);
    inner.forEach((other, k) => {
      if (k !== i && pointInPolygon(innerPoint(hole), other)) throw new Error(`Hole ${i} lies inside hole ${k}`);
    });
  });
  return { outer: oriented(contour, true), holes: inner.map((hole) => oriented(hole, false)) };
}

/**
 * Triangles (index triples into the outer contour followed by the holes) that fill the shape, counter-clockwise, using
 * no other points. Holes are joined to the outline by bridges, the result is cut ear by ear and its diagonals flipped
 * towards well-shaped triangles.
 */
export function triangulateShape(shape: Shape2D): number[][] {
  const points: Vec2[] = [...shape.outer];
  let ring = shape.outer.map((_, i) => i);
  const holes = shape.holes.map((hole) => {
    const start = points.length;
    points.push(...hole);
    return hole.map((_, i) => start + i);
  });
  const scale = Math.max(1e-9, extentOf(points.map((p) => [p[0] - points[0][0], p[1] - points[0][1]])));
  const eps = 1e-12 * scale * scale;

  // Rightmost hole first: it can always see something of the outline or of a hole that is joined already.
  const right = (hole: readonly number[]) => hole.reduce((m, v) => (points[v][0] > points[m][0] ? v : m), hole[0]);
  const waiting = holes.map((ids) => ({ ids, tip: right(ids) })).sort((a, b) => points[b.tip][0] - points[a.tip][0] || a.tip - b.tip);
  while (waiting.length > 0) {
    const { ids, tip } = waiting.shift()!;
    const from = points[tip];
    const at = ring.map((_, i) => i).sort((a, b) => dist2(points[ring[a]], from) - dist2(points[ring[b]], from) || a - b);
    const others = [ids, ...waiting.map((w) => w.ids)];
    const spot = at.find((i) => {
      const v = ring[i];
      const [before, after] = [points[ring[(i + ring.length - 1) % ring.length]], points[ring[(i + 1) % ring.length]]];
      const p = points[v];
      // The bridge has to leave the corner towards the inside.
      const convex = cross(before, p, after) > 0;
      const [s, t] = [cross(before, p, from) > eps, cross(p, after, from) > eps];
      if (convex ? !(s && t) : !(s || t)) return false;
      const free = (list: readonly number[]) =>
        list.every((a, k) => {
          const b = list[(k + 1) % list.length];
          if (a === v || b === v || a === tip || b === tip) {
            // Edges at the ends of the bridge only matter when their far end lies on it.
            const far = a === v || a === tip ? b : a;
            return far === v || far === tip || !onSegment(points[far], p, from, eps);
          }
          return !blocks(points[a], points[b], p, from, eps);
        });
      return free(ring) && others.every(free);
    });
    if (spot === undefined) throw new Error('The holes of the outline could not be joined to it (do they cross?)');
    const start = ids.indexOf(tip);
    const loop = [...ids.slice(start), ...ids.slice(0, start)];
    ring = [...ring.slice(0, spot + 1), ...loop, tip, ring[spot], ...ring.slice(spot + 1)];
  }

  const triangles: number[][] = [];
  const n = ring.length;
  const next = ring.map((_, i) => (i + 1) % n);
  const prev = ring.map((_, i) => (i + n - 1) % n);
  const isEar = (i: number): boolean => {
    const [ia, ib, ic] = [ring[prev[i]], ring[i], ring[next[i]]];
    const [a, b, c] = [points[ia], points[ib], points[ic]];
    if (cross(a, b, c) <= eps) return false;
    const [minX, maxX, minY, maxY] = [Math.min(a[0], b[0], c[0]), Math.max(a[0], b[0], c[0]), Math.min(a[1], b[1], c[1]), Math.max(a[1], b[1], c[1])];
    for (let k = next[next[i]]; k !== prev[i]; k = next[k]) {
      const id = ring[k];
      if (id === ia || id === ib || id === ic) continue;
      const q = points[id];
      if (q[0] < minX || q[0] > maxX || q[1] < minY || q[1] > maxY) continue;
      if (cross(a, b, q) >= -eps && cross(b, c, q) >= -eps && cross(c, a, q) >= -eps) return false;
    }
    return true;
  };
  let left = n;
  let i = 0;
  let stuck = 0;
  while (left > 3) {
    if (isEar(i)) {
      triangles.push([ring[prev[i]], ring[i], ring[next[i]]]);
      next[prev[i]] = next[i];
      prev[next[i]] = prev[i];
      left--;
      stuck = 0;
      // Skipping one corner keeps the triangles from fanning out of a single point.
      i = next[next[i]];
    } else {
      i = next[i];
      if (++stuck > left) throw new Error('The outline could not be filled (does it cross or touch itself?)');
    }
  }
  triangles.push([ring[prev[i]], ring[i], ring[next[i]]]);
  flipDiagonals(points, triangles, eps);
  const area = triangles.reduce((sum, [a, b, c]) => sum + cross(points[a], points[b], points[c]) / 2, 0);
  const expected = shapeArea(shape);
  if (Math.abs(area - expected) > 1e-6 * Math.max(expected, 1e-12)) throw new Error('The outline could not be filled (does it cross or touch itself?)');
  return triangles;
}

const dist2 = (a: Vec2, b: Vec2) => (a[0] - b[0]) ** 2 + (a[1] - b[1]) ** 2;

function onSegment(q: Vec2, a: Vec2, b: Vec2, eps: number): boolean {
  if (Math.abs(cross(a, b, q)) > eps) return false;
  const t = (q[0] - a[0]) * (b[0] - a[0]) + (q[1] - a[1]) * (b[1] - a[1]);
  return t > 0 && t < dist2(a, b);
}

/** Whether edge ab cuts or touches the bridge pq (which shares none of its indices). */
function blocks(a: Vec2, b: Vec2, p: Vec2, q: Vec2, eps: number): boolean {
  const [d1, d2] = [cross(p, q, a), cross(p, q, b)];
  const [d3, d4] = [cross(a, b, p), cross(a, b, q)];
  if (((d1 > eps && d2 < -eps) || (d1 < -eps && d2 > eps)) && ((d3 > eps && d4 < -eps) || (d3 < -eps && d4 > eps))) return true;
  return onSegment(a, p, q, eps) || onSegment(b, p, q, eps) || onSegment(p, a, b, eps) || onSegment(q, a, b, eps);
}

/** Flips inner edges until the two triangles at each have their smallest angle as large as possible (Delaunay). */
function flipDiagonals(points: readonly Vec2[], triangles: number[][], eps: number): void {
  const key = (a: number, b: number) => (a < b ? a * 0x4000000 + b : b * 0x4000000 + a);
  const owners = new Map<number, number[]>();
  triangles.forEach((t, f) => {
    for (let i = 0; i < 3; i++) {
      const k = key(t[i], t[(i + 1) % 3]);
      const list = owners.get(k);
      if (list) list.push(f);
      else owners.set(k, [f]);
    }
  });
  const queue = [...owners].filter(([, list]) => list.length === 2).map(([k]) => k);
  let budget = queue.length * 20 + 100;
  while (queue.length > 0 && budget-- > 0) {
    const k = queue.pop()!;
    const list = owners.get(k);
    if (!list || list.length !== 2) continue;
    const [f, g] = list;
    const i = triangles[f].findIndex((v, n) => key(v, triangles[f][(n + 1) % 3]) === k);
    const [a, b, c] = [triangles[f][i], triangles[f][(i + 1) % 3], triangles[f][(i + 2) % 3]];
    const d = triangles[g].find((v) => v !== a && v !== b);
    if (d === undefined || d === c || owners.has(key(c, d))) continue;
    const [A, B, C, D] = [points[a], points[b], points[c], points[d]];
    // Only a strictly convex quad can take the other diagonal.
    if (cross(C, A, D) <= eps || cross(D, B, C) <= eps) continue;
    const angle = (p: Vec2, q: Vec2, r: Vec2) => Math.atan2(Math.abs(cross(p, q, r)), (q[0] - p[0]) * (r[0] - p[0]) + (q[1] - p[1]) * (r[1] - p[1]));
    if (angle(C, A, B) + angle(D, A, B) <= Math.PI + 1e-9) continue;
    triangles[f] = [c, a, d];
    triangles[g] = [d, b, c];
    owners.delete(k);
    owners.set(key(c, d), [f, g]);
    const swap = (p: number, q: number, from: number, to: number) => {
      const e = key(p, q);
      const l = owners.get(e)!;
      l[l.indexOf(from)] = to;
      if (l.length === 2) queue.push(e);
    };
    // Edge a-d moves from g to f, edge b-c from f to g; the other two stay.
    swap(a, d, g, f);
    swap(b, c, f, g);
    for (const e of [key(c, a), key(d, b)]) if (owners.get(e)!.length === 2) queue.push(e);
  }
}

// ---- Ready-made outlines -------------------------------------------------------------------------

/** Points of a circular arc from `a0` to `a1` (radians), both ends included. */
export function arcPoints(cx: number, cy: number, rx: number, ry: number, a0: number, a1: number, steps: number): Vec2[] {
  return Array.from({ length: steps + 1 }, (_, i): Vec2 => {
    const a = a0 + ((a1 - a0) * i) / steps;
    return [cx + rx * Math.cos(a), cy + ry * Math.sin(a)];
  });
}

export const circlePoints = (radius: number, segments: number, cx = 0, cy = 0): Vec2[] => arcPoints(cx, cy, radius, radius, 0, 2 * Math.PI, segments).slice(0, -1);

/** A rectangle, counter-clockwise from its lower left corner. */
export const rectPoints = (x0: number, y0: number, x1: number, y1: number): Vec2[] => [[x0, y0], [x1, y0], [x1, y1], [x0, y1]];

/** A rectangle with round corners (`steps` 1 = chamfered), counter-clockwise. */
export function roundRectPoints(x0: number, y0: number, x1: number, y1: number, radius: number, steps: number): Vec2[] {
  const r = Math.min(radius, (x1 - x0) / 2, (y1 - y0) / 2);
  if (!(r > 0)) return rectPoints(x0, y0, x1, y1);
  const h = Math.PI / 2;
  return cleanContour([
    ...arcPoints(x1 - r, y0 + r, r, r, -h, 0, steps),
    ...arcPoints(x1 - r, y1 - r, r, r, 0, h, steps),
    ...arcPoints(x0 + r, y1 - r, r, r, h, 2 * h, steps),
    ...arcPoints(x0 + r, y0 + r, r, r, 2 * h, 3 * h, steps),
  ]);
}

/** The curve over an opening from (x1, y) back to (x0, y), `rise` high (a circular arc; at most a half circle), ends included. */
export function archPoints(x0: number, x1: number, y: number, rise: number, steps: number): Vec2[] {
  const half = (x1 - x0) / 2;
  if (rise > half + 1e-9) throw new Error(`An arch over ${x1 - x0} m can rise at most ${half} m (a half circle), not ${rise} m`);
  const radius = (half * half + rise * rise) / (2 * rise);
  const start = Math.asin(Math.min(1, half / radius));
  const points = arcPoints((x0 + x1) / 2, y + rise - radius, radius, radius, Math.PI / 2 - start, Math.PI / 2 + start, steps);
  // The ends exactly on the springing line, so that they meet the jambs.
  points[0] = [x1, y];
  points[steps] = [x0, y];
  return points;
}
