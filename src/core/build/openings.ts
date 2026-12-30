// What goes into the openings of a wall: windows, doors and door linings. All stand with their lower edge at y = 0,
// centred on x = 0; +Z is the outside, the middle of the wall lies at z = 0.
import type { Vec3 } from '../types';
import { rectPoints, type Vec2 } from '../mesh/outline2d';
import { joinSolids, moveSolid, Solid, type SlotMesh } from '../mesh/solid';
import { createSweep } from '../mesh/sweep';
import type { Block, BuildPart } from './assembly';
import { openingContour } from './wall';

const FRONT = { x: [1, 0, 0] as Vec3, y: [0, 1, 0] as Vec3 };
const cw = (points: readonly Vec2[]) => [...points].reverse();

/** A flat shape standing in the XY plane, between two depths. */
const standing = (outer: readonly Vec2[], holes: readonly (readonly Vec2[])[], z0: number, z1: number, slot: string): SlotMesh =>
  new Solid(slot).extrude({ outer, holes: holes.map(cw) }, FRONT, z0, z1).build();

export interface WindowSpec {
  width: number;
  height: number;
  /** Rise of an arched top, 0 = straight. */
  rise: number;
  /** Casements side by side. */
  columns: number;
  /** Glazing bars per casement. */
  barsX: number;
  barsY: number;
  frameWidth: number;
  frameDepth: number;
  barWidth: number;
  glass: number;
  /** Casements that open, in degrees. */
  open: number;
  /** Projection of the outer sill in front of the wall; 0 = none. */
  sillDepth: number;
  /** The frame stands this far out from the middle of the wall. */
  offset: number;
  /** Distance from the middle of the wall to its outer face, for the sill. */
  wallOut: number;
  arcSegments: number;
}

/** A window: a fixed frame, and casements with glass that hang on hinges of their own. */
export function windowBlock(w: WindowSpec): Block {
  if (w.rise > 0 && (w.columns > 1 || w.barsX > 0 || w.barsY > 0)) throw new Error('A window with an arch has a single casement without glazing bars');
  const f = w.frameWidth;
  // The casements lie in the inner half of the frame, a little narrower than its opening.
  const gap = 0.004;
  const inner = w.width - f * (w.columns + 1);
  const each = inner / w.columns;
  const free = each - 2 * gap - 2 * f;
  if (free < 0.02 + w.barsX * w.barWidth || w.height - 4 * f - 2 * gap < 0.02 + w.barsY * w.barWidth) throw new Error(`The window (${w.width} x ${w.height} m) is too small for its frame, casements and bars`);
  const [z0, z1] = [w.offset - w.frameDepth / 2, w.offset + w.frameDepth / 2];
  const outline = (inset: number) => openingContour(-w.width / 2, w.width / 2, 0, w.height, w.rise, w.arcSegments, inset);
  const holes = w.columns === 1 ? [outline(f)] : Array.from({ length: w.columns }, (_, i) => rectPoints(-w.width / 2 + f + i * (each + f), f, -w.width / 2 + f + i * (each + f) + each, w.height - f));
  const parts: BuildPart[] = [{ name: 'Fensterrahmen', solid: standing(outline(0), holes, z0, z1, 'frame') }];

  const depth = w.frameDepth * 0.7;
  for (let c = 0; c < w.columns; c++) {
    const start = -w.width / 2 + f + c * (each + f);
    const mid = start + each / 2;
    // Hinges on the outer jambs: the first casement on the left, the others on the right.
    const leftHinge = c === 0;
    const hinge: Vec3 = [leftHinge ? start + gap : start + each - gap, 0, w.offset - depth / 2];
    const casement = w.columns === 1 ? outline(f + gap) : rectPoints(mid - each / 2 + gap, f + gap, mid + each / 2 - gap, w.height - f - gap);
    let panes: Vec2[][];
    if (w.rise > 0) panes = [outline(2 * f + gap)];
    else {
      const [px, py] = [mid - each / 2 + gap + f, 2 * f + gap];
      const [cols, rows] = [w.barsX + 1, w.barsY + 1];
      const [pw, ph] = [(free - w.barsX * w.barWidth) / cols, (w.height - 4 * f - 2 * gap - w.barsY * w.barWidth) / rows];
      panes = Array.from({ length: cols * rows }, (_, i) => {
        const [x, y] = [px + (i % cols) * (pw + w.barWidth), py + Math.floor(i / cols) * (ph + w.barWidth)];
        return rectPoints(x, y, x + pw, y + ph);
      });
    }
    const wood = standing(casement, panes, -depth / 2, depth / 2, 'frame');
    const glass = panes.map((pane) => standing(pane, [], -w.glass / 2, w.glass / 2, 'glass'));
    const solid = moveSolid(joinSolids([wood, ...glass]), [-hinge[0], 0, depth / 2]);
    // Casements open into the room (-Z).
    parts.push({ name: w.columns > 1 ? `Fensterflügel ${c + 1}` : 'Fensterflügel', solid, origin: hinge, turn: leftHinge ? w.open : -w.open });
  }
  if (w.sillDepth > 0) {
    // From the frame to beyond the outer face of the wall, sloping slightly outwards, just above the masonry.
    const [back, front] = [z1, w.wallOut + w.sillDepth];
    if (front - back > 0.005) {
      const [t, drop] = [0.02, Math.min(0.02, (front - back) * 0.08)];
      const side: Vec2[] = [[0, 0.001], [front - back, 0.001], [front - back, 0.001 + t], [0, 0.001 + t + drop]];
      // Seen from +X: z runs to the left, so the outline is drawn with x = -z.
      const outer = side.map(([z, y]): Vec2 => [-(back + z), y]).reverse();
      parts.push({ name: 'Fensterbank', solid: new Solid('sill').extrude({ outer, holes: [] }, { x: [0, 0, -1], y: [0, 1, 0] }, -w.width / 2, w.width / 2).build() });
    }
  }
  return { parts, info: { glassArea: Number((w.columns * (w.rise > 0 ? areaOf(outline(2 * f + gap)) : (free - w.barsX * w.barWidth) * (w.height - 4 * f - 2 * gap - w.barsY * w.barWidth))).toFixed(4)) } };
}

