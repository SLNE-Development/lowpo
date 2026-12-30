// What goes wrong in motions: feet that slide while they stand, a jump where a loop starts again, body parts that go
// through each other. Works on points in the world, one list per frame. DOM-free.
import type { Vec3 } from '../types';
import { angleBetween, distance, dot, madd, sub } from '../rig/rotation';
import type { Mat3 } from '../transformMath';
import type { Surface } from '../cloth/surface';

/** A point of a foot (heel, ball, toe) over all frames. */
export interface FootPoint {
  foot: string;
  part: string;
  path: readonly Vec3[];
}

export interface Contact {
  foot: string;
  part: string;
  /** Indices into the frames. */
  from: number;
  to: number;
}

export interface Slide extends Contact {
  /** Meters the point moved over the ground while it stood. */
  distance: number;
  /** Highest speed over the ground, meters per second. */
  speed: number;
}

/** When the points stand on the ground: within `height` of the lowest place each of them reaches, at least three frames long. */
export function contacts(points: readonly FootPoint[], height: number): Contact[] {
  const out: Contact[] = [];
  for (const p of points) {
    const lowest = Math.min(...p.path.map((q) => q[1]));
    for (let i = 0; i < p.path.length; ) {
      if (p.path[i][1] > lowest + height) {
        i++;
        continue;
      }
      let j = i;
      while (j + 1 < p.path.length && p.path[j + 1][1] <= lowest + height) j++;
      if (j - i >= 2) out.push({ foot: p.foot, part: p.part, from: i, to: j });
      i = j + 1;
    }
  }
  return out;
}

const median = (list: number[]): number => {
  const s = [...list].sort((a, b) => a - b);
  return s.length === 0 ? 0 : s.length % 2 ? s[s.length >> 1] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2;
};

/** The speed at which the ground runs under a figure that walks on the spot: how standing feet move on average, per second. */
export function groundSpeed(points: readonly FootPoint[], standing: readonly Contact[], stepSeconds: number): Vec3 {
  const x: number[] = [];
  const z: number[] = [];
  for (const c of standing) {
    const { path } = points.find((p) => p.foot === c.foot && p.part === c.part)!;
    for (let i = c.from; i < c.to; i++) {
      x.push((path[i + 1][0] - path[i][0]) / stepSeconds);
      z.push((path[i + 1][2] - path[i][2]) / stepSeconds);
    }
  }
  return [median(x), 0, median(z)];
}

/** Standing feet that move over the ground, which itself moves with `ground` (meters per second). One entry per foot and stretch, the worst part of it. */
export function slides(points: readonly FootPoint[], standing: readonly Contact[], ground: Vec3, stepSeconds: number, tolerance: number): Slide[] {
  const all: Slide[] = [];
  for (const c of standing) {
    const { path } = points.find((p) => p.foot === c.foot && p.part === c.part)!;
    const at = (i: number): Vec3 => {
      const q = madd(path[i], ground, -(i - c.from) * stepSeconds);
      return [q[0], 0, q[2]];
    };
    let far = 0;
    let speed = 0;
    for (let i = c.from + 1; i <= c.to; i++) {
      far = Math.max(far, distance(at(i), at(c.from)));
      speed = Math.max(speed, distance(at(i), at(i - 1)) / stepSeconds);
    }
    if (far > tolerance) all.push({ ...c, distance: far, speed });
  }
  // Heel, ball and toe slide together: the part that slides least decides, as a foot may turn about one of them.
  const out: Slide[] = [];
  for (const s of all.sort((a, b) => a.distance - b.distance)) {
    const fixed = standing.some((c) => c.foot === s.foot && c.part !== s.part && c.from < s.to && c.to > s.from && Math.min(c.to, s.to) - Math.max(c.from, s.from) >= (s.to - s.from) * 0.7 && !all.some((o) => o.foot === c.foot && o.part === c.part && o.from === c.from));
    if (!fixed && !out.some((o) => o.foot === s.foot && o.from <= s.to && o.to >= s.from)) out.push(s);
  }
  return out.sort((a, b) => b.distance - a.distance);
}

