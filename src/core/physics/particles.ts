// Ropes, hair and cloth as points that keep their distances (extended position based dynamics with small steps). The same
// input always gives the same movement: no clock and no random numbers, gusts come from sines with a seed. DOM-free.
import type { Surface } from '../cloth/surface';
import type { Vec3 } from '../types';

export interface Link {
  a: number;
  b: number;
  rest: number;
  /** 0 = stiff; larger gives way (meters per newton). */
  compliance: number;
}

export interface ParticleOptions {
  /** 3 numbers per point. */
  start: Float64Array;
  /** Points whose way is given instead of simulated. */
  pinned: readonly boolean[];
  links: readonly Link[];
  /** Triangles that catch the wind (3 points each). */
  triangles?: Uint32Array;
  fps: number;
  gravity: Vec3;
  /** Meters per second. */
  wind: Vec3;
  /** 0..1: how much the wind changes. */
  gusts: number;
  seed: number;
  /** Speed lost per second to the air (1 = most of it). */
  damping: number;
  /** Distance points keep from colliders. */
  radius: number;
  friction: number;
  groundY?: number;
  substeps?: number;
}

/** A damped spring from every point to a wanted place; `frequency` is how often per second it would swing about it. */
export interface Goals {
  points: Float64Array;
  frequency: number;
}

const QUERY_EVERY = 4;

export class Particles {
  readonly points: Float64Array;
  private readonly velocity: Float64Array;
  private readonly before: Float64Array;
  private readonly planes: Float64Array;
  private readonly touching: Uint8Array;
  private readonly o: ParticleOptions;
  private readonly phases: number[];
  private time = 0;
  private lastGoals: Float64Array | null = null;

  constructor(options: ParticleOptions) {
    this.o = options;
    this.points = options.start.slice();
    this.velocity = new Float64Array(this.points.length);
    this.before = new Float64Array(this.points.length);
    this.planes = new Float64Array((this.points.length / 3) * 4);
    this.touching = new Uint8Array(this.points.length / 3);
    this.phases = [1, 2, 3, 4].map((k) => ((options.seed * 12.9898 * k) % (2 * Math.PI)) + k);
  }

  private windAt(v: number): Vec3 {
    const { wind, gusts } = this.o;
    if (gusts <= 0) return wind;
    // Waves that travel through the place, so that neighbours feel nearly the same.
    const p = this.points;
    const place = p[v * 3] * 1.7 + p[v * 3 + 1] * 1.1 + p[v * 3 + 2] * 2.3;
    const [a, b, c, d] = this.phases;
    const wave = Math.sin(this.time * 2.1 + a - place) * 0.5 + Math.sin(this.time * 4.7 + b - place * 1.9) * 0.3 + Math.sin(this.time * 9.3 + c + place * 2.7) * 0.2;
    const side = Math.sin(this.time * 3.1 + d - place * 1.3) * 0.3;
    const f = 1 + gusts * wave;
    return [wind[0] * f - wind[2] * gusts * side, wind[1] * f, wind[2] * f + wind[0] * gusts * side];
  }

  /** One frame on; pinned points travel evenly from where they are to `pins` (3 numbers per point, only pinned ones are read). */
  advance(pins: Float64Array, colliders: readonly Surface[] = [], goals?: Goals): void {
    const { points, velocity, before, o, planes, touching } = this;
    const n = points.length / 3;
    const substeps = o.substeps ?? 16;
    const h = 1 / o.fps / substeps;
    const from = points.slice();
    const keep = Math.exp(-o.damping * h);
    const omega = goals ? goals.frequency * 2 * Math.PI : 0;
    const goalsBefore = this.lastGoals ?? o.start;
    if (goals) this.lastGoals = goals.points;
    const lift = new Float64Array(points.length);
    for (let s = 1; s <= substeps; s++) {
      this.time += h;
      if (colliders.length > 0 && (s - 1) % QUERY_EVERY === 0) this.findPlanes(colliders, h * QUERY_EVERY);
      const airy = o.wind.some((w) => w !== 0);
      if (o.triangles && (airy || o.damping > 0)) this.pressure(lift);
      before.set(points);
      for (let v = 0; v < n; v++) {
        const i = v * 3;
        if (o.pinned[v]) {
          for (let a = 0; a < 3; a++) points[i + a] = from[i + a] + ((pins[i + a] - from[i + a]) * s) / substeps;
          continue;
        }
        const w = !o.triangles && airy ? this.windAt(v) : null;
        for (let a = 0; a < 3; a++) {
          velocity[i + a] += o.gravity[a] * h + lift[i + a] * h;
          if (goals) {
            // The wanted place travels evenly through the frame, and only movement against it is damped.
            const way = goals.points[i + a] - goalsBefore[i + a];
            const goal = goalsBefore[i + a] + (way * s) / substeps;
            velocity[i + a] += (omega * omega * (goal - points[i + a]) + 0.8 * omega * (way * o.fps - velocity[i + a])) * h;
          }
          // Thin things take on the speed of the air around them.
          velocity[i + a] = w ? w[a] + (velocity[i + a] - w[a]) * Math.exp(-(o.damping + 0.8) * h) : velocity[i + a] * keep;
          points[i + a] += velocity[i + a] * h;
        }
      }
      // There and back, so that no end of the list is favoured.
      for (let k = 0; k < 2; k++) this.solve(h, k === 1);
      for (let v = 0; v < n; v++) {
        if (o.pinned[v]) continue;
        const i = v * 3;
        if (touching[v]) {
          const q = v * 4;
          this.keepOut(i, planes[q], planes[q + 1], planes[q + 2], planes[q + 3] + o.radius);
        }
        if (o.groundY !== undefined) this.keepOut(i, 0, 1, 0, o.groundY + o.radius);
      }
      for (let i = 0; i < points.length; i++) velocity[i] = (points[i] - before[i]) / h;
    }
  }

