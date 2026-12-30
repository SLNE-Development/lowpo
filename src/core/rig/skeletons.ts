// Ready-made skeletons. A human (bones named like Unity's HumanBodyBones, in T- or A-pose) and a four-legged animal (the
// same names, so that poses and clips can be carried over: front legs are arms). Both stand on y = 0 and look along +Z
// with their left side at +X, as glTF has it. DOM-free.
//
// Every bone's own frame: +Y from head to tail, and +X the axis it bends about, so that a positive X rotation bends a
// spine, neck or arm forward, closes elbow, hand and fingers, and bends the knee back. A thigh goes forward with negative X.
import type { BoneLimits, Vec3 } from '../types';
import type { BoneSpec } from './edit';
import { add, cross, distance, eulerOf, fromColumns, madd, mix, mulS, reject, sub, unit } from './rotation';

export interface SkeletonBone {
  name: string;
  parent: string | null;
  head: Vec3;
  tail: Vec3;
  /** The direction the bone's +Z axis looks (made square to the bone). */
  front: Vec3;
  connected?: boolean;
  limits?: BoneLimits;
}

type Range = readonly [number, number];
const lim = (x: Range, y: Range, z: Range): BoneLimits => ({ x, y, z });
/** The same limits for the other side: swing about Z and twist are mirrored. */
const mirrored = (l: BoneLimits): BoneLimits => {
  const flip = (r: Range | undefined): Range | undefined => (r ? [-r[1] + 0, -r[0] + 0] : undefined);
  return { ...(l.x ? { x: l.x } : {}), ...(l.y ? { y: flip(l.y) } : {}), ...(l.z ? { z: flip(l.z) } : {}) };
};

/** A bone of the skeleton as `addBones` takes it, in armature space. */
export function specOf(bone: SkeletonBone): BoneSpec & { name: string } {
  const y = unit(sub(bone.tail, bone.head));
  const z = unit(reject(bone.front, y), unit(reject([0.1, 0.2, 0.97], y)));
  return { name: bone.name, parent: bone.parent, position: bone.head, rotation: eulerOf(fromColumns(cross(y, z), y, z)), length: distance(bone.head, bone.tail), ...(bone.connected ? { connected: true } : {}) };
}

// ---------------------------------------------------------------------------------------------------------
// Humans

/** Where the joints of one side are. */
export interface HumanSide {
  shoulder: Vec3;
  elbow: Vec3;
  wrist: Vec3;
  handTip: Vec3;
  hip: Vec3;
  knee: Vec3;
  ankle: Vec3;
  toe: Vec3;
  toeTip: Vec3;
}

export interface HumanJoints {
  hips: Vec3;
  neck: Vec3;
  headBase: Vec3;
  headTop: Vec3;
  left: HumanSide;
  right: HumanSide;
}

/** Sizes as factors of an average adult's (1 = average); the total height stays what was asked for. */
export interface HumanProportions {
  legs?: number;
  arms?: number;
  head?: number;
  shoulders?: number;
  hips?: number;
  hands?: number;
  feet?: number;
}

export const humanBuilds = {
  adult: {},
  child: { legs: 0.88, arms: 0.9, head: 1.45, shoulders: 0.95, hips: 1 },
  heroic: { legs: 1.06, arms: 1.03, head: 0.88, shoulders: 1.25, hips: 1.05 },
  stylized: { legs: 0.6, arms: 0.75, head: 2.6, shoulders: 0.95, hips: 1.1, hands: 1.3, feet: 1.2 },
} as const satisfies Record<string, HumanProportions>;
export type HumanBuild = keyof typeof humanBuilds;
export const humanBuildNames = Object.keys(humanBuilds) as [HumanBuild, ...HumanBuild[]];

const HIP = 0.53;
const HEAD = 0.875;

