// A surface to measure against: triangles in world space with the nearest point (and on which side of the surface a point
// lies) and with rays. What fitting clothes, copying weights, hidden skin and the checks of motion are built on. DOM-free.
import { Bvh } from '../../bake/bvh';
import { triangulateFaceCorners } from '../mesh/polymesh';
import { transformMatrix } from '../modifiers/boolean';
import { evaluateObject } from '../modifiers/evaluate';
import { posedMesh } from '../rig/skinning';
import type { DocState, PolyMesh, Vec3 } from '../types';

const LEAF = 4;

/** Where a surface is nearest to a point. */
export interface Near {
  distance: number;
  /** Negative = the point is behind the surface (inside a closed one). */
  signed: number;
  point: Vec3;
  /** Unit, looking out of the surface at that place. */
  normal: Vec3;
  triangle: number;
  /** Weights of the three corners. */
  weights: Vec3;
}

export class Surface {
  /** 9 numbers per triangle. */
  readonly positions: Float64Array;
  /** Vertex numbers of the triangles' corners (3 per triangle). */
  readonly corners: Uint32Array;
  /** Vertices, 3 numbers each. */
  readonly points: Float64Array;
  /** The face each triangle came from. */
  readonly faces: Uint32Array;
  readonly normals: Float64Array;
  private readonly vertexNormals: Float64Array;
  private readonly edgeNormals = new Map<number, Vec3>();
  /** Vertices at the same place have the same number here. */
  readonly welded: Uint32Array;
  private readonly boxes: Float64Array;
  private readonly children: Int32Array;
  private readonly order: Uint32Array;
  private rays: Bvh | null = null;

  constructor(points: Float64Array, corners: Uint32Array, faces?: Uint32Array) {
    this.points = points;
    this.corners = corners;
    const n = corners.length / 3;
    this.faces = faces ?? Uint32Array.from({ length: n }, (_, i) => i);
    this.positions = new Float64Array(n * 9);
    for (let c = 0; c < corners.length; c++) for (let k = 0; k < 3; k++) this.positions[c * 3 + k] = points[corners[c] * 3 + k];
    // Weld by position, so that seams of a mesh do not look like borders.
    this.welded = new Uint32Array(points.length / 3);
    const seen = new Map<string, number>();
    for (let v = 0; v < this.welded.length; v++) {
      const key = `${Math.round(points[v * 3] * 1e6)},${Math.round(points[v * 3 + 1] * 1e6)},${Math.round(points[v * 3 + 2] * 1e6)}`;
      const first = seen.get(key);
      if (first === undefined) seen.set(key, v);
      this.welded[v] = first ?? v;
    }
    this.normals = new Float64Array(n * 3);
    this.vertexNormals = new Float64Array(points.length);
    const p = this.positions;
    for (let t = 0; t < n; t++) {
      const o = t * 9;
      const [ax, ay, az] = [p[o + 3] - p[o], p[o + 4] - p[o + 1], p[o + 5] - p[o + 2]];
      const [bx, by, bz] = [p[o + 6] - p[o], p[o + 7] - p[o + 1], p[o + 8] - p[o + 2]];
      const [x, y, z] = [ay * bz - az * by, az * bx - ax * bz, ax * by - ay * bx];
      const l = Math.hypot(x, y, z);
      if (l < 1e-18) continue;
      const m: Vec3 = [x / l, y / l, z / l];
      this.normals.set(m, t * 3);
      for (let c = 0; c < 3; c++) {
        const [i, j, k] = [o + c * 3, o + ((c + 1) % 3) * 3, o + ((c + 2) % 3) * 3];
        const u = [p[j] - p[i], p[j + 1] - p[i + 1], p[j + 2] - p[i + 2]];
        const v = [p[k] - p[i], p[k + 1] - p[i + 1], p[k + 2] - p[i + 2]];
        const cos = (u[0] * v[0] + u[1] * v[1] + u[2] * v[2]) / (Math.hypot(u[0], u[1], u[2]) * Math.hypot(v[0], v[1], v[2]) || 1);
        const angle = Math.acos(Math.max(-1, Math.min(1, cos)));
        const at = this.welded[corners[t * 3 + c]] * 3;
        for (let a = 0; a < 3; a++) this.vertexNormals[at + a] += m[a] * angle;
        const edge = this.edgeKey(corners[t * 3 + c], corners[t * 3 + ((c + 1) % 3)]);
        const sum = this.edgeNormals.get(edge);
        if (sum) for (let a = 0; a < 3; a++) sum[a] += m[a];
        else this.edgeNormals.set(edge, [...m]);
      }
    }
    // The tree: halves by the median of the longest side; nodes in one array, children next to each other.
    this.order = Uint32Array.from({ length: n }, (_, i) => i);
    const middle = (t: number, a: number) => p[t * 9 + a] + p[t * 9 + 3 + a] + p[t * 9 + 6 + a];
    const boxes: number[] = [];
    const children: number[] = [];
    const open = (start: number, end: number): number => {
      const node = children.length / 3;
      const box = [Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity];
      for (let i = start; i < end; i++) {
        const o = this.order[i] * 9;
        for (let c = 0; c < 9; c++) {
          const a = c % 3;
          if (p[o + c] < box[a]) box[a] = p[o + c];
          if (p[o + c] > box[a + 3]) box[a + 3] = p[o + c];
        }
      }
      boxes.push(...box);
      children.push(-1, start, end);
      return node;
    };
    const todo = [open(0, n)];
    while (todo.length > 0) {
      const node = todo.pop()!;
      const [start, end] = [children[node * 3 + 1], children[node * 3 + 2]];
      if (end - start <= LEAF) continue;
      const size = [0, 1, 2].map((a) => boxes[node * 6 + 3 + a] - boxes[node * 6 + a]);
      const axis = size[0] >= size[1] && size[0] >= size[2] ? 0 : size[1] >= size[2] ? 1 : 2;
      this.order.subarray(start, end).sort((a, b) => middle(a, axis) - middle(b, axis) || a - b);
      const mid = (start + end) >> 1;
      const left = open(start, mid);
      open(mid, end);
      children[node * 3] = left;
      todo.push(left, left + 1);
    }
    this.boxes = Float64Array.from(boxes);
    this.children = Int32Array.from(children);
  }

