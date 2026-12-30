// The clear size of openings (doors, windows, gaps): what is in the way is projected along the direction one goes
// through, and the largest free rectangle around a point is measured in that picture. DOM-free.
import { addScaled, cross, dot, unit, type Soup } from './soup';
import type { Vec3 } from '../types';

type P2 = [number, number];

export interface OpeningFrame {
  /** The way through, along the width and along the height (unit vectors). */
  direction: Vec3;
  right: Vec3;
  up: Vec3;
}

export function openingFrame(direction: Vec3): OpeningFrame {
  const d = unit(direction);
  const vertical = Math.abs(d[1]) > 0.999;
  const guide: Vec3 = vertical ? [0, 0, 1] : [0, 1, 0];
  const up = unit(addScaled(guide, d, -dot(guide, d)));
  return { direction: d, right: cross(up, d), up };
}

/** A convex polygon cut to `side(p) >= 0`. */
function cut<T extends readonly number[]>(polygon: T[], side: (p: T) => number, mix: (p: T, q: T, t: number) => T): T[] {
  const out: T[] = [];
  for (let i = 0; i < polygon.length; i++) {
    const p = polygon[i];
    const q = polygon[(i + 1) % polygon.length];
    const sp = side(p);
    const sq = side(q);
    if (sp >= 0) out.push(p);
    if ((sp > 0 && sq < 0) || (sp < 0 && sq > 0)) out.push(mix(p, q, sp / (sp - sq)));
  }
  return out;
}

const mix3 = (p: Vec3, q: Vec3, t: number): Vec3 => [p[0] + (q[0] - p[0]) * t, p[1] + (q[1] - p[1]) * t, p[2] + (q[2] - p[2]) * t];
const mix2 = (p: P2, q: P2, t: number): P2 => [p[0] + (q[0] - p[0]) * t, p[1] + (q[1] - p[1]) * t];

/** The triangles as seen along the frame's direction, relative to `origin`; with `depth` only what lies within half of it on either side. */
function project(soup: Soup, frame: OpeningFrame, origin: Vec3, depth?: number): P2[][] {
  const out: P2[][] = [];
  const p = soup.positions;
  for (let t = 0; t < soup.owner.length; t++) {
    let loop = [0, 1, 2].map((k): Vec3 => {
      const v = [p[t * 9 + k * 3] - origin[0], p[t * 9 + k * 3 + 1] - origin[1], p[t * 9 + k * 3 + 2] - origin[2]];
      return [dot(v, frame.right), dot(v, frame.up), dot(v, frame.direction)];
    });
    if (depth !== undefined) {
      loop = cut(loop, (v) => v[2] + depth / 2, mix3);
      loop = cut(loop, (v) => depth / 2 - v[2], mix3);
    }
    if (loop.length > 0) out.push(loop.map((v): P2 => [v[0], v[1]]));
  }
  return out;
}

export interface Rect {
  left: number;
  right: number;
  bottom: number;
  top: number;
}

export interface Opening {
  frame: OpeningFrame;
  point: Vec3;
  /** Free above and below the point / to its left and right; null: open on that side. */
  below: number | null;
  above: number | null;
  left: number | null;
  right: number | null;
  /** The largest free rectangle around the point, relative to it. A side without an end is cut at the end of the geometry. */
  rect: Rect;
  figure?: { fits: boolean; /** Relative to the point: where it stands. */ bottom: number | null; /** Clear width over the height of the figure, clear height over its width. */ width: number; height: number };
}

const EPS = 1e-6;
const MAX_BANDS = 512;

