// Poses to be used again: saved in the document (`Armature.poses`), in a file (.json, with the skeleton they were made
// for, so that they fit other skeletons too), and a few ready-made ones for humans. DOM-free.
import { z } from 'zod';
import type { Armature, Bone, BonePose, SavedPose, Vec3 } from '../types';
import { createRetargeter, mapBones, stature } from './retarget';
import { addBones, spaceOf } from './edit';
import { mirrorPose } from './mirrorPose';
import { parentsFirst } from './model';
import { eulerMatrix, eulerOf, mixRotation } from './rotation';
import { humanBonesFrom, humanJoints, specOf } from './skeletons';

const REST: Vec3 = [0, 0, 0];
const ONE: Vec3 = [1, 1, 1];

/** Part `t` of the way from pose `a` to pose `b` of one bone. */
export function mixPose(a: BonePose | undefined, b: BonePose | undefined, t: number): BonePose | undefined {
  if (t <= 0) return a;
  if (t >= 1) return b;
  const mix = (p: Vec3, q: Vec3) => p.map((v, i) => Math.round((v + (q[i] - v) * t) * 1e6) / 1e6 + 0) as Vec3;
  const position = mix(a?.position ?? REST, b?.position ?? REST);
  const rotation = eulerOf(mixRotation(eulerMatrix(a?.rotation ?? REST), eulerMatrix(b?.rotation ?? REST), t));
  const scale = mix(a?.scale ?? ONE, b?.scale ?? ONE);
  return {
    ...(position.some((v) => v !== 0) ? { position } : {}),
    ...(rotation.some((v) => v !== 0) ? { rotation } : {}),
    ...(scale.some((v) => v !== 1) ? { scale } : {}),
  };
}

/** `poses` with one put in, replacing the one of that name. */
export const withSavedPose = (armature: Armature, pose: SavedPose): Armature => {
  const list = armature.poses ?? [];
  const at = list.findIndex((p) => p.name === pose.name);
  return { ...armature, poses: at < 0 ? [...list, pose] : list.map((p, i) => (i === at ? pose : p)) };
};

/** `armature` without the saved poses of these names. */
export function withoutSavedPoses(armature: Armature, names: ReadonlySet<string>): Armature {
  const { poses, ...rest } = armature;
  const kept = (poses ?? []).filter((p) => !names.has(p.name));
  return kept.length > 0 ? { ...rest, poses: kept } : rest;
}

// ---------------------------------------------------------------------------------------------------------
// Other skeletons

/** Whether the bones a pose is about are there under the same names, below the same bones and turned the same way. */
function sameRig(source: Armature, target: Armature, ids: Iterable<string>): Map<string, string> | null {
  const out = new Map<string, string>();
  const parentName = (a: Armature, b: Bone) => a.bones.find((p) => p.id === b.parentId)?.name ?? null;
  for (const id of ids) {
    const bone = source.bones.find((b) => b.id === id);
    const twin = bone && target.bones.find((b) => b.name === bone.name);
    if (!bone || !twin || parentName(source, bone) !== parentName(target, twin)) return null;
    if (bone.rotation.some((v, i) => Math.abs(v - twin.rotation[i]) > 0.01)) return null;
    out.set(id, twin.id);
  }
  return out;
}