  get count(): number {
    return this.corners.length / 3;
  }

  private edgeKey(a: number, b: number): number {
    const [i, j] = [this.welded[a], this.welded[b]];
    return i < j ? i * 0x4000000 + j : j * 0x4000000 + i;
  }

  /** The outward normal at a vertex. */
  normalAt(vertex: number): Vec3 {
    const at = this.welded[vertex] * 3;
    const [x, y, z] = [this.vertexNormals[at], this.vertexNormals[at + 1], this.vertexNormals[at + 2]];
    const l = Math.hypot(x, y, z) || 1;
    return [x / l, y / l, z / l];
  }

  /** The nearest place within `reach`; with `facing` only triangles that look the same way (within 90 degrees less a little). */
  nearest(p: readonly number[], reach = Infinity, facing?: readonly number[]): Near | null {
    const { boxes, children, order, positions, normals } = this;
    if (this.count === 0) return null;
    let best = reach * reach;
    let triangle = -1;
    let weights: Vec3 = [0, 0, 0];
    const outside = (node: number) => {
      const o = node * 6;
      let d = 0;
      for (let a = 0; a < 3; a++) {
        const v = p[a] < boxes[o + a] ? boxes[o + a] - p[a] : p[a] > boxes[o + 3 + a] ? p[a] - boxes[o + 3 + a] : 0;
        d += v * v;
      }
      return d;
    };
    const stack = [0];
    while (stack.length > 0) {
      const node = stack.pop()!;
      if (outside(node) > best) continue;
      const child = children[node * 3];
      if (child >= 0) {
        // The nearer half last, so that it is looked at first.
        if (outside(child) < outside(child + 1)) stack.push(child + 1, child);
        else stack.push(child, child + 1);
        continue;
      }
      for (let i = children[node * 3 + 1]; i < children[node * 3 + 2]; i++) {
        const t = order[i];
        if (facing && normals[t * 3] * facing[0] + normals[t * 3 + 1] * facing[1] + normals[t * 3 + 2] * facing[2] <= 0.1) continue;
        const w = closestWeights(positions, t * 9, p);
        const o = t * 9;
        let d = 0;
        for (let a = 0; a < 3; a++) d += (p[a] - (w[0] * positions[o + a] + w[1] * positions[o + 3 + a] + w[2] * positions[o + 6 + a])) ** 2;
        if (d < best || (d === best && triangle < 0)) {
          best = d;
          triangle = t;
          weights = w;
        }
      }
    }
    if (triangle < 0) return null;
    const o = triangle * 9;
    const point = [0, 1, 2].map((a) => weights[0] * positions[o + a] + weights[1] * positions[o + 3 + a] + weights[2] * positions[o + 6 + a]) as Vec3;
    const normal = this.featureNormal(triangle, weights);
    const distance = Math.sqrt(best);
    const side = (p[0] - point[0]) * normal[0] + (p[1] - point[1]) * normal[1] + (p[2] - point[2]) * normal[2];
    return { distance, signed: side < 0 ? -distance : distance, point, normal, triangle, weights };
  }

