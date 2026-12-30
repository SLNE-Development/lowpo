// Carrying a pose from one skeleton to another one with other proportions, bone axes and rest pose. What is copied is how
// far each bone turned away from rest in the space of the armature, so the axes of the bones do not matter; the hips
// also carry their movement, scaled by the size of the legs. DOM-free.
import type { Mat3 } from '../transformMath';
import type { Armature, Bone, BonePose, Vec3 } from '../types';
import { centreBones, humanoidMap } from './boneNames';
import { solveIk } from './ik';
import { clampRotation } from './limits';
import { boneEnds, IDENTITY, invert, isRestPose, MAT, mul, poseMatrices, poseMatrix, restMatrices, restMatrix, transformPoint } from './pose';
import { cross, distance, eulerOf, fromColumns, fromTo, IDENTITY3, length, mul3, mulS, reject, rotationOf, sub, transpose3, turn, unit } from './rotation';

/** Source bone id -> target bone id. */
export type BoneMap = ReadonlyMap<string, string>;

/**
 * Which bone of `target` does what a bone of `source` does: the same name, else the same humanoid bone. `overrides`
 * (source bone -> target bone or null for none, as ids) go first.
 */
export function mapBones(source: Armature, target: Armature, overrides: ReadonlyMap<string, string | null> = new Map()): Map<string, string> {
  const out = new Map<string, string>();
  const taken = new Set<string>();
  const put = (from: string, to: string | undefined) => {
    if (to === undefined || out.has(from) || overrides.has(from) || taken.has(to)) return;
    out.set(from, to);
    taken.add(to);
  };
  for (const [from, to] of overrides) if (to !== null) taken.add(to);
  const byName = new Map(target.bones.map((b) => [b.name.toLowerCase(), b.id]));
  for (const bone of source.bones) put(bone.id, byName.get(bone.name.toLowerCase()));
  const theirs = humanoidMap(target);
  for (const [name, bone] of humanoidMap(source)) put(bone.id, theirs.get(name)?.id);
  for (const [from, to] of overrides) if (to !== null) out.set(from, to);
  // In the order of the source, which is parents first.
  return new Map(source.bones.flatMap((b) => (out.has(b.id) ? [[b.id, out.get(b.id)!] as const] : [])));
}

const headOf = (rest: Float64Array, i: number): Vec3 => [rest[i * MAT + 3], rest[i * MAT + 7], rest[i * MAT + 11]];

/** The nearest direction along a coordinate axis when `v` is within 25 degrees of one, else `v`. */
function snapped(v: Vec3): Vec3 {
  const i = [0, 1, 2].reduce((best, k) => (Math.abs(v[k]) > Math.abs(v[best]) ? k : best), 0);
  if (Math.abs(v[i]) < 0.906) return v;
  const out: Vec3 = [0, 0, 0];
  out[i] = Math.sign(v[i]);
  return out;
}

/** The way a figure stands in its armature: columns left, up, forward; null when hips, head and sides are not known. */
export function facing(armature: Armature): Mat3 | null {
  const map = humanoidMap(armature);
  const rest = restMatrices(armature);
  const at = (name: string): Vec3 | null => {
    const bone = map.get(name);
    return bone ? headOf(rest, armature.bones.indexOf(bone)) : null;
  };
  for (const pair of ['UpperLeg', 'UpperArm', 'Shoulder', 'LowerLeg']) {
    const [l, r] = [at(`Left${pair}`), at(`Right${pair}`)];
    if (!l || !r) continue;
    const left = snapped(unit(sub(l, r)));
    // Up from the feet to the thighs: also true for animals, whose spine lies flat.
    const [hip, low] = [at('LeftUpperLeg') ?? l, at('LeftFoot') ?? at('LeftLowerLeg')];
    const top = low ? sub(hip, low) : sub(at('Head') ?? at('Neck') ?? [0, 1, 0], at('Hips') ?? [0, 0, 0]);
    const up = snapped(unit(reject(unit(top), left)));
    const x = unit(reject(left, up));
    return fromColumns(x, up, cross(x, up));
  }
  return null;
}

