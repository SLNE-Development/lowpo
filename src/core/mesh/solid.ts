// A small builder for generated solids: faces are given by their corner points, points that coincide become one vertex
// (so neighbouring faces close), every face has a named material slot and UVs in meters. DOM-free.
import type { PolyMesh, Vec3 } from '../types';
import { triangulateShape, type Shape2D, type Vec2 } from './outline2d';

export const sub3 = (a: Vec3, b: Vec3): Vec3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
export const add3 = (a: Vec3, b: Vec3): Vec3 => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
export const scale3 = (a: Vec3, f: number): Vec3 => [a[0] * f, a[1] * f, a[2] * f];
export const dot3 = (a: Vec3, b: Vec3): number => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
export const cross3 = (a: Vec3, b: Vec3): Vec3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
export const length3 = (a: Vec3): number => Math.hypot(a[0], a[1], a[2]);
export const unit3 = (a: Vec3): Vec3 => scale3(a, 1 / (length3(a) || 1));

/** Rotates `v` about the unit `axis` (radians). */
export function rotate3(v: Vec3, axis: Vec3, angle: number): Vec3 {
  const [cos, sin] = [Math.cos(angle), Math.sin(angle)];
  const c = cross3(axis, v);
  const d = dot3(axis, v) * (1 - cos);
  return [v[0] * cos + c[0] * sin + axis[0] * d, v[1] * cos + c[1] * sin + axis[1] * d, v[2] * cos + c[2] * sin + axis[2] * d];
}

/** Area vector of a loop (Newell): direction of the normal, length = twice the area. */
export function loopNormal(points: readonly Vec3[]): Vec3 {
  let n: Vec3 = [0, 0, 0];
  for (let i = 1; i + 1 < points.length; i++) n = add3(n, cross3(sub3(points[i], points[0]), sub3(points[i + 1], points[0])));
  return n;
}

/**
 * UVs of points on a plane in meters: v runs as close to +Y as the plane allows (on level faces: right = +X), so a
 * texture stands upright on walls and is never mirrored.
 */
export function planarUv(points: readonly Vec3[], normal: Vec3): number[] {
  const n = unit3(normal);
  const right = Math.abs(n[1]) > 0.999 ? ([1, 0, 0] as Vec3) : unit3([n[2], 0, -n[0]]);
  const up = cross3(n, right);
  return points.flatMap((p) => [dot3(p, right), dot3(p, up)]);
}

/** A mesh whose faces name material slots ("wall", "glass", ...) instead of materials. */
export interface SlotMesh {
  mesh: PolyMesh;
  /** One per face. */
  slots: string[];
}

/** Points closer than this are the same vertex. */
const WELD = 1e-6;
const clean = (v: number) => Math.round(v * 1e9) / 1e9 + 0;

export class Solid {
  private readonly positions: number[] = [];
  private readonly faces: number[][] = [];
  private readonly uvs: number[][] = [];
  private readonly slots: string[] = [];
  private readonly known = new Map<string, number>();

  constructor(private readonly slot = 'main') {}

  /** Index of the vertex at `p`. */
  vertex(p: Vec3): number {
    // A coordinate near the border of two cells is looked for in both.
    const cells = p.map((v) => [...new Set([Math.round(v / WELD - 0.02) + 0, Math.round(v / WELD + 0.02) + 0])]);
    for (const x of cells[0]) for (const y of cells[1]) for (const z of cells[2]) {
      const hit = this.known.get(`${x},${y},${z}`);
      if (hit !== undefined) return hit;
    }
    const index = this.positions.length / 3;
    this.positions.push(clean(p[0]), clean(p[1]), clean(p[2]));
    this.known.set(`${cells[0][0]},${cells[1][0]},${cells[2][0]}`, index);
    return index;
  }

  /** A face from its corners, counter-clockwise seen from outside. Corners that coincide are merged; a face without area is left out. */
  face(points: readonly Vec3[], slot = this.slot, uv?: readonly number[]): this {
    const loop: number[] = [];
    const corners: number[] = [];
    points.forEach((p, i) => {
      const v = this.vertex(p);
      if (loop[loop.length - 1] === v) return;
      loop.push(v);
      corners.push(i);
    });
    while (loop.length > 1 && loop[0] === loop[loop.length - 1]) {
      loop.pop();
      corners.pop();
    }
    if (loop.length < 3 || new Set(loop).size < 3) return this;
    const used = corners.map((i) => points[i]);
    this.faces.push(loop);
    this.uvs.push(uv ? corners.flatMap((i) => [clean(uv[i * 2]), clean(uv[i * 2 + 1])]) : planarUv(used, loopNormal(used)).map(clean));
    this.slots.push(slot);
    return this;
  }

