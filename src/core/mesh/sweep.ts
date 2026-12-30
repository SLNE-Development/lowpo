// Shapes from profiles: a cross-section carried along a path (sweep), turned about an axis (lathe), joined with others
// (loft) or pulled straight (extrusion). All with UVs in meters or 0..1 and faces counter-clockwise from outside. DOM-free.
import type { PolyMesh, Vec3 } from '../types';
import { cleanContour, polygonArea, shapeArea, triangulateShape, type Shape2D, type Vec2 } from './outline2d';
import { add3, cross3, dot3, isClosedMesh, length3, loopNormal, rotate3, scale3, solidVolume, sub3, turnedInsideOut, unit3 } from './solid';

export const uvModes = ['meters', 'unit', 'none'] as const;
export type UvMode = (typeof uvModes)[number];

const clean = (v: number) => Math.round(v * 1e9) / 1e9 + 0;
const round = (v: number) => Math.round(v * 1e6) / 1e6 + 0;

/** Collects faces of existing vertices together with their UVs. */
class Faces {
  readonly faces: number[][] = [];
  readonly uvs: number[][] = [];
  add(loop: readonly number[], uv: readonly Vec2[]): void {
    const keep = loop.map((_, i) => i).filter((i) => loop[i] !== loop[(i + loop.length - 1) % loop.length]);
    if (keep.length < 3) return;
    this.faces.push(keep.map((i) => loop[i]));
    this.uvs.push(keep.flatMap((i) => [round(uv[i][0]), round(uv[i][1])]));
  }
  mesh(positions: readonly number[], mode: UvMode): PolyMesh {
    return { positions: positions.map(clean), faces: this.faces, ...(mode === 'none' ? {} : { uvs: this.uvs }) };
  }
}

/** The loops that fill a shape: one polygon without holes, triangles with them. Indices into outer + holes. */
const fillLoops = (shape: Shape2D): number[][] => (shape.holes.length === 0 ? [shape.outer.map((_, i) => i)] : triangulateShape(shape));

// ---- Sweep ---------------------------------------------------------------------------------------

export interface SweepPath {
  points: readonly Vec3[];
  closed?: boolean;
  /** Size of the profile per point, across and up. Default 1. */
  scales?: readonly Vec2[];
  /** Turn of the profile about the path per point in degrees, clockwise seen along the path. Default 0. */
  twists?: readonly number[];
}

export const sweepFrames = ['auto', 'upright', 'minimal'] as const;

export interface SweepOptions {
  /** 'upright': the profile's y stays as vertical as the path allows; 'minimal': carried along without twisting; 'auto': upright unless the path runs vertically. */
  frame?: (typeof sweepFrames)[number];
  up?: Vec3;
  caps?: boolean;
  /** Corners of the path are rounded with this radius (`cornerSegments` pieces per corner) instead of mitred. */
  cornerRadius?: number;
  cornerSegments?: number;
  uv?: UvMode;
}

/** What is carried along: a filled region, or an open line that becomes a sheet without thickness. */
export type Profile = { readonly shape: Shape2D } | { readonly line: readonly Vec2[] };

export interface SweepResult {
  mesh: PolyMesh;
  /** Length of the centre line. */
  length: number;
  /** Points of the path (after rounding corners) at which the profile is wider than the path's pieces and folds over itself. */
  folds: number[];
}

/** A corner sharper than this keeps the exact lengths of its pieces in the UVs; softer ones are read as a curve. */
const SHARP_CORNER = Math.cos((30 * Math.PI) / 180);

interface Station {
  p: Vec3;
  scale: Vec2;
  twist: number;
}

const mixStation = (a: Station, b: Station, t: number, p: Vec3): Station => ({
  p,
  scale: [a.scale[0] + (b.scale[0] - a.scale[0]) * t, a.scale[1] + (b.scale[1] - a.scale[1]) * t],
  twist: a.twist + (b.twist - a.twist) * t,
});