/** The joints of an average body of this height; `armAngle` is how far the arms hang below the horizontal (0 = T-pose). */
export function humanJoints(height: number, proportions: HumanProportions = {}, armAngle = 0): HumanJoints {
  const { legs = 1, arms = 1, head = 1, shoulders = 1, hips = 1, hands = 1, feet = 1 } = proportions;
  const hipY = Math.min(0.75, HIP * legs);
  const headY = Math.max(hipY + 0.1, 1 - (1 - HEAD) * head);
  /** Heights of an average body (fractions) taken to this one. */
  const y = (f: number) => (f <= HIP ? (f / HIP) * hipY : f <= HEAD ? hipY + ((f - HIP) / (HEAD - HIP)) * (headY - hipY) : headY + ((f - HEAD) / (1 - HEAD)) * (1 - headY)) * height;
  const angle = (armAngle * Math.PI) / 180;
  const side = (s: 1 | -1): HumanSide => {
    const out: Vec3 = [s * Math.cos(angle), -Math.sin(angle), 0];
    const shoulder: Vec3 = [s * 0.105 * shoulders * height, y(0.815), 0];
    const elbow = madd(shoulder, out, 0.172 * arms * height);
    const wrist = madd(elbow, out, 0.157 * arms * height);
    const x = s * 0.052 * hips * height;
    return {
      shoulder,
      elbow,
      wrist,
      handTip: madd(wrist, out, 0.105 * arms * hands * height),
      hip: [x, y(HIP), 0],
      knee: [x, y(0.285), 0.004 * height],
      ankle: [x, y(0.045), -0.008 * height],
      toe: [x, y(0.012), 0.072 * feet * height],
      toeTip: [x, y(0.01), 0.112 * feet * height],
    };
  };
  return { hips: [0, y(0.545), 0], neck: [0, y(0.835), -0.004 * height], headBase: [0, y(HEAD), 0.004 * height], headTop: [0, height, 0.004 * height], left: side(1), right: side(-1) };
}

export interface HumanParts {
  fingers: boolean;
  toes: boolean;
  eyes: boolean;
  jaw: boolean;
}

const FINGERS: readonly { name: string; along: number; across: number; lengths: readonly [number, number, number] }[] = [
  { name: 'Index', along: 0.46, across: 0.17, lengths: [0.22, 0.13, 0.1] },
  { name: 'Middle', along: 0.47, across: 0.05, lengths: [0.24, 0.15, 0.11] },
  { name: 'Ring', along: 0.46, across: -0.07, lengths: [0.22, 0.14, 0.1] },
  { name: 'Little', along: 0.44, across: -0.18, lengths: [0.17, 0.1, 0.09] },
];