const areaOf = (points: readonly Vec2[]) => Math.abs(points.reduce((sum, p, i) => sum + p[0] * points[(i + 1) % points.length][1] - points[(i + 1) % points.length][0] * p[1], 0)) / 2;

export interface CasingSpec {
  /** Clear size of the wall opening. */
  width: number;
  height: number;
  rise: number;
  wallThickness: number;
  /** Thickness of the lining on the jambs. */
  lining: number;
  /** The boards that cover the joint on both faces of the wall. */
  casingWidth: number;
  casingThickness: number;
  arcSegments: number;
}

/** A door lining: jambs and head around the opening with cover boards on both sides, mitred, in one piece. */
export function casingSolid(c: CasingSpec): SlotMesh {
  const [t, half] = [c.lining, c.wallThickness / 2];
  if (c.width - 2 * t < 0.1 || c.height - t < 0.1) throw new Error(`The opening (${c.width} x ${c.height} m) is too small for a lining of ${t} m`);
  const contour = openingContour(-c.width / 2, c.width / 2, 0, c.height, c.rise, c.arcSegments);
  // Up the left jamb, over the head, down the right one. On the way up the profile's x points to +X: into the opening.
  const path = [contour[0], ...contour.slice(2).reverse(), contour[1]].map(([x, y]): Vec3 => [x, y, 0]);
  const [w, d] = [c.casingWidth, c.casingThickness];
  const outer: Vec2[] = w > 0 && d > 0
    ? [[t, -half - d], [t, half + d], [-w, half + d], [-w, half], [0, half], [0, -half], [-w, -half], [-w, -half - d]]
    : [[t, -half], [t, half], [0, half], [0, -half]];
  const { mesh } = createSweep({ shape: { outer, holes: [] } }, { points: path }, { frame: 'minimal' });
  return { mesh, slots: mesh.faces.map(() => 'casing') };
}

export const doorStyles = ['flat', 'panels', 'glass'] as const;

export interface DoorSpec extends CasingSpec {
  style: (typeof doorStyles)[number];
  leaves: 1 | 2;
  /** Hinge side seen from outside (+Z). */
  hinge: 'left' | 'right';
  /** Degrees; positive opens into the room (-Z), negative outwards. */
  open: number;
  leafThickness: number;
  /** Rows of panels or panes. */
  panels: number;
  frame: boolean;
  handle: boolean;
}

/** A leaf standing from x = 0 to `width`: plain, with sunk panels on both sides, or with panes. */
function leafSolid(contour: readonly Vec2[], fields: readonly Vec2[][], style: DoorSpec['style'], thickness: number): SlotMesh {
  const half = thickness / 2;
  if (style === 'flat' || fields.length === 0) return standing(contour, [], -half, half, 'door');
  if (style === 'glass') return joinSolids([standing(contour, fields, -half, half, 'door'), ...fields.map((pane) => standing(pane, [], -0.004, 0.004, 'glass'))]);
  // Sunk panels: the face with holes, and in every hole its sides and the panel further back.
  const solid = new Solid('door');
  const sunk = half * 0.5;
  for (const side of [1, -1]) {
    const at = (z: number) => (x: number, y: number): Vec3 => [x, y, side * z];
    const flip = side < 0;
    solid.region({ outer: contour, holes: fields.map(cw) }, at(half), 'door', flip);
    for (const field of fields) {
      solid.region({ outer: field, holes: [] }, at(sunk), 'door', flip);
      field.forEach((a, i) => {
        const b = field[(i + 1) % field.length];
        const loop = [at(half)(...a), at(half)(...b), at(sunk)(...b), at(sunk)(...a)];
        solid.face(flip ? loop.reverse() : loop);
      });
    }
  }
  contour.forEach((a, i) => {
    const b = contour[(i + 1) % contour.length];
    solid.face([[a[0], a[1], -half], [b[0], b[1], -half], [b[0], b[1], half], [a[0], a[1], half]]);
  });
  return solid.build();
}