/** Replaces the corners of the path by arcs. The radius shrinks where the neighbouring pieces are too short. */
function roundCorners(stations: Station[], closed: boolean, radius: number, segments: number): Station[] {
  const n = stations.length;
  const out: Station[] = [];
  for (let i = 0; i < n; i++) {
    const here = stations[i];
    if (!closed && (i === 0 || i === n - 1)) {
      out.push(here);
      continue;
    }
    const [before, after] = [stations[(i + n - 1) % n], stations[(i + 1) % n]];
    const [toA, toB] = [sub3(before.p, here.p), sub3(after.p, here.p)];
    const [a, b] = [unit3(toA), unit3(toB)];
    const half = Math.acos(Math.max(-1, Math.min(1, dot3(a, b)))) / 2;
    if (half > Math.PI / 2 - 1e-6 || half < 1e-6) {
      out.push(here);
      continue;
    }
    // Neighbouring arcs share a piece: each may use half of it (all of it next to an open end).
    const room = (length: number, atEnd: boolean) => length * (atEnd ? 1 : 0.5);
    const cut = Math.min(radius / Math.tan(half), room(length3(toA), !closed && i === 1) * 0.9999, room(length3(toB), !closed && i === n - 2) * 0.9999);
    const r = cut * Math.tan(half);
    const centre = add3(here.p, scale3(unit3(add3(a, b)), r / Math.sin(half)));
    const start = sub3(add3(here.p, scale3(a, cut)), centre);
    const axis = unit3(cross3(start, sub3(here.p, centre)));
    const sweep = Math.PI - 2 * half;
    for (let k = 0; k <= segments; k++) {
      const t = k / segments;
      const p = add3(centre, rotate3(start, axis, sweep * t));
      out.push(t < 0.5 ? mixStation(before, here, 1 - ((1 - 2 * t) * cut) / length3(toA), p) : mixStation(here, after, ((2 * t - 1) * cut) / length3(toB), p));
    }
  }
  return out;
}

/**
 * The profile carried along the path. Seen along the path, the profile's x points right and its y up. At a corner the
 * cross-section lies in the bisecting plane and is stretched in it (a mitre), so the pieces keep the profile's exact
 * size. Throws for fewer than two different points and for a path that turns back onto itself.
 */