/** The bones of a human with these joints. */
export function humanBonesFrom(j: HumanJoints, parts: HumanParts): SkeletonBone[] {
  const bones: SkeletonBone[] = [];
  const forward: Vec3 = [0, 0, 1];
  const spine = [0, 0.19, 0.46, 0.7, 1].map((t) => mix(j.hips, j.neck, t));
  const torso = lim([-15, 35], [-25, 25], [-20, 20]);
  bones.push({ name: 'Hips', parent: null, head: spine[0], tail: spine[1], front: forward });
  bones.push({ name: 'Spine', parent: 'Hips', head: spine[1], tail: spine[2], front: forward, connected: true, limits: torso });
  bones.push({ name: 'Chest', parent: 'Spine', head: spine[2], tail: spine[3], front: forward, connected: true, limits: torso });
  bones.push({ name: 'UpperChest', parent: 'Chest', head: spine[3], tail: spine[4], front: forward, connected: true, limits: torso });
  bones.push({ name: 'Neck', parent: 'UpperChest', head: j.neck, tail: j.headBase, front: forward, connected: true, limits: lim([-35, 40], [-45, 45], [-25, 25]) });
  bones.push({ name: 'Head', parent: 'Neck', head: j.headBase, tail: j.headTop, front: forward, connected: true, limits: lim([-30, 35], [-45, 45], [-20, 20]) });
  const headSize = distance(j.headBase, j.headTop);
  if (parts.jaw) {
    const at = add(j.headBase, [0, headSize * 0.18, headSize * 0.12]);
    bones.push({ name: 'Jaw', parent: 'Head', head: at, tail: add(at, [0, -headSize * 0.16, headSize * 0.4]), front: [0, -1, 0], limits: lim([0, 30], [-5, 5], [-8, 8]) });
  }
  for (const [side, s, joints] of [['Left', 1, j.left], ['Right', -1, j.right]] as const) {
    const both = (l: BoneLimits) => (s === 1 ? l : mirrored(l));
    if (parts.eyes) {
      const at = add(j.headBase, [s * headSize * 0.14, headSize * 0.48, headSize * 0.3]);
      bones.push({ name: `${side}Eye`, parent: 'Head', head: at, tail: add(at, [0, 0, headSize * 0.12]), front: [0, -1, 0], limits: lim([-25, 25], [0, 0], [-35, 35]) });
    }
    const collar = mix([j.neck[0], joints.shoulder[1], j.neck[2]], joints.shoulder, 0.18);
    bones.push({ name: `${side}Shoulder`, parent: 'UpperChest', head: collar, tail: joints.shoulder, front: forward, limits: both(lim([-20, 20], [-10, 10], [-15, 40])) });
    bones.push({ name: `${side}UpperArm`, parent: `${side}Shoulder`, head: joints.shoulder, tail: joints.elbow, front: forward, connected: true, limits: both(lim([-50, 135], [-90, 90], [-100, 95])) });
    bones.push({ name: `${side}LowerArm`, parent: `${side}UpperArm`, head: joints.elbow, tail: joints.wrist, front: forward, connected: true, limits: both(lim([0, 150], [-90, 90], [0, 0])) });
    // The palm looks down in the T-pose; across the hand the thumb is in front.
    const along = unit(sub(joints.handTip, joints.wrist));
    const across = unit(reject(forward, along), [0, 0, 1]);
    const down = s === 1 ? cross(along, across) : cross(across, along);
    const size = distance(joints.wrist, joints.handTip);
    const at = (a: number, f: number) => madd(madd(joints.wrist, along, a * size), across, f * size);
    bones.push({ name: `${side}Hand`, parent: `${side}LowerArm`, head: joints.wrist, tail: at(0.46, 0), front: down, connected: true, limits: both(lim([-70, 80], [-10, 10], [-30, 30])) });
    if (parts.fingers) {
      const curl = both(lim([-10, 95], [-5, 5], [-15, 15]));
      const bend = both(lim([0, 110], [0, 0], [0, 0]));
      for (const f of FINGERS) {
        let head = at(f.along, f.across);
        let parent = `${side}Hand`;
        f.lengths.forEach((l, k) => {
          const name = `${side}${f.name}${['Proximal', 'Intermediate', 'Distal'][k]}`;
          const tail = madd(head, along, l * size);
          bones.push({ name, parent, head, tail, front: down, ...(k > 0 ? { connected: true } : {}), limits: k === 0 ? curl : bend });
          head = tail;
          parent = name;
        });
      }
      const dir = unit(add(add(mulS(along, 0.78), mulS(across, 0.6)), mulS(down, 0.2)));
      // The thumb closes towards the palm and the little finger.
      const close = unit(add(mulS(down, 0.6), mulS(across, -0.8)));
      let head = at(0.12, 0.16);
      let parent = `${side}Hand`;
      [0.24, 0.18, 0.14].forEach((l, k) => {
        const name = `${side}Thumb${['Proximal', 'Intermediate', 'Distal'][k]}`;
        const tail = madd(head, dir, l * size);
        bones.push({ name, parent, head, tail, front: close, ...(k > 0 ? { connected: true } : {}), limits: k === 0 ? both(lim([-25, 45], [-20, 20], [-30, 30])) : both(lim([-10, 80], [0, 0], [0, 0])) });
        head = tail;
        parent = name;
      });
    }
    const back: Vec3 = [0, 0, -1];
    bones.push({ name: `${side}UpperLeg`, parent: 'Hips', head: joints.hip, tail: joints.knee, front: back, limits: both(lim([-125, 35], [-45, 45], [-60, 30])) });
    bones.push({ name: `${side}LowerLeg`, parent: `${side}UpperLeg`, head: joints.knee, tail: joints.ankle, front: back, connected: true, limits: both(lim([0, 150], [-15, 15], [0, 0])) });
    bones.push({ name: `${side}Foot`, parent: `${side}LowerLeg`, head: joints.ankle, tail: joints.toe, front: [0, -1, 0], connected: true, limits: both(lim([-35, 55], [-15, 15], [-20, 20])) });
    if (parts.toes) bones.push({ name: `${side}Toes`, parent: `${side}Foot`, head: joints.toe, tail: joints.toeTip, front: [0, -1, 0], connected: true, limits: both(lim([-60, 35], [0, 0], [0, 0])) });
  }
  return bones;
}

// ---------------------------------------------------------------------------------------------------------
// Four legs

export interface AnimalSide {
  scapula: Vec3;
  shoulder: Vec3;
  elbow: Vec3;
  wrist: Vec3;
  paw: Vec3;
  pawTip: Vec3;
  hip: Vec3;
  knee: Vec3;
  hock: Vec3;
  toe: Vec3;
  toeTip: Vec3;
}

export interface AnimalJoints {
  /** Hips, two joints of the back, start of the neck. */
  back: [Vec3, Vec3, Vec3, Vec3];
  headBase: Vec3;
  headTip: Vec3;
  tail: [Vec3, Vec3];
  left: AnimalSide;
  right: AnimalSide;
}

type Points = Record<Exclude<keyof AnimalJoints, 'left' | 'right' | 'back' | 'tail'>, Vec3> & { back: AnimalJoints['back']; tail: AnimalJoints['tail']; side: AnimalSide };

