// Skin that shows through clothes in a pose, and clothes that sink into the body. What lies under what is taken from the
// rest shape; in a pose only that is compared, so that arms resting against the trunk are not mistaken for errors. DOM-free.
import type { Vec3 } from '../types';
import { madd, mulS } from '../rig/rotation';
import type { Surface } from './surface';

export interface Poke {
  /** 'skin' = skin shows outside the garment, 'cloth' = a garment vertex lies inside the body. */
  kind: 'skin' | 'cloth';
  point: Vec3;
  depth: number;
  /** Vertex of the body surface (skin) or of the garment surface (cloth). */
  vertex: number;
  /** Body triangle the garment vertex is under (cloth only). */
  triangle?: number;
}

const pointOf = (s: Surface, v: number): Vec3 => [s.points[v * 3], s.points[v * 3 + 1], s.points[v * 3 + 2]];

/** What is covered at rest, worked out once for all poses. */
export class ClothCheck {
  /** Body vertices under the garment, with the gap at rest. */
  readonly covered: { vertex: number; gap: number }[] = [];
  /** Garment vertices outside the body at rest, with their distance. */
  private readonly outside: { vertex: number; gap: number }[] = [];
  /** Garment vertices that are inside the body at rest already, by more than the tolerance. */
  insideAtRest = 0;
  private readonly size: number;
  private readonly body: Surface;
  private readonly cloth: Surface;
  private readonly reach: number;
  private readonly tolerance: number;

  constructor(body: Surface, cloth: Surface, reach: number, tolerance: number) {
    this.body = body;
    this.cloth = cloth;
    this.reach = reach;
    this.tolerance = tolerance;
    let low = Infinity;
    let high = -Infinity;
    for (let i = 1; i < body.points.length; i += 3) {
      low = Math.min(low, body.points[i]);
      high = Math.max(high, body.points[i]);
    }
    this.size = high - low;
    for (let v = 0; v < body.points.length / 3; v++) {
      if (body.welded[v] !== v) continue;
      const normal = body.normalAt(v);
      const p = pointOf(body, v);
      const hit = cloth.cast(madd(p, normal, -tolerance), normal, 0, reach + tolerance);
      if (hit) this.covered.push({ vertex: v, gap: Math.max(0, hit.distance - tolerance) });
    }
    for (let v = 0; v < cloth.points.length / 3; v++) {
      if (cloth.welded[v] !== v) continue;
      const near = body.nearest(pointOf(cloth, v), reach);
      if (!near) continue;
      if (near.signed < -tolerance) this.insideAtRest++;
      this.outside.push({ vertex: v, gap: near.signed });
    }
  }

  /** The bad places of a pose; both surfaces have the vertices of the ones given at the start. */
  at(body: Surface, cloth: Surface): { pokes: Poke[]; uncovered: number } {
    const pokes: Poke[] = [];
    let uncovered = 0;
    const back = this.reach;
    for (const { vertex, gap } of this.covered) {
      const p = pointOf(body, vertex);
      const normal = body.normalAt(vertex);
      if (cloth.cast(p, normal, 0, Math.max(0.03, gap * 3))) continue;
      const hit = cloth.cast(p, mulS(normal, -1), 0, back);
      if (!hit) uncovered++;
      else if (hit.distance > this.tolerance) {
        // Not the far side of the garment seen through a thin limb: the body itself must not end in between.
        const end = body.cast(p, mulS(normal, -1), 1e-4, hit.distance);
        if (end && end.facing > 0) uncovered++;
        else pokes.push({ kind: 'skin', point: p, depth: hit.distance, vertex });
      }
    }
    for (const { vertex, gap } of this.outside) {
      if (gap < -this.tolerance) continue;
      const p = pointOf(cloth, vertex);
      const near = body.nearest(p, back);
      if (!near || near.signed >= -this.tolerance) continue;
      // The skin it is under has to be the skin it lay on: elsewhere body parts touch each other.
      const rest = pointOf(this.body, this.body.corners[near.triangle * 3 + near.weights.indexOf(Math.max(...near.weights))]);
      const home = pointOf(this.cloth, vertex);
      if (Math.hypot(rest[0] - home[0], rest[1] - home[1], rest[2] - home[2]) > gap * 2 + this.size * 0.07) continue;
      pokes.push({ kind: 'cloth', point: p, depth: near.distance, vertex, triangle: near.triangle });
    }
    return { pokes, uncovered };
  }
}

export interface Spot extends Poke {
  /** How many vertices belong to this spot. */
  count: number;
}

/** Neighbouring bad vertices as one spot each, the deepest first. */
export function spotsOf(pokes: readonly Poke[], radius: number): Spot[] {
  const list = [...pokes].sort((a, b) => b.depth - a.depth || a.vertex - b.vertex);
  const spots: Spot[] = [];
  for (const p of list) {
    const near = spots.find((s) => s.kind === p.kind && Math.hypot(s.point[0] - p.point[0], s.point[1] - p.point[1], s.point[2] - p.point[2]) <= radius);
    if (near) near.count++;
    else spots.push({ ...p, count: 1 });
  }
  return spots;
}
