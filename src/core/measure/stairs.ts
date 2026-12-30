// Steps and ramps read off the faces one walks on. DOM-free.
import { areaNormal, dot, type Soup } from './soup';
import type { Vec3 } from '../types';

const DEG = 180 / Math.PI;
/** Within this angle to the horizontal a face is a tread, not a ramp. */
const FLAT_COS = Math.cos(1 / DEG);

export interface Tread {
  /** Height of the surface. */
  y: number;
  /** Height above the step below (the first: above `base`). */
  rise: number;
  /** Horizontal way from its front edge to that of the next step; the last one: its own depth. */
  going: number;
  width: number;
  center: Vec3;
}

export interface Stairs {
  steps: Tread[];
  /** Horizontal unit vector of the way up; null when the flight turns. */
  direction: Vec3 | null;
  base: number;
  rise: number;
  going: number;
  slope: number;
  minRise: number;
  maxRise: number;
  minGoing: number;
  maxGoing: number;
}

export interface Ramp {
  slope: number;
  percent: number;
  /** Horizontal unit vector of the way up. */
  direction: Vec3;
  rise: number;
  run: number;
  width: number;
  area: number;
  center: Vec3;
}

interface Level {
  y: number;
  area: number;
  cx: number;
  cz: number;
  points: number[];
}

/** `minWidth`/`minDepth`: smaller horizontal faces (rails, caps) are no treads. */
export function measureStairs(soup: Soup, options: { base?: number; tolerance?: number; minWidth?: number; minDepth?: number } = {}): Stairs | null {
  const { tolerance = 0.005, minWidth = 0.2, minDepth = 0.05 } = options;
  const p = soup.positions;
  let lowest = Infinity;
  const flat: { y: number; t: number; area: number }[] = [];
  for (let t = 0; t < soup.owner.length; t++) {
    const n = areaNormal(p, t);
    const length = Math.hypot(...n);
    lowest = Math.min(lowest, p[t * 9 + 1], p[t * 9 + 4], p[t * 9 + 7]);
    if (length > 1e-12 && n[1] / length >= FLAT_COS) flat.push({ y: (p[t * 9 + 1] + p[t * 9 + 4] + p[t * 9 + 7]) / 3, t, area: length / 2 });
  }
  flat.sort((a, b) => a.y - b.y || a.t - b.t);
  const levels: Level[] = [];
  for (const { y, t, area } of flat) {
    let level = levels.at(-1);
    if (!level || y - level.y > tolerance) levels.push((level = { y, area: 0, cx: 0, cz: 0, points: [] }));
    level.area += area;
    level.cx += (area * (p[t * 9] + p[t * 9 + 3] + p[t * 9 + 6])) / 3;
    level.cz += (area * (p[t * 9 + 2] + p[t * 9 + 5] + p[t * 9 + 8])) / 3;
    for (let k = 0; k < 3; k++) level.points.push(p[t * 9 + k * 3], p[t * 9 + k * 3 + 2]);
  }
  for (const level of levels) {
    level.cx /= level.area;
    level.cz /= level.area;
  }
  const base = options.base ?? lowest;
  let treads = levels.filter((l) => l.y > base + tolerance);
  if (treads.length === 0) return null;

  const extent = (level: Level, x: number, z: number): [number, number] => {
    let min = Infinity;
    let max = -Infinity;
    for (let i = 0; i < level.points.length; i += 2) {
      const v = level.points[i] * x + level.points[i + 1] * z;
      min = Math.min(min, v);
      max = Math.max(max, v);
    }
    return [min, max];
  };
  // The way up: how the middle of the treads moves with their height.
  const way = (list: Level[]): [number, number] | null => {
    const my = list.reduce((s, l) => s + l.y, 0) / list.length;
    let x = 0;
    let z = 0;
    for (const l of list) {
      x += (l.y - my) * l.cx;
      z += (l.y - my) * l.cz;
    }
    const length = Math.hypot(x, z);
    return length > 1e-9 ? [x / length, z / length] : null;
  };
  const big = (list: Level[], dir: [number, number]) =>
    list.filter((l) => {
      const along = extent(l, ...dir);
      const across = extent(l, -dir[1], dir[0]);
      return along[1] - along[0] >= minDepth && across[1] - across[0] >= minWidth;
    });
  let dir = treads.length > 1 ? way(treads) : ([0, 1] as [number, number]);
  treads = big(treads, dir ?? [0, 1]);
  if (treads.length === 0) return null;
  if (treads.length > 1) dir = way(treads);
  // Straight when every tread's front edge lies farther along than the one below, close to one line.
  const straight =
    dir !== null &&
    treads.every((l, i) => {
      if (i === 0) return true;
      const before = treads[i - 1];
      const side = Math.abs((l.cx - before.cx) * -dir![1] + (l.cz - before.cz) * dir![0]);
      const front = extent(l, ...dir!)[0] - extent(before, ...dir!)[0];
      return front > 1e-4 && side <= Math.max(0.02, front * 0.2);
    });
  const steps = treads.map((l, i): Tread => {
    const next = treads[i + 1];
    let going: number;
    let width: number;
    if (straight) {
      const own = extent(l, ...dir!);
      going = next ? extent(next, ...dir!)[0] - own[0] : own[1] - own[0];
      const across = extent(l, -dir![1], dir![0]);
      width = across[1] - across[0];
    } else {
      const other = next ?? treads[i - 1];
      const dx = other ? other.cx - l.cx : 0;
      const dz = other ? other.cz - l.cz : 1;
      going = Math.hypot(dx, dz);
      const length = going || 1;
      const across = extent(l, -dz / length, dx / length);
      width = across[1] - across[0];
      if (!other) {
        const own = extent(l, 0, 1);
        going = own[1] - own[0];
      }
    }
    return { y: l.y, rise: l.y - (i === 0 ? base : treads[i - 1].y), going, width, center: [l.cx, l.y, l.cz] };
  });
  const rises = steps.map((s) => s.rise);
  // The last step is where the next floor begins; its own depth says nothing about the flight.
  const goings = (steps.length > 1 ? steps.slice(0, -1) : steps).map((s) => s.going);
  const mean = (list: number[]) => list.reduce((a, b) => a + b, 0) / list.length;
  const between = steps.length > 1 ? rises.slice(1) : rises;
  return {
    steps,
    direction: straight ? [dir![0], 0, dir![1]] : null,
    base,
    rise: mean(rises),
    going: mean(goings),
    slope: Math.atan2(mean(between), mean(goings)) * DEG,
    minRise: Math.min(...rises),
    maxRise: Math.max(...rises),
    minGoing: Math.min(...goings),
    maxGoing: Math.max(...goings),
  };
}

