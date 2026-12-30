// Brush strokes and soft moves: how far every vertex goes for a list of points, a radius and a falloff. All positions are in
// one space (meters); the caller turns the offsets into those of the mesh. Vertices in the same place always move together,
// so no seam of double vertices opens. DOM-free.
import type { PolyMesh, Vec3 } from '../types';
import { eulerMatrix } from '../transformMath';
import { NearestSurface, meshTriangles } from './nearest';

export const falloffs = ['smooth', 'sphere', 'linear', 'sharp', 'constant'] as const;
export type Falloff = (typeof falloffs)[number];

/** How strongly something at `t` = distance / radius is affected (1 in the middle, 0 from the radius on). */
export function falloffAt(falloff: Falloff, t: number): number {
  if (t >= 1) return 0;
  const u = 1 - Math.max(0, t);
  switch (falloff) {
    case 'smooth':
      return u * u * (3 - 2 * u);
    case 'sphere':
      return Math.sqrt(u * (2 - u));
    case 'linear':
      return u;
    case 'sharp':
      return u * u;
    case 'constant':
      return 1;
  }
}

export const brushes = ['grab', 'draw', 'inflate', 'dent', 'smooth', 'flatten'] as const;
export type Brush = (typeof brushes)[number];

export interface StrokeOptions {
  brush: Brush;
  points: readonly Vec3[];
  radius: number;
  /** grab, smooth, flatten: share 0-1. draw, inflate, dent: distance in meters. */
  strength: number;
  falloff: Falloff;
  /** Only what is joined to the touched place within the radius. */
  connected: boolean;
}

/** The vertices as places: those in the same position are one. */
export class Places {
  /** Vertex -> place. */
  readonly of: Int32Array;
  readonly count: number;
  /** Position per place; changed by strokes. */
  readonly at: Float64Array;
  private readonly neighbours: number[][];
  private readonly faces: readonly (readonly number[])[];
  private readonly surface: NearestSurface;

  constructor(mesh: Pick<PolyMesh, 'faces'>, positions: ArrayLike<number>) {
    const vertices = positions.length / 3;
    this.of = new Int32Array(vertices);
    const known = new Map<string, number>();
    const at: number[] = [];
    for (let v = 0; v < vertices; v++) {
      const key = `${positions[v * 3]},${positions[v * 3 + 1]},${positions[v * 3 + 2]}`;
      let place = known.get(key);
      if (place === undefined) {
        place = at.length / 3;
        known.set(key, place);
        at.push(positions[v * 3], positions[v * 3 + 1], positions[v * 3 + 2]);
      }
      this.of[v] = place;
    }
    this.count = at.length / 3;
    this.at = Float64Array.from(at);
    this.faces = mesh.faces.map((face) => face.map((v) => this.of[v]));
    const sets = Array.from({ length: this.count }, () => new Set<number>());
    for (const face of this.faces) {
      face.forEach((a, i) => {
        const b = face[(i + 1) % face.length];
        if (a === b) return;
        sets[a].add(b);
        sets[b].add(a);
      });
    }
    this.neighbours = sets.map((set) => [...set]);
    this.surface = new NearestSurface(at, meshTriangles({ positions: at, faces: this.faces as number[][] }).triangles);
  }

  /** The nearest point on the surface as it was at the start. */
  snap([x, y, z]: Vec3): { point: Vec3; distance: number } {
    this.surface.find(x, y, z);
    return { point: [this.surface.x, this.surface.y, this.surface.z], distance: this.surface.distance };
  }

  /** Area weighted unit normals of the current places. */
  normals(): Float64Array {
    const n = new Float64Array(this.count * 3);
    const p = this.at;
    for (const face of this.faces) {
      const o = face[0] * 3;
      let x = 0;
      let y = 0;
      let z = 0;
      for (let i = 1; i + 1 < face.length; i++) {
        const [a, b] = [face[i] * 3, face[i + 1] * 3];
        const [ux, uy, uz] = [p[a] - p[o], p[a + 1] - p[o + 1], p[a + 2] - p[o + 2]];
        const [vx, vy, vz] = [p[b] - p[o], p[b + 1] - p[o + 1], p[b + 2] - p[o + 2]];
        x += uy * vz - uz * vy;
        y += uz * vx - ux * vz;
        z += ux * vy - uy * vx;
      }
      for (const v of face) {
        n[v * 3] += x;
        n[v * 3 + 1] += y;
        n[v * 3 + 2] += z;
      }
    }
    for (let v = 0; v < this.count; v++) {
      const length = Math.hypot(n[v * 3], n[v * 3 + 1], n[v * 3 + 2]) || 1;
      for (let k = 0; k < 3; k++) n[v * 3 + k] /= length;
    }
    return n;
  }

