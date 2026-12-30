// The surface of objects as world-space triangles (after modifiers and pose, every visible instance), wound so that the
// normal points out. What measuring and placing work on. DOM-free.
import { instanceWorldTransform } from '../instances/model';
import { triangulateFaceCorners } from '../mesh/polymesh';
import { transformMatrix } from '../modifiers/boolean';
import { posedMesh } from '../rig/skinning';
import { applyMat, determinant } from '../transformMath';
import type { DocState, Vec3 } from '../types';

export interface Soup {
  /** 9 numbers per triangle. */
  positions: Float64Array;
  /** Per triangle: index into `ids`. */
  owner: Uint32Array;
  /** Per triangle: the face of the evaluated mesh. */
  face: Uint32Array;
  ids: readonly string[];
}

export const triangleCount = (soup: Soup): number => soup.owner.length;

/** `faces` limits an object to some faces of its evaluated mesh. */
export function worldSoup(state: DocState, ids: readonly string[], faces?: ReadonlyMap<string, ReadonlySet<number>>): Soup {
  const positions: number[] = [];
  const owner: number[] = [];
  const face: number[] = [];
  const corners: number[] = [];
  ids.forEach((id, n) => {
    const obj = state.objects[id];
    const mesh = posedMesh(state, id);
    if (mesh.faces.length === 0) return;
    const only = faces?.get(id);
    const places = obj.instances ? obj.instances.items.filter((item) => item.visible !== false).map((item) => instanceWorldTransform(obj, item)) : [obj.transform];
    for (const place of places) {
      const m = transformMatrix(place);
      const order = determinant(m) < 0 ? [0, 2, 1] : [0, 1, 2];
      const p = mesh.positions;
      mesh.faces.forEach((loop, f) => {
        if (only && !only.has(f)) return;
        corners.length = 0;
        triangulateFaceCorners(mesh, loop, corners);
        for (let c = 0; c < corners.length; c += 3) {
          for (const k of order) {
            const v = loop[corners[c + k]] * 3;
            positions.push(...applyMat(m, p[v], p[v + 1], p[v + 2]));
          }
          owner.push(n);
          face.push(f);
        }
      });
    }
  });
  return { positions: Float64Array.from(positions), owner: Uint32Array.from(owner), face: Uint32Array.from(face), ids };
}

/** A single point as a soup of one triangle without extent. */
export const pointSoup = (point: Vec3, id = ''): Soup => ({
  positions: Float64Array.from([...point, ...point, ...point]),
  owner: Uint32Array.of(0),
  face: Uint32Array.of(0),
  ids: [id],
});

/** Twice the area-weighted normal of triangle `t`. */
export function areaNormal(positions: ArrayLike<number>, t: number): Vec3 {
  const o = t * 9;
  const ux = positions[o + 3] - positions[o];
  const uy = positions[o + 4] - positions[o + 1];
  const uz = positions[o + 5] - positions[o + 2];
  const vx = positions[o + 6] - positions[o];
  const vy = positions[o + 7] - positions[o + 1];
  const vz = positions[o + 8] - positions[o + 2];
  return [uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx];
}

export const dot = (a: readonly number[], b: readonly number[]): number => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
export const cross = (a: readonly number[], b: readonly number[]): Vec3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
export const sub = (a: readonly number[], b: readonly number[]): Vec3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
export const addScaled = (a: readonly number[], b: readonly number[], s: number): Vec3 => [a[0] + b[0] * s, a[1] + b[1] * s, a[2] + b[2] * s];

export function unit(v: readonly number[], what = 'direction'): Vec3 {
  const length = Math.hypot(v[0], v[1], v[2]);
  if (!(length > 0)) throw new Error(`The ${what} must not be [0, 0, 0]`);
  return [v[0] / length, v[1] / length, v[2] / length];
}

/** Smallest and largest value of the triangles' corners along `axis`. */
export function extentAlong(positions: ArrayLike<number>, axis: readonly number[]): [number, number] {
  let min = Infinity;
  let max = -Infinity;
  for (let i = 0; i < positions.length; i += 3) {
    const v = positions[i] * axis[0] + positions[i + 1] * axis[1] + positions[i + 2] * axis[2];
    if (v < min) min = v;
    if (v > max) max = v;
  }
  return [min, max];
}
