// Falling, tumbling and stacking bodies: mass and inertia from the volume of the mesh, contacts of vertices with surfaces,
// impulses with bounce and friction, many small steps. The same input always gives the same result. DOM-free.
import type { Surface } from '../cloth/surface';
import { add, cross, dot, fromRotationVector, IDENTITY3, length, madd, mul3, mulS, orthonormal, sub, transpose3, turn, unit } from '../rig/rotation';
import type { Mat3 } from '../transformMath';
import type { Vec3 } from '../types';

export interface BodyShape {
  /** In the world, as the body stands at the start. */
  surface: Surface;
  /** Centre of mass. */
  center: Vec3;
  /** Of a density of 1. */
  mass: number;
  inertia: Mat3;
  /** Points that can touch something, relative to the centre. */
  points: Vec3[];
  radius: number;
}

const inverse3 = (m: Mat3): Mat3 => {
  const [a, b, c, d, e, f, g, h, i] = m;
  const det = a * (e * i - f * h) - b * (d * i - f * g) + c * (d * h - e * g);
  const k = 1 / det;
  return [(e * i - f * h) * k, (c * h - b * i) * k, (b * f - c * e) * k, (f * g - d * i) * k, (a * i - c * g) * k, (c * d - a * f) * k, (d * h - e * g) * k, (b * g - a * h) * k, (a * e - b * d) * k];
};

/** Mass, centre and inertia of a closed surface (as a sum of tetrahedra); an open or flat one counts as its bounding box. */
export function bodyShape(surface: Surface): BodyShape {
  const p = surface.points;
  const min = [Infinity, Infinity, Infinity];
  const max = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < p.length; i++) {
    min[i % 3] = Math.min(min[i % 3], p[i]);
    max[i % 3] = Math.max(max[i % 3], p[i]);
  }
  const middle: Vec3 = [(min[0] + max[0]) / 2, (min[1] + max[1]) / 2, (min[2] + max[2]) / 2];
  const size = [0, 1, 2].map((a) => Math.max(max[a] - min[a], 1e-4));
  const box = size[0] * size[1] * size[2];
  let volume = 0;
  const first = [0, 0, 0];
  const second = new Float64Array(9);
  const t = surface.positions;
  for (let o = 0; o < t.length; o += 9) {
    const [a, b, c] = [0, 3, 6].map((k): Vec3 => [t[o + k] - middle[0], t[o + k + 1] - middle[1], t[o + k + 2] - middle[2]]);
    const v = dot(a, cross(b, c)) / 6;
    volume += v;
    for (let r = 0; r < 3; r++) {
      first[r] += (v * (a[r] + b[r] + c[r])) / 4;
      for (let s = 0; s < 3; s++) second[r * 3 + s] += (v / 20) * ((a[r] + b[r] + c[r]) * (a[s] + b[s] + c[s]) + a[r] * a[s] + b[r] * b[s] + c[r] * c[s]);
    }
  }
  let center = middle;
  let mass = box;
  let inertia: Mat3 = [(box * (size[1] ** 2 + size[2] ** 2)) / 12, 0, 0, 0, (box * (size[0] ** 2 + size[2] ** 2)) / 12, 0, 0, 0, (box * (size[0] ** 2 + size[1] ** 2)) / 12];
  if (volume > box * 1e-3) {
    const c = first.map((x) => x / volume);
    const inside = c.every((x, a) => Math.abs(x) <= size[a] / 2);
    if (inside) {
      center = add(middle, c);
      mass = volume;
      // Second moments about the centre, then the inertia tensor.
      const m = Array.from(second, (x, i) => x - volume * c[Math.floor(i / 3)] * c[i % 3]);
      const trace = m[0] + m[4] + m[8];
      inertia = [trace - m[0], -m[1], -m[2], -m[3], trace - m[4], -m[5], -m[6], -m[7], trace - m[8]];
    }
  }
  // The outermost vertices in many directions stand for the body.
  const own = Array.from({ length: p.length / 3 }, (_, v) => v).filter((v) => surface.welded[v] === v);
  let chosen = own;
  if (own.length > 200) {
    const set = new Set<number>();
    for (let k = 0; k < 200; k++) {
      const y = 1 - (2 * k + 1) / 200;
      const r = Math.sqrt(1 - y * y);
      const d: Vec3 = [r * Math.cos(k * 2.399963), y, r * Math.sin(k * 2.399963)];
      let best = own[0];
      let far = -Infinity;
      for (const v of own) {
        const s = p[v * 3] * d[0] + p[v * 3 + 1] * d[1] + p[v * 3 + 2] * d[2];
        if (s > far + 1e-9) {
          far = s;
          best = v;
        }
      }
      set.add(best);
    }
    chosen = [...set].sort((a, b) => a - b);
  }
  const points = chosen.map((v): Vec3 => sub([p[v * 3], p[v * 3 + 1], p[v * 3 + 2]], center));
  return { surface, center, mass, inertia, points, radius: Math.max(...points.map(length)) };
}

