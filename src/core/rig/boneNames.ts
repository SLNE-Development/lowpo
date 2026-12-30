// What the bones of a skeleton are, told by their names: the names of Unity's humanoid bones (HumanBodyBones) are the
// common language, and the usual names of other tools (Mixamo, Unreal, Blender/Rigify, VRM, 3ds Max Biped) are read as
// those. Used for retargeting, finding hands and feet, and the ready-made poses. DOM-free.
import type { Armature, Bone } from '../types';

const fingers = ['Thumb', 'Index', 'Middle', 'Ring', 'Little'] as const;
const phalanges = ['Proximal', 'Intermediate', 'Distal'] as const;

/** Bones on the centre line, from the bottom up. */
export const centreBones = ['Hips', 'Spine', 'Chest', 'UpperChest', 'Neck', 'Head', 'Jaw'] as const;
const sideBones = ['Shoulder', 'UpperArm', 'LowerArm', 'Hand', 'UpperLeg', 'LowerLeg', 'Foot', 'Toes', 'Eye', ...fingers.flatMap((f) => phalanges.map((p) => `${f}${p}`))];

/** The names of Unity's HumanBodyBones. */
export const humanBones: readonly string[] = [...centreBones, ...(['Left', 'Right'] as const).flatMap((side) => sideBones.map((b) => `${side}${b}`))];
const known = new Map(humanBones.map((name) => [name.toLowerCase(), name]));

/** Bones Unity needs for a humanoid avatar. */
export const requiredHumanBones: readonly string[] = [
  'Hips', 'Spine', 'Head',
  ...(['Left', 'Right'] as const).flatMap((s) => ['UpperArm', 'LowerArm', 'Hand', 'UpperLeg', 'LowerLeg', 'Foot'].map((b) => `${s}${b}`)),
];

/** Side-less names (letters and digits only, lower case) of single bones. */
const PARTS: Record<string, string> = {
  hips: 'Hips', hip: 'Hips', pelvis: 'Hips',
  jaw: 'Jaw', head: 'Head', neck: 'Neck', neck1: 'Neck', neck01: 'Neck',
  shoulder: 'Shoulder', clavicle: 'Shoulder', collar: 'Shoulder', collarbone: 'Shoulder',
  upperarm: 'UpperArm', arm: 'UpperArm', armupper: 'UpperArm', uparm: 'UpperArm', bicep: 'UpperArm',
  lowerarm: 'LowerArm', forearm: 'LowerArm', armlower: 'LowerArm', elbow: 'LowerArm',
  hand: 'Hand', wrist: 'Hand',
  upperleg: 'UpperLeg', upleg: 'UpperLeg', thigh: 'UpperLeg', legupper: 'UpperLeg',
  lowerleg: 'LowerLeg', leg: 'LowerLeg', calf: 'LowerLeg', shin: 'LowerLeg', leglower: 'LowerLeg', knee: 'LowerLeg',
  foot: 'Foot', ankle: 'Foot',
  toes: 'Toes', toe: 'Toes', toebase: 'Toes', ball: 'Toes', toe0: 'Toes',
  eye: 'Eye',
};
const FINGERS: Record<string, string> = { thumb: 'Thumb', index: 'Index', middle: 'Middle', mid: 'Middle', ring: 'Ring', little: 'Little', pinky: 'Little' };
const PHALANX: Record<string, string> = { proximal: 'Proximal', intermediate: 'Intermediate', distal: 'Distal', '1': 'Proximal', '2': 'Intermediate', '3': 'Distal', '01': 'Proximal', '02': 'Intermediate', '03': 'Distal' };

/** The side a name tells and the name without it: `Left`, `Right` or null for a bone in the middle. */
export function splitSide(name: string): { side: 'Left' | 'Right' | null; rest: string } {
  const long = /left|right/i.exec(name);
  if (long) return { side: long[0].toLowerCase() === 'left' ? 'Left' : 'Right', rest: name.slice(0, long.index) + ' ' + name.slice(long.index + long[0].length) };
  const short = /(^|[._\-\s:])([lr])(?=$|[._\-\s])/i.exec(name);
  if (short) return { side: short[2].toLowerCase() === 'l' ? 'Left' : 'Right', rest: name.slice(0, short.index) + ' ' + name.slice(short.index + short[0].length) };
  return { side: null, rest: name };
}