/** A saved pose of `source` for `target`: taken over as it is when the bones are the same, else carried over (retarget.ts). */
export function fitPose(source: Armature, bones: Readonly<Record<string, BonePose>>, target: Armature, limits = false): { bones: Record<string, BonePose>; unmapped: string[] } {
  const same = sameRig(source, target, Object.keys(bones));
  if (same) {
    // Movements go with the size of the figure.
    const ratio = Object.values(bones).some((p) => p.position) ? stature(target) / stature(source) : 1;
    const f = Math.abs(ratio - 1) < 1e-4 ? 1 : ratio;
    const scaled = (p: BonePose): BonePose => (p.position && f !== 1 ? { ...p, position: p.position.map((v) => Math.round(v * f * 1e6) / 1e6 + 0) as Vec3 } : p);
    return { bones: Object.fromEntries(Object.entries(bones).map(([id, p]) => [same.get(id)!, scaled(p)])), unmapped: [] };
  }
  const map = mapBones(source, target);
  if (map.size === 0) throw new Error('None of the bones of this pose has a counterpart in the armature (bones are matched by name)');
  const fitted = createRetargeter(source, target, map, { matchRest: true, rootMotion: true, plantFeet: false, limits }).pose(bones);
  const out: Record<string, BonePose> = {};
  const unmapped: string[] = [];
  for (const id of Object.keys(bones)) {
    const to = map.get(id);
    if (to === undefined) unmapped.push(source.bones.find((b) => b.id === id)?.name ?? id);
    else out[to] = fitted[to] ?? {};
  }
  return { bones: out, unmapped };
}

// ---------------------------------------------------------------------------------------------------------
// Files

const vec3 = z.tuple([z.number().finite(), z.number().finite(), z.number().finite()]);
const poseFile = z.object({
  format: z.literal('lowpo-poses'),
  version: z.number(),
  skeleton: z.array(z.object({ name: z.string().min(1), parent: z.string().nullable(), position: vec3, rotation: vec3, length: z.number().positive() })).min(1).max(10_000),
  poses: z.array(z.object({ name: z.string().min(1), tags: z.array(z.string()).optional(), bones: z.record(z.string(), z.object({ position: vec3.optional(), rotation: vec3.optional(), scale: vec3.optional() })) })).max(1000),
});

/** The poses with their skeleton as a file. */
export function writePoseFile(armature: Armature, poses: readonly SavedPose[]): string {
  const name = new Map(armature.bones.map((b) => [b.id, b.name]));
  return `${JSON.stringify(
    {
      format: 'lowpo-poses',
      version: 1,
      skeleton: armature.bones.map((b) => ({ name: b.name, parent: b.parentId === null ? null : (name.get(b.parentId) ?? null), position: b.position, rotation: b.rotation, length: b.length })),
      poses: poses.map((p) => ({ name: p.name, ...(p.tags ? { tags: p.tags } : {}), bones: Object.fromEntries(Object.entries(p.bones).flatMap(([id, v]) => (name.has(id) ? [[name.get(id)!, v]] : []))) })),
    },
    null,
    1,
  )}\n`;
}

/** What a pose file holds; bone ids are the names. Throws a clear message for another file. */
export function readPoseFile(text: string): { armature: Armature; poses: SavedPose[] } {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new Error('The file is not a pose library: it is not valid JSON');
  }
  const parsed = poseFile.safeParse(raw);
  if (!parsed.success) throw new Error(`The file is not a pose library (${parsed.error.issues[0]?.path.join('.') || 'format'}: ${parsed.error.issues[0]?.message ?? 'unknown content'})`);
  if (parsed.data.version > 1) throw new Error('The pose library was written by a newer version of Lowpo');
  const names = new Set<string>();
  for (const b of parsed.data.skeleton) {
    if (names.has(b.name)) throw new Error(`The pose library names the bone "${b.name}" twice`);
    names.add(b.name);
  }
  const bones = parentsFirst(parsed.data.skeleton.map((b): Bone => ({ id: b.name, name: b.name, parentId: b.parent !== null && names.has(b.parent) ? b.parent : null, position: b.position, rotation: b.rotation, length: b.length })));
  return { armature: { bones }, poses: parsed.data.poses.map((p) => ({ ...p, bones: Object.fromEntries(Object.entries(p.bones).filter(([n]) => names.has(n))) })) };
}

// ---------------------------------------------------------------------------------------------------------
// Ready-made poses