export interface RigidOptions {
  gravity: Vec3;
  /** 0 = stays where it lands, 1 = bounces back as fast as it came. */
  bounce: number;
  friction: number;
  groundY?: number;
  /** Things that do not move. */
  obstacles: readonly Surface[];
  fps: number;
  substeps?: number;
}

export interface BodyState {
  position: Vec3;
  turn: Mat3;
}

interface Body extends BodyState {
  shape: BodyShape;
  velocity: Vec3;
  spin: Vec3;
  invInertia: Mat3;
  quiet: number;
  asleep: boolean;
}

interface Contact {
  a: Body;
  b: Body | null;
  /** From the centres. */
  ra: Vec3;
  rb: Vec3;
  /** Pushes `a` away. */
  normal: Vec3;
  depth: number;
  target: number;
  /** Tangents and what was applied so far: normal, tangent, tangent. */
  tangents: [Vec3, Vec3];
  sum: [number, number, number];
}

const SLOP = 5e-4;

export class RigidWorld {
  private readonly bodies: Body[];
  private readonly o: RigidOptions;
  /** Contacts with a speed worth counting as a hit, in all. */
  hits = 0;

  constructor(shapes: readonly BodyShape[], start: readonly { velocity: Vec3; spin: Vec3 }[], options: RigidOptions) {
    this.o = options;
    this.bodies = shapes.map((shape, i) => ({ shape, position: shape.center, turn: IDENTITY3, velocity: start[i].velocity, spin: start[i].spin, invInertia: inverse3(shape.inertia), quiet: 0, asleep: false }));
  }

  get states(): BodyState[] {
    return this.bodies.map(({ position, turn: t }) => ({ position, turn: t }));
  }

  get resting(): boolean {
    return this.bodies.every((b) => b.asleep);
  }

  private inverseInertia(b: Body): Mat3 {
    return mul3(mul3(b.turn, b.invInertia), transpose3(b.turn));
  }

  /** One frame on. */
  advance(): void {
    const steps = this.o.substeps ?? 16;
    const h = 1 / this.o.fps / steps;
    for (let s = 0; s < steps; s++) this.step(h);
  }