/** Null when something covers the point. */
export function measureOpening(soup: Soup, point: Vec3, direction: Vec3, options: { depth?: number; figure?: { width: number; height: number } } = {}): Opening | null {
  const frame = openingFrame(direction);
  const polygons = project(soup, frame, point, options.depth);
  const box = { left: 0, right: 0, bottom: 0, top: 0 };
  let below = -Infinity;
  let above = Infinity;
  let leftOf = -Infinity;
  let rightOf = Infinity;
  for (const polygon of polygons) {
    const column: number[] = [];
    const row: number[] = [];
    for (let i = 0; i < polygon.length; i++) {
      const [ax, ay] = polygon[i];
      const [bx, by] = polygon[(i + 1) % polygon.length];
      box.left = Math.min(box.left, ax);
      box.right = Math.max(box.right, ax);
      box.bottom = Math.min(box.bottom, ay);
      box.top = Math.max(box.top, ay);
      if ((ax <= 0 && bx >= 0) || (ax >= 0 && bx <= 0)) column.push(...(ax === bx ? [ay, by] : [ay + ((by - ay) * ax) / (ax - bx)]));
      if ((ay <= 0 && by >= 0) || (ay >= 0 && by <= 0)) row.push(...(ay === by ? [ax, bx] : [ax + ((bx - ax) * ay) / (ay - by)]));
    }
    if (column.length > 0) {
      const low = Math.min(...column);
      const high = Math.max(...column);
      if (low < -EPS && high > EPS) return null;
      if (high <= EPS) below = Math.max(below, high);
      else above = Math.min(above, low);
    }
    if (row.length > 0) {
      const low = Math.min(...row);
      const high = Math.max(...row);
      if (low < -EPS && high > EPS) return null;
      if (high <= EPS) leftOf = Math.max(leftOf, high);
      else rightOf = Math.min(rightOf, low);
    }
  }
  const bottom = Number.isFinite(below) ? below : box.bottom;
  const top = Number.isFinite(above) ? above : box.top;

  // Bands between the heights where something begins or ends; a slanted edge is followed in steps.
  const shapes = polygons.flatMap((loop) => {
    const ys = loop.map((v) => v[1]);
    let low = Math.min(...ys);
    let high = Math.max(...ys);
    if (high <= bottom + EPS || low >= top - EPS) return [];
    // A sheet seen from its edge still stands in the way.
    const flat = high - low < EPS;
    if (flat) [low, high] = [low - EPS, high + EPS];
    return [{ loop, low, high, flat }];
  });
  const cuts = new Set<number>([bottom, top]);
  const add = (y: number) => y > bottom && y < top && cuts.add(Math.round(y * 1e7) / 1e7);
  for (const shape of shapes) if (cuts.size < MAX_BANDS * 4) [shape.low, shape.high, ...shape.loop.map((v) => v[1])].forEach(add);
  for (let i = 1; i < MAX_BANDS; i++) add(bottom + ((top - bottom) * i) / MAX_BANDS);
  const levels = [...cuts].sort((a, b) => a - b);
  const bands = levels.slice(1).map((high, i) => ({ low: levels[i], high, left: box.left, right: box.right }));
  for (const { loop, low, high, flat } of shapes) {
    for (let i = firstBand(levels, low); i < bands.length && bands[i].low < high - EPS / 10; i++) {
      const band = bands[i];
      const part = flat ? loop : cut(cut(loop, (v) => v[1] - band.low, mix2), (v) => band.high - v[1], mix2);
      if (part.length === 0) continue;
      const xs = part.map((v) => v[0]);
      const min = Math.min(...xs);
      const max = Math.max(...xs);
      if (max <= EPS) band.left = Math.max(band.left, max);
      else if (min >= -EPS) band.right = Math.min(band.right, min);
      else band.left = band.right = 0;
    }
  }

  let rect: Rect = { left: 0, right: 0, bottom: 0, top: 0 };
  const size = (r: Rect) => (r.right - r.left) * (r.top - r.bottom);
  const home = Math.max(0, bands.findIndex((b) => b.low <= EPS && b.high >= -EPS));
  if (bands.length > 0) {
    for (let from = home, left = -Infinity, right = Infinity; from >= 0; from--) {
      left = Math.max(left, bands[from].left);
      right = Math.min(right, bands[from].right);
      if (right - left <= 0) break;
      for (let to = home, l = left, r = right; to < bands.length; to++) {
        l = Math.max(l, bands[to].left);
        r = Math.min(r, bands[to].right);
        if (r - l <= 0) break;
        const candidate = { left: l, right: r, bottom: bands[from].low, top: bands[to].high };
        if (size(candidate) > size(rect)) rect = candidate;
      }
    }
  }
  const result: Opening = {
    frame,
    point,
    below: Number.isFinite(below) ? -below + 0 : null,
    above: Number.isFinite(above) ? above : null,
    left: Number.isFinite(leftOf) ? -leftOf + 0 : null,
    right: Number.isFinite(rightOf) ? rightOf : null,
    rect,
  };
  if (options.figure) result.figure = fit(bands, options.figure);
  return result;
}

