// More primitives (see primitives.ts): each centred on the origin, Y up, closed (but for the grid), faces counter-clockwise
// from outside. Without UVs, like all primitives.
import { z } from 'zod';
import type { PolyMesh, Vec3 } from '../types';
import { archPoints, type Vec2 } from './outline2d';
import { Solid, sub3 } from './solid';

export const moreTypes = ['rounded_cube', 'capsule', 'hemisphere', 'wedge', 'pyramid', 'pipe', 'grid', 'stairs', 'ramp', 'spiral_stairs', 'arch'] as const;
export type MoreType = (typeof moreTypes)[number];

const meters = z.number().positive().finite();

/** Parameters that only these types read. */
export const moreShape = {
  bevel: meters.default(0.1).describe('rounded_cube: radius of the rounded edges in meters.'),
  bevelSegments: z.number().int().min(1).max(32).default(3).describe('rounded_cube: pieces per rounded edge; 1 = a flat chamfer.'),
  cellsX: z.number().int().min(1).max(1000).default(10).describe('grid: cells along X.'),
  cellsZ: z.number().int().min(1).max(1000).default(10).describe('grid: cells along Z.'),
  steps: z.number().int().min(1).max(500).default(12).describe('stairs / spiral_stairs: number of steps.'),
  stepHeight: meters.default(0.175).describe('stairs / spiral_stairs: rise of one step in meters.'),
  stepDepth: meters.default(0.28).describe('stairs: going of one step in meters.'),
  width: meters.default(1).describe('stairs / ramp / spiral_stairs: width of the flight; arch: clear width of the opening.'),
  length: meters.default(3).describe('ramp: horizontal length of the slope in meters.'),
  rise: meters.default(0.5).describe('ramp: height at the top; arch: height of the curve above the legs, at most half of the width (a half circle).'),
  landing: z.number().min(0).finite().default(0).describe('ramp: length of the level top behind the slope in meters.'),
  turn: z.number().positive().max(3600).default(270).describe('spiral_stairs: turn over all steps in degrees, counter-clockwise seen from above.'),
  legHeight: z.number().min(0).finite().default(1.5).describe('arch: height of the straight legs under the curve in meters.'),
  thickness: meters.default(0.2).describe('arch: thickness of the band around the opening in meters.'),
  depth: meters.default(0.3).describe('arch: thickness along Z in meters.'),
};

interface Shared {
  size: number;
  dimensions?: Vec3;
  radius: number;
  height: number;
  segments: number;
  rings: number;
  innerRadius: number;
  outerRadius: number;
}
type Shape = Shared & z.infer<z.ZodObject<typeof moreShape>>;

export function createMore(type: MoreType, s: Shape): PolyMesh {
  const box: Vec3 = s.dimensions ?? [s.size, s.size, s.size];
  switch (type) {
    case 'rounded_cube':
      return roundedCube(box, s.bevel, s.bevelSegments);
    case 'capsule':
      return capsule(s.radius, s.height, s.segments, s.rings);
    case 'hemisphere':
      return hemisphere(s.radius, s.segments, s.rings);
    case 'wedge':
      return wedge(box);
    case 'pyramid':
      return pyramid(box);
    case 'pipe':
      return pipe(s.innerRadius, s.outerRadius, s.height, s.segments);
    case 'grid':
      return grid(box[0], box[2], s.cellsX, s.cellsZ);
    case 'stairs':
      return stairs(s.steps, s.width, s.stepHeight, s.stepDepth);
    case 'ramp':
      return ramp(s.width, s.length, s.rise, s.landing);
    case 'spiral_stairs':
      return spiralStairs(s.steps, s.stepHeight, s.innerRadius, s.width, s.turn, s.segments);
    case 'arch':
      return arch(s.width, s.rise, s.legHeight, s.thickness, s.depth, s.segments);
  }
}

const bare = (solid: Solid): PolyMesh => {
  const { positions, faces } = solid.build().mesh;
  return { positions, faces };
};

/** Moves the mesh so that its bounding box is centred on the origin. */
function centred(mesh: PolyMesh): PolyMesh {
  const [min, max] = [[Infinity, Infinity, Infinity], [-Infinity, -Infinity, -Infinity]];
  mesh.positions.forEach((v, i) => {
    min[i % 3] = Math.min(min[i % 3], v);
    max[i % 3] = Math.max(max[i % 3], v);
  });
  return { ...mesh, positions: mesh.positions.map((v, i) => Math.round((v - (min[i % 3] + max[i % 3]) / 2) * 1e9) / 1e9 + 0) };
}

/** An outline in x, y (counter-clockwise) as a solid of thickness `depth` along Z. */
function plate(outline: readonly Vec2[], depth: number): PolyMesh {
  return bare(new Solid().extrude({ outer: outline, holes: [] }, { x: [1, 0, 0], y: [0, 1, 0] }, -depth / 2, depth / 2));
}