/** Lever handles on both faces of a leaf; `x` is the middle of the plate, the lever points towards `side`. */
function handleSolid(x: number, y: number, side: 1 | -1, thickness: number): SlotMesh {
  const solids: SlotMesh[] = [];
  for (const s of [1, -1]) {
    const z = (a: number, b: number): [number, number] => (s > 0 ? [thickness / 2 + a, thickness / 2 + b] : [-thickness / 2 - b, -thickness / 2 - a]);
    const box = (x0: number, x1: number, y0: number, y1: number, d0: number, d1: number) => {
      const [z0, z1] = z(d0, d1);
      solids.push(new Solid('handle').box([Math.min(x0, x1), y0, z0], [Math.max(x0, x1), y1, z1]).build());
    };
    box(x - 0.02, x + 0.02, y - 0.13, y + 0.05, 0, 0.008);
    box(x - 0.009, x + 0.009, y - 0.009, y + 0.009, 0.008, 0.045);
    box(x - side * 0.011, x + side * 0.12, y - 0.01, y + 0.01, 0.045, 0.06);
  }
  return joinSolids(solids);
}

/** A door: lining, and one or two leaves that hang on their hinges. */
export function doorBlock(d: DoorSpec): Block {
  const parts: BuildPart[] = [];
  if (d.frame) parts.push({ name: 'Zarge', solid: casingSolid(d), smooth: d.rise > 0 });
  const lining = d.frame ? d.lining : 0;
  const joint = 0.003;
  const foot = 0.006;
  if (d.rise > 0 && d.leaves === 2) throw new Error('A door with an arch has a single leaf');
  const clear = d.width - 2 * lining;
  const leafWidth = (clear - joint * (d.leaves + 1)) / d.leaves;
  if (leafWidth < 0.25) throw new Error(`A door ${d.width} m wide is too narrow for ${d.leaves} leaf/leaves`);
  for (let i = 0; i < d.leaves; i++) {
    const x0 = -clear / 2 + joint + i * (leafWidth + joint);
    // The left leaf of two hangs on the left.
    const left = d.leaves === 2 ? i === 0 : d.hinge === 'left';
    // On the side the leaf turns to, so that it swings clear of the lining.
    const hinge: Vec3 = [left ? x0 : x0 + leafWidth, 0, d.open < 0 ? d.leafThickness / 2 : -d.leafThickness / 2];
    const contour = openingContour(-d.width / 2, d.width / 2, 0, d.height, d.rise, d.arcSegments, lining + joint, foot).map(([x, y]): Vec2 => (d.leaves === 1 ? [x, y] : [x < 0 ? x0 : x0 + leafWidth, y]));
    const top = d.height - lining - joint - d.rise;
    const border = Math.min(0.11, leafWidth * 0.18);
    const rows = d.style === 'flat' ? 0 : d.panels;
    const fieldHeight = (top - foot - border * (rows + 1)) / Math.max(1, rows);
    if (rows > 0 && fieldHeight < 0.05) throw new Error(`${rows} panels do not fit into a leaf ${(top - foot).toFixed(2)} m high`);
    const fields = Array.from({ length: rows }, (_, r) => rectPoints(x0 + border, foot + border + r * (fieldHeight + border), x0 + leafWidth - border, foot + border + r * (fieldHeight + border) + fieldHeight));
    const solids = [leafSolid(contour, fields, d.style, d.leafThickness)];
    if (d.handle) solids.push(handleSolid(left ? x0 + leafWidth - 0.05 : x0 + 0.05, Math.min(1.05, d.height * 0.5), left ? -1 : 1, d.leafThickness));
    parts.push({ name: d.leaves === 2 ? `Türblatt ${left ? 'links' : 'rechts'}` : 'Türblatt', solid: moveSolid(joinSolids(solids), [-hinge[0], 0, -hinge[2]]), origin: hinge, turn: left ? d.open : -d.open });
  }
  return { parts, info: { clearWidth: Number(clear.toFixed(4)), clearHeight: Number((d.height - lining).toFixed(4)) } };
}