function firstBand(levels: readonly number[], y: number): number {
  let low = 0;
  let high = levels.length - 1;
  while (low < high) {
    const mid = (low + high + 1) >> 1;
    if (levels[mid] <= y + EPS / 10) low = mid;
    else high = mid - 1;
  }
  return low;
}

function fit(bands: readonly { low: number; high: number; left: number; right: number }[], figure: { width: number; height: number }): NonNullable<Opening['figure']> {
  let width = 0;
  let height = 0;
  let bottom: number | null = null;
  for (let from = 0; from < bands.length; from++) {
    let left = -Infinity;
    let right = Infinity;
    let measured = false;
    for (let to = from; to < bands.length; to++) {
      left = Math.max(left, bands[to].left);
      right = Math.min(right, bands[to].right);
      const wide = right - left;
      if (wide <= 0) break;
      const tall = bands[to].high - bands[from].low;
      const enough = wide >= figure.width - EPS * 4;
      if (enough) height = Math.max(height, tall);
      if (!measured && tall >= figure.height - EPS * 4) {
        measured = true;
        width = Math.max(width, wide);
        if (enough) bottom ??= bands[from].low;
      }
      if (measured && !enough) break;
    }
  }
  return { fits: bottom !== null, bottom, width, height };
}

const GRID = 320;

/**
 * Points inside the openings of a wall seen along `direction`: areas free of geometry that are closed to the left, to the
 * right and above (a door may be open below). Largest first; anything narrower or lower than `minSize` is left out.
 */