export function createSweep(profile: Profile, path: SweepPath, options: SweepOptions = {}): SweepResult {
  const { frame = 'auto', caps = true, cornerRadius = 0, cornerSegments = 6, uv = 'meters' } = options;
  const closed = path.closed === true;
  const up = unit3(options.up ?? [0, 1, 0]);
  const extent = path.points.reduce((m, p) => Math.max(m, ...p.map(Math.abs)), 1);
  const same = (a: Vec3, b: Vec3) => length3(sub3(a, b)) <= 1e-9 * extent;
  for (const [name, list] of [['scales', path.scales], ['twists', path.twists]] as const) {
    if (list && list.length !== path.points.length) throw new Error(`${name} must have one entry per point of the path (${path.points.length}), got ${list.length}`);
  }
  let stations: Station[] = [];
  path.points.forEach((p, i) => {
    const scale = path.scales?.[i] ?? [1, 1];
    if (!(scale[0] > 0) || !(scale[1] > 0)) throw new Error(`The size at point ${i} must be greater than 0`);
    if (stations.length === 0 || !same(stations[stations.length - 1].p, p)) stations.push({ p, scale, twist: path.twists?.[i] ?? 0 });
  });
  if (closed && stations.length > 1 && same(stations[0].p, stations[stations.length - 1].p)) stations.pop();
  if (stations.length < 2) throw new Error('The path needs at least 2 different points');
  if (closed && stations.length < 3) throw new Error('A closed path needs at least 3 different points');
  if (cornerRadius > 0) stations = roundCorners(stations, closed, cornerRadius, cornerSegments).filter((s, i, all) => i === 0 || !same(all[i - 1].p, s.p));

  const count = stations.length;
  const pieces = closed ? count : count - 1;
  const at = (i: number) => stations[i % count].p;
  const dirs = Array.from({ length: pieces }, (_, i) => unit3(sub3(at(i + 1), at(i))));
  const before = (i: number) => (i > 0 ? dirs[i - 1] : closed ? dirs[pieces - 1] : dirs[0]);
  const after = (i: number) => (i < pieces ? dirs[i] : dirs[pieces - 1]);
  // Direction of the path at each point: along the piece, at a corner halfway between its two pieces.
  const middle = Array.from({ length: count }, (_, i): Vec3 => {
    const m = add3(before(i), after(i));
    if (dot3(m, m) < 1e-4) throw new Error(`The path turns back onto itself at point ${i}; a profile cannot make a 180 degree turn in one point`);
    return unit3(m);
  });

  const vertical = middle.some((m) => length3(cross3(m, up)) < 1e-3) || dirs.some((d) => length3(cross3(d, up)) < 1e-3);
  if (frame === 'upright' && vertical) throw new Error('The path runs along the up direction somewhere, so the profile cannot stay upright there: use frame "minimal" or another "up"');
  const rights: Vec3[] = [];
  let spread = 0;
  if (frame === 'upright' || (frame === 'auto' && !vertical)) {
    for (const m of middle) rights.push(unit3(cross3(m, up)));
  } else {
    const first = middle[0];
    // Along the up direction itself the profile's x points to +X (or +Z where that is the direction).
    const s = cross3(first, up);
    let right: Vec3;
    if (length3(s) > 1e-3) right = unit3(s);
    else {
      const x: Vec3 = Math.abs(first[0]) < 0.9 ? [1, 0, 0] : [0, 0, 1];
      right = unit3(sub3(x, scale3(first, dot3(x, first))));
    }
    rights.push(right);
    const carry = (r: Vec3, a: Vec3, b: Vec3): Vec3 => {
      const axis = cross3(a, b);
      const sin = length3(axis);
      return sin < 1e-12 ? r : rotate3(r, scale3(axis, 1 / sin), Math.atan2(sin, dot3(a, b)));
    };
    for (let i = 1; i < count; i++) rights.push(carry(carry(rights[i - 1], middle[i - 1], dirs[i - 1]), dirs[i - 1], middle[i]));
    if (closed) {
      const back = carry(carry(rights[count - 1], middle[count - 1], dirs[pieces - 1]), dirs[pieces - 1], middle[0]);
      // What the loop has turned the profile by is taken back evenly.
      spread = -Math.atan2(dot3(cross3(rights[0], back), middle[0]), dot3(rights[0], back)) / count;
    }
  }

  const isSheet = 'line' in profile;
  const contours: readonly (readonly Vec2[])[] = isSheet ? [profile.line] : [profile.shape.outer, ...profile.shape.holes];
  if (contours[0].length < 2) throw new Error('The profile needs at least 2 points');
  const size = contours.reduce((sum, c) => sum + c.length, 0);
  const positions: number[] = [];
  /** How far each vertex slid along the arriving and the leaving piece to reach the mitre. */
  const slides: [number[], number[]] = [[], []];
  /** The profile's own points at each station (scaled and turned), for lengths and caps. */
  const flat: Vec2[][] = [];
  for (let i = 0; i < count; i++) {
    const m = middle[i];
    const angle = spread * i + (stations[i].twist * Math.PI) / 180;
    const right = angle === 0 ? rights[i] : rotate3(rights[i], m, angle);
    const upward = cross3(right, m);
    const [a, b] = [before(i), after(i)];
    const bend = cross3(a, b);
    // Stretch across the corner, square to the axis of the bend.
    const cosHalf = dot3(a, m);
    const across = length3(bend) > 1e-9 ? unit3(cross3(m, bend)) : null;
    const ring: Vec2[] = [];
    for (const contour of contours) {
      for (const [x, y] of contour) {
        const [px, py] = [x * stations[i].scale[0], y * stations[i].scale[1]];
        ring.push([px, py]);
        let w = add3(scale3(right, px), scale3(upward, py));
        if (across) w = add3(w, scale3(across, dot3(w, across) * (1 / cosHalf - 1)));
        positions.push(...add3(stations[i].p, w));
        slides[0].push(dot3(w, a));
        slides[1].push(dot3(w, b));
      }
    }
    flat.push(ring);
  }

  // Distance along the path at each station, and along the profile at each of its points.
  const along = [0];
  for (let i = 0; i < pieces; i++) along.push(along[i] + length3(sub3(at(i + 1), at(i))));
  const total = along[pieces];
  const starts: number[] = [];
  let offset = 0;
  for (const contour of contours) {
    starts.push(offset);
    offset += contour.length;
  }
  const edges = (c: number) => contours[c].length - (isSheet ? 1 : 0);
  /** Per station: running length along each contour, with the closing edge. */
  const around = flat.map((ring) =>
    contours.map((contour, c) => {
      const list = [0];
      for (let k = 0; k < edges(c); k++) {
        const [p, q] = [ring[starts[c] + k], ring[starts[c] + ((k + 1) % contour.length)]];
        list.push(list[k] + Math.hypot(q[0] - p[0], q[1] - p[1]));
      }
      return list;
    }),
  );

  const out = new Faces();
  const folds = new Set<number>();
  for (let i = 0; i < pieces; i++) {
    const j = (i + 1) % count;
    const [sharpStart, sharpEnd] = [dot3(before(i), after(i)) < SHARP_CORNER, dot3(before(j), after(j)) < SHARP_CORNER];
    const [r0, r1] = [i * size, j * size];
    contours.forEach((contour, c) => {
      const [u0, u1] = [(k: number) => along[i] + (sharpStart ? slides[1][r0 + starts[c] + k] : 0), (k: number) => along[i + 1] + (sharpEnd ? slides[0][r1 + starts[c] + k] : 0)];
      for (let k = 0; k < edges(c); k++) {
        const l = (k + 1) % contour.length;
        const [a, b, d, e] = [r0 + starts[c] + k, r1 + starts[c] + k, r1 + starts[c] + l, r0 + starts[c] + l];
        for (const [p, q] of [[a, b], [e, d]]) if (dot3(sub3(positions.slice(q * 3, q * 3 + 3) as Vec3, positions.slice(p * 3, p * 3 + 3) as Vec3), dirs[i]) <= 1e-9) folds.add(i);
        const [v0, v1] = [around[i][c], around[j][c]];
        const uvs: Vec2[] = [[u0(k), v0[k]], [u1(k), v1[k]], [u1(l), v1[k + 1]], [u0(l), v0[k + 1]]];
        out.add([a, b, d, e], uv === 'unit' ? uvs.map(([u, v], n) => [u / total, v / (n === 0 || n === 3 ? v0 : v1)[edges(c)]] as Vec2) : uvs);
      }
    });
  }
  if (!closed && caps && !isSheet) {
    const loops = fillLoops(profile.shape);
    for (const [i, flip] of [[0, false], [count - 1, true]] as const) {
      const ring = flat[i];
      const box = [Math.min(...ring.map((p) => p[0])), Math.max(...ring.map((p) => p[0])), Math.min(...ring.map((p) => p[1])), Math.max(...ring.map((p) => p[1]))];
      const place = ([x, y]: Vec2): Vec2 => {
        if (uv !== 'unit') return [flip ? -x : x, y];
        const s = Math.max(box[1] - box[0], box[3] - box[2]);
        return [(flip ? box[1] - x : x - box[0]) / s, (y - box[2]) / s];
      };
      for (const loop of loops) {
        const order = flip ? [...loop].reverse() : loop;
        out.add(order.map((k) => i * size + k), order.map((k) => place(ring[k])));
      }
    }
  }
  return { mesh: out.mesh(positions, uv), length: total, folds: [...folds].sort((p, q) => p - q) };
}