/** The sloped faces looking up, one entry per connected direction and slope (within 2 degrees), largest first. */
export function measureRamps(soup: Soup, options: { minSlope?: number; maxSlope?: number; minArea?: number } = {}): Ramp[] {
  const { minSlope = 1, maxSlope = 60, minArea = 0.05 } = options;
  const p = soup.positions;
  const groups: { normal: Vec3; area: number; triangles: number[]; offset: number }[] = [];
  const order: { t: number; n: Vec3; area: number }[] = [];
  for (let t = 0; t < soup.owner.length; t++) {
    const v = areaNormal(p, t);
    const length = Math.hypot(...v);
    if (!(length > 1e-12)) continue;
    const n: Vec3 = [v[0] / length, v[1] / length, v[2] / length];
    const slope = Math.acos(Math.min(1, n[1])) * DEG;
    if (n[1] > 0 && slope >= minSlope && slope <= maxSlope) order.push({ t, n, area: length / 2 });
  }
  order.sort((a, b) => b.area - a.area || a.t - b.t);
  for (const { t, n, area } of order) {
    const at = dot([p[t * 9], p[t * 9 + 1], p[t * 9 + 2]], n);
    const group = groups.find((g) => dot(g.normal, n) > Math.cos(2 / DEG) && Math.abs(g.offset - at) < 0.05);
    if (group) {
      group.area += area;
      group.triangles.push(t);
    } else groups.push({ normal: n, area, triangles: [t], offset: at });
  }
  return groups
    .filter((g) => g.area >= minArea)
    .sort((a, b) => b.area - a.area)
    .map((g): Ramp => {
      const slope = Math.acos(Math.min(1, g.normal[1])) * DEG;
      const flat = Math.hypot(g.normal[0], g.normal[2]);
      // The way up is against the horizontal part of the normal.
      const direction: Vec3 = [-g.normal[0] / flat + 0, 0, -g.normal[2] / flat + 0];
      const range = (axis: Vec3): [number, number] => {
        let min = Infinity;
        let max = -Infinity;
        for (const t of g.triangles) {
          for (let k = 0; k < 9; k += 3) {
            const v = p[t * 9 + k] * axis[0] + p[t * 9 + k + 1] * axis[1] + p[t * 9 + k + 2] * axis[2];
            min = Math.min(min, v);
            max = Math.max(max, v);
          }
        }
        return [min, max];
      };
      const run = range(direction);
      const rise = range([0, 1, 0]);
      const side: Vec3 = [-direction[2], 0, direction[0]];
      const across = range(side);
      const middle = [0, 1, 2].map((a) => (range([a === 0 ? 1 : 0, a === 1 ? 1 : 0, a === 2 ? 1 : 0]) as [number, number]).reduce((x, y) => x + y) / 2) as Vec3;
      return { slope, percent: Math.tan(slope / DEG) * 100, direction, rise: rise[1] - rise[0], run: run[1] - run[0], width: across[1] - across[0], area: g.area, center: middle };
    });
}