/** The humanoid name a bone name stands for, or null. Spine bones are told apart by `humanoidMap`, which knows their order. */
function humanName(name: string): string | null {
  const bare = name.replace(/^.*[:|]/, '').replace(/^(mixamorig\d*|bip\d*|biped|def|org|j_bip|cc_base|valvebiped)[\s._-]*/i, '');
  const exact = known.get(bare.replace(/[\s_.]/g, '').toLowerCase());
  if (exact) return exact;
  const { side, rest } = splitSide(bare);
  const key = rest.replace(/(^|[\s_.-])[c](?=$|[\s_.-])/gi, ' ').replace(/[^A-Za-z0-9]/g, '').toLowerCase();
  if (side) {
    const finger = /^(?:hand|f)?(thumb|index|middle|mid|ring|little|pinky)(?:finger)?(proximal|intermediate|distal|0?[123])?$/.exec(key);
    if (finger) return `${side}${FINGERS[finger[1]]}${PHALANX[finger[2] ?? '1']}`;
  }
  const part = PARTS[key] ?? PARTS[key.replace(/0*\d+$/, '')];
  if (!part) return null;
  const centre = (centreBones as readonly string[]).includes(part);
  if (centre) return side ? null : part;
  return side ? `${side}${part}` : null;
}

const isSpine = (name: string): boolean => {
  const { side, rest } = splitSide(name.replace(/^.*[:|]/, ''));
  return side === null && /spine|chest|torso|abdomen|waist/i.test(rest);
};

/**
 * The humanoid bones of an armature: humanoid name -> bone. Bones between the hips and the neck become Spine, Chest and
 * UpperChest in their order. Rigs that call the thigh "Leg" and the shin "Leg" differently are read by their hierarchy.
 */
export function humanoidMap(armature: Armature): Map<string, Bone> {
  const out = new Map<string, Bone>();
  const byId = new Map(armature.bones.map((b) => [b.id, b]));
  const spine: Bone[] = [];
  for (const bone of armature.bones) {
    const exact = known.get(bone.name.replace(/[\s_.]/g, '').toLowerCase());
    if (!exact && isSpine(bone.name)) {
      spine.push(bone);
      continue;
    }
    const name = exact ?? humanName(bone.name);
    if (name && !out.has(name)) out.set(name, bone);
  }
  // Spine bones by depth, into the names that are still free.
  const depth = (bone: Bone): number => {
    let n = 0;
    for (let at = bone.parentId; at !== null && n < armature.bones.length; at = byId.get(at)?.parentId ?? null) n++;
    return n;
  };
  spine.sort((a, b) => depth(a) - depth(b));
  const free = ['Spine', 'Chest', 'UpperChest'].filter((n) => !out.has(n));
  const chain = out.has('Hips') ? spine : spine.slice(1);
  if (!out.has('Hips') && spine.length > 0) out.set('Hips', spine[0]);
  // With more than three of them the first, the one in the middle and the last are taken.
  const picked = chain.length <= free.length ? chain : free.map((_, i) => chain[Math.round((i * (chain.length - 1)) / Math.max(1, free.length - 1))]);
  picked.forEach((bone, i) => out.set(free[i], bone));
  return out;
}

/** The bones whose ends are hands and feet, for paths and foot checks; found by name. */
export function endBones(armature: Armature): { feet: Bone[]; hands: Bone[] } {
  const map = humanoidMap(armature);
  const pick = (names: readonly string[]) => names.flatMap((n) => map.get(n) ?? []);
  return { feet: pick(['LeftFoot', 'RightFoot']), hands: pick(['LeftHand', 'RightHand']) };
}