export interface LoopJump {
  bone: string;
  /** Meters its end jumps from the last frame to the first, beyond what it moves per frame there. */
  distance: number;
  /** Degrees it turns in that step, and in the steps next to it. */
  degrees: number;
  usual: number;
}

/**
 * Bones that jump when the clip starts again. `ends` and `turns` are per frame and bone, relative to the travel of the
 * figure; the step from the last frame to the first is compared with the steps beside it.
 */
export function loopJumps(bones: readonly string[], ends: readonly (readonly Vec3[])[], turns: readonly (readonly Mat3[])[], meters: number, degrees: number): LoopJump[] {
  const n = ends.length;
  if (n < 3) return [];
  const out: LoopJump[] = [];
  bones.forEach((bone, b) => {
    const step = distance(ends[n - 1][b], ends[0][b]);
    const beside = Math.max(distance(ends[0][b], ends[1][b]), distance(ends[n - 2][b], ends[n - 1][b]));
    const turn = angleBetween(turns[n - 1][b], turns[0][b]);
    const usual = Math.max(angleBetween(turns[0][b], turns[1][b]), angleBetween(turns[n - 2][b], turns[n - 1][b]));
    if (step > beside * 1.6 + meters || turn > usual * 1.6 + degrees) out.push({ bone, distance: Math.max(0, step - beside), degrees: turn, usual });
  });
  return out.sort((x, y) => y.distance - x.distance || y.degrees - x.degrees);
}

export interface Clash {
  vertex: number;
  triangle: number;
  depth: number;
  point: Vec3;
}

/**
 * Vertices of a closed body that are inside another part of it. `part` gives the bone (index) of a vertex; `apart` says
 * whether two of them may collide (not neighbours at a joint). `rest` has the vertices that were inside something before.
 */
export function selfClashes(body: Surface, vertices: readonly number[], part: (vertex: number) => number, apart: (a: number, b: number) => boolean, rest: ReadonlySet<number>, tolerance: number): Clash[] {
  const out: Clash[] = [];
  for (const v of vertices) {
    if (rest.has(v)) continue;
    const normal = body.normalAt(v);
    const p: Vec3 = [body.points[v * 3], body.points[v * 3 + 1], body.points[v * 3 + 2]];
    const start = madd(p, normal, 1e-4);
    // Leaving a wall first means having been inside it.
    const hit = body.cast(start, normal, 0, Infinity);
    if (!hit || hit.facing <= 0 || !apart(part(v), part(body.corners[hit.triangle * 3]))) continue;
    if (body.winding(start, normal) < 1) continue;
    // How deep: the way out to the nearest wall of the other part.
    let depth = hit.distance;
    const o = hit.triangle * 3;
    depth *= Math.abs(dot(normal, [body.normals[o], body.normals[o + 1], body.normals[o + 2]]));
    if (depth > tolerance) out.push({ vertex: v, triangle: hit.triangle, depth, point: p });
  }
  return out;
}

/** Vertices of `body` inside a closed obstacle, with the distance to its surface. */
export function insideOf(body: Surface, vertices: readonly number[], obstacle: Surface, tolerance: number): Clash[] {
  const out: Clash[] = [];
  let min: Vec3 = [Infinity, Infinity, Infinity];
  let max: Vec3 = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < obstacle.points.length; i += 3) {
    min = [Math.min(min[0], obstacle.points[i]), Math.min(min[1], obstacle.points[i + 1]), Math.min(min[2], obstacle.points[i + 2])];
    max = [Math.max(max[0], obstacle.points[i]), Math.max(max[1], obstacle.points[i + 1]), Math.max(max[2], obstacle.points[i + 2])];
  }
  for (const v of vertices) {
    const p: Vec3 = [body.points[v * 3], body.points[v * 3 + 1], body.points[v * 3 + 2]];
    if (p.some((c, a) => c < min[a] || c > max[a])) continue;
    const near = obstacle.nearest(p);
    if (near && near.signed < -tolerance) out.push({ vertex: v, triangle: near.triangle, depth: near.distance, point: p });
  }
  return out;
}

/** Movement of the figure from one frame to another, on the ground. */
export const travelOf = (hips: readonly Vec3[]): Vec3 => {
  const d = sub(hips[hips.length - 1], hips[0]);
  return [d[0], 0, d[2]];
};