// ---- Lathe ---------------------------------------------------------------------------------------

export interface LatheOptions {
  /** Degrees; 360 closes the ring. */
  angle?: number;
  startAngle?: number;
  segments?: number;
  /** The profile is a ring of its own (its last point joins its first), e.g. the section of a tyre. */
  profileClosed?: boolean;
  /** Close the open ends of the profile towards the axis, and the two cut faces of a partial turn. */
  caps?: boolean;
  uv?: UvMode;
}

/**
 * The profile ([radius, height] points) turned about the Y axis. Angles run from +X towards -Z (counter-clockwise from
 * above). The direction in which the profile is drawn does not matter.
 */
export function createLathe(points: readonly Vec2[], options: LatheOptions = {}): PolyMesh {
  const { angle = 360, startAngle = 0, segments = 32, profileClosed = false, caps = true, uv = 'meters' } = options;
  let line = cleanContour(points, profileClosed);
  if (line.length < 2) throw new Error('The profile needs at least 2 different points');
  const limit = 1e-9 * Math.max(1, ...line.map((p) => Math.abs(p[0])));
  line.forEach((p, i) => {
    if (p[0] < -limit) throw new Error(`Point ${i} of the profile has the negative radius ${p[0]}; the profile lies on one side of the axis`);
  });
  line = line.map((p): Vec2 => (Math.abs(p[0]) <= limit ? [0, p[1]] : p));
  if (line.every((p) => p[0] === 0)) throw new Error('The profile lies on the axis, so turning it gives nothing');
  const full = Math.abs(angle - 360) < 1e-9;
  // Ends that hang free are closed with a disc: the profile goes on to the axis.
  if (!profileClosed && caps) {
    if (line[0][0] > 0) line = [[0, line[0][1]], ...line];
    if (line[line.length - 1][0] > 0) line = [...line, [0, line[line.length - 1][1]]];
  }
  // Drawn so that the area lies to the left: up on the outside.
  const area = polygonArea(line[0][0] > 0 && !profileClosed ? [[0, line[0][1]], ...line, [0, line[line.length - 1][1]]] : line);
  if (area < 0) line = [...line].reverse();
  const n = line.length;
  const edges = profileClosed ? n : n - 1;
  const columns = full ? segments : segments + 1;
  const theta = (i: number) => ((startAngle + (angle * i) / segments) * Math.PI) / 180;

  const positions: number[] = [];
  /** Vertex of profile point k in column i; points on the axis have a single one. */
  const index: number[][] = line.map(([r, y]) => {
    const first = positions.length / 3;
    if (r === 0) {
      positions.push(0, y, 0);
      return new Array<number>(columns).fill(first);
    }
    for (let i = 0; i < columns; i++) positions.push(r * Math.cos(theta(i)), y, -r * Math.sin(theta(i)));
    return Array.from({ length: columns }, (_, i) => first + i);
  });

  // Runs of edges without a sharp turn share one width of the texture: that of their largest radius.
  const at = (k: number) => line[k % n];
  const lengths = Array.from({ length: edges }, (_, k) => Math.hypot(at(k + 1)[0] - at(k)[0], at(k + 1)[1] - at(k)[1]));
  const run: number[] = [];
  const widest: number[] = [];
  for (let k = 0; k < edges; k++) {
    const [a, b, c] = [at(k + n - 1), at(k), at(k + 1)];
    const turn = k === 0 ? -1 : ((b[0] - a[0]) * (c[0] - b[0]) + (b[1] - a[1]) * (c[1] - b[1])) / (lengths[k - 1] * lengths[k]);
    if (turn < SHARP_CORNER) widest.push(0);
    run.push(widest.length - 1);
    widest[run[k]] = Math.max(widest[run[k]], b[0], c[0]);
  }
  const total = lengths.reduce((sum, l) => sum + l, 0);
  const outermost = Math.max(...line.map((p) => p[0]));

  const out = new Faces();
  let done = 0;
  for (let k = 0; k < edges; k++) {
    const [a, b] = [line[k], at(k + 1)];
    const [lower, upper] = [index[k], index[(k + 1) % n]];
    const level = Math.abs(a[1] - b[1]) < 1e-9 * Math.max(1, lengths[k]);
    for (let i = 0; i < segments; i++) {
      const j = (i + 1) % columns;
      const loop = [lower[i], lower[j], upper[j], upper[i]];
      const corners: [number, Vec2, number][] = [[i, a, done], [i + 1, a, done], [i + 1, b, done + lengths[k]], [i, b, done + lengths[k]]];
      if (a[0] === 0 && b[0] === 0) continue;
      out.add(
        loop,
        corners.map(([column, [r], v]): Vec2 => {
          if (level) {
            // A disc or a flat ring is seen from above or below.
            const [x, z] = [r * Math.cos(theta(column)), r * Math.sin(theta(column)) * (b[0] < a[0] ? 1 : -1)];
            return uv === 'unit' ? [0.5 + x / (2 * outermost), 0.5 + z / (2 * outermost)] : [x, z];
          }
          const turn = ((angle * column) / segments) * (Math.PI / 180);
          return uv === 'unit' ? [column / segments, v / total] : [turn * widest[run[k]], v];
        }),
      );
    }
    done += lengths[k];
  }
  if (!full && caps) {
    const box = [0, outermost, Math.min(...line.map((p) => p[1])), Math.max(...line.map((p) => p[1]))];
    const s = Math.max(box[1], box[3] - box[2]) || 1;
    const corner = line.map((_, k) => k);
    for (const [column, flip] of [[0, false], [columns - 1, true]] as const) {
      const order = flip ? [...corner].reverse() : corner;
      out.add(order.map((k) => index[k][column]), order.map((k): Vec2 => {
        const [r, y] = line[k];
        return uv === 'unit' ? [(flip ? outermost - r : r) / s, (y - box[2]) / s] : [flip ? -r : r, y];
      }));
    }
  }
  return out.mesh(positions, uv);
}