type Named = Readonly<Record<string, BonePose>>;
const turns = (list: Readonly<Record<string, Vec3>>): Named => Object.fromEntries(Object.entries(list).map(([name, rotation]) => [name, { rotation }]));
const TRUNK = ['Spine', 'Chest', 'UpperChest'];
const trunk = (rotation: Vec3): Record<string, Vec3> => Object.fromEntries(TRUNK.map((n) => [n, rotation]));
const LEGS: Record<string, Vec3> = Object.fromEntries(['Left', 'Right'].flatMap((s) => ['UpperLeg', 'LowerLeg', 'Foot'].map((b) => [`${s}${b}`, REST])));
const ARMS: Record<string, Vec3> = Object.fromEntries(['Left', 'Right'].flatMap((s) => ['Shoulder', 'UpperArm', 'LowerArm', 'Hand'].map((b) => [`${s}${b}`, REST])));
/** Arms hanging: `angle` below the horizontal, swung to the front (+) or back (-) by `left` and `right`, elbows bent. */
const hanging = (angle: number, left = 0, right = 0, elbow = 8): Record<string, Vec3> => ({
  ...ARMS,
  LeftUpperArm: [0, -left, -angle],
  RightUpperArm: [0, right, angle],
  LeftLowerArm: [elbow, 0, 0],
  RightLowerArm: [elbow, 0, 0],
});
const BODY: Record<string, Vec3> = { Hips: REST, ...trunk(REST), Neck: REST, Head: REST, ...LEGS };

const WALK = turns({ ...BODY, ...hanging(76, -28, 28, 18), LeftUpperLeg: [-30, 0, 0], LeftLowerLeg: [6, 0, 0], RightUpperLeg: [22, 0, 0], RightLowerLeg: [18, 0, 0], RightFoot: [10, 0, 0] });

/** Rotations for the standard human of skeletons.ts, by humanoid bone name. */
const HUMAN_POSES: Readonly<Record<string, Named>> = {
  t_pose: turns({ ...BODY, ...ARMS }),
  a_pose: turns({ ...BODY, ...hanging(45, 0, 0, 0) }),
  arms_down: turns({ ...BODY, ...hanging(78) }),
  arms_up: turns({ ...BODY, ...ARMS, LeftShoulder: [0, 0, 25], RightShoulder: [0, 0, -25], LeftUpperArm: [0, 0, 55], RightUpperArm: [0, 0, -55] }),
  arms_forward: turns({ ...BODY, ...ARMS, LeftUpperArm: [85, 0, 0], RightUpperArm: [85, 0, 0] }),
  walk_left: WALK,
  run_left: turns({ ...BODY, ...trunk([5, 0, 0]), ...hanging(72, -45, 45, 85), LeftUpperLeg: [-65, 0, 0], LeftLowerLeg: [80, 0, 0], RightUpperLeg: [25, 0, 0], RightLowerLeg: [45, 0, 0], RightFoot: [25, 0, 0] }),
  sit: turns({ ...BODY, ...hanging(70, 20, 20, 40), LeftUpperLeg: [-88, 0, 0], RightUpperLeg: [-88, 0, 0], LeftLowerLeg: [86, 0, 0], RightLowerLeg: [86, 0, 0] }),
  squat: { ...turns({ ...BODY, ...trunk([10, 0, 0]), ...hanging(20, 0, 0, 10), LeftUpperArm: [75, 0, 0], RightUpperArm: [75, 0, 0], LeftUpperLeg: [-110, 0, 0], RightUpperLeg: [-110, 0, 0], LeftLowerLeg: [130, 0, 0], RightLowerLeg: [130, 0, 0], LeftFoot: [-20, 0, 0], RightFoot: [-20, 0, 0] }), Hips: { position: [0, -0.6, -0.26] } },
  leg_raise_left: turns({ ...BODY, ...hanging(70), LeftUpperLeg: [-95, 0, 0], LeftLowerLeg: [40, 0, 0] }),
  straddle: turns({ ...BODY, ...hanging(40), LeftUpperLeg: [0, 0, -40], RightUpperLeg: [0, 0, 40] }),
  bend_forward: turns({ ...BODY, ...trunk([28, 0, 0]), ...hanging(60, 40, 40), Hips: [30, 0, 0], LeftUpperLeg: [-30, 0, 0], RightUpperLeg: [-30, 0, 0] }),
  twist_left: turns({ ...BODY, ...trunk([0, 20, 0]), ...hanging(60, 20, -20, 40), Neck: [0, 15, 0] }),
  side_bend_left: turns({ ...BODY, ...trunk([0, 0, -16]), ...hanging(60) }),
  fists: turns(Object.fromEntries(['Left', 'Right'].flatMap((s) => [
    ...['Index', 'Middle', 'Ring', 'Little'].flatMap((f): [string, Vec3][] => [[`${s}${f}Proximal`, [80, 0, 0]], [`${s}${f}Intermediate`, [95, 0, 0]], [`${s}${f}Distal`, [55, 0, 0]]]),
    [`${s}ThumbProximal`, [25, 0, 0]], [`${s}ThumbIntermediate`, [40, 0, 0]], [`${s}ThumbDistal`, [35, 0, 0]],
  ] as [string, Vec3][]))),
};
/** Poses that are the mirror image of another one. */
const MIRRORED: Readonly<Record<string, string>> = { walk_right: 'walk_left', run_right: 'run_left', leg_raise_right: 'leg_raise_left', twist_right: 'twist_left', side_bend_right: 'side_bend_left' };