/** Length of the leg (thigh and shin), else the height of the hips, else the size of the skeleton: what movements scale with. */
export function stature(armature: Armature): number {
  const map = humanoidMap(armature);
  const rest = restMatrices(armature);
  const at = (name: string) => {
    const bone = map.get(name);
    return bone && headOf(rest, armature.bones.indexOf(bone));
  };
  for (const side of ['Left', 'Right']) {
    const [hip, knee, foot] = [at(`${side}UpperLeg`), at(`${side}LowerLeg`), at(`${side}Foot`)];
    if (hip && knee && foot) return distance(hip, knee) + distance(knee, foot);
  }
  const min = [Infinity, Infinity, Infinity];
  const max = [-Infinity, -Infinity, -Infinity];
  armature.bones.forEach((bone, i) => {
    const ends = boneEnds(rest.subarray(i * MAT, i * MAT + MAT), bone);
    for (const p of [ends.head, ends.tail]) p.forEach((v, c) => {
      min[c] = Math.min(min[c], v);
      max[c] = Math.max(max[c], v);
    });
  });
  return Math.hypot(max[0] - min[0], max[1] - min[1], max[2] - min[2]);
}

export interface RetargetOptions {
  /** Make up for different rest poses (T-pose and A-pose): limbs point where those of the source point. */
  matchRest: boolean;
  /** Carry the movement of the hips (or of root bones), scaled. */
  rootMotion: boolean;
  /** Factor for movements; default: the ratio of the leg lengths. */
  scale?: number;
  /** Put hands or feet where the source has them (scaled) with inverse kinematics. */
  plantFeet: boolean;
  /** Keep the joint limits of the target. */
  limits: boolean;
}

/** Everything about a pair of skeletons that does not change from pose to pose. */
export interface Retargeter {
  readonly map: BoneMap;
  readonly scale: number;
  /** The pose of the target for a pose of the source (by bone id). */
  pose(sourcePose: Readonly<Record<string, BonePose>> | undefined): Record<string, BonePose>;
}