// ---- Loft ----------------------------------------------------------------------------------------

export interface LoftOptions {
  /** Join the last section to the first. */
  closed?: boolean;
  caps?: boolean;
  /** Rings per gap between two sections along a smooth curve through all of them; 1 = straight. */
  steps?: number;
  /** Turn the start of each section to the nearest point of the one before. */
  align?: boolean;
  uv?: UvMode;
}

const centroid = (points: readonly Vec3[]): Vec3 => scale3(points.reduce<Vec3>((sum, p) => add3(sum, p), [0, 0, 0]), 1 / points.length);

/** Points of a closed loop at the given shares (0..1) of its length. */
function loopAt(points: readonly Vec3[], shares: readonly number[]): Vec3[] {
  const lengths = [0];
  points.forEach((p, i) => lengths.push(lengths[i] + length3(sub3(points[(i + 1) % points.length], p))));
  const total = lengths[points.length];
  let k = 0;
  return shares.map((share) => {
    const d = share * total;
    // Shares are rounded to 1e-6; a corner of the loop is taken exactly.
    const near = 2e-6 * total;
    while (k < points.length - 1 && lengths[k + 1] < d - near) k++;
    if (Math.abs(lengths[k + 1] - d) <= near) return points[(k + 1) % points.length];
    if (Math.abs(lengths[k] - d) <= near) return points[k];
    const t = (d - lengths[k]) / (lengths[k + 1] - lengths[k]);
    return add3(scale3(points[k], 1 - t), scale3(points[(k + 1) % points.length], t));
  });
}