export const readyPoses: readonly string[] = [...Object.keys(HUMAN_POSES), ...Object.keys(MIRRORED)];
/** What cloth.check runs through when it is not told otherwise. */
export const testPoses: readonly string[] = ['arms_down', 'arms_up', 'arms_forward', 'walk_left', 'walk_right', 'sit', 'squat', 'twist_left', 'twist_right', 'side_bend_left', 'bend_forward'];

let standard: Armature | null = null;
/** The human the ready-made poses are made for: 1.75 m, T-pose; bone ids are the names. */
export function standardHuman(): Armature {
  if (standard) return standard;
  const specs = humanBonesFrom(humanJoints(1.75), { fingers: true, toes: true, eyes: false, jaw: false }).map(specOf);
  const { armature } = addBones({ bones: [] }, specs, spaceOf('armature', { position: REST, rotation: REST, scale: ONE }));
  const name = new Map(armature.bones.map((b) => [b.id, b.name]));
  standard = { bones: armature.bones.map((b) => ({ ...b, id: b.name, parentId: b.parentId === null ? null : name.get(b.parentId)! })) };
  return standard;
}

/** A ready-made pose on the standard human, or undefined. */
export function readyPose(name: string): Record<string, BonePose> | undefined {
  if (Object.hasOwn(HUMAN_POSES, name)) return { ...HUMAN_POSES[name] };
  if (!Object.hasOwn(MIRRORED, name)) return undefined;
  const source = HUMAN_POSES[MIRRORED[name]];
  const { pose } = mirrorPose(standardHuman(), source, 'flip');
  // Bones that are at rest in the original are at rest here too, not left out.
  return Object.fromEntries(Object.keys(source).map((id) => [id, pose[id] ?? {}]));
}

/** A pose by name for this armature: a saved one, else a ready-made one. Throws with the names there are. */
export function namedPose(armature: Armature, name: string): { bones: Record<string, BonePose>; ready: boolean; unmapped: string[] } {
  const saved = armature.poses?.find((p) => p.name === name) ?? armature.poses?.find((p) => p.name.toLowerCase() === name.toLowerCase());
  if (saved) return { bones: { ...saved.bones }, ready: false, unmapped: [] };
  const ready = readyPose(name);
  if (!ready) throw new Error(`There is no pose "${name}". Saved: ${(armature.poses ?? []).map((p) => p.name).join(', ') || 'none'}. Ready-made: ${readyPoses.join(', ')}`);
  return { ...fitPose(standardHuman(), ready, armature), ready: true };
}
