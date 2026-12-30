// Walls with openings as one closed solid: straight, around corners (mitred) or around a room.
import type { Vec3 } from '../types';
import { archPoints, polygonArea, type Shape2D, type Vec2 } from '../mesh/outline2d';
import { Solid, type SlotMesh } from '../mesh/solid';

/** A rectangular opening, with `rise` > 0 under an arch. Measured in the wall: x along it, y up from its foot. */
export interface Hole {
  /** Which piece of the wall. */
  segment: number;
  x0: number;
  x1: number;
  /** 0 = down to the floor (a door). */
  y0: number;
  y1: number;
  rise: number;
}

export interface WallSpec {
  /** Plan [x, z]. */
  points: readonly Vec2[];
  closed: boolean;
  thickness: number;
  /** Where the line lies in the thickness, seen along it. */
  align: 'center' | 'left' | 'right';
  height: number;
  /** Outline of the top of a straight wall from its start to its end, [x, y]; default: level at `height`. */
  top?: readonly Vec2[];
  holes: readonly Hole[];
  arcSegments: number;
}

/** One straight piece: its start in the plan, direction, length and turn about Y (local +X runs along it, +Z to its right). */
export interface WallPiece {
  start: Vec2;
  dir: Vec2;
  length: number;
  turn: number;
}

export function wallPieces(points: readonly Vec2[], closed: boolean): WallPiece[] {
  const n = points.length;
  return Array.from({ length: closed ? n : n - 1 }, (_, i) => {
    const [a, b] = [points[i], points[(i + 1) % n]];
    const length = Math.hypot(b[0] - a[0], b[1] - a[1]);
    if (!(length > 1e-6)) throw new Error(`Points ${i} and ${(i + 1) % n} of the wall lie on the same spot`);
    const dir: Vec2 = [(b[0] - a[0]) / length, (b[1] - a[1]) / length];
    return { start: a, dir, length, turn: (Math.atan2(-dir[1], dir[0]) * 180) / Math.PI + 0 };
  });
}

/** Seen from above (x right, z down) the left of a direction. */
const leftOf = ([x, z]: Vec2): Vec2 => [z, -x];

/** The line of a wall moved to its left by `by`, corners mitred. */
export function offsetLine(points: readonly Vec2[], closed: boolean, by: number): Vec2[] {
  const pieces = wallPieces(points, closed);
  return points.map(([x, z], i) => {
    const before = pieces[i > 0 ? i - 1 : closed ? pieces.length - 1 : 0];
    const after = pieces[Math.min(i, pieces.length - 1)];
    const [a, b] = [leftOf(before.dir), leftOf(after.dir)];
    const cos = a[0] * b[0] + a[1] * b[1];
    if (cos < -0.95) throw new Error(`The wall turns back too sharply at point ${i}`);
    return [x + ((a[0] + b[0]) * by) / (1 + cos), z + ((a[1] + b[1]) * by) / (1 + cos)];
  });
}

/** Contour of an opening, counter-clockwise from its lower left corner; `inset` moves all sides inwards (the lowest by `foot`). */
export function openingContour(x0: number, x1: number, y0: number, y1: number, rise: number, segments: number, inset = 0, foot = inset): Vec2[] {
  const [a, b, bottom] = [x0 + inset, x1 - inset, y0 + foot];
  if (!(rise > 0)) return [[a, bottom], [b, bottom], [b, y1 - inset], [a, y1 - inset]];
  const half = (x1 - x0) / 2;
  if (rise > half + 1e-9) throw new Error(`An arch over ${x1 - x0} m can rise at most ${half} m (a half circle), not ${rise} m`);
  // Arcs about the same centre keep the distance even.
  const radius = (half * half + rise * rise) / (2 * rise);
  const centre = y1 - radius;
  const spring = inset === 0 ? y1 - rise : centre + Math.sqrt(Math.max(0, (radius - inset) ** 2 - (half - inset) ** 2));
  if (spring < bottom - 1e-9) throw new Error('The opening is too low for its arch');
  const arc = archPoints(a, b, spring, y1 - inset - spring, segments);
  // The lower corners come first, whether there are straight jambs above them or not.
  return [[a, bottom], [b, bottom], ...(spring - bottom > 1e-9 ? arc : arc.slice(1, -1))];
}