// In heights of the back (withers), left side.
const DOG: Points = {
  back: [[0, 0.93, -0.42], [0, 0.95, -0.15], [0, 0.95, 0.12], [0, 0.97, 0.38]],
  headBase: [0, 1.25, 0.6],
  headTip: [0, 1.16, 0.92],
  tail: [[0, 0.92, -0.5], [0, 0.6, -0.9]],
  side: {
    scapula: [0.07, 0.95, 0.3], shoulder: [0.11, 0.68, 0.42], elbow: [0.12, 0.5, 0.27], wrist: [0.12, 0.2, 0.3], paw: [0.12, 0.045, 0.32], pawTip: [0.12, 0.015, 0.4],
    hip: [0.1, 0.84, -0.42], knee: [0.12, 0.52, -0.3], hock: [0.11, 0.26, -0.54], toe: [0.11, 0.05, -0.47], toeTip: [0.11, 0.015, -0.38],
  },
};
const CAT: Points = { ...DOG, headBase: [0, 1.18, 0.58], headTip: [0, 1.12, 0.82], tail: [[0, 0.92, -0.5], [0, 0.75, -1.25]] };
const HORSE: Points = {
  back: [[0, 0.95, -0.45], [0, 0.94, -0.15], [0, 0.95, 0.15], [0, 0.95, 0.42]],
  headBase: [0, 1.42, 0.78],
  headTip: [0, 1.14, 1.12],
  tail: [[0, 0.93, -0.56], [0, 0.4, -0.72]],
  side: {
    scapula: [0.08, 0.93, 0.34], shoulder: [0.12, 0.66, 0.48], elbow: [0.13, 0.55, 0.32], wrist: [0.13, 0.3, 0.34], paw: [0.13, 0.09, 0.34], pawTip: [0.13, 0.015, 0.41],
    hip: [0.12, 0.82, -0.45], knee: [0.14, 0.58, -0.32], hock: [0.13, 0.34, -0.55], toe: [0.13, 0.09, -0.52], toeTip: [0.13, 0.015, -0.44],
  },
};
export const animals = { dog: DOG, cat: CAT, horse: HORSE } as const;
export type AnimalKind = keyof typeof animals;
export const animalKinds = Object.keys(animals) as [AnimalKind, ...AnimalKind[]];

/** Factors: `body` = length of the trunk, `width` = distance of the legs, `neck`, `tail` = their lengths. */
export interface AnimalProportions {
  body?: number;
  width?: number;
  neck?: number;
  tail?: number;
}

/** The joints of an animal whose back is `height` meters high; the trunk is stretched about the middle between the legs. */
export function animalJoints(kind: AnimalKind, height: number, { body = 1, width = 1, neck = 1, tail = 1 }: AnimalProportions = {}): AnimalJoints {
  const t = animals[kind];
  const middle = (z: number) => z * body;
  // Legs keep their own angles: they move with the point of the trunk they hang on.
  const front = middle(t.side.shoulder[2]) - t.side.shoulder[2];
  const rear = middle(t.side.hip[2]) - t.side.hip[2];
  const side = (s: 1 | -1): AnimalSide => {
    const put = (p: Vec3, dz: number): Vec3 => mulS([p[0] * s * width, p[1], p[2] + dz], height);
    const q = t.side;
    return {
      scapula: put(q.scapula, front), shoulder: put(q.shoulder, front), elbow: put(q.elbow, front), wrist: put(q.wrist, front), paw: put(q.paw, front), pawTip: put(q.pawTip, front),
      hip: put(q.hip, rear), knee: put(q.knee, rear), hock: put(q.hock, rear), toe: put(q.toe, rear), toeTip: put(q.toeTip, rear),
    };
  };
  const back = t.back.map((p) => mulS([p[0], p[1], middle(p[2])], height)) as AnimalJoints['back'];
  const base = t.back[3];
  const lift = (p: Vec3): Vec3 => add(back[3], mulS(sub(p, base), height * neck));
  const headBase = lift(t.headBase);
  const tailStart: Vec3 = mulS([0, t.tail[0][1], t.tail[0][2] + rear], height);
  return {
    back,
    headBase,
    headTip: add(headBase, mulS(sub(t.headTip, t.headBase), height)),
    tail: [tailStart, add(tailStart, mulS(sub(t.tail[1], t.tail[0]), height * tail))],
    left: side(1),
    right: side(-1),
  };
}

