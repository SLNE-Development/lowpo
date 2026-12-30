// Convex polygons in a plane as flat [x, y, x, y, ...] lists, counter-clockwise: intersection, difference and the area
// that many of them cover together. DOM-free.

export type Polygon = number[];

export function polygonArea(p: readonly number[]): number {
  let sum = 0;
  for (let i = 0, j = p.length - 2; i < p.length; j = i, i += 2) sum += p[j] * p[i + 1] - p[i] * p[j + 1];
  return sum / 2;
}

export function polygonCentroid(p: readonly number[]): [number, number] {
  let x = 0;
  let y = 0;
  let area = 0;
  // Relative to the first corner, so that small polygons far from the origin keep their precision.
  const x0 = p[0];
  const y0 = p[1];
  for (let i = 2; i + 3 < p.length; i += 2) {
    const ax = p[i] - x0;
    const ay = p[i + 1] - y0;
    const bx = p[i + 2] - x0;
    const by = p[i + 3] - y0;
    const c = ax * by - bx * ay;
    area += c;
    x += c * (ax + bx);
    y += c * (ay + by);
  }
  if (Math.abs(area) < 1e-18) return [x0, y0];
  return [x0 + x / (3 * area), y0 + y / (3 * area)];
}

/** The part of a convex polygon on the left of the line a -> b (or on the right with `side` -1). */
export function cutPolygon(p: readonly number[], ax: number, ay: number, bx: number, by: number, side: 1 | -1 = 1): Polygon {
  const out: Polygon = [];
  const dx = (bx - ax) * side;
  const dy = (by - ay) * side;
  const n = p.length;
  if (n < 6) return out;
  let px = p[n - 2];
  let py = p[n - 1];
  let ps = dx * (py - ay) - dy * (px - ax);
  for (let i = 0; i < n; i += 2) {
    const qx = p[i];
    const qy = p[i + 1];
    const qs = dx * (qy - ay) - dy * (qx - ax);
    if (ps > 0 !== qs > 0) {
      const t = ps / (ps - qs);
      out.push(px + t * (qx - px), py + t * (qy - py));
    }
    if (qs > 0) out.push(qx, qy);
    px = qx;
    py = qy;
    ps = qs;
  }
  return out.length < 6 ? [] : withoutRepeats(out);
}

/** Corners closer than this are one: an edge without length has no sides to cut along. */
const SAME = 1e-8;

/** The polygon without corners that repeat the one before. */
function withoutRepeats(p: Polygon): Polygon {
  const n = p.length;
  let repeats = false;
  for (let i = 0, j = n - 2; i < n && !repeats; j = i, i += 2) repeats = Math.abs(p[i] - p[j]) < SAME && Math.abs(p[i + 1] - p[j + 1]) < SAME;
  if (!repeats) return p;
  const out: Polygon = [];
  for (let i = 0; i < n; i += 2) {
    const l = out.length;
    if (l === 0 || Math.abs(p[i] - out[l - 2]) >= SAME || Math.abs(p[i + 1] - out[l - 1]) >= SAME) out.push(p[i], p[i + 1]);
  }
  while (out.length > 2 && Math.abs(out[0] - out[out.length - 2]) < SAME && Math.abs(out[1] - out[out.length - 1]) < SAME) out.length -= 2;
  return out.length < 6 ? [] : out;
}

/** What two convex counter-clockwise polygons share. Empty when they only touch. */
export function intersectPolygons(a: readonly number[], b: readonly number[]): Polygon {
  let out = a as Polygon;
  for (let i = 0; i < b.length && out.length > 0; i += 2) {
    const j = (i + 2) % b.length;
    out = cutPolygon(out, b[i], b[i + 1], b[j], b[j + 1]);
  }
  return out;
}

/** The parts of the convex polygon `a` outside the convex polygon `b`, convex and without overlap. Parts below `least` area are dropped. */
export function subtractPolygon(a: readonly number[], b: readonly number[], least = 1e-12): Polygon[] {
  const parts: Polygon[] = [];
  let rest = a as Polygon;
  for (let i = 0; i < b.length && rest.length > 0; i += 2) {
    const j = (i + 2) % b.length;
    const outside = cutPolygon(rest, b[i], b[i + 1], b[j], b[j + 1], -1);
    if (outside.length > 0 && polygonArea(outside) > least) parts.push(outside);
    rest = cutPolygon(rest, b[i], b[i + 1], b[j], b[j + 1]);
  }
  // Nothing in common: the polygon stays whole instead of in slices.
  if (rest.length === 0 || polygonArea(rest) <= least) return [a as Polygon];
  return parts;
}

export type Box2 = [number, number, number, number];

export function polygonBox(p: readonly number[]): Box2 {
  const b: Box2 = [Infinity, Infinity, -Infinity, -Infinity];
  for (let i = 0; i < p.length; i += 2) {
    if (p[i] < b[0]) b[0] = p[i];
    if (p[i + 1] < b[1]) b[1] = p[i + 1];
    if (p[i] > b[2]) b[2] = p[i];
    if (p[i + 1] > b[3]) b[3] = p[i + 1];
  }
  return b;
}

export const boxesOverlap = (a: Box2, b: Box2): boolean => a[0] < b[2] && b[0] < a[2] && a[1] < b[3] && b[1] < a[3];

/** Collects convex polygons and keeps only what is not covered yet, so their area is not counted twice. */
export class PolygonUnion {
  readonly pieces: Polygon[] = [];
  private readonly boxes: Box2[] = [];
  area = 0;

  /** Adds the polygon; `limit`: with more pieces than this only the area grows (an upper bound). Returns the new pieces. */
  add(polygon: Polygon, limit = 4000): Polygon[] {
    let parts = [polygon];
    const box = polygonBox(polygon);
    if (this.pieces.length < limit) {
      for (let i = 0; i < this.pieces.length && parts.length > 0; i++) {
        if (!boxesOverlap(this.boxes[i], box)) continue;
        const next: Polygon[] = [];
        for (const part of parts) {
          if (boxesOverlap(polygonBox(part), this.boxes[i])) next.push(...subtractPolygon(part, this.pieces[i]));
          else next.push(part);
        }
        parts = next;
      }
    }
    for (const part of parts) {
      this.area += polygonArea(part);
      if (this.pieces.length < limit) {
        this.pieces.push(part);
        this.boxes.push(polygonBox(part));
      }
    }
    return parts;
  }
}
