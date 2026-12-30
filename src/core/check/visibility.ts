// Which places of a model can be seen, and from where: rays from the place outwards. DOM-free.
import type { Vec3 } from '../types';
import type { CheckScene } from './scene';

/** Metres of clear air in front of a face that make a place where somebody could stand: rooms count as seen. */
const ROOM = 1;

/** Directions over the half sphere around +z, evenly spread, none of them along an axis or flat along the face. */
function halfSphere(count: number): Float64Array {
  const out = new Float64Array(count * 3);
  for (let i = 0; i < count; i++) {
    const z = 0.985 - (0.8 * (i + 0.37)) / count;
    const r = Math.sqrt(1 - z * z);
    const angle = i * 2.399963229728653 + 0.31;
    out[i * 3] = r * Math.cos(angle);
    out[i * 3 + 1] = r * Math.sin(angle);
    out[i * 3 + 2] = z;
  }
  return out;
}

/** Two directions that make a right-handed basis with the unit vector n: u x w = n. */
export function planeBasis(n: readonly number[]): { u: Vec3; w: Vec3 } {
  const h: Vec3 = Math.abs(n[0]) < 0.8 ? [1, 0, 0] : [0, 1, 0];
  let u: Vec3 = [h[1] * n[2] - h[2] * n[1], h[2] * n[0] - h[0] * n[2], h[0] * n[1] - h[1] * n[0]];
  const l = Math.hypot(u[0], u[1], u[2]);
  u = [u[0] / l, u[1] / l, u[2] / l];
  return { u, w: [n[1] * u[2] - n[2] * u[1], n[2] * u[0] - n[0] * u[2], n[0] * u[1] - n[1] * u[0]] };
}

/** The normal, or a slanted view from above for a face without area, which has none. */
const facing = (n: readonly number[]): readonly number[] => (Math.hypot(n[0], n[1], n[2]) > 0.5 ? n : [0.5, Math.SQRT1_2, 0.5]);

export interface View {
  /** Share of the directions in front of the face that lead into the open (0..1). */
  open: number;
  /** The mean open direction, unit length; the normal when none is open. */
  direction: Vec3;
  /** How far one can step back in that direction (capped at 1000). */
  distance: number;
}

export class Visibility {
  private readonly ground: number;
  private readonly rays: Float64Array;
  /** Rays cast so far. */
  cast = 0;

  constructor(
    private readonly s: CheckScene,
    count = 14,
  ) {
    // Models stand on something: nobody looks at the lowest faces from below.
    this.ground = s.min[1] + 1e-3;
    this.rays = halfSphere(count);
  }

  /** Whether the ray leads into the open: out of the model, or through a room to the front of a face. The way is in `reach`. */
  free(ox: number, oy: number, oz: number, dx: number, dy: number, dz: number): boolean {
    const { s } = this;
    this.cast++;
    const hit = s.bvh.nearest(ox, oy, oz, dx, dy, dz, 0, Infinity, s.clear);
    let reach = hit < 0 ? 1000 : s.bvh.lastDistance;
    if (dy < 0) {
      const down = (this.ground - oy) / dy;
      if (down < reach) {
        this.reach = Math.max(0, down);
        return down >= ROOM;
      }
    }
    this.reach = reach = Math.min(1000, reach);
    if (hit < 0) return true;
    return reach >= ROOM && s.n[hit * 3] * dx + s.n[hit * 3 + 1] * dy + s.n[hit * 3 + 2] * dz < 0;
  }

  reach = 0;

  /** The view onto a point on a face with normal `n`, from `offset` metres in front of it. */
  view(x: number, y: number, z: number, normal: readonly number[], offset: number): View {
    const n = facing(normal);
    const { u, w } = planeBasis(n);
    const { rays } = this;
    const count = rays.length / 3;
    const ox = x + n[0] * offset;
    const oy = y + n[1] * offset;
    const oz = z + n[2] * offset;
    let open = 0;
    let bx = 0, by = 0, bz = 0;
    let far = 0;
    let best: Vec3 = [n[0], n[1], n[2]];
    let bestScore = -1;
    for (let i = 0; i < rays.length; i += 3) {
      const a = rays[i], b = rays[i + 1], c = rays[i + 2];
      const dx = u[0] * a + w[0] * b + n[0] * c;
      const dy = u[1] * a + w[1] * b + n[1] * c;
      const dz = u[2] * a + w[2] * b + n[2] * c;
      if (!this.free(ox, oy, oz, dx, dy, dz)) continue;
      open++;
      bx += dx;
      by += dy;
      bz += dz;
      // A camera likes a steep view with room to step back, and rather from above than from below.
      const score = c + Math.min(this.reach, 20) / 20 + (dy > 0 ? 0.1 : 0);
      if (score > bestScore) {
        bestScore = score;
        best = [dx, dy, dz];
        far = this.reach;
      }
    }
    const l = Math.hypot(bx, by, bz);
    if (l > 0.3 * open && open > 1) {
      const [dx, dy, dz] = [bx / l, by / l, bz / l];
      if (this.free(ox, oy, oz, dx, dy, dz) && this.reach >= Math.min(far, 5)) return { open: open / count, direction: [dx, dy, dz], distance: this.reach };
    }
    return { open: open / count, direction: best, distance: far };
  }
}

const round = (v: number) => Math.round(v * 1000) / 1000;
export const round3 = (v: readonly number[]): Vec3 => [round(v[0]) + 0, round(v[1]) + 0, round(v[2]) + 0];

const FOV = 40;

/** A camera that shows a place of the given radius (metres) from the open side. */
export function cameraFor(center: readonly number[], radius: number, view: View, normal: readonly number[]): { position: Vec3; target: Vec3; fov: number } {
  const direction = view.open > 0 ? view.direction : facing(normal);
  const wanted = (Math.max(radius, 0.08) * 1.6) / Math.tan((FOV * Math.PI) / 360);
  // In a room the camera stays in front of the opposite wall.
  const distance = view.open > 0 && view.distance < 1000 ? Math.min(wanted, view.distance * 0.92) : wanted;
  return { position: round3(center.map((v, i) => v + direction[i] * distance)), target: round3(center), fov: FOV };
}