const sharesOf = (points: readonly Vec3[]): number[] => {
  const list = [0];
  points.forEach((p, i) => list.push(list[i] + length3(sub3(points[(i + 1) % points.length], p))));
  const total = list.pop()!;
  return list.map((v) => v / total);
};

const rotated = <T,>(list: readonly T[], by: number): T[] => [...list.slice(by), ...list.slice(0, by)];

/**
 * A skin over closed sections in space, one after the other. Sections with different numbers of points are matched by
 * their length around, keeping every corner of all of them. The first and the last section may be a single point (a tip).
 */
export function createLoft(sections: readonly (readonly Vec3[])[], options: LoftOptions = {}): PolyMesh {
  const { closed = false, caps = true, steps = 1, align = true, uv = 'meters' } = options;
  if (sections.length < 2) throw new Error('A loft needs at least 2 sections');
  if (closed && sections.length < 3) throw new Error('A closed loft needs at least 3 sections');
  let loops: Vec3[][] = sections.map((section, i) => {
    const out: Vec3[] = [];
    for (const p of section) if (out.length === 0 || length3(sub3(out[out.length - 1], p)) > 1e-9) out.push(p);
    while (out.length > 1 && length3(sub3(out[0], out[out.length - 1])) <= 1e-9) out.pop();
    if (out.length === 2) throw new Error(`Section ${i} needs at least 3 different points (or a single one for a tip)`);
    if (out.length === 1 && (closed || (i > 0 && i < sections.length - 1))) throw new Error(`Section ${i} is a single point; only the first and the last section of an open loft can be a tip`);
    return out;
  });
  if (loops.every((l) => l.length === 1)) throw new Error('A loft needs at least one section with an area');

  // All sections run the same way round, counter-clockwise seen along the loft.
  const centres = loops.map(centroid);
  let reference: Vec3 | null = null;
  loops = loops.map((loop, i) => {
    if (loop.length === 1) return loop;
    let normal = loopNormal(loop);
    const [prev, next] = [centres[closed ? (i + loops.length - 1) % loops.length : Math.max(0, i - 1)], centres[closed ? (i + 1) % loops.length : Math.min(loops.length - 1, i + 1)]];
    const forward = sub3(next, prev);
    // The profile seen along the loft: its normal looks back. Without a clear direction the section before decides.
    const side = dot3(unit3(normal), unit3(forward));
    const wrong = Math.abs(side) > 0.05 || !reference ? side > 0 : dot3(normal, reference) < 0;
    if (wrong) {
      normal = scale3(normal, -1);
      loop = [loop[0], ...loop.slice(1).reverse()];
    }
    reference = normal;
    return loop;
  });

  if (align) {
    for (let i = 1; i < loops.length; i++) {
      const [before, loop] = [loops[i - 1], loops[i]];
      if (before.length === 1 || loop.length === 1) continue;
      const [a, b] = [centres[i - 1], centres[i]];
      let best = 0;
      let least = Infinity;
      for (let shift = 0; shift < loop.length; shift++) {
        let sum = 0;
        if (loop.length === before.length) for (let k = 0; k < loop.length; k++) sum += length3(sub3(sub3(loop[(k + shift) % loop.length], b), sub3(before[k], a))) ** 2;
        else sum = 1 - dot3(unit3(sub3(loop[shift], b)), unit3(sub3(before[0], a)));
        if (sum < least - 1e-9) [best, least] = [shift, sum];
      }
      loops[i] = rotated(loop, best);
    }
  }

  const real = loops.filter((l) => l.length > 1);
  if (real.some((l) => l.length !== real[0].length)) {
    const all = [...new Set(real.flatMap(sharesOf).map((s) => Math.round(s * 1e6) / 1e6))].sort((a, b) => a - b);
    // Corners that nearly coincide around the loop share one line of the skin, at the place of the first.
    const shares = all.filter((s, i) => i === 0 || s - all[i - 1] > 1e-4);
    loops = loops.map((l) => (l.length === 1 ? l : loopAt(l, shares)));
  }
  const width = loops.reduce((m, l) => Math.max(m, l.length), 1);

  // Rings between the sections, on a curve through all of them (Catmull-Rom, straight at open ends).
  let rings = loops.map((l) => (l.length === 1 ? new Array<Vec3>(width).fill(l[0]) : l));
  if (steps > 1) {
    const count = rings.length;
    const source = rings;
    const get = (i: number) => (closed ? source[(i + count) % count] : i < 0 ? source[0].map((p, k) => sub3(scale3(p, 2), source[1][k])) : i >= count ? source[count - 1].map((p, k) => sub3(scale3(p, 2), source[count - 2][k])) : source[i]);
    rings = [];
    for (let i = 0; i < (closed ? count : count - 1); i++) {
      const [a, b, c, d] = [get(i - 1), get(i), get(i + 1), get(i + 2)];
      for (let s = 0; s < steps; s++) {
        const t = s / steps;
        rings.push(b.map((_, k) => (s === 0 ? b[k] : ([0, 1, 2].map((x) => 0.5 * (2 * b[k][x] + (c[k][x] - a[k][x]) * t + (2 * a[k][x] - 5 * b[k][x] + 4 * c[k][x] - d[k][x]) * t * t + (3 * b[k][x] - a[k][x] - 3 * c[k][x] + d[k][x]) * t ** 3)) as Vec3))));
      }
    }
    if (!closed) rings.push(source[count - 1]);
  }

  const count = rings.length;
  const positions: number[] = [];
  const tip = (i: number) => !closed && ((i === 0 && loops[0].length === 1) || (i === count - 1 && loops[loops.length - 1].length === 1));
  const index = rings.map((ring, i) => {
    const first = positions.length / 3;
    if (tip(i)) {
      positions.push(...ring[0]);
      return new Array<number>(width).fill(first);
    }
    for (const p of ring) positions.push(...p);
    return ring.map((_, k) => first + k);
  });
  const around = rings.map((ring) => {
    const list = [0];
    ring.forEach((p, k) => list.push(list[k] + length3(sub3(ring[(k + 1) % width], p))));
    return list;
  });
  const pieces = closed ? count : count - 1;
  const along = [0];
  for (let i = 0; i < pieces; i++) along.push(along[i] + rings[i].reduce((sum, p, k) => sum + length3(sub3(rings[(i + 1) % count][k], p)), 0) / width);
  const widest = Math.max(...around.map((l) => l[width]));

  const out = new Faces();
  for (let i = 0; i < pieces; i++) {
    const j = (i + 1) % count;
    for (let k = 0; k < width; k++) {
      const l = (k + 1) % width;
      const v = (ring: number, c: number): number => {
        // A tip takes the shares of its neighbour, so that its triangles are not squeezed.
        const list = around[ring][width] > 0 ? around[ring] : around[ring === i ? j : i];
        return uv === 'unit' ? list[c] / list[width] : list[c] + (widest - list[width]) / 2;
      };
      const u = (n: number) => (uv === 'unit' ? along[n] / along[pieces] : along[n]);
      out.add([index[i][k], index[j][k], index[j][l], index[i][l]], [[u(i), v(i, k)], [u(i + 1), v(j, k)], [u(i + 1), v(j, k + 1)], [u(i), v(i, k + 1)]]);
    }
  }
  if (!closed && caps) {
    for (const [i, flip] of [[0, false], [count - 1, true]] as const) {
      if (tip(i)) continue;
      const ring = rings[i];
      // The cap in its own plane.
      const normal = scale3(unit3(loopNormal(ring)), flip ? -1 : 1);
      const right = Math.abs(normal[1]) > 0.999 ? ([1, 0, 0] as Vec3) : unit3([normal[2], 0, -normal[0]]);
      const upward = cross3(normal, right);
      const order = flip ? ring.map((_, k) => width - 1 - k) : ring.map((_, k) => k);
      const flat = order.map((k): Vec2 => [dot3(ring[k], right), dot3(ring[k], upward)]);
      const [x0, y0] = [Math.min(...flat.map((p) => p[0])), Math.min(...flat.map((p) => p[1]))];
      const s = Math.max(Math.max(...flat.map((p) => p[0])) - x0, Math.max(...flat.map((p) => p[1])) - y0) || 1;
      out.add(order.map((k) => index[i][k]), uv === 'unit' ? flat.map(([x, y]): Vec2 => [(x - x0) / s, (y - y0) / s]) : flat);
    }
  }
  const mesh = out.mesh(positions, uv);
  // Sections that turn around each other can fool the direction test above; a closed skin tells it for certain.
  return isClosedMesh(mesh) && solidVolume(mesh) < 0 ? turnedInsideOut(mesh) : mesh;
}