  /** Distance of every place to the polyline through `points` (a single point: to that); Infinity beyond `radius`. */
  distances(points: readonly Vec3[], radius: number): Float64Array {
    const out = new Float64Array(this.count).fill(Infinity);
    const p = this.at;
    for (let i = 0; i < Math.max(1, points.length - 1); i++) {
      const a = points[i];
      const b = points[Math.min(i + 1, points.length - 1)];
      const d = [b[0] - a[0], b[1] - a[1], b[2] - a[2]];
      const length2 = d[0] * d[0] + d[1] * d[1] + d[2] * d[2];
      for (let v = 0; v < this.count; v++) {
        const x = p[v * 3] - a[0];
        const y = p[v * 3 + 1] - a[1];
        const z = p[v * 3 + 2] - a[2];
        const t = length2 > 0 ? Math.min(1, Math.max(0, (x * d[0] + y * d[1] + z * d[2]) / length2)) : 0;
        const distance = Math.hypot(x - d[0] * t, y - d[1] * t, z - d[2] * t);
        if (distance <= radius && distance < out[v]) out[v] = distance;
      }
    }
    return out;
  }

  /** Takes away every place that cannot be reached over edges within the area from the place nearest to one of the points. */
  onlyConnected(distances: Float64Array, points: readonly Vec3[]): void {
    const seen = new Uint8Array(this.count);
    const stack: number[] = [];
    for (const [x, y, z] of points) {
      let best = -1;
      let least = Infinity;
      for (let v = 0; v < this.count; v++) {
        if (distances[v] === Infinity) continue;
        const d = (this.at[v * 3] - x) ** 2 + (this.at[v * 3 + 1] - y) ** 2 + (this.at[v * 3 + 2] - z) ** 2;
        if (d < least) [best, least] = [v, d];
      }
      if (best >= 0 && !seen[best]) {
        seen[best] = 1;
        stack.push(best);
      }
    }
    while (stack.length > 0) {
      for (const w of this.neighbours[stack.pop()!]) {
        if (seen[w] || distances[w] === Infinity) continue;
        seen[w] = 1;
        stack.push(w);
      }
    }
    for (let v = 0; v < this.count; v++) if (!seen[v]) distances[v] = Infinity;
  }

  /** Moves the places towards the middle of their neighbours by factor[v] (0-1). */
  relax(factor: Float64Array): void {
    const before = Float64Array.from(this.at);
    for (let v = 0; v < this.count; v++) {
      const near = this.neighbours[v];
      if (factor[v] === 0 || near.length === 0) continue;
      for (let k = 0; k < 3; k++) {
        let sum = 0;
        for (const w of near) sum += before[w * 3 + k];
        this.at[v * 3 + k] += (sum / near.length - before[v * 3 + k]) * factor[v];
      }
    }
  }
}

/** Points along the polyline that are at most `step` apart, its own points included. */
function along(points: readonly Vec3[], step: number): Vec3[] {
  const out: Vec3[] = [points[0]];
  for (let i = 1; i < points.length; i++) {
    const [a, b] = [points[i - 1], points[i]];
    const n = Math.min(1000, Math.max(1, Math.ceil(Math.hypot(b[0] - a[0], b[1] - a[1], b[2] - a[2]) / step)));
    for (let k = 1; k <= n; k++) out.push([0, 1, 2].map((c) => a[c] + ((b[c] - a[c]) * k) / n) as Vec3);
  }
  return out;
}

