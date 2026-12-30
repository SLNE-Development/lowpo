// Between simulated points and bones: evenly spaced paths, a hanging start shape, and the poses that make a chain of bones
// run through points. DOM-free.
import { invert, MAT, mul, restMatrices, transformPoint } from '../rig/pose';
import { poseBetween } from '../rig/poseEdit';
import { distance, fromTo, mix, mul3, sub, unit } from '../rig/rotation';
import type { Armature, BonePose, Vec3 } from '../types';

export const pathLength = (points: readonly Vec3[]): number => points.slice(1).reduce((sum, p, i) => sum + distance(points[i], p), 0);

/** `count` + 1 points at even distances along a polyline. */
export function resample(points: readonly Vec3[], count: number): Vec3[] {
  const total = pathLength(points);
  const out: Vec3[] = [points[0]];
  let piece = 0;
  let done = 0;
  for (let k = 1; k < count; k++) {
    const at = (total * k) / count;
    while (piece < points.length - 2 && done + distance(points[piece], points[piece + 1]) < at) {
      done += distance(points[piece], points[piece + 1]);
      piece++;
    }
    const l = distance(points[piece], points[piece + 1]);
    out.push(mix(points[piece], points[piece + 1], l > 0 ? Math.min(1, (at - done) / l) : 0));
  }
  out.push(points[points.length - 1]);
  return out;
}

/** A line of the given length that hangs down between two points (a parabola, close to the shape a rope comes to rest in). */
export function sagging(a: Vec3, b: Vec3, length: number): Vec3[] {
  const shape = (depth: number) => Array.from({ length: 65 }, (_, i): Vec3 => {
    const t = i / 64;
    const p = mix(a, b, t);
    return [p[0], p[1] - 4 * depth * t * (1 - t), p[2]];
  });
  let [low, high] = [0, length];
  for (let k = 0; k < 60; k++) {
    const middle = (low + high) / 2;
    if (pathLength(shape(middle)) < length) low = middle;
    else high = middle;
  }
  return shape(high);
}

/**
 * Poses for the bones `chain` (indices, each the child of the one before) with which their joints run through `points`
 * (armature space, one more than bones). Lengths stay, so every bone is aimed at the next point from where it really
 * starts. `matrices` are those of the pose the armature has now; its twist is kept. `moveFirst` also puts the first
 * head onto the first point.
 */
export function aimChain(armature: Armature, matrices: Float64Array, chain: readonly number[], points: readonly Vec3[], moveFirst: boolean): Map<number, Required<BonePose>> {
  const rest = restMatrices(armature);
  const of = (all: Float64Array, i: number) => all.subarray(i * MAT, i * MAT + MAT);
  const out = new Map<number, Required<BonePose>>();
  const parentId = armature.bones[chain[0]].parentId;
  let parentIndex = parentId === null ? -1 : armature.bones.findIndex((b) => b.id === parentId);
  let parent: ArrayLike<number> | null = parentIndex < 0 ? null : of(matrices, parentIndex);
  chain.forEach((index, k) => {
    const before = parentIndex < 0 ? null : invert(of(matrices, parentIndex));
    const now = Array.from(parent && before ? mul(parent, mul(before, of(matrices, index))) : of(matrices, index));
    if (k === 0 && moveFirst) [now[3], now[7], now[11]] = points[0];
    const head: Vec3 = [now[3], now[7], now[11]];
    // Where the next joint is, seen from this bone.
    const next = chain[k + 1];
    const own = invert(of(matrices, index));
    const offset: Vec3 = next === undefined || !own ? [0, armature.bones[index].length, 0] : transformPoint(own, [matrices[next * MAT + 3], matrices[next * MAT + 7], matrices[next * MAT + 11]]);
    const [a, b] = [sub(transformPoint(now, offset), head), sub(points[k + 1], head)];
    if (Math.hypot(...a) > 1e-9 && Math.hypot(...b) > 1e-9) {
      const m = mul3(fromTo(unit(a), unit(b)), [now[0], now[1], now[2], now[4], now[5], now[6], now[8], now[9], now[10]]);
      for (let r = 0; r < 3; r++) for (let c = 0; c < 3; c++) now[r * 4 + c] = m[r * 3 + c];
    }
    const restParent = parentIndex < 0 ? null : invert(of(rest, parentIndex));
    const base = parent && restParent ? mul(parent, mul(restParent, of(rest, index))) : of(rest, index);
    const pose = poseBetween(base, now);
    const tidy = (v: Vec3): Vec3 => v.map((x) => Math.round(x * 1e6) / 1e6 + 0) as Vec3;
    out.set(index, { position: tidy(pose.position), rotation: tidy(pose.rotation), scale: tidy(pose.scale) });
    parentIndex = index;
    parent = now;
  });
  return out;
}