  private step(h: number): void {
    const { gravity, bounce, friction } = this.o;
    const awake = this.bodies.filter((b) => !b.asleep);
    if (awake.length === 0) return;
    for (const b of awake) b.velocity = madd(b.velocity, gravity, h);
    const contacts = this.contacts(h);
    const world = new Map(this.bodies.map((b) => [b, this.inverseInertia(b)]));
    const speedAt = (c: Contact): Vec3 => {
      const v = add(c.a.velocity, cross(c.a.spin, c.ra));
      return c.b ? sub(v, add(c.b.velocity, cross(c.b.spin, c.rb))) : v;
    };
    const fixed = (b: Body | null) => !b || b.asleep;
    const push = (c: Contact, d: Vec3, amount: number) => {
      if (!fixed(c.a)) {
        c.a.velocity = madd(c.a.velocity, d, amount / c.a.shape.mass);
        c.a.spin = add(c.a.spin, turn(world.get(c.a)!, mulS(cross(c.ra, d), amount)));
      }
      if (c.b && !fixed(c.b)) {
        c.b.velocity = madd(c.b.velocity, d, -amount / c.b.shape.mass);
        c.b.spin = sub(c.b.spin, turn(world.get(c.b)!, mulS(cross(c.rb, d), amount)));
      }
    };
    const inertiaAlong = (c: Contact, d: Vec3) => {
      let k = 0;
      if (!fixed(c.a)) {
        const x = cross(c.ra, d);
        k += 1 / c.a.shape.mass + dot(x, turn(world.get(c.a)!, x));
      }
      if (c.b && !fixed(c.b)) {
        const x = cross(c.rb, d);
        k += 1 / c.b.shape.mass + dot(x, turn(world.get(c.b)!, x));
      }
      return k;
    };
    // Slow contacts do not bounce, or nothing would ever come to rest.
    const still = Math.max(0.15, length(gravity) * h * 4);
    for (const c of contacts) {
      const closing = -dot(speedAt(c), c.normal);
      if (closing > still) {
        c.target = bounce * closing;
        this.hits++;
      }
      // Not touching yet: it may come as close as the gap allows. Overlap is worked off slowly.
      c.target += c.depth < 0 ? c.depth / h : Math.min(0.5, (Math.max(0, c.depth - SLOP) * 0.1) / h);
      if (closing > still && c.depth < 0 && bounce > 0 && closing * h > -c.depth) c.target = bounce * closing;
    }
    for (let k = 0; k < 12; k++) {
      for (const c of contacts) {
        const kn = inertiaAlong(c, c.normal);
        if (kn <= 0) continue;
        const old = c.sum[0];
        c.sum[0] = Math.max(0, old + (c.target - dot(speedAt(c), c.normal)) / kn);
        push(c, c.normal, c.sum[0] - old);
        c.tangents.forEach((t, i) => {
          const before = c.sum[i + 1];
          const most = friction * c.sum[0];
          c.sum[i + 1] = Math.max(-most, Math.min(most, before - dot(speedAt(c), t) / inertiaAlong(c, t)));
          push(c, t, c.sum[i + 1] - before);
        });
      }
    }
    const held = new Set(contacts.filter((c) => c.sum[0] > 0).flatMap((c) => (c.b ? [c.a, c.b] : [c.a])));
    for (const b of awake) {
      b.position = madd(b.position, b.velocity, h);
      b.turn = orthonormal(mul3(fromRotationVector(mulS(b.spin, h)), b.turn));
      const energy = length(b.velocity) + length(b.spin) * b.shape.radius;
      b.quiet = held.has(b) && energy < 0.04 ? b.quiet + h : 0;
      if (b.quiet > 0.25) {
        b.asleep = true;
        b.velocity = [0, 0, 0];
        b.spin = [0, 0, 0];
      }
    }
  }