  /**
   * A flat region with holes, placed by `at`. Without `flip` it faces the side from which the outline runs
   * counter-clockwise. One polygon without holes, triangles with them.
   */
  region(shape: Shape2D, at: (x: number, y: number) => Vec3, slot = this.slot, flip = false, uv?: (x: number, y: number) => Vec2): this {
    const points = [...shape.outer, ...shape.holes.flat()];
    const loops = shape.holes.length === 0 ? [shape.outer.map((_, i) => i)] : triangulateShape(shape);
    for (const loop of loops) {
      const order = flip ? [...loop].reverse() : loop;
      this.face(order.map((i) => at(points[i][0], points[i][1])), slot, uv ? order.flatMap((i) => [...uv(points[i][0], points[i][1])]) : undefined);
    }
    return this;
  }

  /**
   * The shape in the plane of `x` and `y` pulled along x × y from `from` to `to`. `sides` names the slot of the side
   * faces per contour (0 = outer) and edge.
   */
  extrude(shape: Shape2D, frame: { origin?: Vec3; x: Vec3; y: Vec3 }, from: number, to: number, slots: { front?: string; back?: string; sides?: string | ((contour: number, edge: number, a: Vec2, b: Vec2) => string) } = {}): this {
    const origin = frame.origin ?? [0, 0, 0];
    const n = cross3(frame.x, frame.y);
    const at = (d: number) => (x: number, y: number): Vec3 => add3(add3(origin, scale3(n, d)), add3(scale3(frame.x, x), scale3(frame.y, y)));
    const [low, high] = [at(from), at(to)];
    this.region(shape, high, slots.front);
    this.region(shape, low, slots.back, true);
    [shape.outer, ...shape.holes].forEach((contour, c) => {
      contour.forEach((a, i) => {
        const b = contour[(i + 1) % contour.length];
        const slot = typeof slots.sides === 'function' ? slots.sides(c, i, a, b) : slots.sides;
        this.face([low(...a), low(...b), high(...b), high(...a)], slot);
      });
    });
    return this;
  }

  /** An axis-aligned box. */
  box(min: Vec3, max: Vec3, slot = this.slot): this {
    const [a, b, c] = min;
    const [x, y, z] = max;
    this.face([[a, b, z], [x, b, z], [x, y, z], [a, y, z]], slot);
    this.face([[x, b, c], [a, b, c], [a, y, c], [x, y, c]], slot);
    this.face([[x, b, z], [x, b, c], [x, y, c], [x, y, z]], slot);
    this.face([[a, b, c], [a, b, z], [a, y, z], [a, y, c]], slot);
    this.face([[a, y, z], [x, y, z], [x, y, c], [a, y, c]], slot);
    this.face([[a, b, c], [x, b, c], [x, b, z], [a, b, z]], slot);
    return this;
  }

  /**
   * A bar with a rectangular cross-section between two points: `width` across (level), `height` upright. Its ends are
   * vertical, so bars of a sloping run meet without gaps.
   */
  bar(a: Vec3, b: Vec3, width: number, height: number, slot = this.slot): this {
    const flat: Vec3 = [b[0] - a[0], 0, b[2] - a[2]];
    const right = scale3(unit3(cross3(flat, [0, 1, 0])), width / 2);
    const h: Vec3 = [0, height / 2, 0];
    const corner = (p: Vec3, r: number, u: number): Vec3 => add3(add3(p, scale3(right, r)), scale3(h, u));
    const ring = (p: Vec3) => [corner(p, -1, -1), corner(p, 1, -1), corner(p, 1, 1), corner(p, -1, 1)];
    const [s, e] = [ring(a), ring(b)];
    this.face(s, slot).face([...e].reverse(), slot);
    for (let i = 0; i < 4; i++) this.face([s[i], e[i], e[(i + 1) % 4], s[(i + 1) % 4]], slot);
    return this;
  }

