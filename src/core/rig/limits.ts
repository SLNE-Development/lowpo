// Joint limits: how far a bone may turn away from its rest pose (`Bone.limits`). Measured as swing and twist
// (rotation.ts), so a hinge is a range about one axis with the other two at 0. DOM-free.
import type { Armature, Bone, BoneLimits, BonePose, Vec3 } from '../types';
import { eulerMatrix, eulerOf, fromSwingTwist, swingTwist } from './rotation';
import type { Mat3 } from '../transformMath';

export const limitAxes = ['x', 'y', 'z'] as const;
export type LimitAxis = (typeof limitAxes)[number];

/** Degrees that rounding may put a pose beyond its limit. */
export const LIMIT_TOLERANCE = 0.01;

const isRange = (v: unknown): v is readonly [number, number] => Array.isArray(v) && v.length === 2 && v.every((n) => typeof n === 'number' && Number.isFinite(n)) && v[0] <= v[1];

/** The limits in untrusted data; undefined when there are none that make sense. */
export function readLimits(raw: unknown): BoneLimits | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined;
  const out: { x?: readonly [number, number]; y?: readonly [number, number]; z?: readonly [number, number] } = {};
  for (const axis of limitAxes) {
    const range = (raw as Record<string, unknown>)[axis];
    if (isRange(range)) out[axis] = [Math.max(-180, range[0]), Math.min(180, range[1])];
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/** The nearest rotation inside the limits; `clamped` tells whether it had to change. */
export function clampRotation(m: Mat3, limits: BoneLimits | undefined): { matrix: Mat3; clamped: boolean } {
  if (!limits) return { matrix: m, clamped: false };
  const angles = swingTwist(m);
  let clamped = false;
  limitAxes.forEach((axis, i) => {
    const range = limits[axis];
    if (!range) return;
    const value = Math.max(range[0], Math.min(range[1], angles[i]));
    if (Math.abs(value - angles[i]) > 1e-9) {
      angles[i] = value;
      clamped = true;
    }
  });
  return clamped ? { matrix: fromSwingTwist(angles), clamped } : { matrix: m, clamped };
}

export interface LimitViolation {
  bone: string;
  axis: LimitAxis;
  /** Degrees. */
  angle: number;
  limit: number;
  over: number;
}

/** The axes on which a pose goes beyond the limits of its bone. */
export function limitViolations(bone: Bone, pose: BonePose | undefined, tolerance = LIMIT_TOLERANCE): LimitViolation[] {
  if (!bone.limits) return [];
  const angles = swingTwist(eulerMatrix(pose?.rotation ?? [0, 0, 0]));
  const out: LimitViolation[] = [];
  limitAxes.forEach((axis, i) => {
    const range = bone.limits![axis];
    if (!range) return;
    const limit = angles[i] < range[0] ? range[0] : range[1];
    const over = angles[i] < range[0] ? range[0] - angles[i] : angles[i] - range[1];
    if (over > tolerance) out.push({ bone: bone.name, axis, angle: angles[i], limit, over });
  });
  return out;
}

/** A rotation (Euler degrees) taken inside the limits of the bone; the same array when it is inside. */
export function clampEuler(bone: Bone, rotation: Vec3): Vec3 {
  if (limitViolations(bone, { rotation }).length === 0) return rotation;
  return eulerOf(clampRotation(eulerMatrix(rotation), bone.limits).matrix);
}

/**
 * The hinge axis of a bone in its own frame: the one swing axis that may turn when the other is held at (nearly) 0.
 * The sign is that of the wider side: a knee that bends 0..140 about X gives +X. Null for a joint that swings freely.
 */
export function hingeAxis(bone: Bone): Vec3 | null {
  const { x, z } = bone.limits ?? {};
  const width = (r: readonly [number, number] | undefined) => (r ? r[1] - r[0] : 360);
  const sign = (r: readonly [number, number] | undefined) => (r && Math.abs(r[0]) > Math.abs(r[1]) ? -1 : 1);
  if (width(z) <= 20 && width(x) > 30) return [sign(x), 0, 0];
  if (width(x) <= 20 && width(z) > 30) return [0, 0, sign(z)];
  return null;
}

/** `armature` with the limits of bones (by id) replaced; null removes them. */
export function withLimits(armature: Armature, changes: ReadonlyMap<string, BoneLimits | null>): Armature {
  return {
    ...armature,
    bones: armature.bones.map((bone) => {
      const next = changes.get(bone.id);
      if (next === undefined) return bone;
      const { limits: _old, ...rest } = bone;
      return next === null ? rest : { ...rest, limits: next };
    }),
  };
}