/** The wall as one closed solid. Slots: wall (right side, top, foot and ends), inner (left side), reveal (inside openings). */
export function wallSolid(spec: WallSpec): SlotMesh {
  const { points, closed, thickness, height, holes } = spec;
  if (points.length < (closed ? 3 : 2)) throw new Error(`A ${closed ? 'closed ' : ''}wall needs at least ${closed ? 3 : 2} points`);
  const pieces = wallPieces(points, closed);
  if (spec.top && pieces.length > 1) throw new Error('A sloping top only works for a straight wall');
  const toLeft = spec.align === 'center' ? thickness / 2 : spec.align === 'left' ? 0 : thickness;
  const left = offsetLine(points, closed, toLeft);
  const right = offsetLine(points, closed, toLeft - thickness);
  const solid = new Solid('wall');
  const n = points.length;

  pieces.forEach((piece, s) => {
    const e = (s + 1) % n;
    /** Distance along the piece. */
    const along = (p: Vec2) => (p[0] - piece.start[0]) * piece.dir[0] + (p[1] - piece.start[1]) * piece.dir[1];
    const sides = [right, left].map((line) => ({ from: along(line[s]), to: along(line[e]), start: line[s], end: line[e] }));
    const [low, high] = [Math.max(sides[0].from, sides[1].from), Math.min(sides[0].to, sides[1].to)];
    if (sides.some((side) => side.to - side.from < 1e-6)) throw new Error(`Piece ${s} of the wall is too short for its thickness at the corners`);
    const top = spec.top ?? [[0, height], [piece.length, height]];
    const topAt = (x: number) => {
      const k = Math.max(1, top.findIndex((p) => p[0] >= x - 1e-9));
      const [a, b] = [top[k - 1], top[k]];
      return a[1] + ((b[1] - a[1]) * (x - a[0])) / (b[0] - a[0]);
    };

    const own = holes.map((hole, index) => ({ ...hole, index })).filter((hole) => hole.segment === s).sort((a, b) => a.x0 - b.x0);
    own.forEach((hole, i) => {
      const what = `Opening ${hole.index}`;
      if (hole.x0 < low + 1e-6 || hole.x1 > high - 1e-6) throw new Error(`${what} (${hole.x0.toFixed(3)} to ${hole.x1.toFixed(3)} m along the wall) does not fit: the wall is free from ${low.toFixed(3)} to ${high.toFixed(3)} m there`);
      const lowest = Math.min(topAt(hole.x0), topAt(hole.x1));
      if (hole.y1 > lowest - 1e-6) throw new Error(`${what} is ${hole.y1} m high, but the wall ends at ${lowest.toFixed(3)} m there`);
      for (const other of own.slice(i + 1)) if (other.x0 < hole.x1 + 1e-6 && other.y0 < hole.y1 + 1e-6 && hole.y0 < other.y1 + 1e-6) throw new Error(`Openings ${hole.index} and ${other.index} overlap or touch`);
    });
    const contours = own.map((hole) => openingContour(hole.x0, hole.x1, hole.y0, hole.y1, hole.rise, spec.arcSegments));
    const doors = contours.filter((_, i) => own[i].y0 <= 1e-9);
    const windows = contours.filter((_, i) => own[i].y0 > 1e-9);

    // A point of the piece: x along it, y up, on one of its two faces.
    const at = (side: number) => (x: number, y: number): Vec3 => {
      const { from, to, start, end } = sides[side];
      // The corners exactly, so that neighbouring pieces meet.
      if (x === from) return [start[0], y, start[1]];
      if (x === to) return [end[0], y, end[1]];
      const base = side === 0 ? toLeft - thickness : toLeft;
      const l = leftOf(piece.dir);
      return [piece.start[0] + piece.dir[0] * x + l[0] * base, y, piece.start[1] + piece.dir[1] * x + l[1] * base];
    };
    // Along +X the right side faces +Z, so x right and y up is its view from outside.
    const between = top.slice(1, -1);
    for (const side of [0, 1]) {
      const { from, to } = sides[side];
      const outer: Vec2[] = [[from, 0], ...doors.flatMap((door) => [door[0], ...door.slice(2).reverse(), door[1]]), [to, 0], [to, topAt(to)], ...[...between].reverse(), [from, topAt(from)]];
      const shape: Shape2D = { outer, holes: windows.map((w) => [...w].reverse()) };
      const base = at(side);
      const uv = (x: number, y: number): Vec2 => [side === 0 ? x : -x, y];
      solid.region(shape, base, side === 0 ? 'wall' : 'inner', side === 1, uv);
    }
    const [r, l] = [at(0), at(1)];
    // Reveals look into the opening.
    contours.forEach((contour, i) => {
      const door = own[i].y0 <= 1e-9;
      contour.forEach((a, k) => {
        const b = contour[(k + 1) % contour.length];
        if (door && k === 0) return;
        solid.face([r(...a), r(...b), l(...b), l(...a)], 'reveal');
      });
    });
    // Top and foot, the foot without the doors.
    const line = (side: number): Vec2[] => [[sides[side].from, topAt(sides[side].from)], ...between, [sides[side].to, topAt(sides[side].to)]];
    const [tr, tl] = [line(0), line(1)];
    for (let k = 0; k + 1 < tr.length; k++) solid.face([r(...tr[k]), r(...tr[k + 1]), l(...tl[k + 1]), l(...tl[k])]);
    const cuts = [null, ...doors.map((d) => [d[0][0], d[1][0]] as const), null];
    for (let k = 0; k + 1 < cuts.length; k++) {
      const [a, b] = [cuts[k], cuts[k + 1]];
      const [ra, la] = a ? [a[1], a[1]] : [sides[0].from, sides[1].from];
      const [rb, lb] = b ? [b[0], b[0]] : [sides[0].to, sides[1].to];
      solid.face([l(la, 0), l(lb, 0), r(rb, 0), r(ra, 0)]);
    }
    if (!closed && s === 0) solid.face([l(sides[1].from, 0), r(sides[0].from, 0), r(...tr[0]), l(...tl[0])]);
    if (!closed && s === pieces.length - 1) solid.face([r(sides[0].to, 0), l(sides[1].to, 0), l(...tl[tl.length - 1]), r(...tr[tr.length - 1])]);
  });
  return solid.build();
}

/** The footprint so that it runs counter-clockwise seen from above (the room lies to the left). */
export function roomFootprint(points: readonly Vec2[]): { points: Vec2[]; reversed: boolean } {
  // z points down on the map, so a positive area in x, z is clockwise.
  const reversed = polygonArea(points) > 0;
  return { points: reversed ? [points[0], ...points.slice(1).reverse()] : [...points], reversed };
}

/** A level slab over a plan, top at `y` + `thickness`. */
export function slab(outline: readonly Vec2[], y: number, thickness: number, slot: string, holes: readonly (readonly Vec2[])[] = []): SlotMesh {
  const flip = ([x, z]: Vec2): Vec2 => [x, -z + 0];
  const ccw = (list: readonly Vec2[], want: boolean) => (polygonArea(list) > 0 === want ? list : [...list].reverse());
  const shape: Shape2D = { outer: ccw(outline.map(flip), true), holes: holes.map((h) => ccw(h.map(flip), false)) };
  return new Solid(slot).extrude(shape, { x: [1, 0, 0], y: [0, 0, -1] }, y, y + thickness).build();
}
