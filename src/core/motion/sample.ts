// The movement of a skeleton through a clip as points in the world, and cameras that show all of it. DOM-free.
import { animatedState } from '../animation';
import type { Bounds } from '../bounds';
import { transformMatrix } from '../modifiers/boolean';
import { boneEnds, MAT, poseMatrices, transformPoint } from '../rig/pose';
import { add, cross, dot, madd, mulS, sub, unit } from '../rig/rotation';
import type { Armature, DocState, ScreenshotCamera, Vec3 } from '../types';

/** The ends of bones in the world. */
export interface BoneEnds {
  head: Vec3;
  tail: Vec3;
}

/** Head and tail of every bone (by id) of an armature object as it stands in `state`. */
export function worldBones(state: DocState, armatureId: string): Map<string, BoneEnds> {
  const obj = state.objects[armatureId];
  const armature = obj.armature as Armature;
  const world = transformMatrix(obj.transform);
  const matrices = poseMatrices(armature);
  return new Map(
    armature.bones.map((bone, i) => {
      const ends = boneEnds(matrices.subarray(i * MAT, i * MAT + MAT), bone);
      return [bone.id, { head: transformPoint(world, ends.head), tail: transformPoint(world, ends.tail) }];
    }),
  );
}

/** Per frame of `frames` the ends of all bones; `state` shows the clip. */
export const sampleBones = (state: DocState, armatureId: string, frames: readonly number[]): Map<string, BoneEnds>[] => frames.map((f) => worldBones(animatedState(state, f), armatureId));

export function boundsOfPoints(points: Iterable<readonly number[]>): Bounds | null {
  const min: Vec3 = [Infinity, Infinity, Infinity];
  const max: Vec3 = [-Infinity, -Infinity, -Infinity];
  for (const p of points) for (let a = 0; a < 3; a++) {
    min[a] = Math.min(min[a], p[a]);
    max[a] = Math.max(max[a], p[a]);
  }
  return min[0] <= max[0] ? { min, max } : null;
}

/** A camera looking against `direction` (from the figure to the camera) in which the box just fits, with a small margin. */
export function cameraAround(b: Bounds, direction: Vec3, aspect: number, fov = 30): Required<ScreenshotCamera> {
  const center = mulS(add(b.min, b.max), 0.5);
  const back = unit(direction);
  const right = unit(cross([0, 1, 0], back), [1, 0, 0]);
  const up = cross(back, right);
  const v = Math.tan((fov * Math.PI) / 360) * 0.92;
  let distance = 0.01;
  for (let k = 0; k < 8; k++) {
    const p = sub([k & 1 ? b.max[0] : b.min[0], k & 2 ? b.max[1] : b.min[1], k & 4 ? b.max[2] : b.min[2]], center);
    distance = Math.max(distance, dot(p, back) + Math.max(Math.abs(dot(p, right)) / (v * aspect), Math.abs(dot(p, up)) / v));
  }
  return { position: madd(center, back, distance), target: center, fov };
}
