// Walls with their windows and doors, and rooms: the wall solid, what hangs in its openings, floor and ceiling.
import type { Vec3 } from '../types';
import { contourCrossing, polygonArea, type Vec2 } from '../mesh/outline2d';
import type { Block, BuildPart } from './assembly';
import { placeParts } from './assembly';
import { doorBlock, windowBlock, type doorStyles } from './openings';
import { offsetLine, roomFootprint, slab, wallPieces, wallSolid, type Hole, type WallSpec } from './wall';

export interface Opening {
  type: 'door' | 'window' | 'hole';
  /** Piece of the wall. */
  wall: number;
  /** Middle of the opening, measured along that piece from its start. */
  position: number;
  width: number;
  height: number;
  /** Height of the lower edge; doors stand on the floor. */
  sill: number;
  rise: number;
  /** Put a window or door in; false leaves the hole. */
  fill: boolean;
  columns: number;
  barsX: number;
  barsY: number;
  sillDepth: number;
  style: (typeof doorStyles)[number];
  leaves: 1 | 2;
  hinge: 'left' | 'right';
  open: number;
}

const ARC = 16;
const num = (v: number) => Number(v.toFixed(4));

/** The window or door of an opening, standing on the lower edge of its hole, +Z = right side of the wall. */
function filling(o: Opening, thickness: number): Block {
  if (o.type === 'window') {
    return windowBlock({
      width: o.width, height: o.height, rise: o.rise, columns: o.columns, barsX: o.barsX, barsY: o.barsY,
      frameWidth: Math.min(0.06, o.width / 12), frameDepth: Math.min(0.08, thickness * 0.6), barWidth: 0.03, glass: 0.012,
      open: o.open, sillDepth: o.sillDepth, offset: 0, wallOut: thickness / 2, arcSegments: ARC,
    });
  }
  return doorBlock({
    width: o.width, height: o.height, rise: o.rise, wallThickness: thickness, lining: 0.03, casingWidth: 0.07, casingThickness: 0.015, arcSegments: ARC,
    style: o.style, leaves: o.leaves, hinge: o.hinge, open: o.open, leafThickness: 0.04, panels: o.style === 'glass' ? 1 : 3, frame: true, handle: true,
  });
}

/** A wall with everything in its openings. */
export function wallBlock(spec: Omit<WallSpec, 'holes' | 'arcSegments'>, openings: readonly Opening[]): Block {
  const pieces = wallPieces(spec.points, spec.closed);
  const holes = openings.map((o, i): Hole => {
    if (!(o.wall in pieces)) throw new Error(`Opening ${i} is in wall ${o.wall}, but there are only the walls 0 to ${pieces.length - 1}`);
    if (o.type === 'door' && o.sill > 0) throw new Error(`Opening ${i} is a door, which stands on the floor (sill 0)`);
    return { segment: o.wall, x0: o.position - o.width / 2, x1: o.position + o.width / 2, y0: o.sill, y1: o.sill + o.height, rise: o.rise };
  });
  const parts: BuildPart[] = [{ name: 'Wand', solid: wallSolid({ ...spec, holes, arcSegments: ARC }) }];
  const middle = spec.align === 'center' ? 0 : spec.align === 'left' ? -spec.thickness / 2 : spec.thickness / 2;
  openings.forEach((o, i) => {
    if (o.type === 'hole' || !o.fill) return;
    const { start, dir, turn } = pieces[o.wall];
    const origin: Vec3 = [start[0] + dir[0] * o.position + dir[1] * middle, o.sill, start[1] + dir[1] * o.position - dir[0] * middle];
    let block: Block;
    try {
      block = filling(o, spec.thickness);
    } catch (e) {
      throw new Error(`Opening ${i}: ${e instanceof Error ? e.message : String(e)}`);
    }
    parts.push(...placeParts(block.parts, origin, turn, `${o.type === 'door' ? 'Tür' : 'Fenster'} ${i + 1} `));
  });
  const length = pieces.reduce((sum, p) => sum + p.length, 0);
  return { parts, info: { length: num(length), openings: openings.length } };
}

export interface RoomSpec {
  points: readonly Vec2[];
  height: number;
  thickness: number;
  /** Whether the footprint gives the inner or the outer faces of the walls. */
  measure: 'inside' | 'outside';
  /** Thickness; 0 = none. */
  floor: number;
  ceiling: number;
}

/** A room: walls around a footprint in one closed solid, windows and doors, floor and ceiling. y = 0 is the floor's surface. */
export function roomBlock(room: RoomSpec, openings: readonly Opening[]): Block {
  if (contourCrossing([room.points])) throw new Error('The footprint of the room crosses or touches itself');
  const { points, reversed } = roomFootprint(room.points);
  const n = points.length;
  const pieces = wallPieces(points, true);
  // The walls keep the numbers of the footprint as it was given: wall i starts at point i.
  const own = openings.map((o): Opening => {
    if (!reversed || !(o.wall in pieces)) return o;
    const wall = n - 1 - o.wall;
    return { ...o, wall, position: pieces[wall].length - o.position };
  });
  // The room lies to the left of its walls.
  const align = room.measure === 'inside' ? 'left' : 'right';
  const block = wallBlock({ points, closed: true, thickness: room.thickness, align, height: room.height }, own);
  const outer = room.measure === 'inside' ? offsetLine(points, true, -room.thickness) : points;
  const inner = room.measure === 'inside' ? points : offsetLine(points, true, room.thickness);
  const parts = [...block.parts];
  if (room.floor > 0) parts.push({ name: 'Boden', solid: slab(outer, -room.floor, room.floor, 'floor') });
  if (room.ceiling > 0) parts.push({ name: 'Decke', solid: slab(outer, room.height, room.ceiling, 'ceiling') });
  const area = Math.abs(polygonArea(inner));
  return { parts, info: { floorArea: num(area), volume: num(area * room.height), walls: n, openings: openings.length } };
}