  private solve(h: number, reverse: boolean): void {
    const { points, o } = this;
    const { links, pinned } = o;
    for (let k = 0; k < links.length; k++) {
      const { a, b, rest, compliance } = links[reverse ? links.length - 1 - k : k];
      const wa = pinned[a] ? 0 : 1;
      const wb = pinned[b] ? 0 : 1;
      if (wa + wb === 0) continue;
      const [i, j] = [a * 3, b * 3];
      const x = points[i] - points[j];
      const y = points[i + 1] - points[j + 1];
      const z = points[i + 2] - points[j + 2];
      const l = Math.sqrt(x * x + y * y + z * z);
      if (l < 1e-12) continue;
      const f = (l - rest) / l / (wa + wb + compliance / (h * h));
      points[i] -= x * f * wa;
      points[i + 1] -= y * f * wa;
      points[i + 2] -= z * f * wa;
      points[j] += x * f * wb;
      points[j + 1] += y * f * wb;
      points[j + 2] += z * f * wb;
    }
  }

  /** Out of the half space below a plane, with friction along it. */
  private keepOut(i: number, nx: number, ny: number, nz: number, offset: number): void {
    const { points, before, o } = this;
    const depth = offset - (points[i] * nx + points[i + 1] * ny + points[i + 2] * nz);
    if (depth <= 0) return;
    points[i] += nx * depth;
    points[i + 1] += ny * depth;
    points[i + 2] += nz * depth;
    const d = [points[i] - before[i], points[i + 1] - before[i + 1], points[i + 2] - before[i + 2]];
    const along = d[0] * nx + d[1] * ny + d[2] * nz;
    const t = [d[0] - nx * along, d[1] - ny * along, d[2] - nz * along];
    const l = Math.hypot(t[0], t[1], t[2]);
    if (l < 1e-12) return;
    const f = Math.min(1, (o.friction * depth) / l);
    for (let a = 0; a < 3; a++) points[i + a] -= t[a] * f;
  }

  private findPlanes(colliders: readonly Surface[], ahead: number): void {
    const { points, velocity, planes, touching, o } = this;
    for (let v = 0; v < touching.length; v++) {
      touching[v] = 0;
      if (o.pinned[v]) continue;
      const i = v * 3;
      const p = [points[i], points[i + 1], points[i + 2]];
      const reach = o.radius + 0.03 + Math.hypot(velocity[i], velocity[i + 1], velocity[i + 2]) * ahead * 1.5;
      let least = Infinity;
      for (const surface of colliders) {
        const near = surface.nearest(p, reach);
        if (!near || near.signed >= least) continue;
        least = near.signed;
        // Away from the nearest place: right for faces, edges and corners alike.
        const f = near.distance > 1e-6 ? Math.sign(near.signed) / near.distance : 0;
        const m = f === 0 ? near.normal : [(p[0] - near.point[0]) * f, (p[1] - near.point[1]) * f, (p[2] - near.point[2]) * f];
        planes.set([m[0], m[1], m[2], m[0] * near.point[0] + m[1] * near.point[1] + m[2] * near.point[2]], v * 4);
        touching[v] = 1;
      }
    }
  }

  /** What the air does to a sheet: it pushes along the normal, by how fast it streams through. */
  private pressure(lift: Float64Array): void {
    const { points: p, velocity, o } = this;
    const t = o.triangles!;
    lift.fill(0);
    const count = new Uint16Array(p.length / 3);
    for (let k = 0; k < t.length; k += 3) {
      const [a, b, c] = [t[k] * 3, t[k + 1] * 3, t[k + 2] * 3];
      const u = [p[b] - p[a], p[b + 1] - p[a + 1], p[b + 2] - p[a + 2]];
      const w = [p[c] - p[a], p[c + 1] - p[a + 1], p[c + 2] - p[a + 2]];
      const n = [u[1] * w[2] - u[2] * w[1], u[2] * w[0] - u[0] * w[2], u[0] * w[1] - u[1] * w[0]];
      const l = Math.hypot(n[0], n[1], n[2]);
      if (l < 1e-14) continue;
      const air = this.windAt(t[k]);
      let through = 0;
      for (let x = 0; x < 3; x++) through += ((air[x] - (velocity[a + x] + velocity[b + x] + velocity[c + x]) / 3) * n[x]) / l;
      // For a light fabric; the cap keeps strong gusts stable.
      const push = Math.max(-60, Math.min(60, through * (1.5 + Math.abs(through) * 0.6)));
      for (const i of [a, b, c]) {
        for (let x = 0; x < 3; x++) lift[i + x] += (push * n[x]) / l;
        count[i / 3]++;
      }
    }
    for (let v = 0; v < count.length; v++) if (count[v] > 0) for (let x = 0; x < 3; x++) lift[v * 3 + x] /= count[v];
  }
}

/** Frames of a cycle with the gap between its end and its start spread over them: `frames` has one more than the cycle, the last equals the first afterwards. */
export function closeLoop(frames: readonly Float64Array[]): Float64Array[] {
  const last = frames.length - 1;
  return frames.map((points, f) => points.map((v, i) => v + (frames[0][i] - frames[last][i]) * (f / last)));
}