export function createRetargeter(source: Armature, target: Armature, map: BoneMap, options: RetargetOptions): Retargeter {
  const [restS, restT] = [restMatrices(source), restMatrices(target)];
  const indexS = new Map(source.bones.map((b, i) => [b.id, i]));
  const indexT = new Map(target.bones.map((b, i) => [b.id, i]));
  const [frameS, frameT] = [facing(source), facing(target)];
  // Takes directions in the source's armature space to the target's.
  const align: Mat3 = frameS && frameT ? mul3(frameT, transpose3(frameS)) : IDENTITY3;
  const scale = options.scale ?? stature(target) / stature(source);
  const from = new Map([...map].map(([s, t]) => [t, s]));
  const human = humanoidMap(source);
  // Trunk, head and feet stand the same way in every rest pose (upright, flat on the ground), however their bones point.
  const centre = new Set([...human].filter(([name]) => (centreBones as readonly string[]).includes(name) || /Foot|Toes/.test(name)).map(([, bone]) => bone.id));

  /** Direction of a mapped bone at rest: to the next mapped bone below it (the same one in both skeletons), else along itself. */
  const direction = (s: number, t: number): [Vec3, Vec3] | null => {
    const bone = source.bones[s];
    const below = source.bones.filter((b) => map.has(b.id) && nearestMapped(source, b, map) === bone.id);
    if (below.length === 1) {
      const next = indexT.get(map.get(below[0].id)!)!;
      const [a, b] = [sub(headOf(restS, indexS.get(below[0].id)!), headOf(restS, s)), sub(headOf(restT, next), headOf(restT, t))];
      if (length(a) > 1e-6 && length(b) > 1e-6) return [unit(a), unit(b)];
    }
    return null;
  };
  // Per target bone: the turn at rest that makes it look like the source's rest pose.
  const correction = new Map<number, Mat3>();
  target.bones.forEach((bone, t) => {
    const sid = from.get(bone.id);
    const parent = bone.parentId === null ? undefined : correction.get(indexT.get(bone.parentId)!);
    let c = parent ?? IDENTITY3;
    if (sid !== undefined && options.matchRest) {
      const pair = centre.has(sid) ? null : direction(indexS.get(sid)!, t);
      if (centre.has(sid)) c = IDENTITY3;
      else if (pair) c = fromTo(pair[1], turn(align, pair[0]));
    } else if (!options.matchRest) c = IDENTITY3;
    correction.set(t, c);
  });
  const roots = new Set([...map].filter(([s]) => nearestMapped(source, source.bones[indexS.get(s)!], map) === null).map(([, t]) => t));
  const turnsS = source.bones.map((_, i) => rotationOf(restS.subarray(i * MAT, i * MAT + MAT)));
  const turnsT = target.bones.map((_, i) => rotationOf(restT.subarray(i * MAT, i * MAT + MAT)));
  const feet = options.plantFeet ? (['LeftFoot', 'RightFoot'] as const).flatMap((name) => (human.has(name) && map.has(human.get(name)!.id) ? [{ s: indexS.get(human.get(name)!.id)!, t: map.get(human.get(name)!.id)! }] : [])) : [];

  return {
    map,
    scale,
    pose(sourcePose) {
      const posed = poseMatrices(source, sourcePose ?? {});
      const out: Record<string, BonePose> = {};
      const matrices: ArrayLike<number>[] = [];
      target.bones.forEach((bone, t) => {
        const p = bone.parentId === null ? undefined : indexT.get(bone.parentId);
        const rest = restMatrix(bone);
        const base = p === undefined ? rest : mul(matrices[p], mul(invert(restMatrix(target.bones[p])) ?? IDENTITY, rest));
        const sid = from.get(bone.id);
        let pose: BonePose | undefined;
        if (sid !== undefined) {
          const s = indexS.get(sid)!;
          const at = posed.subarray(s * MAT, s * MAT + MAT);
          const turned = mul3(rotationOf(at), transpose3(turnsS[s]));
          const delta = mul3(mul3(align, turned), transpose3(align));
          const wanted = mul3(mul3(delta, correction.get(t)!), turnsT[t]);
          let local = mul3(transpose3(rotationOf(base)), wanted);
          if (options.limits) local = clampRotation(local, bone.limits).matrix;
          const rotation = eulerOf(local);
          let position: Vec3 | undefined;
          if (options.rootMotion && roots.has(bone.id)) {
            const moved = mulS(turn(align, sub([at[3], at[7], at[11]], headOf(restS, s))), scale);
            const goal: Vec3 = [restT[t * MAT + 3] + moved[0], restT[t * MAT + 7] + moved[1], restT[t * MAT + 11] + moved[2]];
            const offset = transformPoint(invert(base) ?? IDENTITY, goal);
            if (length(offset) > 1e-7) position = offset.map((v) => Math.round(v * 1e6) / 1e6 + 0) as Vec3;
          }
          pose = { ...(position ? { position } : {}), ...(rotation.some((v) => v !== 0) ? { rotation } : {}) };
          if (!isRestPose(pose)) out[bone.id] = pose;
        }
        matrices[t] = mul(base, poseMatrix(pose));
      });
      for (const { s, t } of feet) {
        // Where the source's ankle stands, measured from the rest place of the target's hips.
        const ankle: Vec3 = [posed[s * MAT + 3], posed[s * MAT + 7], posed[s * MAT + 11]];
        const i = indexT.get(t)!;
        const moved = mulS(turn(align, sub(ankle, headOf(restS, s))), scale);
        const goal: Vec3 = [restT[i * MAT + 3] + moved[0], restT[i * MAT + 7] + moved[1], restT[i * MAT + 11] + moved[2]];
        const result = solveIk({ armature: { ...target, pose: out }, bone: t, end: 'head', chain: 2, target: goal, limits: options.limits, endRotation: 'keep' });
        Object.assign(out, result.pose);
      }
      return out;
    },
  };
}

/** The nearest bone above that is mapped, or null. */
function nearestMapped(armature: Armature, bone: Bone, map: BoneMap): string | null {
  const byId = new Map(armature.bones.map((b) => [b.id, b]));
  for (let at = bone.parentId; at !== null; at = byId.get(at)?.parentId ?? null) if (map.has(at)) return at;
  return null;
}