  /** The normal that tells the side: of the face, of the edge (mean of its faces) or of the vertex. */
  private featureNormal(t: number, w: Vec3): Vec3 {
    const zero = [0, 1, 2].filter((c) => w[c] < 1e-9);
    const at = (c: number) => this.corners[t * 3 + c];
    let n: ArrayLike<number> = this.normals.subarray(t * 3, t * 3 + 3);
    if (zero.length === 2) return this.normalAt(at([0, 1, 2].find((c) => !zero.includes(c))!));
    if (zero.length === 1) n = this.edgeNormals.get(this.edgeKey(at((zero[0] + 1) % 3), at((zero[0] + 2) % 3))) ?? n;
    const l = Math.hypot(n[0], n[1], n[2]);
    return l > 1e-9 ? [n[0] / l, n[1] / l, n[2] / l] : [this.normals[t * 3], this.normals[t * 3 + 1], this.normals[t * 3 + 2]];
  }

  /** The first triangle a ray meets, or null. */
  cast(origin: readonly number[], direction: readonly number[], from: number, to: number): { distance: number; triangle: number; facing: number } | null {
    this.rays ??= new Bvh(this.positions);
    const r = this.rays;
    if (!r.closest(origin[0], origin[1], origin[2], direction[0], direction[1], direction[2], from, to)) return null;
    const t = r.hitTriangle;
    return { distance: r.hitT, triangle: t, facing: this.normals[t * 3] * direction[0] + this.normals[t * 3 + 1] * direction[1] + this.normals[t * 3 + 2] * direction[2] };
  }

  /** How often a ray leaves the surface minus how often it enters: 1 or more = the origin is inside a closed part. */
  winding(origin: readonly number[], direction: readonly number[]): number {
    let count = 0;
    let from = 0;
    for (let k = 0; k < 1000; k++) {
      const hit = this.cast(origin, direction, from, Infinity);
      if (!hit) break;
      count += Math.sign(hit.facing);
      from = hit.distance + 1e-6;
    }
    return count;
  }
}

/** Barycentric weights of the point of a triangle nearest to `p`. */
function closestWeights(q: Float64Array, o: number, p: readonly number[]): Vec3 {
  const abx = q[o + 3] - q[o], aby = q[o + 4] - q[o + 1], abz = q[o + 5] - q[o + 2];
  const acx = q[o + 6] - q[o], acy = q[o + 7] - q[o + 1], acz = q[o + 8] - q[o + 2];
  const apx = p[0] - q[o], apy = p[1] - q[o + 1], apz = p[2] - q[o + 2];
  const d1 = abx * apx + aby * apy + abz * apz;
  const d2 = acx * apx + acy * apy + acz * apz;
  if (d1 <= 0 && d2 <= 0) return [1, 0, 0];
  const bpx = p[0] - q[o + 3], bpy = p[1] - q[o + 4], bpz = p[2] - q[o + 5];
  const d3 = abx * bpx + aby * bpy + abz * bpz;
  const d4 = acx * bpx + acy * bpy + acz * bpz;
  if (d3 >= 0 && d4 <= d3) return [0, 1, 0];
  const vc = d1 * d4 - d3 * d2;
  if (vc <= 0 && d1 >= 0 && d3 <= 0) {
    const v = d1 / (d1 - d3 || 1);
    return [1 - v, v, 0];
  }
  const cpx = p[0] - q[o + 6], cpy = p[1] - q[o + 7], cpz = p[2] - q[o + 8];
  const d5 = abx * cpx + aby * cpy + abz * cpz;
  const d6 = acx * cpx + acy * cpy + acz * cpz;
  if (d6 >= 0 && d5 <= d6) return [0, 0, 1];
  const vb = d5 * d2 - d1 * d6;
  if (vb <= 0 && d2 >= 0 && d6 <= 0) {
    const w = d2 / (d2 - d6 || 1);
    return [1 - w, 0, w];
  }
  const va = d3 * d6 - d5 * d4;
  if (va <= 0 && d4 - d3 >= 0 && d5 - d6 >= 0) {
    const w = (d4 - d3) / (d4 - d3 + (d5 - d6) || 1);
    return [0, 1 - w, w];
  }
  const sum = va + vb + vc || 1;
  return [va / sum, vb / sum, vc / sum];
}

