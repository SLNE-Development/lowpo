// Collision shapes for a mesh: it is cut into nearly convex parts on a grid, the parts are joined again up to the allowed
// number, and every part gets a box, a capsule or its convex hull. Empty space that somebody could stand in counts more
// than other empty space, so floors and doorways are the last to be covered. DOM-free.
import type { Vec3 } from '../types';
import type { PolyMesh } from '../types';
import { initManifold, manifoldModule } from '../modifiers/boolean';
import { dropSmallParts, extent } from './decimate';
import { boxMeetsTriangle, latticeOf, type Lattice } from './lattice';
import { NearestSurface, oneSidedDeviation, surfaceOf, type Deviation } from './nearest';
import { concatMeshes } from './attributes';

export const colliderKinds = ['box', 'capsule', 'convex'] as const;
export type ColliderKind = (typeof colliderKinds)[number];

export interface ColliderOptions {
  /** 'auto': the simplest shape that fits each part. */
  shape: ColliderKind | 'auto';
  max: number;
  /** Loose parts with a smaller diagonal (meters) get no collider. */
  minPart: number;
  /** Grid cells along the longest side. */
  resolution: number;
  /** Most vertices of a convex part. */
  maxVertices: number;
  /** Meters above a floor that have to stay free. */
  headroom: number;
}

export interface ColliderShape {
  kind: ColliderKind;
  center: Vec3;
  /** Rotation, 3 x 3 row by row. */
  rotation: number[];
  /** Around the origin, not rotated. */
  mesh: PolyMesh;
  /** Box. */
  size?: Vec3;
  /** Capsule along Y; `height` includes both ends. */
  radius?: number;
  height?: number;
}

export interface ColliderFit {
  shapes: ColliderShape[];
  /** How far the shapes stand out into empty space. */
  overhang: Deviation;
  /** How far the model stands out of the shapes. */
  gap: Deviation;
  /** Floor area with headroom, and how much of it a shape covers. */
  walkable: number;
  blocked: number;
  droppedParts: number;
}

interface Cell {
  /** Grid cells: from (included) and to (excluded). */
  lo: [number, number, number];
  hi: [number, number, number];
  /** The same box in meters; infinite at the outside of the grid. */
  min: Vec3;
  max: Vec3;
}

interface Part {
  cells: Cell[];
  /** Hull corners in grid units. */
  points: Vec3[];
  volume: number;
  solid: number;
  /** Weighted empty space in the hull. */
  empty: number;
}

/** Outward planes nx, ny, nz, d (n * p <= d inside). */
type Planes = number[];

interface Hull {
  positions: number[];
  triangles: number[];
  volume: number;
}

function hullOf(points: readonly Vec3[]): Hull | null {
  if (points.length < 4) return null;
  const hull = manifoldModule().Manifold.hull(points as Vec3[]);
  try {
    if (hull.numTri() < 4) return null;
    const { numProp, vertProperties, triVerts } = hull.getMesh();
    const positions: number[] = [];
    for (let i = 0; i < vertProperties.length; i += numProp) positions.push(vertProperties[i], vertProperties[i + 1], vertProperties[i + 2]);
    return { positions, triangles: Array.from(triVerts), volume: hull.volume() };
  } finally {
    hull.delete();
  }
}