  private contacts(h: number): Contact[] {
    const out: Contact[] = [];
    const { groundY, obstacles } = this.o;
    const make = (a: Body, b: Body | null, point: Vec3, normal: Vec3, depth: number) => {
      const t = unit(cross(normal, Math.abs(normal[0]) < 0.7 ? [1, 0, 0] : [0, 0, 1]));
      out.push({ a, b, ra: sub(point, a.position), rb: b ? sub(point, b.position) : [0, 0, 0], normal, depth, target: 0, tangents: [t, cross(normal, t)], sum: [0, 0, 0] });
    };
    for (const a of this.bodies) {
      const margin = 0.002 + length(a.velocity) * h + length(a.spin) * a.shape.radius * h;
      const points = a.shape.points.map((r) => add(a.position, turn(a.turn, r)));
      if (!a.asleep) {
        for (const p of points) {
          if (groundY !== undefined && p[1] < groundY + margin) make(a, null, p, [0, 1, 0], groundY - p[1]);
          for (const s of obstacles) {
            const near = s.nearest(p, 0.1 + margin);
            if (near && near.signed < margin) make(a, null, p, near.distance > 1e-6 ? mulS(sub(p, near.point), Math.sign(near.signed) / near.distance) : near.normal, -near.signed);
          }
        }
        // Corners of obstacles that reach into the body.
        for (const s of obstacles) {
          for (const v of this.cornersNear(s, a, margin)) {
            const p: Vec3 = [s.points[v * 3], s.points[v * 3 + 1], s.points[v * 3 + 2]];
            const hit = this.inBody(a, p, margin);
            if (hit) make(a, null, p, mulS(hit.normal, -1), -hit.signed);
          }
        }
      }
      for (const b of this.bodies) {
        if (a === b || (a.asleep && b.asleep)) continue;
        if (length(sub(a.position, b.position)) > a.shape.radius + b.shape.radius + margin + 0.01) continue;
        const reach = margin + length(b.velocity) * h + length(b.spin) * b.shape.radius * h;
        for (const p of points) {
          if (length(sub(p, b.position)) > b.shape.radius + reach) continue;
          const hit = this.inBody(b, p, reach);
          if (!hit) continue;
          make(a, b, p, hit.normal, -hit.signed);
          if (b.asleep && !a.asleep && length(a.velocity) > 0.2) {
            b.asleep = false;
            b.quiet = 0;
          }
        }
      }
    }
    return out;
  }

  /** Where a point is in a body, with the normal in the world. */
  private inBody(b: Body, p: Vec3, margin: number): { normal: Vec3; signed: number } | null {
    const local = add(b.shape.center, turn(transpose3(b.turn), sub(p, b.position)));
    const near = b.shape.surface.nearest(local, 0.1 + margin);
    if (!near || near.signed >= margin) return null;
    const n = near.distance > 1e-6 ? mulS(sub(local, near.point), Math.sign(near.signed) / near.distance) : near.normal;
    return { normal: turn(b.turn, n), signed: near.signed };
  }

  private readonly grids = new Map<Surface, { cell: number; cells: Map<string, number[]> }>();

  /** Vertices of an obstacle near a body; flat inner vertices of big meshes make no difference, so few are enough. */
  private cornersNear(s: Surface, b: Body, margin: number): number[] {
    let grid = this.grids.get(s);
    if (!grid) {
      grid = { cell: Math.max(0.05, b.shape.radius), cells: new Map() };
      for (let v = 0; v < s.points.length / 3; v++) {
        if (s.welded[v] !== v) continue;
        const key = [0, 1, 2].map((a) => Math.floor(s.points[v * 3 + a] / grid!.cell)).join(',');
        const list = grid.cells.get(key);
        if (list) list.push(v);
        else grid.cells.set(key, [v]);
      }
      this.grids.set(s, grid);
    }
    const r = b.shape.radius + margin;
    const out: number[] = [];
    const low = b.position.map((x) => Math.floor((x - r) / grid.cell));
    const high = b.position.map((x) => Math.floor((x + r) / grid.cell));
    for (let x = low[0]; x <= high[0]; x++) for (let y = low[1]; y <= high[1]; y++) for (let z = low[2]; z <= high[2]; z++) {
      for (const v of grid.cells.get(`${x},${y},${z}`) ?? []) {
        if (Math.hypot(s.points[v * 3] - b.position[0], s.points[v * 3 + 1] - b.position[1], s.points[v * 3 + 2] - b.position[2]) <= r) out.push(v);
        if (out.length >= 300) return out;
      }
    }
    return out;
  }
}