// ---- Extrusion -----------------------------------------------------------------------------------

/** The shapes pulled along +Z from z = 0 to `depth`, standing in the XY plane. One closed solid per shape. */
export function createExtrusion(shapes: readonly Shape2D[], depth: number, options: { caps?: boolean; uv?: UvMode } = {}): PolyMesh {
  const { caps = true, uv = 'meters' } = options;
  const positions: number[] = [];
  const out = new Faces();
  const all = shapes.flatMap((s) => s.outer);
  const box = [Math.min(...all.map((p) => p[0])), Math.max(...all.map((p) => p[0])), Math.min(...all.map((p) => p[1])), Math.max(...all.map((p) => p[1]))];
  const s = Math.max(box[1] - box[0], box[3] - box[2]);
  for (const shape of shapes) {
    if (!(shapeArea(shape) > 0)) continue;
    const base = positions.length / 3;
    const points = [...shape.outer, ...shape.holes.flat()];
    for (const z of [0, depth]) for (const [x, y] of points) positions.push(x, y, z);
    const top = base + points.length;
    let start = 0;
    for (const contour of [shape.outer, ...shape.holes]) {
      let done = 0;
      const total = contour.reduce((sum, p, i) => sum + Math.hypot(contour[(i + 1) % contour.length][0] - p[0], contour[(i + 1) % contour.length][1] - p[1]), 0);
      contour.forEach((p, i) => {
        const j = (i + 1) % contour.length;
        const next = done + Math.hypot(contour[j][0] - p[0], contour[j][1] - p[1]);
        const [u0, u1, v] = uv === 'unit' ? [done / total, next / total, 1] : [done, next, depth];
        out.add([base + start + i, base + start + j, top + start + j, top + start + i], [[u0, 0], [u1, 0], [u1, v], [u0, v]]);
        done = next;
      });
      start += contour.length;
    }
    if (!caps) continue;
    for (const loop of fillLoops(shape)) {
      const place = (k: number, flip: boolean): Vec2 => {
        const [x, y] = points[k];
        return uv === 'unit' ? [(flip ? box[1] - x : x - box[0]) / s, (y - box[2]) / s] : [flip ? -x : x, y];
      };
      out.add(loop.map((k) => top + k), loop.map((k) => place(k, false)));
      const back = [...loop].reverse();
      out.add(back.map((k) => base + k), back.map((k) => place(k, true)));
    }
  }
  return out.mesh(positions, uv);
}