/** Where the vertices and triangles of an object are in a surface made of several. */
export interface SurfacePart {
  id: string;
  mesh: PolyMesh;
  firstVertex: number;
  firstTriangle: number;
  triangles: number;
}

/**
 * The objects as one surface in world space. `rest` takes bound meshes in their rest shape (as they were bound), else
 * they are taken as posed. `base` takes the editable mesh without modifiers.
 */
export function surfaceOf(state: DocState, ids: readonly string[], shape: 'posed' | 'rest' | 'base' = 'posed'): { surface: Surface; parts: SurfacePart[] } {
  const parts: SurfacePart[] = [];
  let vertices = 0;
  let count = 0;
  for (const id of ids) {
    const mesh = shape === 'posed' ? posedMesh(state, id) : shape === 'rest' ? evaluateObject(state, id).mesh : state.objects[id].mesh;
    let triangles = 0;
    for (const face of mesh.faces) triangles += Math.max(0, face.length - 2);
    parts.push({ id, mesh, firstVertex: vertices, firstTriangle: count, triangles });
    vertices += mesh.positions.length / 3;
    count += triangles;
  }
  const points = new Float64Array(vertices * 3);
  const corners = new Uint32Array(count * 3);
  const faces = new Uint32Array(count);
  for (const part of parts) {
    const m = transformMatrix(state.objects[part.id].transform);
    const flipped = state.objects[part.id].transform.scale.reduce((a, s) => a * s, 1) < 0;
    const p = part.mesh.positions;
    for (let v = 0; v < p.length / 3; v++) {
      const [x, y, z] = [p[v * 3], p[v * 3 + 1], p[v * 3 + 2]];
      const at = (part.firstVertex + v) * 3;
      points[at] = m[0] * x + m[1] * y + m[2] * z + m[3];
      points[at + 1] = m[4] * x + m[5] * y + m[6] * z + m[7];
      points[at + 2] = m[8] * x + m[9] * y + m[10] * z + m[11];
    }
    let t = part.firstTriangle;
    const list: number[] = [];
    part.mesh.faces.forEach((face, f) => {
      list.length = 0;
      triangulateFaceCorners(part.mesh, face, list);
      for (let c = 0; c + 2 < list.length; c += 3) {
        const tri = [list[c], list[c + 1], list[c + 2]].map((k) => part.firstVertex + face[k]);
        corners.set(flipped ? [tri[0], tri[2], tri[1]] : tri, t * 3);
        faces[t++] = f;
      }
    });
  }
  return { surface: new Surface(points, corners, faces), parts };
}

/** The part a triangle belongs to. */
export const partOf = (parts: readonly SurfacePart[], triangle: number): SurfacePart => parts.find((p) => triangle >= p.firstTriangle && triangle < p.firstTriangle + p.triangles)!;

/** Objects whose own shape can be measured: with faces, no armature, empty or instance set. */
export function requireMeshes(state: DocState, ids: readonly string[], what: string): string[] {
  for (const id of ids) {
    const obj = state.objects[id];
    if (obj.armature || obj.empty || obj.instances || obj.mesh.faces.length === 0) throw new Error(`"${obj.name}" has no faces of its own, so it cannot be ${what}`);
  }
  if (ids.length === 0) throw new Error(`No objects given to be ${what}`);
  return [...ids];
}