function planesOf(positions: readonly number[], triangles: readonly number[]): Planes {
  const planes: Planes = [];
  const seen = new Set<string>();
  for (let t = 0; t < triangles.length; t += 3) {
    const [a, b, c] = [triangles[t] * 3, triangles[t + 1] * 3, triangles[t + 2] * 3];
    const u = [positions[b] - positions[a], positions[b + 1] - positions[a + 1], positions[b + 2] - positions[a + 2]];
    const v = [positions[c] - positions[a], positions[c + 1] - positions[a + 1], positions[c + 2] - positions[a + 2]];
    const n = [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]];
    const length = Math.hypot(n[0], n[1], n[2]);
    if (length < 1e-14) continue;
    for (let k = 0; k < 3; k++) n[k] /= length;
    const d = n[0] * positions[a] + n[1] * positions[a + 1] + n[2] * positions[a + 2];
    const key = `${n.map((x) => Math.round(x * 1e4)).join()},${Math.round(d * 1e4)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    planes.push(n[0], n[1], n[2], d);
  }
  return planes;
}

const holds = (planes: Planes, x: number, y: number, z: number, slack: number): boolean => {
  for (let i = 0; i < planes.length; i += 4) if (planes[i] * x + planes[i + 1] * y + planes[i + 2] * z > planes[i + 3] + slack) return false;
  return true;
};

class Grid {
  readonly solid: Uint8Array;
  /** What an empty grid cell costs when a shape covers it: 0 right at the surface (rounding), more where one can stand. */
  readonly cost: Float32Array;
  /** Cells above a floor that have to stay free, by floor: start of the run, cells in it. */
  readonly runs: { x: number; y: number; z: number; height: number }[] = [];
  /** Per axis and plane between cells: the coordinate to cut at, and the area of the faces that lie there. */
  readonly cuts: { at: number; area: number }[][];

  constructor(
    readonly lattice: Lattice,
    readonly p: readonly number[],
    headroom: number,
  ) {
    const { size, step, origin, triangles, inside } = lattice;
    const [nx, ny, nz] = size;
    const solid = (this.solid = Uint8Array.from(inside));
    for (let t = 0; t < triangles.length / 3; t++) {
      const corner = [0, 1, 2].map((k) => triangles[t * 3 + k] * 3);
      const range = [0, 1, 2].map((a) => [
        Math.max(0, Math.round((Math.min(...corner.map((o) => p[o + a])) - origin[a]) / step - 1e-6)),
        Math.min(size[a] - 1, Math.round((Math.max(...corner.map((o) => p[o + a])) - origin[a]) / step + 1e-6)),
      ]);
      for (let z = range[2][0]; z <= range[2][1]; z++) {
        for (let y = range[1][0]; y <= range[1][1]; y++) {
          for (let x = range[0][0]; x <= range[0][1]; x++) {
            const i = x + nx * (y + ny * z);
            if (!solid[i] && boxMeetsTriangle(p, triangles, t, origin[0] + x * step, origin[1] + y * step, origin[2] + z * step, step / 2)) solid[i] = 1;
          }
        }
      }
    }

    const cost = (this.cost = new Float32Array(solid.length));
    for (let z = 0; z < nz; z++) {
      for (let y = 0; y < ny; y++) {
        for (let x = 0; x < nx; x++) {
          const i = x + nx * (y + ny * z);
          if (solid[i]) continue;
          let near = false;
          for (let c = Math.max(0, z - 1); c <= Math.min(nz - 1, z + 1) && !near; c++) {
            for (let b = Math.max(0, y - 1); b <= Math.min(ny - 1, y + 1) && !near; b++) {
              for (let a = Math.max(0, x - 1); a <= Math.min(nx - 1, x + 1) && !near; a++) near = solid[a + nx * (b + ny * c)] === 1;
            }
          }
          if (!near) cost[i] = 1;
        }
      }
    }
    const need = Math.max(2, Math.round(headroom / step));
    for (let z = 0; z < nz; z++) {
      for (let x = 0; x < nx; x++) {
        let any = false;
        for (let y = 0; y < ny && !any; y++) any = solid[x + nx * (y + ny * z)] === 1;
        if (!any) continue;
        for (let y = 0; y < ny; ) {
          if (solid[x + nx * (y + ny * z)]) {
            y++;
            continue;
          }
          const start = y;
          while (y < ny && !solid[x + nx * (y + ny * z)]) y++;
          // Open to the sky, or high enough to stand in; the bottom of the grid is the ground the model stands on.
          if (y < ny && y - start < need * 0.95) continue;
          const height = Math.min(need, y - start);
          if (start > 0 || y < ny) this.runs.push({ x, y: start, z, height });
          for (let k = 0; k < height; k++) {
            const i = x + nx * (start + k + ny * z);
            if (cost[i] > 0) cost[i] = 4;
          }
        }
      }
    }

    this.cuts = size.map((n, a) => Array.from({ length: n + 1 }, (_, i) => ({ at: origin[a] + (i - 0.5) * step, area: 0 })));
    for (let t = 0; t < triangles.length; t += 3) {
      const [a, b, c] = [triangles[t] * 3, triangles[t + 1] * 3, triangles[t + 2] * 3];
      const u = [p[b] - p[a], p[b + 1] - p[a + 1], p[b + 2] - p[a + 2]];
      const v = [p[c] - p[a], p[c + 1] - p[a + 1], p[c + 2] - p[a + 2]];
      const n = [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]];
      const length = Math.hypot(n[0], n[1], n[2]);
      const axis = n.findIndex((x) => Math.abs(x) > 0.9995 * length);
      if (axis < 0 || length === 0) continue;
      const at = p[a + axis];
      const plane = (at - origin[axis]) / step + 0.5;
      const cut = this.cuts[axis][n[axis] > 0 ? Math.ceil(plane) : Math.floor(plane)];
      if (!cut) continue;
      // The coordinate of the largest face wins; faces next to it add to how much the plane counts.
      if (length > cut.area || cut.area === 0) cut.at = at;
      cut.area += length;
    }
  }

  /** Corners of the solid cells in the box that can be hull corners, in grid units. */
  corners({ lo, hi }: Pick<Cell, 'lo' | 'hi'>): { points: Vec3[]; solid: number } {
    const [nx, ny] = this.lattice.size;
    const points: Vec3[] = [];
    let count = 0;
    let previous: [number, number][] = [];
    for (let x = lo[0]; x < hi[0]; x++) {
      const rim: [number, number][] = [];
      for (let z = lo[2]; z < hi[2]; z++) {
        let first = -1;
        let last = -1;
        for (let y = lo[1]; y < hi[1]; y++) {
          if (!this.solid[x + nx * (y + ny * z)]) continue;
          count++;
          if (first < 0) first = y;
          last = y;
        }
        if (first >= 0) rim.push([first, z], [last + 1, z], [first, z + 1], [last + 1, z + 1]);
      }
      const hull = outline(rim);
      for (const [y, z] of previous) points.push([x, y, z]);
      for (const [y, z] of hull) points.push([x, y, z]);
      previous = hull;
    }
    for (const [y, z] of previous) points.push([hi[0], y, z]);
    return { points, solid: count };
  }

  private readonly scores = new Map<string, number>();

  /** How bad one hull for the box would be: its volume and the empty space in it, less for a part that is convex already. */
  score(cell: Cell): number {
    const key = `${cell.lo},${cell.hi}`;
    let score = this.scores.get(key);
    if (score === undefined) {
      const { points, solid } = this.corners(cell);
      const hull = solid > 0 ? hullOf(points) : null;
      // Between equals (a hollow box, wherever it is cut) the cut that takes a convex piece off wins.
      score = hull ? hull.volume + this.emptyIn(hull) - 0.4 * solid * Math.max(0, (solid / hull.volume - 0.9) / 0.1) : 0;
      this.scores.set(key, score);
    }
    return score;
  }

  /** The weighted empty cells in a hull (grid units). */
  emptyIn(hull: Hull): number {
    const planes = planesOf(hull.positions, hull.triangles);
    const lo = [Infinity, Infinity, Infinity];
    const hi = [-Infinity, -Infinity, -Infinity];
    hull.positions.forEach((v, i) => {
      lo[i % 3] = Math.min(lo[i % 3], v);
      hi[i % 3] = Math.max(hi[i % 3], v);
    });
    const [nx, ny] = this.lattice.size;
    let sum = 0;
    for (let z = Math.max(0, Math.floor(lo[2])); z < hi[2]; z++) {
      for (let y = Math.max(0, Math.floor(lo[1])); y < hi[1]; y++) {
        for (let x = Math.max(0, Math.floor(lo[0])); x < hi[0]; x++) {
          const c = this.cost[x + nx * (y + ny * z)];
          if (c > 0 && holds(planes, x + 0.5, y + 0.5, z + 0.5, 1e-6)) sum += c;
        }
      }
    }
    return sum;
  }

  part(cells: Cell[], points: readonly Vec3[], solid: number): Part {
    const hull = hullOf(points);
    if (!hull) return { cells, points: [...points], volume: 0, solid, empty: 0 };
    const corners: Vec3[] = [];
    for (let i = 0; i < hull.positions.length; i += 3) corners.push([hull.positions[i], hull.positions[i + 1], hull.positions[i + 2]]);
    return { cells, points: corners, volume: hull.volume, solid, empty: this.emptyIn(hull) };
  }
}

/** The convex outline of points in a plane (monotone chain), without points on straight lines. */
function outline(points: [number, number][]): [number, number][] {
  if (points.length < 3) return points;
  const sorted = [...points].sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const half = (list: [number, number][]) => {
    const out: [number, number][] = [];
    for (const q of list) {
      while (out.length > 1) {
        const [a, b] = [out[out.length - 2], out[out.length - 1]];
        if ((b[0] - a[0]) * (q[1] - a[1]) - (b[1] - a[1]) * (q[0] - a[0]) > 0) break;
        out.pop();
      }
      out.push(q);
    }
    out.pop();
    return out;
  };
  return [...half(sorted), ...half(sorted.reverse())];
}

/** The cuts of a cell worth trying: along its largest flat faces, and evenly spread ones. */
function cutsOf(grid: Grid, cell: Cell, flat: number, spread: number): { axis: number; sides: [Cell, Cell]; middle: boolean }[] {
  const out: { axis: number; sides: [Cell, Cell]; middle: boolean }[] = [];
  for (let axis = 0; axis < 3; axis++) {
    const planes: number[] = [];
    for (let i = cell.lo[axis] + 1; i < cell.hi[axis]; i++) planes.push(i);
    const byArea = planes.filter((i) => grid.cuts[axis][i].area > 0).sort((a, b) => grid.cuts[axis][b].area - grid.cuts[axis][a].area || a - b);
    const chosen = new Set(byArea.slice(0, flat));
    const middle = planes[planes.length >> 1];
    for (let k = 1; k <= spread; k++) chosen.add(planes[Math.floor((planes.length * k) / (spread + 1))]);
    for (const i of chosen) {
      if (i === undefined) continue;
      const { at } = grid.cuts[axis][i];
      if (!(at > cell.min[axis] && at < cell.max[axis])) continue;
      const left: Cell = { lo: cell.lo, hi: replaced(cell.hi, axis, i), min: cell.min, max: replaced(cell.max, axis, at) };
      const right: Cell = { lo: replaced(cell.lo, axis, i), hi: cell.hi, min: replaced(cell.min, axis, at), max: cell.max };
      out.push({ axis, sides: [left, right], middle: i === middle });
    }
  }
  return out;
}

/** The best cut of a cell, or null when it cannot be cut. */
function bestCut(grid: Grid, cell: Cell): [Cell, Cell] | null {
  const cuts = cutsOf(grid, cell, 10, 5).map((cut) => ({ ...cut, score: grid.score(cut.sides[0]) + grid.score(cut.sides[1]) }));
  if (cuts.length === 0) return null;
  cuts.sort((a, b) => a.score - b.score);
  if (cuts[0].score < grid.score(cell) * 0.8) return cuts[0].sides;
  // No single cut helps much (a ring has to be cut twice before a hull leaves its hole): the best pair of cuts then.
  const tried = [0, 1, 2].flatMap((axis) => {
    const mine = cuts.filter((c) => c.axis === axis);
    return [...new Set([...mine.slice(0, 2), ...mine.filter((c) => c.middle)])];
  });
  let best = cuts[0];
  let least = Infinity;
  for (const cut of tried) {
    let score = 0;
    for (const side of cut.sides) score += Math.min(grid.score(side), ...cutsOf(grid, side, 1, 1).map(({ sides }) => grid.score(sides[0]) + grid.score(sides[1])));
    if (score < least - 1e-9) {
      least = score;
      best = cut;
    }
  }
  return best.sides;
}

const replaced = <T extends readonly number[]>(list: T, index: number, value: number): T => list.map((v, i) => (i === index ? value : v)) as unknown as T;

function split(grid: Grid, limit: number): Part[] {
  const { size } = grid.lattice;
  const whole: Cell = { lo: [0, 0, 0], hi: [...size], min: [-Infinity, -Infinity, -Infinity], max: [Infinity, Infinity, Infinity] };
  const make = (cell: Cell) => {
    const { points, solid } = grid.corners(cell);
    return solid > 0 ? grid.part([cell], points, solid) : null;
  };
  const done: Part[] = [];
  const open: Part[] = [make(whole)].filter((p) => p !== null);
  while (open.length > 0 && open.length + done.length < limit) {
    open.sort((a, b) => b.empty - a.empty);
    const part = open.shift()!;
    const cut = part.empty > Math.max(1, part.solid * 0.004) ? bestCut(grid, part.cells[0]) : null;
    if (!cut) done.push(part);
    else open.push(...cut.map(make).filter((p) => p !== null));
  }
  return [...done, ...open];
}

/** Joins parts while that covers no empty space, then the cheapest ones until there are at most `max`. */
function join(grid: Grid, parts: Part[], max: number): Part[] {
  const list: (Part | null)[] = [...parts];
  const pairs = new Map<string, { part: Part; cost: number; free: boolean }>();
  const consider = (i: number, j: number) => {
    const [a, b] = [list[i]!, list[j]!];
    const part = grid.part([...a.cells, ...b.cells], [...a.points, ...b.points], a.solid + b.solid);
    const extra = part.empty - a.empty - b.empty;
    const swell = part.volume - a.volume - b.volume;
    pairs.set(`${i},${j}`, { part, cost: extra + 0.05 * Math.max(0, swell), free: extra <= 0.5 && part.volume <= 1.03 * (a.volume + b.volume) });
  };
  for (let i = 0; i < list.length; i++) for (let j = i + 1; j < list.length; j++) consider(i, j);
  let count = list.length;
  for (;;) {
    let best: [number, number] | null = null;
    let cost = Infinity;
    for (const [key, pair] of pairs) {
      if ((count > max || pair.free) && pair.cost < cost) {
        cost = pair.cost;
        best = key.split(',').map(Number) as [number, number];
      }
    }
    if (!best) break;
    const [i, j] = best;
    const { part } = pairs.get(`${i},${j}`)!;
    for (const key of [...pairs.keys()]) if (key.split(',').some((k) => Number(k) === i || Number(k) === j)) pairs.delete(key);
    list[i] = part;
    list[j] = null;
    count--;
    for (let k = 0; k < list.length; k++) if (k !== i && list[k]) consider(Math.min(i, k), Math.max(i, k));
  }
  return list.filter((p) => p !== null);
}

/** The points of the mesh in a cell: its triangles cut off at the cell's sides. */
function pointsIn(grid: Grid, cell: Cell, out: Vec3[]): void {
  const { p, lattice } = grid;
  const { triangles } = lattice;
  const eps = lattice.step * 1e-6;
  for (let t = 0; t < triangles.length; t += 3) {
    let polygon: Vec3[] = [0, 1, 2].map((k) => {
      const o = triangles[t + k] * 3;
      return [p[o], p[o + 1], p[o + 2]];
    });
    let outside = false;
    for (let a = 0; a < 3 && !outside; a++) outside = polygon.every((v) => v[a] < cell.min[a] - eps) || polygon.every((v) => v[a] > cell.max[a] + eps);
    if (outside) continue;
    const [u, v, w] = polygon;
    for (let a = 0; a < 3 && polygon.length > 0; a++) {
      polygon = clip(polygon, a, cell.min[a], 1);
      polygon = clip(polygon, a, cell.max[a], -1);
      // What only touches a side belongs to the neighbour, unless it is the skin of the solid on this side.
      for (const [bound, out] of [[cell.min[a], -1], [cell.max[a], 1]] as const) {
        if (!Number.isFinite(bound) || !polygon.every((q) => Math.abs(q[a] - bound) <= eps)) continue;
        const [b, c] = [(a + 1) % 3, (a + 2) % 3];
        const facing = (v[b] - u[b]) * (w[c] - u[c]) - (v[c] - u[c]) * (w[b] - u[b]);
        if (![u, v, w].every((q) => Math.abs(q[a] - bound) <= eps) || facing * out <= 0) polygon = [];
      }
    }
    out.push(...polygon);
  }
  const [nx, ny] = lattice.size;
  for (const x of [0, 1]) {
    for (const y of [0, 1]) {
      for (const z of [0, 1]) {
        const pick = [x, y, z];
        const corner = pick.map((side, a) => (side ? cell.max[a] : cell.min[a])) as Vec3;
        const at = pick.map((side, a) => (side ? cell.hi[a] - 1 : cell.lo[a]));
        if (corner.every(Number.isFinite) && lattice.inside[at[0] + nx * (at[1] + ny * at[2])]) out.push(corner);
      }
    }
  }
}

function clip(polygon: Vec3[], axis: number, bound: number, side: 1 | -1): Vec3[] {
  if (!Number.isFinite(bound)) return polygon;
  const out: Vec3[] = [];
  for (let i = 0; i < polygon.length; i++) {
    const a = polygon[i];
    const b = polygon[(i + 1) % polygon.length];
    const da = (a[axis] - bound) * side;
    const db = (b[axis] - bound) * side;
    if (da >= 0) out.push(a);
    if ((da > 0 && db < 0) || (da < 0 && db > 0)) {
      const t = da / (da - db);
      const q = a.map((v, k) => v + (b[k] - v) * t) as Vec3;
      q[axis] = bound;
      out.push(q);
    }
  }
  return out;
}

// ---------------------------------------------------------------------------------------------------------
// Shapes

const toPoints = (positions: readonly number[]): Vec3[] => Array.from({ length: positions.length / 3 }, (_, i) => [positions[i * 3], positions[i * 3 + 1], positions[i * 3 + 2]]);
const dot = (a: readonly number[], b: readonly number[]) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];

/** Fewer hull corners: the farthest points in evenly spread directions. */
function limited(points: Vec3[], max: number): Vec3[] {
  if (points.length <= max) return points;
  const chosen = new Set<number>();
  for (let count = max * 3; ; count = Math.floor(count * 0.8)) {
    chosen.clear();
    for (let i = 0; i < count; i++) {
      const y = 1 - (2 * i + 1) / count;
      const r = Math.sqrt(1 - y * y);
      const angle = i * 2.399963229728653;
      const d = [Math.cos(angle) * r, y, Math.sin(angle) * r];
      let best = 0;
      for (let k = 1; k < points.length; k++) if (dot(points[k], d) > dot(points[best], d) + 1e-12) best = k;
      chosen.add(best);
    }
    if (chosen.size <= max) return [...chosen].sort((a, b) => a - b).map((i) => points[i]);
  }
}

interface Box {
  /** Three rows: the box axes. */
  axes: Vec3[];
  center: Vec3;
  size: Vec3;
  volume: number;
}

function boxAlong(points: readonly Vec3[], axes: Vec3[]): Box {
  const lo = [Infinity, Infinity, Infinity];
  const hi = [-Infinity, -Infinity, -Infinity];
  for (const q of points) {
    for (let a = 0; a < 3; a++) {
      const d = dot(q, axes[a]);
      if (d < lo[a]) lo[a] = d;
      if (d > hi[a]) hi[a] = d;
    }
  }
  const middle = lo.map((v, a) => (v + hi[a]) / 2);
  const center = [0, 1, 2].map((k) => axes[0][k] * middle[0] + axes[1][k] * middle[1] + axes[2][k] * middle[2]) as Vec3;
  const size = lo.map((v, a) => hi[a] - v) as Vec3;
  return { axes, center, size, volume: size[0] * size[1] * size[2] };
}

const cross = (a: Vec3, b: Vec3): Vec3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const normalize = (a: Vec3): Vec3 => {
  const l = Math.hypot(...a) || 1;
  return [a[0] / l, a[1] / l, a[2] / l];
};

/** The axes in the order and direction closest to x, y, z, right-handed. */
function ordered(axes: Vec3[]): Vec3[] {
  let best = axes;
  let score = -Infinity;
  for (const [i, j, k] of [[0, 1, 2], [0, 2, 1], [1, 0, 2], [1, 2, 0], [2, 0, 1], [2, 1, 0]]) {
    const x = axes[i].map((v) => (axes[i][0] < 0 ? -v : v)) as Vec3;
    const y = axes[j].map((v) => (axes[j][1] < 0 ? -v : v)) as Vec3;
    const z = cross(x, y);
    const s = x[0] + y[1] + z[2] + 0 * k;
    if (s > score + 1e-9) {
      score = s;
      best = [x, y, z];
    }
  }
  return best;
}

/** A small box around the points, straight whenever that is nearly as small. */
function boxOf(hull: Hull): Box {
  const points = toPoints(hull.positions);
  let best = boxAlong(points, [[1, 0, 0], [0, 1, 0], [0, 0, 1]]);
  let limit = best.volume * 0.98;
  const planes = planesOf(hull.positions, hull.triangles);
  for (let i = 0; i < Math.min(planes.length, 4 * 60); i += 4) {
    const w: Vec3 = [planes[i], planes[i + 1], planes[i + 2]];
    const u = normalize(cross(Math.abs(w[1]) < 0.9 ? [0, 1, 0] : [1, 0, 0], w));
    const v = cross(w, u);
    const flat = outline(points.map((q): [number, number] => [dot(q, u), dot(q, v)]));
    for (let k = 0; k < flat.length; k++) {
      const [a, b] = [flat[k], flat[(k + 1) % flat.length]];
      const l = Math.hypot(b[0] - a[0], b[1] - a[1]);
      if (l < 1e-9) continue;
      const [c, s] = [(b[0] - a[0]) / l, (b[1] - a[1]) / l];
      const x = u.map((n, m) => n * c + v[m] * s) as Vec3;
      const box = boxAlong(points, [x, cross(w, x), w]);
      if (box.volume < limit * (1 - 1e-6)) {
        best = box;
        limit = box.volume;
      }
    }
  }
  const { axes } = best;
  return axes[0][0] === 1 && axes[1][1] === 1 ? best : boxAlong(points, ordered(axes));
}

export function boxMesh([x, y, z]: Vec3): PolyMesh {
  const [a, b, c] = [x / 2, y / 2, z / 2];
  return {
    positions: [-a, -b, -c, a, -b, -c, a, b, -c, -a, b, -c, -a, -b, c, a, -b, c, a, b, c, -a, b, c],
    faces: [[4, 5, 6, 7], [1, 0, 3, 2], [5, 1, 2, 6], [0, 4, 7, 3], [7, 6, 2, 3], [0, 1, 5, 4]],
  };
}

/** A capsule along Y; `height` with both ends. */
export function capsuleMesh(radius: number, height: number): PolyMesh {
  const around = 16;
  const rings = 4;
  const half = Math.max(0, height / 2 - radius);
  const positions: number[] = [0, -half - radius, 0];
  const levels: [number, number][] = [];
  for (let i = 1; i <= rings; i++) levels.push([Math.sin((i / rings) * (Math.PI / 2)) * radius, -half - Math.cos((i / rings) * (Math.PI / 2)) * radius]);
  if (half > 1e-9) levels.push([radius, half]);
  for (let i = rings - 1; i >= 1; i--) levels.push([Math.sin((i / rings) * (Math.PI / 2)) * radius, half + Math.cos((i / rings) * (Math.PI / 2)) * radius]);
  for (const [r, y] of levels) for (let k = 0; k < around; k++) positions.push(Math.cos((k / around) * 2 * Math.PI) * r, y, -Math.sin((k / around) * 2 * Math.PI) * r);
  const top = positions.length / 3;
  positions.push(0, half + radius, 0);
  const faces: number[][] = [];
  const at = (ring: number, k: number) => 1 + ring * around + (k % around);
  for (let k = 0; k < around; k++) {
    faces.push([0, at(0, k + 1), at(0, k)]);
    for (let r = 0; r + 1 < levels.length; r++) faces.push([at(r, k), at(r, k + 1), at(r + 1, k + 1), at(r + 1, k)]);
    faces.push([at(levels.length - 1, k), at(levels.length - 1, k + 1), top]);
  }
  return { positions, faces };
}

/** The capsule around the points with its axis along the longest side of their box. */
function capsuleOf(points: readonly Vec3[], box: Box): { center: Vec3; axes: Vec3[]; radius: number; height: number; volume: number } {
  const long = box.size.indexOf(Math.max(...box.size));
  const y = box.axes[long];
  const x = box.axes[(long + 1) % 3];
  const axes = [x, y, normalize(cross(x, y))];
  let radius = 0;
  const local = points.map((q) => {
    const d = q.map((v, k) => v - box.center[k]);
    const along = dot(d, y);
    const across = Math.hypot(d[0] - y[0] * along, d[1] - y[1] * along, d[2] - y[2] * along);
    radius = Math.max(radius, across);
    return [along, across];
  });
  let lo = Infinity;
  let hi = -Infinity;
  for (const [along, across] of local) {
    const cap = Math.sqrt(Math.max(0, radius * radius - across * across));
    hi = Math.max(hi, along - cap);
    lo = Math.min(lo, along + cap);
  }
  if (hi < lo) hi = lo = (hi + lo) / 2;
  const center = box.center.map((v, k) => v + (y[k] * (lo + hi)) / 2) as Vec3;
  return { center, axes, radius, height: hi - lo + 2 * radius, volume: Math.PI * radius * radius * (hi - lo) + (4 / 3) * Math.PI * radius ** 3 };
}

/** Columns = axes: takes the shape's own coordinates to the model's. */
const rotationOf = (axes: Vec3[]): number[] => [0, 1, 2].flatMap((r) => [axes[0][r], axes[1][r], axes[2][r]]);

/** Flat sheets have no volume: they get a little, away from the side they face. */
function solidPoints(points: Vec3[], mesh: PolyMesh, grid: Grid, cells: readonly Cell[]): Vec3[] {
  const hull = hullOf(points);
  const thick = Math.max(0.01, extent(mesh) * 0.002);
  if (hull) {
    const box = boxOf(hull);
    if (Math.min(...box.size) > 1e-3 * thick) return points;
  }
  const { triangles } = grid.lattice;
  const { p } = grid;
  const n: Vec3 = [0, 0, 0];
  for (let t = 0; t < triangles.length; t += 3) {
    const [a, b, c] = toPoints([0, 1, 2].flatMap((k) => [p[triangles[t + k] * 3], p[triangles[t + k] * 3 + 1], p[triangles[t + k] * 3 + 2]]));
    const m = a.map((v, k) => (v + b[k] + c[k]) / 3);
    if (!cells.some((cell) => m.every((v, k) => v >= cell.min[k] && v <= cell.max[k]))) continue;
    const f = cross(b.map((v, k) => v - a[k]) as Vec3, c.map((v, k) => v - a[k]) as Vec3);
    for (let k = 0; k < 3; k++) n[k] += f[k];
  }
  const normal = Math.hypot(...n) > 1e-12 ? normalize(n) : ([0, 1, 0] as Vec3);
  return [...points, ...points.map((q) => q.map((v, k) => v - normal[k] * thick) as Vec3)];
}

function shapeOf(points: Vec3[], options: ColliderOptions): ColliderShape | null {
  const hull = hullOf(points);
  if (!hull) return null;
  const box = boxOf(hull);
  const corners = toPoints(hull.positions);
  const capsule = capsuleOf(corners, box);
  let kind = options.shape;
  if (kind === 'auto') kind = box.volume <= hull.volume * 1.12 ? 'box' : capsule.volume <= hull.volume * 1.25 ? 'capsule' : 'convex';
  if (kind === 'box') return { kind, center: box.center, rotation: rotationOf(box.axes), size: box.size, mesh: boxMesh(box.size) };
  if (kind === 'capsule') return { kind, center: capsule.center, rotation: rotationOf(capsule.axes), radius: capsule.radius, height: capsule.height, mesh: capsuleMesh(capsule.radius, capsule.height) };
  const reduced = hullOf(limited(corners, options.maxVertices)) ?? hull;
  const center = boxAlong(toPoints(reduced.positions), [[1, 0, 0], [0, 1, 0], [0, 0, 1]]).center;
  const faces: number[][] = [];
  for (let t = 0; t < reduced.triangles.length; t += 3) faces.push(reduced.triangles.slice(t, t + 3));
  return { kind, center, rotation: [1, 0, 0, 0, 1, 0, 0, 0, 1], mesh: { positions: reduced.positions.map((v, i) => v - center[i % 3]), faces } };
}

/** A shape's mesh in the space of the model. */
export function placedShape({ mesh, center, rotation: r }: ColliderShape): PolyMesh {
  return { faces: mesh.faces, positions: toPoints(mesh.positions).flatMap((q) => [0, 1, 2].map((k) => r[k * 3] * q[0] + r[k * 3 + 1] * q[1] + r[k * 3 + 2] * q[2] + center[k])) };
}

/** The mesh must be in meters. */
export async function fitColliders(mesh: PolyMesh, options: ColliderOptions): Promise<ColliderFit> {
  await initManifold();
  const { mesh: main, dropped, parts: total } = dropSmallParts(mesh, options.minPart);
  const source = main.faces.length > 0 ? main : mesh;
  const p = source.positions;
  let longest = 0;
  for (let a = 0; a < 3; a++) {
    let lo = Infinity;
    let hi = -Infinity;
    for (let i = a; i < p.length; i += 3) {
      lo = Math.min(lo, p[i]);
      hi = Math.max(hi, p[i]);
    }
    longest = Math.max(longest, hi - lo);
  }
  if (!(longest > 0)) throw new Error('The mesh has no size');
  const lattice = latticeOf(source, longest / options.resolution);
  const grid = new Grid(lattice, p, options.headroom);
  const parts = options.max === 1 ? split(grid, 1) : join(grid, split(grid, Math.min(72, options.max * 2 + 8)), options.max);
  const shapes: ColliderShape[] = [];
  for (const part of parts) {
    const points: Vec3[] = [];
    for (const cell of part.cells) pointsIn(grid, cell, points);
    const unique = [...new Map(points.map((q) => [q.map((v) => Math.round(v * 1e7)).join(), q])).values()];
    const shape = unique.length > 2 ? shapeOf(solidPoints(unique, source, grid, part.cells), options) : null;
    if (shape) shapes.push(shape);
  }
  // Largest first, so the numbering says something.
  const placed = shapes.map((shape) => ({ shape, mesh: placedShape(shape) })).sort((a, b) => extent(b.mesh) - extent(a.mesh));
  const planes = placed.map(({ mesh: m }) => {
    const triangles = m.faces.flatMap((f) => f.slice(2).flatMap((_, i) => [f[0], f[i + 1], f[i + 2]]));
    return planesOf(m.positions, triangles);
  });
  const eps = longest * 1e-6;

  const all = concatMeshes(placed.map((s) => s.mesh));
  const { origin, step, size, inside } = lattice;
  const [nx, ny] = size;
  const inModel = (x: number, y: number, z: number) => {
    const at = [x, y, z].map((v, a) => Math.round((v - origin[a]) / step));
    return at.every((v, a) => v >= 0 && v < size[a]) && inside[at[0] + nx * (at[1] + ny * at[2])] === 1;
  };
  const inShapes = (x: number, y: number, z: number) => planes.some((list) => holds(list, x, y, z, eps));
  const overhang = oneSidedDeviation(finer(all, longest / 24), new Beyond(source, inModel));
  const gap = oneSidedDeviation(finer(mesh, longest / 24), new Beyond(all, inShapes));

  let blocked = 0;
  for (const { x, y, z, height } of grid.runs) {
    for (let k = 2; k < Math.max(3, height); k++) {
      if (!inShapes(origin[0] + x * step, origin[1] + (y + k) * step, origin[2] + z * step)) continue;
      blocked++;
      break;
    }
  }
  return {
    shapes: placed.map((s) => s.shape),
    overhang,
    gap,
    walkable: grid.runs.length * step * step,
    blocked: blocked * step * step,
    droppedParts: source === mesh ? 0 : Math.min(dropped, total),
  };
}

/** Distances to a surface that are 0 for points `within`. */
class Beyond extends NearestSurface {
  constructor(
    mesh: PolyMesh,
    private readonly within: (x: number, y: number, z: number) => boolean,
  ) {
    super(mesh.positions, surfaceOf(mesh).triangles);
  }
  override find(x: number, y: number, z: number): boolean {
    if (!this.within(x, y, z)) {
      if (!super.find(x, y, z)) return false;
      // Behind the nearest face is inside too: the grid is too coarse to see that close to the surface.
      const [a, b, c] = toPoints([0, 1, 2].flatMap((k) => [0, 1, 2].map((i) => this.positions[this.triangles[this.triangle * 3 + k] * 3 + i])));
      const n = cross(b.map((v, k) => v - a[k]) as Vec3, c.map((v, k) => v - a[k]) as Vec3);
      if (dot([x - this.x, y - this.y, z - this.z], n) > 0) return true;
    }
    this.distance = 0;
    return true;
  }
}

/** The surface as triangles with sides of at most about `size`, so that measuring at their corners misses nothing large. */
function finer(mesh: PolyMesh, size: number): PolyMesh {
  const positions: number[] = [];
  const faces: number[][] = [];
  const { triangles } = surfaceOf(mesh);
  const p = mesh.positions;
  for (let t = 0; t < triangles.length; t += 3) {
    const [a, b, c] = [triangles[t] * 3, triangles[t + 1] * 3, triangles[t + 2] * 3];
    const side = Math.max(...[[a, b], [b, c], [c, a]].map(([u, v]) => Math.hypot(p[u] - p[v], p[u + 1] - p[v + 1], p[u + 2] - p[v + 2])));
    const n = Math.max(1, Math.min(32, Math.ceil(side / size)));
    const first = positions.length / 3;
    const row = (i: number) => first + (i * (2 * n + 3 - i)) / 2;
    for (let i = 0; i <= n; i++) for (let j = 0; j <= n - i; j++) for (let k = 0; k < 3; k++) positions.push(p[a + k] + ((p[b + k] - p[a + k]) * i + (p[c + k] - p[a + k]) * j) / n);
    for (let i = 0; i < n; i++) {
      for (let j = 0; j < n - i; j++) {
        faces.push([row(i) + j, row(i + 1) + j, row(i) + j + 1]);
        if (j < n - i - 1) faces.push([row(i + 1) + j, row(i + 1) + j + 1, row(i) + j + 1]);
      }
    }
  }
  return { positions, faces };
}