/** The bones of an animal with these joints; `tailBones` 0 leaves the tail out. */
export function animalBonesFrom(j: AnimalJoints, options: { tailBones: number; neckBones: number; jaw: boolean }): SkeletonBone[] {
  const bones: SkeletonBone[] = [];
  const down: Vec3 = [0, -1, 0];
  const forward: Vec3 = [0, 0, 1];
  const trunk = lim([-20, 20], [-15, 15], [-25, 25]);
  // The back runs forwards; +X bends it (and the neck) down, like a human's forward bend.
  bones.push({ name: 'Hips', parent: null, head: j.back[0], tail: j.back[1], front: down });
  bones.push({ name: 'Spine', parent: 'Hips', head: j.back[1], tail: j.back[2], front: down, connected: true, limits: trunk });
  bones.push({ name: 'Chest', parent: 'Spine', head: j.back[2], tail: j.back[3], front: down, connected: true, limits: trunk });
  let parent = 'Chest';
  for (let i = 0; i < options.neckBones; i++) {
    const name = i === 0 ? 'Neck' : `Neck${i + 1}`;
    bones.push({ name, parent, head: mix(j.back[3], j.headBase, i / options.neckBones), tail: mix(j.back[3], j.headBase, (i + 1) / options.neckBones), front: forward, connected: true, limits: lim([-45, 60], [-30, 30], [-45, 45]) });
    parent = name;
  }
  bones.push({ name: 'Head', parent, head: j.headBase, tail: j.headTip, front: down, connected: true, limits: lim([-50, 50], [-40, 40], [-45, 45]) });
  if (options.jaw) {
    const size = distance(j.headBase, j.headTip);
    const at = add(mix(j.headBase, j.headTip, 0.15), [0, -size * 0.15, 0]);
    bones.push({ name: 'Jaw', parent: 'Head', head: at, tail: add(mix(j.headBase, j.headTip, 0.9), [0, -size * 0.18, 0]), front: down, limits: lim([0, 45], [0, 0], [-5, 5]) });
  }
  parent = 'Hips';
  for (let i = 0; i < options.tailBones; i++) {
    const name = `Tail${i + 1}`;
    bones.push({ name, parent, head: mix(j.tail[0], j.tail[1], i / options.tailBones), tail: mix(j.tail[0], j.tail[1], (i + 1) / options.tailBones), front: [0, 1, 0], ...(i > 0 ? { connected: true } : {}), limits: lim([-45, 45], [-20, 20], [-45, 45]) });
    parent = name;
  }
  for (const [side, s, q] of [['Left', 1, j.left], ['Right', -1, j.right]] as const) {
    const both = (l: BoneLimits) => (s === 1 ? l : mirrored(l));
    const back: Vec3 = [0, 0, -1];
    bones.push({ name: `${side}Shoulder`, parent: 'Chest', head: q.scapula, tail: q.shoulder, front: forward, limits: both(lim([-30, 30], [-10, 10], [-10, 10])) });
    bones.push({ name: `${side}UpperArm`, parent: `${side}Shoulder`, head: q.shoulder, tail: q.elbow, front: forward, connected: true, limits: both(lim([-60, 70], [-15, 15], [-20, 20])) });
    bones.push({ name: `${side}LowerArm`, parent: `${side}UpperArm`, head: q.elbow, tail: q.wrist, front: forward, connected: true, limits: both(lim([-45, 110], [-10, 10], [0, 0])) });
    bones.push({ name: `${side}Hand`, parent: `${side}LowerArm`, head: q.wrist, tail: q.paw, front: back, connected: true, limits: both(lim([-20, 120], [-10, 10], [-5, 5])) });
    bones.push({ name: `${side}Fingers`, parent: `${side}Hand`, head: q.paw, tail: q.pawTip, front: down, connected: true, limits: both(lim([-60, 60], [0, 0], [0, 0])) });
    bones.push({ name: `${side}UpperLeg`, parent: 'Hips', head: q.hip, tail: q.knee, front: back, limits: both(lim([-70, 60], [-20, 20], [-30, 15])) });
    bones.push({ name: `${side}LowerLeg`, parent: `${side}UpperLeg`, head: q.knee, tail: q.hock, front: back, connected: true, limits: both(lim([-45, 80], [-10, 10], [0, 0])) });
    bones.push({ name: `${side}Foot`, parent: `${side}LowerLeg`, head: q.hock, tail: q.toe, front: forward, connected: true, limits: both(lim([-50, 90], [-10, 10], [-5, 5])) });
    bones.push({ name: `${side}Toes`, parent: `${side}Foot`, head: q.toe, tail: q.toeTip, front: down, connected: true, limits: both(lim([-60, 60], [0, 0], [0, 0])) });
  }
  return bones;
}