  build(): SlotMesh {
    return { mesh: { positions: this.positions, faces: this.faces, uvs: this.uvs }, slots: this.slots };
  }
}

/** Several closed solids as one mesh; their vertices stay apart, so every solid remains closed. */
export function joinSolids(list: readonly SlotMesh[]): SlotMesh {
  const positions: number[] = [];
  const faces: number[][] = [];
  const uvs: (readonly number[])[] = [];
  const slots: string[] = [];
  for (const { mesh, slots: own } of list) {
    const base = positions.length / 3;
    for (const v of mesh.positions) positions.push(v);
    mesh.faces.forEach((face, f) => {
      faces.push(face.map((v) => v + base));
      uvs.push(mesh.uvs?.[f] ?? new Array<number>(face.length * 2).fill(0));
      slots.push(own[f]);
    });
  }
  return { mesh: { positions, faces, uvs }, slots };
}

/** The solid with its points moved by `map` (a rigid motion; UVs stay). */
export function mapSolid(solid: SlotMesh, map: (p: Vec3) => Vec3): SlotMesh {
  const p = solid.mesh.positions;
  const positions: number[] = [];
  for (let i = 0; i < p.length; i += 3) positions.push(...map([p[i], p[i + 1], p[i + 2]]).map(clean));
  return { mesh: { ...solid.mesh, positions }, slots: solid.slots };
}

export const moveSolid = (solid: SlotMesh, by: Vec3): SlotMesh => mapSolid(solid, (p) => add3(p, by));

export const allSlots = (mesh: PolyMesh, slot: string): SlotMesh => ({ mesh, slots: mesh.faces.map(() => slot) });

/** Signed volume (positive = faces point outwards). */
export function solidVolume(mesh: PolyMesh): number {
  const p = mesh.positions;
  let sum = 0;
  for (const face of mesh.faces) {
    for (let i = 1; i + 1 < face.length; i++) {
      const [a, b, c] = [face[0] * 3, face[i] * 3, face[i + 1] * 3];
      sum += p[a] * (p[b + 1] * p[c + 2] - p[b + 2] * p[c + 1]) - p[a + 1] * (p[b] * p[c + 2] - p[b + 2] * p[c]) + p[a + 2] * (p[b] * p[c + 1] - p[b + 1] * p[c]);
    }
  }
  return sum / 6;
}

const short = (v: number) => Number(v.toPrecision(6));

/** What a result says about a mesh in its own space: whether it is closed, its surface area (m²) and, when closed, its volume (m³). */
export function meshSurface(mesh: PolyMesh): { closed: boolean; area: number; volume?: number } {
  const p = mesh.positions;
  const at = (v: number): Vec3 => [p[v * 3], p[v * 3 + 1], p[v * 3 + 2]];
  const area = mesh.faces.reduce((sum, face) => sum + length3(loopNormal(face.map(at))) / 2, 0);
  const closed = isClosedMesh(mesh);
  return { closed, area: short(area), ...(closed ? { volume: short(solidVolume(mesh)) } : {}) };
}

/** The mesh with every face turned around (UVs follow their corners and are mirrored, so that a texture reads right again). */
export function turnedInsideOut(mesh: PolyMesh): PolyMesh {
  return {
    ...mesh,
    faces: mesh.faces.map((f) => [...f].reverse()),
    ...(mesh.uvs ? { uvs: mesh.uvs.map((uv) => Array.from({ length: uv.length / 2 }, (_, i) => uv.length / 2 - 1 - i).flatMap((i) => [-uv[i * 2] + 0, uv[i * 2 + 1]])) } : {}),
  };
}

/** Whether every edge has exactly two faces that run along it in opposite directions. */
export function isClosedMesh(mesh: PolyMesh): boolean {
  const open = new Set<string>();
  const seen = new Set<string>();
  for (const face of mesh.faces) {
    for (let i = 0; i < face.length; i++) {
      const [a, b] = [face[i], face[(i + 1) % face.length]];
      if (seen.has(`${a}:${b}`)) return false;
      seen.add(`${a}:${b}`);
      if (!open.delete(`${b}:${a}`)) open.add(`${a}:${b}`);
    }
  }
  return mesh.faces.length > 0 && open.size === 0;
}