/** One stroke; moves `places.at`. Returns how many places it reached. */
export function stroke(places: Places, o: StrokeOptions): number {
  const p = places.at;
  // Grabbing takes what lies around the first point along to the last; the others work on the whole path.
  const path = o.brush === 'grab' ? o.points.slice(0, 1) : o.points;
  const distances = places.distances(path, o.radius);
  if (o.connected) places.onlyConnected(distances, path);
  const factor = Float64Array.from(distances, (d) => (d === Infinity ? 0 : falloffAt(o.falloff, d / o.radius)));
  const reached = factor.reduce((n, f) => n + (f > 0 ? 1 : 0), 0);
  if (reached === 0) return 0;

  if (o.brush === 'grab') {
    const [from, to] = [o.points[0], o.points.at(-1)!];
    for (let v = 0; v < places.count; v++) for (let k = 0; k < 3; k++) p[v * 3 + k] += (to[k] - from[k]) * factor[v] * o.strength;
    return reached;
  }

  if (o.brush === 'smooth') {
    // More rounds for a finer mesh would depend on the mesh; ten make a visible difference on any.
    const each = factor.map((f) => f * o.strength * 0.5);
    for (let round = 0; round < 10; round++) places.relax(each);
    return reached;
  }

  const normals = places.normals();
  if (o.brush === 'inflate') {
    for (let v = 0; v < places.count; v++) for (let k = 0; k < 3; k++) p[v * 3 + k] += normals[v * 3 + k] * factor[v] * o.strength;
    return reached;
  }

  // Around each point of the path: the mean normal and place of the surface.
  const dabs = along(path, o.radius / 3).map((center) => {
    const normal = [0, 0, 0];
    const middle = [0, 0, 0];
    let sum = 0;
    for (let v = 0; v < places.count; v++) {
      if (factor[v] === 0) continue;
      const f = falloffAt('smooth', Math.hypot(p[v * 3] - center[0], p[v * 3 + 1] - center[1], p[v * 3 + 2] - center[2]) / o.radius);
      if (f === 0) continue;
      sum += f;
      for (let k = 0; k < 3; k++) {
        normal[k] += normals[v * 3 + k] * f;
        middle[k] += p[v * 3 + k] * f;
      }
    }
    const length = Math.hypot(...normal);
    return { center, sum, normal: normal.map((x) => (length > 1e-9 ? x / length : 0)), middle: middle.map((x) => (sum > 0 ? x / sum : 0)) };
  }).filter((dab) => dab.sum > 0);
  if (dabs.length === 0) return 0;
  const before = Float64Array.from(p);
  for (let v = 0; v < places.count; v++) {
    if (factor[v] === 0) continue;
    // Mixed by nearness, so that the direction turns evenly along the path.
    let sum = 0;
    const normal = [0, 0, 0];
    let lift = 0;
    for (const dab of dabs) {
      const w = 1 / (((before[v * 3] - dab.center[0]) ** 2 + (before[v * 3 + 1] - dab.center[1]) ** 2 + (before[v * 3 + 2] - dab.center[2]) ** 2) / o.radius ** 2 + 0.01) ** 2;
      sum += w;
      for (let k = 0; k < 3; k++) {
        normal[k] += dab.normal[k] * w;
        lift += (dab.middle[k] - before[v * 3 + k]) * dab.normal[k] * w;
      }
    }
    const length = Math.hypot(...normal) || 1;
    const amount = o.brush === 'flatten' ? (lift / sum) * Math.min(1, o.strength) : o.brush === 'dent' ? -o.strength : o.strength;
    for (let k = 0; k < 3; k++) p[v * 3 + k] += (normal[k] / length) * amount * factor[v];
  }
  return reached;
}

export interface SoftMove {
  /** What moves in full; everything within `radius` of the nearest of them follows. */
  seeds: readonly Vec3[];
  radius: number;
  falloff: Falloff;
  connected: boolean;
  translate?: Vec3;
  /** Euler XYZ in degrees. */
  rotate?: Vec3;
  scale?: Vec3;
  pivot: Vec3;
}

/** Scale, rotation and translation that fade out with the distance; moves `places.at`. Returns how many places it reached. */
export function softMove(places: Places, o: SoftMove): number {
  const p = places.at;
  const distances = new Float64Array(places.count).fill(Infinity);
  for (const seed of o.seeds) places.distances([seed], o.radius).forEach((d, v) => (distances[v] = Math.min(distances[v], d)));
  if (o.connected) places.onlyConnected(distances, o.seeds);
  let reached = 0;
  for (let v = 0; v < places.count; v++) {
    const f = distances[v] === Infinity ? 0 : falloffAt(o.falloff, distances[v] / o.radius);
    if (f === 0) continue;
    reached++;
    // The turn itself is scaled down, so that a large one does not pull the surface through its own middle.
    let q = [0, 1, 2].map((k) => (p[v * 3 + k] - o.pivot[k]) * (1 + ((o.scale?.[k] ?? 1) - 1) * f));
    if (o.rotate) q = turned(q, o.rotate, f);
    for (let k = 0; k < 3; k++) p[v * 3 + k] = q[k] + o.pivot[k] + (o.translate?.[k] ?? 0) * f;
  }
  return reached;
}

/** A vector turned by a share of a rotation about its axis. */
function turned(q: number[], rotate: Vec3, share: number): number[] {
  const m = eulerMatrix(rotate);
  const angle = Math.acos(Math.max(-1, Math.min(1, (m[0] + m[4] + m[8] - 1) / 2)));
  if (angle < 1e-9) return q;
  let axis = [m[7] - m[5], m[2] - m[6], m[3] - m[1]];
  let length = Math.hypot(...axis);
  if (length < 1e-6) {
    // Half a turn: the axis is the largest column of (R + 1).
    const columns = [0, 1, 2].map((c) => [0, 1, 2].map((r) => m[r * 3 + c] + (r === c ? 1 : 0)));
    axis = columns.reduce((a, b) => (Math.hypot(...b) > Math.hypot(...a) ? b : a));
    length = Math.hypot(...axis);
  }
  const [x, y, z] = axis.map((a) => a / length);
  const [c, s] = [Math.cos(angle * share), Math.sin(angle * share)];
  const dot = (x * q[0] + y * q[1] + z * q[2]) * (1 - c);
  return [q[0] * c + (y * q[2] - z * q[1]) * s + x * dot, q[1] * c + (z * q[0] - x * q[2]) * s + y * dot, q[2] * c + (x * q[1] - y * q[0]) * s + z * dot];
}