/**
 * A box whose edges and corners are rounded with `radius`: one step is a chamfer (corners become triangles), more
 * steps approach a round edge.
 */
export function roundedCube([x, y, z]: Vec3, radius: number, steps: number): PolyMesh {
  const half = [x / 2, y / 2, z / 2] as const;
  if (radius >= Math.min(...half)) throw new Error(`bevel (${radius}) must be smaller than half of the shortest edge (${Math.min(...half)})`);
  const core = half.map((h) => h - radius) as Vec3;
  const solid = new Solid();
  /** The corner patch point: `i` steps from +X towards +Z at height step `j` from the equator to +Y. */
  const place = (sign: Vec3, d: Vec3): Vec3 => [0, 1, 2].map((a) => sign[a] * (core[a] + radius * d[a])) as Vec3;
  const angle = (k: number) => (k / steps) * (Math.PI / 2);
  const direction = (i: number, j: number): Vec3 => [Math.cos(angle(j)) * Math.cos(angle(i)), Math.sin(angle(j)), Math.cos(angle(j)) * Math.sin(angle(i))];
  const add = (loop: readonly Vec3[], out: Vec3) => {
    // The winding follows from the side that looks outwards.
    const [a, b] = [sub3(loop[1], loop[0]), sub3(loop[loop.length - 1], loop[0])];
    const n = [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
    solid.face(n[0] * out[0] + n[1] * out[1] + n[2] * out[2] > 0 ? loop : [...loop].reverse());
  };
  const axes: Vec3[] = [[1, 0, 0], [0, 1, 0], [0, 0, 1]];
  for (let a = 0; a < 3; a++) {
    const [b, c] = [(a + 1) % 3, (a + 2) % 3];
    for (const s of [-1, 1]) {
      // The flat side.
      const corner = (sb: number, sc: number): Vec3 => {
        const sign: Vec3 = [1, 1, 1];
        [sign[a], sign[b], sign[c]] = [s, sb, sc];
        return place(sign, axes[a]);
      };
      const out: Vec3 = [0, 0, 0];
      out[a] = s;
      add([corner(-1, -1), corner(1, -1), corner(1, 1), corner(-1, 1)], out);
      // The four edges along axis c between the sides of a and b.
      for (const sb of [-1, 1]) {
        for (let k = 0; k < steps; k++) {
          const d = (n: number): Vec3 => {
            const v: Vec3 = [0, 0, 0];
            [v[a], v[b]] = [Math.cos(angle(n)), Math.sin(angle(n))];
            return v;
          };
          const sign = (sc: number): Vec3 => {
            const v: Vec3 = [1, 1, 1];
            [v[a], v[b], v[c]] = [s, sb, sc];
            return v;
          };
          const outward: Vec3 = [0, 0, 0];
          [outward[a], outward[b]] = [s, sb];
          add([place(sign(-1), d(k)), place(sign(-1), d(k + 1)), place(sign(1), d(k + 1)), place(sign(1), d(k))], outward);
        }
      }
    }
  }
  for (const sx of [-1, 1]) for (const sy of [-1, 1]) for (const sz of [-1, 1]) {
    const sign: Vec3 = [sx, sy, sz];
    for (let j = 0; j < steps; j++) for (let i = 0; i < steps; i++) {
      const loop = [direction(i, j), direction(i + 1, j), direction(i + 1, j + 1), direction(i, j + 1)].map((d) => place(sign, d));
      // The row at the top ends in one point.
      add(j === steps - 1 ? loop.slice(0, 3) : loop, sign);
    }
  }
  return bare(solid);
}

/** A cylinder of `height` with a half sphere on both ends (the total height is height + 2 * radius). */
export function capsule(radius: number, height: number, segments: number, rings: number): PolyMesh {
  const quarter = Math.max(1, Math.round(rings / 2));
  const line: Vec2[] = [];
  for (let k = 0; k <= quarter; k++) line.push([radius * Math.sin((k / quarter) * (Math.PI / 2)), -height / 2 - radius * Math.cos((k / quarter) * (Math.PI / 2))]);
  for (let k = quarter; k >= 0; k--) line.push([radius * Math.sin((k / quarter) * (Math.PI / 2)), height / 2 + radius * Math.cos((k / quarter) * (Math.PI / 2))]);
  return turned(line, segments);
}

/** The upper half of a sphere with a flat, closed underside. */
export function hemisphere(radius: number, segments: number, rings: number): PolyMesh {
  const quarter = Math.max(1, Math.round(rings / 2));
  const line: Vec2[] = [[0, 0]];
  for (let k = quarter; k >= 0; k--) line.push([radius * Math.sin((k / quarter) * (Math.PI / 2)), radius * Math.cos((k / quarter) * (Math.PI / 2))]);
  return centred(turned(line, segments));
}

/** A cylinder with a round hole along its axis. */
export function pipe(inner: number, outer: number, height: number, segments: number): PolyMesh {
  if (!(inner > 0) || inner >= outer) throw new Error(`innerRadius (${inner}) must be greater than 0 and smaller than outerRadius (${outer})`);
  const h = height / 2;
  return turned([[inner, -h], [outer, -h], [outer, h], [inner, h]], segments, true);
}

/** A profile from bottom to top turned about Y; discs at the axis are n-gons, everything else quads and triangles. */
function turned(line: readonly Vec2[], segments: number, ring = false): PolyMesh {
  const solid = new Solid();
  const at = ([r, y]: Vec2, i: number): Vec3 => {
    const a = ((i % segments) / segments) * 2 * Math.PI;
    return [r * Math.cos(a), y, -r * Math.sin(a)];
  };
  const edges = ring ? line.length : line.length - 1;
  for (let k = 0; k < edges; k++) {
    const [a, b] = [line[k], line[(k + 1) % line.length]];
    if (a[1] === b[1] && (a[0] === 0 || b[0] === 0)) {
      const rim = Array.from({ length: segments }, (_, i) => at(a[0] === 0 ? b : a, i));
      solid.face(a[0] === 0 ? rim.reverse() : rim);
      continue;
    }
    for (let i = 0; i < segments; i++) solid.face([at(a, i), at(a, i + 1), at(b, i + 1), at(b, i)]);
  }
  return bare(solid);
}

/** Half a box: full height at the back (-Z), falling to an edge at the front (+Z). */
export function wedge([x, y, z]: Vec3): PolyMesh {
  const [a, b, c] = [x / 2, y / 2, z / 2];
  const solid = new Solid();
  solid.face([[-a, -b, -c], [a, -b, -c], [a, -b, c], [-a, -b, c]]);
  solid.face([[a, -b, -c], [-a, -b, -c], [-a, b, -c], [a, b, -c]]);
  solid.face([[-a, -b, c], [a, -b, c], [a, b, -c], [-a, b, -c]]);
  solid.face([[-a, -b, -c], [-a, -b, c], [-a, b, -c]]);
  solid.face([[a, -b, c], [a, -b, -c], [a, b, -c]]);
  return bare(solid);
}

/** A pyramid on a rectangular base. */
export function pyramid([x, y, z]: Vec3): PolyMesh {
  const [a, b, c] = [x / 2, y / 2, z / 2];
  const base: Vec3[] = [[-a, -b, c], [a, -b, c], [a, -b, -c], [-a, -b, -c]];
  const solid = new Solid();
  base.forEach((p, i) => solid.face([p, base[(i + 1) % 4], [0, b, 0]]));
  solid.face([...base].reverse());
  return bare(solid);
}

/** A flat sheet of quads facing +Y. */
export function grid(x: number, z: number, cellsX: number, cellsZ: number): PolyMesh {
  const positions: number[] = [];
  for (let k = 0; k <= cellsZ; k++) for (let i = 0; i <= cellsX; i++) positions.push(-x / 2 + (x * i) / cellsX + 0, 0, -z / 2 + (z * k) / cellsZ + 0);
  const at = (i: number, k: number) => k * (cellsX + 1) + i;
  const faces: number[][] = [];
  for (let k = 0; k < cellsZ; k++) for (let i = 0; i < cellsX; i++) faces.push([at(i, k + 1), at(i + 1, k + 1), at(i + 1, k), at(i, k)]);
  return { positions, faces };
}

/** Straight stairs, solid down to the floor: they climb from the front (+Z) to the back (-Z). */
export function stairs(steps: number, width: number, rise: number, going: number): PolyMesh {
  // The side seen from +X: "right" is -Z.
  const outline: Vec2[] = [[0, 0], [steps * going, 0]];
  for (let i = steps - 1; i >= 0; i--) outline.push([(i + 1) * going, (i + 1) * rise], [i * going, (i + 1) * rise]);
  const solid = new Solid().extrude({ outer: dedupe(outline), holes: [] }, { x: [0, 0, -1], y: [0, 1, 0] }, -width / 2, width / 2);
  return centred(bare(solid));
}

const dedupe = (points: readonly Vec2[]) => points.filter((p, i) => i === 0 || p[0] !== points[i - 1][0] || p[1] !== points[i - 1][1]);

/** A ramp that climbs `rise` over `length` towards -Z, with a level top of `landing` behind it. */
export function ramp(width: number, length: number, rise: number, landing: number): PolyMesh {
  const outline: Vec2[] = [[0, 0], [length + landing, 0], [length + landing, rise], ...(landing > 0 ? ([[length, rise]] as Vec2[]) : [])];
  return centred(bare(new Solid().extrude({ outer: outline, holes: [] }, { x: [0, 0, -1], y: [0, 1, 0] }, -width / 2, width / 2)));
}

/**
 * Stairs that wind about the Y axis, counter-clockwise from above, starting at +X. Every step reaches two rises down,
 * so the underside is stepped as well and the flight is one solid.
 */
export function spiralStairs(steps: number, rise: number, inner: number, width: number, turn: number, segments: number): PolyMesh {
  if (!(inner > 0)) throw new Error('innerRadius must be greater than 0 for spiral_stairs');
  if (turn / steps > 90) throw new Error(`spiral_stairs: ${steps} steps over ${turn} degrees are ${turn / steps} degrees each; at most 90 are possible`);
  const outer = inner + width;
  const pieces = Math.max(1, Math.round((segments * turn) / steps / 360));
  const solid = new Solid();
  const top = (i: number) => (i + 1) * rise;
  const bottom = (i: number) => Math.max(0, (i - 1) * rise);
  const at = (r: number, step: number, y: number): Vec3 => {
    const a = ((step / steps) * turn * Math.PI) / 180;
    return [r * Math.cos(a), y, -r * Math.sin(a)];
  };
  // Heights at which a neighbouring step has a corner on the plane between two steps.
  const levels = (plane: number, low: number, high: number) =>
    [...new Set([plane - 1, plane].filter((i) => i >= 0 && i < steps).flatMap((i) => [bottom(i), top(i)]))].filter((y) => y > low + 1e-9 && y < high - 1e-9).sort((a, b) => a - b);
  for (let i = 0; i < steps; i++) {
    const [lo, hi] = [bottom(i), top(i)];
    for (let k = 0; k < pieces; k++) {
      const [s, e] = [i + k / pieces, i + (k + 1) / pieces];
      const [onStart, onEnd] = [k === 0 ? levels(i, lo, hi) : [], k === pieces - 1 ? levels(i + 1, lo, hi) : []];
      for (const [r, flip] of [[outer, false], [inner, true]] as const) {
        const loop = [at(r, s, lo), at(r, e, lo), ...onEnd.map((y) => at(r, e, y)), at(r, e, hi), at(r, s, hi), ...[...onStart].reverse().map((y) => at(r, s, y))];
        solid.face(flip ? loop.reverse() : loop);
      }
      solid.face([at(inner, s, hi), at(outer, s, hi), at(outer, e, hi), at(inner, e, hi)]);
      solid.face([at(inner, e, lo), at(outer, e, lo), at(outer, s, lo), at(inner, s, lo)]);
    }
  }
  // The planes between the steps: what one side covers and the other does not.
  for (let plane = 0; plane <= steps; plane++) {
    const range = (i: number): [number, number] | null => (i >= 0 && i < steps ? [bottom(i), top(i)] : null);
    const [before, after] = [range(plane - 1), range(plane)];
    const cuts = [...new Set([...(before ?? []), ...(after ?? [])])].sort((a, b) => a - b);
    for (let c = 0; c + 1 < cuts.length; c++) {
      const [y0, y1] = [cuts[c], cuts[c + 1]];
      const inside = (r: [number, number] | null) => r !== null && r[0] <= y0 + 1e-9 && r[1] >= y1 - 1e-9;
      if (inside(before) === inside(after)) continue;
      const loop = [at(inner, plane, y0), at(outer, plane, y0), at(outer, plane, y1), at(inner, plane, y1)];
      // Seen from the step before (looking counter-clockwise) the outer end is on the right.
      solid.face(inside(after) ? loop : loop.reverse());
    }
  }
  return centred(bare(solid));
}

/** An arch standing in the XY plane: a band of `thickness` around an opening `width` wide, on legs of `legHeight`. */
export function arch(width: number, rise: number, legHeight: number, thickness: number, depth: number, segments: number): PolyMesh {
  const half = width / 2;
  if (rise > half + 1e-9) throw new Error(`rise (${rise}) can be at most half of the width (${half}): a half circle`);
  const radius = (half * half + rise * rise) / (2 * rise);
  const centre = legHeight + rise - radius;
  const inner = archPoints(-half, half, legHeight, rise, segments);
  // The band is equally thick everywhere: the outer points lie on the same rays.
  const outer = inner.map(([x, y]): Vec2 => [x + ((x - 0) / radius) * thickness, y + ((y - centre) / radius) * thickness]);
  const legs = legHeight > 0;
  // A flat arch leaves its supports at a slant; on legs the band goes straight down from there.
  const outline: Vec2[] = legs
    ? [[half, 0], [outer[0][0], 0], ...outer, [outer[segments][0], 0], [-half, 0], ...[...inner].reverse()]
    : [...outer, ...[...inner].reverse()];
  return centred(plate(outline, depth));
}