export function findOpenings(soup: Soup, direction: Vec3, minSize: number): Vec3[] {
  const frame = openingFrame(direction);
  const polygons = project(soup, frame, [0, 0, 0]);
  const xs = polygons.flatMap((loop) => loop.map((v) => v[0]));
  const ys = polygons.flatMap((loop) => loop.map((v) => v[1]));
  const [x0, x1, y0, y1] = [minOf(xs), maxOf(xs), minOf(ys), maxOf(ys)];
  const cell = Math.max((x1 - x0) / GRID, (y1 - y0) / GRID, 1e-4);
  const w = Math.max(1, Math.ceil((x1 - x0) / cell - 1e-9));
  const h = Math.max(1, Math.ceil((y1 - y0) / cell - 1e-9));
  const blocked = new Uint8Array(w * h);
  for (const loop of polygons) {
    const low = Math.max(0, Math.ceil((minOf(loop.map((v) => v[1])) - y0) / cell - 0.5));
    const high = Math.min(h - 1, Math.floor((maxOf(loop.map((v) => v[1])) - y0) / cell - 0.5));
    for (let row = low; row <= high; row++) {
      const y = y0 + (row + 0.5) * cell;
      const hits: number[] = [];
      loop.forEach(([ax, ay], i) => {
        const [bx, by] = loop[(i + 1) % loop.length];
        if (ay === by) {
          if (ay === y) hits.push(ax, bx);
        } else if ((ay <= y && by >= y) || (ay >= y && by <= y)) hits.push(ax + ((bx - ax) * (y - ay)) / (by - ay));
      });
      if (hits.length === 0) continue;
      const from = Math.max(0, Math.ceil((Math.min(...hits) - x0) / cell - 0.5 - 1e-9));
      const to = Math.min(w - 1, Math.floor((Math.max(...hits) - x0) / cell - 0.5 + 1e-9));
      for (let col = from; col <= to; col++) blocked[row * w + col] = 1;
    }
  }
  // Distance of every free cell to the nearest blocked one (or the border), in cells.
  const depth = new Int32Array(w * h).fill(-1);
  let ring: number[] = [];
  const neighbours = (c: number): number[] => {
    const col = c % w;
    const row = (c - col) / w;
    const out: number[] = [];
    if (col > 0) out.push(c - 1);
    if (col < w - 1) out.push(c + 1);
    if (row > 0) out.push(c - w);
    if (row < h - 1) out.push(c + w);
    return out;
  };
  for (let c = 0; c < blocked.length; c++) {
    if (blocked[c]) depth[c] = 0;
    else {
      const col = c % w;
      const row = (c - col) / w;
      if (neighbours(c).some((n) => blocked[n]) || col === 0 || col === w - 1 || row === h - 1 || row === 0) {
        depth[c] = 1;
        ring.push(c);
      }
    }
  }
  for (let d = 2; ring.length > 0; d++) {
    const next: number[] = [];
    for (const c of ring) {
      for (const n of neighbours(c)) {
        if (depth[n] >= 0) continue;
        depth[n] = d;
        next.push(n);
      }
    }
    ring = next;
  }
  const seen = new Uint8Array(w * h);
  const found: { point: Vec3; cells: number }[] = [];
  for (let start = 0; start < blocked.length; start++) {
    if (blocked[start] || seen[start]) continue;
    const region = [start];
    seen[start] = 1;
    let outside = false;
    let deepest = start;
    const range = [Infinity, -Infinity, Infinity, -Infinity];
    for (let i = 0; i < region.length; i++) {
      const c = region[i];
      const col = c % w;
      const row = (c - col) / w;
      if (col === 0 || col === w - 1 || row === h - 1) outside = true;
      range[0] = Math.min(range[0], col);
      range[1] = Math.max(range[1], col);
      range[2] = Math.min(range[2], row);
      range[3] = Math.max(range[3], row);
      if (depth[c] > depth[deepest]) deepest = c;
      for (const n of neighbours(c)) {
        if (blocked[n] || seen[n]) continue;
        seen[n] = 1;
        region.push(n);
      }
    }
    if (outside || (range[1] - range[0] + 1) * cell < minSize || (range[3] - range[2] + 1) * cell < minSize) continue;
    // Of the equally deep cells the one nearest to the middle, so that the figure is measured there.
    const middle = [(range[0] + range[1]) / 2, (range[2] + range[3]) / 2];
    const off = (c: number) => Math.hypot((c % w) - middle[0], Math.floor(c / w) - middle[1]);
    for (const c of region) if (depth[c] === depth[deepest] && off(c) < off(deepest)) deepest = c;
    const col = deepest % w;
    const at = addScaled(addScaled([0, 0, 0], frame.right, x0 + (col + 0.5) * cell), frame.up, y0 + ((deepest - col) / w + 0.5) * cell);
    found.push({ point: at, cells: region.length });
  }
  // The points lie in the middle of the wall.
  let near = Infinity;
  let far = -Infinity;
  for (let i = 0; i < soup.positions.length; i += 3) {
    const v = dot([soup.positions[i], soup.positions[i + 1], soup.positions[i + 2]], frame.direction);
    near = Math.min(near, v);
    far = Math.max(far, v);
  }
  return found.sort((a, b) => b.cells - a.cells).map(({ point }) => addScaled(point, frame.direction, (near + far) / 2 - dot(point, frame.direction)));
}

const minOf = (list: readonly number[]) => list.reduce((a, b) => Math.min(a, b), Infinity);
const maxOf = (list: readonly number[]) => list.reduce((a, b) => Math.max(a, b), -Infinity);
