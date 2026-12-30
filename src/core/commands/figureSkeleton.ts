// Ready-made skeletons, joint limits and inverse kinematics.
import { z } from 'zod';
import { animatedState } from '../animation';
import { surfaceOf, requireMeshes } from '../cloth/surface';
import { FREE_ONLY } from '../formats';
import { initModifiers } from '../modifiers/evaluate';
import { REFS_HINT, resolveGroupId, resolveObjectId, resolveObjectIds } from '../refs';
import { fineKeys, type PoseSample } from '../rig/bakeKeys';
import { humanoidMap, requiredHumanBones } from '../rig/boneNames';
import { addBones, spaceOf } from '../rig/edit';
import { fitAnimal, fitHuman, symmetric } from '../rig/fitSkeleton';
import { ikSolvers, longestChain, solveIk, type IkResult } from '../rig/ik';
import { clampEuler, limitViolations, withLimits, type LimitViolation } from '../rig/limits';
import { requireBone } from '../rig/model';
import { boneEnds, MAT, poseMatrices } from '../rig/pose';
import { mixPose, standardHuman } from '../rig/poseLibrary';
import { eulerMatrix, mix, sub } from '../rig/rotation';
import { animalBonesFrom, animalJoints, animalKinds, humanBonesFrom, humanBuildNames, humanBuilds, humanJoints, specOf, type AnimalJoints, type HumanJoints, type SkeletonBone } from '../rig/skeletons';
import { newId, uniqueName } from '../state';
import type { Armature, BoneLimits, BonePose, SceneObject, Vec3 } from '../types';
import { spaceParam, withArmature } from './armature';
import { armatureAt, armatureOf, armatureRef, bonesOf, clipParam, dryRunParam, frameParam, keysOf, longWork, replaceClip, round3, round4, roundVec, shortList, viewClip, withBakedBones, withPose } from './figureShared';
import { rangeWarning } from './anim';
import { read } from './clip';
import { defineCommand, docState, updateDocState, vec3, withWarnings, type AnyCommand } from './registry';
import { poseCommands } from './pose';

const factor = z.number().min(0.2).max(5).optional();
const FACING = { '+z': 0, '+x': 90, '-z': 180, '-x': -90 } as const;

const moveJoints = <T>(value: T, by: Vec3): T => {
  if (Array.isArray(value)) return (value.length === 3 && typeof value[0] === 'number' ? sub(value as Vec3, by) : value.map((v) => moveJoints(v, by))) as T;
  return Object.fromEntries(Object.entries(value as object).map(([k, v]) => [k, moveJoints(v, by)])) as T;
};

const rangeParam = z.tuple([z.number().min(-180).max(180), z.number().min(-180).max(180)]);

const setPose = poseCommands.find((c) => c.id === 'pose.set')!;

const describeViolation = (v: LimitViolation) => ({ bone: v.bone, axis: v.axis, angle: round3(v.angle), limit: round3(v.limit), over: round3(v.over) });

export const skeletonCommands = [
  defineCommand({
    id: 'armature.create_skeleton',
    title: 'Fertiges Skelett erstellen',
    description:
      'Add a complete skeleton as an armature object. `kind` "human": the bones are named like Unity\'s HumanBodyBones (Hips, Spine, Chest, UpperChest, Neck, Head, LeftShoulder, LeftUpperArm, LeftLowerArm, LeftHand, LeftUpperLeg, LeftLowerLeg, LeftFoot, LeftToes, LeftIndexProximal, ... and Right...), in T-pose by default, so Unity maps a Humanoid avatar by itself. "quadruped": a dog, cat or horse with the same names (front legs are arms: LeftUpperArm, LeftLowerArm, LeftHand, LeftFingers) plus Tail1..n. ' +
      'It stands on the ground and looks along +Z, its left side at +X (`facing` turns it). Every bone has +Y from head to tail and bends about its own X axis: positive X closes elbows and fingers, bends knees back and the spine forward; a thigh swings forward with negative X. Joint limits are included (`limits: false` leaves them out). ' +
      'SIZE: `height` in meters (human: total height, default 1.75; quadruped: height of the back, default 0.6), `build` and `proportions` (factors, 1 = average adult). ' +
      'FIT: with `fitTo` (the meshes of the body, standing upright) height and joints are taken from the mesh: it is cut into slices and the joints go to the middle of legs, arms, neck and trunk; arms must be stretched out to the side (T- or A-pose). `fitted` lists the parts that were found, the others keep average proportions (warning). ' +
      'Then bind the body with skin.bind { weights: "automatic" }. Example: { kind: "human", fitTo: ["Body"] } or { kind: "human", height: 1.2, build: "child" }. Returns id, name, transform, bone count and the main joints (world). dryRun: only the report. One undo step.',
    params: z.object({
      kind: z.enum(['human', 'quadruped']).default('human'),
      name: z.string().min(1).optional(),
      height: z.number().positive().max(100).optional().describe('Meters. Not with fitTo.'),
      build: z.enum(humanBuildNames).default('adult').describe('Human proportions to start from.'),
      proportions: z
        .object({ legs: factor, arms: factor, head: factor, shoulders: factor, hips: factor, hands: factor, feet: factor, body: factor, width: factor, neck: factor, tail: factor })
        .optional()
        .describe('Factors on top of the build. Human: legs, arms, head, shoulders, hips, hands, feet. Quadruped: body (length of the trunk), width, neck, tail.'),
      armAngle: z.number().min(0).max(85).default(0).describe('Human: degrees the arms hang below the horizontal: 0 = T-pose (what Unity expects), 45 = A-pose. With fitTo the arms follow the mesh.'),
      animal: z.enum(animalKinds).default('dog').describe('Quadruped: which animal.'),
      fingers: z.boolean().default(true),
      toes: z.boolean().default(true),
      eyes: z.boolean().default(false),
      jaw: z.boolean().default(false),
      tailBones: z.number().int().min(0).max(40).default(5),
      neckBones: z.number().int().min(1).max(12).default(2),
      limits: z.boolean().default(true),
      fitTo: z.array(z.string()).min(1).optional().describe(`Meshes of the body to fit the joints into: ${REFS_HINT}.`),
      symmetric: z.boolean().default(true).describe('With fitTo: make both sides mirror images (their mean).'),
      facing: z.enum(['+z', '-z', '+x', '-x']).default('+z').describe('Where the figure looks (world).'),
      position: vec3.optional().describe('Where it stands (world, the point between the feet). Default: the origin, or below the mesh with fitTo.'),
      groupId: z.string().nullable().default(null),
      dryRun: dryRunParam,
    }),
    async run(ctx, p) {
      if (p.fitTo) await initModifiers().catch(() => {});
      const state = docState(ctx);
      if (p.fitTo && (p.height !== undefined || p.position !== undefined)) throw new Error('`height` and `position` come from the mesh when `fitTo` is given');
      const yaw = FACING[p.facing];
      const proportions = { ...(p.kind === 'human' ? humanBuilds[p.build] : {}), ...p.proportions };
      const parts = { fingers: p.fingers, toes: p.toes, eyes: p.eyes, jaw: p.jaw };
      let position: Vec3 = p.position ?? [0, 0, 0];
      let joints: HumanJoints | AnimalJoints;
      let report: { found: string[]; estimated: string[] } | null = null;
      if (p.fitTo) {
        const ids = requireMeshes(state, resolveObjectIds(state, p.fitTo), 'fitted to');
        const { surface } = surfaceOf(state, ids);
        const box = { min: [Infinity, Infinity, Infinity], max: [-Infinity, -Infinity, -Infinity] };
        surface.points.forEach((v, i) => {
          box.min[i % 3] = Math.min(box.min[i % 3], v);
          box.max[i % 3] = Math.max(box.max[i % 3], v);
        });
        if (!(box.max[1] - box.min[1] > 1e-6)) throw new Error('The mesh has no height, so no skeleton fits into it');
        position = [(box.min[0] + box.max[0]) / 2, box.min[1], (box.min[2] + box.max[2]) / 2];
        // Into the space of the armature: turned so that the figure looks along +Z.
        const [c, s] = [Math.cos((-yaw * Math.PI) / 180), Math.sin((-yaw * Math.PI) / 180)];
        const triangles = new Float64Array(surface.positions.length);
        for (let i = 0; i < triangles.length; i += 3) {
          const [x, z2] = [surface.positions[i] - position[0], surface.positions[i + 2] - position[2]];
          triangles[i] = c * x + s * z2;
          triangles[i + 1] = surface.positions[i + 1] - position[1];
          triangles[i + 2] = -s * x + c * z2;
        }
        const fitted = p.kind === 'human' ? fitHuman(triangles, proportions, p.armAngle) : fitAnimal(triangles, p.animal, proportions);
        joints = fitted.joints;
        report = fitted;
        if (p.symmetric) joints = p.kind === 'human' ? symmetric(joints as HumanJoints, 0) : symmetric(joints as AnimalJoints, 0);
        if (p.kind === 'human') {
          // The object stands below the hips.
          const hips = (joints as HumanJoints).hips;
          const by: Vec3 = [hips[0], 0, hips[2]];
          joints = moveJoints(joints, by);
          position = [position[0] + c * by[0] - s * by[2], position[1], position[2] + s * by[0] + c * by[2]];
        }
      } else joints = p.kind === 'human' ? humanJoints(p.height ?? 1.75, proportions, p.armAngle) : animalJoints(p.animal, p.height ?? 0.6, proportions);

      const plan: SkeletonBone[] = p.kind === 'human' ? humanBonesFrom(joints as HumanJoints, parts) : animalBonesFrom(joints as AnimalJoints, { tailBones: p.tailBones, neckBones: p.neckBones, jaw: p.jaw });
      const transform = { position: roundVec(position, 6), rotation: [0, yaw, 0] as Vec3, scale: [1, 1, 1] as Vec3 };
      const space = spaceOf('armature', transform);
      let { armature } = addBones({ bones: [] }, plan.map(specOf), space);
      if (p.limits) {
        const byName = new Map(plan.map((b) => [b.name, b.limits]));
        armature = withLimits(armature, new Map(armature.bones.flatMap((b) => (byName.get(b.name) ? [[b.id, byName.get(b.name)!] as const] : []))));
      }
      armature = { ...armature, rootBone: armature.bones[0].id };
      const name = uniqueName(Object.values(state.objects).map((o) => o.name), p.name ?? (p.kind === 'human' ? 'Human' : 'Quadruped'));
      const object: SceneObject = {
        id: newId(), name, visible: true, transform, mesh: { positions: [], faces: [] }, modifiers: [], smooth: false,
        groupId: p.groupId === null ? null : resolveGroupId(state, p.groupId), materialId: null, armature,
      };
      if (!p.dryRun) updateDocState(ctx, (s) => ({ ...s, objects: { ...s.objects, [object.id]: object }, order: [...s.order, object.id], selection: [object.id], activeId: object.id, edit: null }));
      const world = spaceOf('world', transform);
      const main = ['Hips', 'Neck', 'Head', 'LeftUpperArm', 'LeftLowerArm', 'LeftHand', 'LeftUpperLeg', 'LeftLowerLeg', 'LeftFoot'];
      return {
        ...(p.dryRun ? { dryRun: true } : { id: object.id }),
        name,
        transform,
        bones: armature.bones.length,
        joints: Object.fromEntries(main.flatMap((n) => armature.bones.filter((b) => b.name === n).map((b) => [n, roundVec(world.unpoint(b.position))]))),
        ...(report ? { fitted: report.found } : {}),
        ...withWarnings(report && report.estimated.length > 0 ? [`Not found in the mesh, placed by average proportions: ${report.estimated.join(', ')}. Check them and correct with armature.update_bones.`] : undefined),
      };
    },
  }),

  defineCommand({
    id: 'armature.set_limits',
    title: 'Gelenkgrenzen setzen',
    description:
      'Set how far bones may turn away from their rest pose. Ranges are [lowest, highest] in degrees about the bone\'s own axes: `x` and `z` are the swing (which way the bone leaves its rest direction), `y` the twist about its length; for a turn about one axis these are the angles of pose.set. A hinge has one swing range and [0, 0] for the others, e.g. a knee { bone: "LeftLowerLeg", x: [0, 150], y: [0, 0], z: [0, 0] }. An axis that is not given stays as it is (null frees it); `clear: true` removes all limits of the bone. ' +
      '`preset: "human"` puts the usual limits of a human on every bone that is recognised by its name (also Mixamo, Unreal, Rigify names) - only right when the bone bends about its own X axis as in armature.create_skeleton, so bones with other axes are skipped and listed. ' +
      'Limits are saved with the armature; inverse kinematics (pose.ik) and retargeting keep them, pose.check_limits finds poses beyond them, pose.apply_limits corrects them; pose.set itself is not restricted. Returns the bones with their limits.',
    params: z.object({
      armatureId: armatureRef,
      items: z.array(z.object({ bone: z.string(), x: rangeParam.nullable().optional(), y: rangeParam.nullable().optional(), z: rangeParam.nullable().optional(), clear: z.boolean().optional() })).max(10_000).default([]),
      preset: z.enum(['human']).optional(),
      dryRun: dryRunParam,
    }),
    run(ctx, p) {
      const object = armatureOf(docState(ctx), p.armatureId);
      if (p.items.length === 0 && !p.preset) throw new Error('Give `items` or a `preset`');
      const changes = new Map<string, BoneLimits | null>();
      const skipped: string[] = [];
      if (p.preset) {
        const standard = new Map(standardHuman().bones.map((b) => [b.name, b]));
        const limits = new Map(humanBonesFrom(humanJoints(1.75), { fingers: true, toes: true, eyes: true, jaw: true }).map((b) => [b.name, b.limits]));
        for (const [name, bone] of humanoidMap(object.armature)) {
          const preset = limits.get(name);
          if (!preset) continue;
          // The X axes have to look the same way, or the ranges would mean other movements.
          const [a, b] = [eulerMatrix(bone.rotation), standard.get(name) ? eulerMatrix(standard.get(name)!.rotation) : null];
          if (b && a[0] * b[0] + a[3] * b[3] + a[6] * b[6] < 0.8) skipped.push(bone.name);
          else changes.set(bone.id, preset);
        }
      }
      for (const item of p.items) {
        const bone = requireBone(object.armature, item.bone);
        const next: { -readonly [K in keyof BoneLimits]: BoneLimits[K] } = item.clear ? {} : { ...(changes.get(bone.id) ?? bone.limits) };
        for (const axis of ['x', 'y', 'z'] as const) {
          const range = item[axis];
          if (range === undefined) continue;
          if (range === null) delete next[axis];
          else if (range[0] > range[1]) throw new Error(`Bone "${bone.name}": the ${axis} range [${range.join(', ')}] must go from the lower to the higher angle`);
          else next[axis] = range;
        }
        changes.set(bone.id, Object.keys(next).length > 0 ? next : null);
      }
      const armature = withLimits(object.armature, changes);
      if (!p.dryRun && changes.size > 0) updateDocState(ctx, (s) => withArmature(s, object.id, armature));
      const list = shortList(armature.bones.filter((b) => changes.has(b.id)).map((b) => ({ bone: b.name, limits: b.limits ?? null })), 60);
      return { id: object.id, ...(p.dryRun ? { dryRun: true } : {}), changed: changes.size, bones: list.items, ...(list.more ? { more: list.more } : {}), ...withWarnings(skipped.length > 0 ? [`Not changed, because these bones bend about another axis than the preset assumes: ${skipped.slice(0, 20).join(', ')}. Give their limits in items.`] : undefined) };
    },
  }),

  defineCommand({
    id: 'pose.check_limits',
    title: 'Gelenkgrenzen prüfen',
    description:
      'Find poses that turn bones beyond their joint limits (armature.set_limits): in the static pose, in the saved poses (pose.save) and in clips, sampled every `step` frames. Example: { armatureId: "Human", clips: ["Walk"] }. ' +
      'Returns `ok` and `violations` sorted by how far they go: where (static, pose name, or clip with the worst frame and the frames from-to), bone, axis (x / z = swing, y = twist), angle, limit, over (degrees). Changes nothing; pose.apply_limits corrects them.',
    params: z.object({
      armatureId: armatureRef,
      clips: z.array(z.string()).optional().describe('Clips (ids or names). Default: all clips. [] = none.'),
      static: z.boolean().default(true),
      saved: z.boolean().default(true),
      step: z.number().int().min(1).max(1000).default(1),
      tolerance: z.number().min(0).max(90).default(0.5).describe('Degrees beyond a limit that are not reported.'),
      limit: z.number().int().min(1).max(1000).default(50),
    }),
    history: false,
    run(ctx, p) {
      const state = docState(ctx);
      const object = armatureOf(state, p.armatureId);
      const bones = object.armature.bones.filter((b) => b.limits);
      if (bones.length === 0) throw new Error(`"${object.name}" has no joint limits (armature.set_limits)`);
      const out: (ReturnType<typeof describeViolation> & { in: string; clip?: string; frame?: number; frames?: [number, number] })[] = [];
      const inPose = (where: string, pose: Armature['pose']) => {
        for (const bone of bones) for (const v of limitViolations(bone, pose?.[bone.id], p.tolerance)) out.push({ in: where, ...describeViolation(v) });
      };
      if (p.static) inPose('static pose', object.armature.pose);
      if (p.saved) for (const saved of object.armature.poses ?? []) inPose(`pose "${saved.name}"`, saved.bones);
      const { clips } = read(state);
      const wanted = p.clips ? p.clips.map((c) => viewClip(state, c).clip) : clips;
      let frames = 0;
      for (const clip of wanted) {
        if (!clip.bones?.[object.id]) continue;
        const view = { ...state, animation: clip };
        const worst = new Map<string, { v: LimitViolation; frame: number; from: number; to: number }>();
        for (let frame = 0; frame < clip.frameCount; frame += p.step) {
          frames++;
          const pose = armatureAt(view, object.id, frame).armature.pose;
          for (const bone of bones) for (const v of limitViolations(bone, pose?.[bone.id], p.tolerance)) {
            const key = `${bone.id}:${v.axis}`;
            const old = worst.get(key);
            if (!old) worst.set(key, { v, frame, from: frame, to: frame });
            else worst.set(key, v.over > old.v.over ? { v, frame, from: old.from, to: frame } : { ...old, to: frame });
          }
        }
        for (const w of worst.values()) out.push({ in: 'clip', clip: clip.clip!.name, frame: w.frame, frames: [w.from, w.to], ...describeViolation(w.v) });
      }
      out.sort((a, b) => b.over - a.over);
      return { ok: out.length === 0, total: out.length, bonesWithLimits: bones.length, framesChecked: frames, violations: out.slice(0, p.limit) };
    },
  }),

  defineCommand({
    id: 'pose.apply_limits',
    title: 'Pose in Gelenkgrenzen bringen',
    description:
      'Turn bones that are beyond their joint limits back to the limit: in the static pose, or with `clip` in the rotation keys of that clip (the keys are corrected; between two keys inside the limits the movement stays inside for hinges, check with pose.check_limits). Example: { armatureId: "Human", clip: "Walk" }. Returns the bones (static) or the number of keys changed. dryRun: only the report. One undo step.',
    params: z.object({ armatureId: armatureRef, bones: z.array(z.string()).optional(), clip: clipParam, dryRun: dryRunParam }),
    run(ctx, p) {
      const state = docState(ctx);
      const object = armatureOf(state, p.armatureId);
      const only = bonesOf(object.armature, p.bones);
      const bones = object.armature.bones.filter((b) => b.limits && (!only || only.has(b.id)));
      if (p.clip === undefined) {
        const pose = { ...object.armature.pose };
        const changed: string[] = [];
        for (const bone of bones) {
          const before = pose[bone.id]?.rotation;
          if (!before) continue;
          const rotation = clampEuler(bone, before);
          if (rotation === before) continue;
          pose[bone.id] = { ...pose[bone.id], rotation };
          changed.push(bone.name);
        }
        if (!p.dryRun && changed.length > 0) updateDocState(ctx, (s) => withArmature(s, object.id, withPose(object.armature, pose)));
        return { id: object.id, ...(p.dryRun ? { dryRun: true } : {}), changed };
      }
      const { clip } = viewClip(state, p.clip);
      const tracks = { ...clip.bones?.[object.id] };
      let keys = 0;
      const changed: string[] = [];
      for (const bone of bones) {
        const track = Object.hasOwn(tracks, bone.id) ? tracks[bone.id] : undefined;
        if (!track?.rotation) continue;
        let mine = 0;
        const rotation = track.rotation.map((k) => {
          const value = clampEuler(bone, k.value);
          if (value !== k.value) mine++;
          return value === k.value ? k : { ...k, value };
        });
        if (mine === 0) continue;
        keys += mine;
        changed.push(bone.name);
        tracks[bone.id] = { ...track, rotation };
      }
      if (!p.dryRun && keys > 0) updateDocState(ctx, (s) => replaceClip(s, clip, { ...clip, bones: { ...clip.bones, [object.id]: tracks } }));
      return { id: object.id, ...(p.dryRun ? { dryRun: true } : {}), clip: clip.clip?.name ?? 'Animation', keysChanged: keys, changed };
    },
  }),

  defineCommand({
    id: 'pose.ik',
    title: 'Inverse Kinematik',
    description:
      'Bring hands, feet or any bone to a point: the bones above it turn by themselves (inverse kinematics). Per item `bone` and `target`; with `end: "head"` (default) the JOINT of the bone goes to the target (the wrist for "LeftHand", the ankle for "LeftFoot") and the `chain` bones above it turn (default 2: upper and lower arm); with `end: "tail"` its tip goes there and the bone itself is part of the chain. ' +
      'A chain of 2 is solved exactly; `pole` is a point that elbow or knee points towards (without it the limb keeps the plane it bends in, or that of its hinge). Longer chains (spine, tail, tentacle) use FABRIK, or `solver: "ccd"`. Joint limits are kept (`limits: false` ignores them). ' +
      '`rotation` is what the bone itself does with end "head": "follow" (default, keeps its pose relative to the bone above), "keep" (keeps its direction in space: a foot stays flat), or Euler degrees in `space`. ' +
      'Without a frame the STATIC pose changes. `frame` keys the pose on one frame of the active clip. `range: [from, to]` bakes rotation keys on those frames: `target` may then be a list of { frame, position } (linear in between), or `targetObject` (an object that is followed, e.g. a door handle), or neither: the bone is held where it is at the first frame (plant a foot). `blend` frames at both ends fade into the motion there. ' +
      'Example: { armatureId: "Human", items: [{ bone: "LeftHand", target: [0.3, 1.2, 0.4], pole: [0.5, 0.8, -0.5] }], space: "world" }. ' +
      'Returns per item error (meters left to the target), reached, limited (bones at a limit), tooFar. dryRun: only the report. One undo step.',
    params: z.object({
      armatureId: armatureRef,
      items: z
        .array(
          z.object({
            bone: z.string(),
            end: z.enum(['head', 'tail']).default('head'),
            chain: z.number().int().min(1).max(200).optional().describe('How many bones turn. Default 2.'),
            target: z.union([vec3, z.array(z.object({ frame: z.number().min(0), position: vec3 })).min(1).max(100_000)]).optional(),
            targetObject: z.string().optional().describe('An object (id or name) whose origin is the target.'),
            pole: vec3.optional(),
            rotation: z.union([z.enum(['follow', 'keep']), vec3]).default('follow'),
            solver: z.enum(ikSolvers).default('auto'),
          }),
        )
        .min(1)
        .max(100),
      space: spaceParam,
      frame: frameParam.optional(),
      range: z.tuple([frameParam, frameParam]).optional(),
      blend: z.number().int().min(0).max(10_000).default(0).describe('With range: frames over which the change fades in and out at its ends.'),
      limits: z.boolean().default(true),
      tolerance: z.number().positive().max(1).default(0.0005).describe('Meters from the target that count as reached.'),
      dryRun: dryRunParam,
    }),
    async run(ctx, p) {
      const state = docState(ctx);
      const object = armatureOf(state, p.armatureId);
      if (p.frame !== undefined && p.range) throw new Error('Give either `frame` or `range`');
      if (p.range && p.range[1] < p.range[0]) throw new Error('`range` must go from the earlier to the later frame');
      const items = p.items.map((item) => {
        const bone = requireBone(object.armature, item.bone);
        const longest = longestChain(object.armature, bone.id, item.end);
        const chain = item.chain ?? Math.min(2, longest);
        if (chain > longest || longest === 0) throw new Error(`"${bone.name}" has only ${longest} bone(s) that can turn for this (chain ${chain})`);
        if (item.end === 'tail' && item.rotation !== 'follow') throw new Error(`"${bone.name}": \`rotation\` only works with end "head"`);
        if (item.target && item.targetObject) throw new Error(`"${bone.name}": give either \`target\` or \`targetObject\``);
        const path = Array.isArray(item.target?.[0]) || typeof item.target?.[0] === 'number' ? null : ([...(item.target ?? [])] as { frame: number; position: Vec3 }[]).sort((a, b) => a.frame - b.frame);
        if (path && path.length > 0 && !p.range) throw new Error('A target with frames needs `range`');
        if (!item.target && !item.targetObject && !p.range) throw new Error(`"${bone.name}" needs a \`target\` or \`targetObject\``);
        return { ...item, chain, bone, path: path && path.length > 0 ? path : null, fixed: typeof item.target?.[0] === 'number' ? (item.target as Vec3) : null, object: item.targetObject === undefined ? null : resolveObjectId(state, item.targetObject) };
      });

      /** Where the end of an item's chain is in the pose, armature space. */
      const endOf = (armature: Armature, item: (typeof items)[number]): Vec3 => {
        const i = armature.bones.findIndex((b) => b.id === item.bone.id);
        const at = poseMatrices(armature).subarray(i * MAT, i * MAT + MAT);
        return boneEnds(at, armature.bones[i])[item.end];
      };
      const start = p.range ? armatureAt(state, object.id, p.range[0]) : object;
      // Held in the world, so that a foot stays planted while the armature object moves on.
      const held = items.map((item) => spaceOf('world', start.transform).unpoint(endOf(start.armature, item)));

      const solveAt = (frame: number | null) => {
        const shown = frame === null ? state : animatedState(state, frame);
        const own = shown.objects[object.id] as typeof object;
        const space = spaceOf(p.space, own.transform);
        const world = spaceOf('world', own.transform);
        const results: IkResult[] = [];
        let armature: Armature = own.armature;
        items.forEach((item, i) => {
          let target: Vec3;
          if (item.object !== null) target = world.point(shown.objects[item.object].transform.position);
          else if (item.fixed) target = space.point(item.fixed);
          else if (item.path) {
            const next = item.path.findIndex((k) => k.frame >= frame!);
            const [a, b] = next === 0 ? [item.path[0], item.path[0]] : next < 0 ? [item.path.at(-1)!, item.path.at(-1)!] : [item.path[next - 1], item.path[next]];
            target = space.point(a === b ? a.position : mix(a.position, b.position, (frame! - a.frame) / (b.frame - a.frame)));
          } else target = world.point(held[i]);
          const result = solveIk({
            armature, bone: item.bone.id, end: item.end, chain: item.chain, target, ...(item.pole ? { pole: space.point(item.pole) } : {}),
            solver: item.solver, limits: p.limits, tolerance: p.tolerance, endRotation: typeof item.rotation === 'string' ? item.rotation : space.rotation(eulerMatrix(item.rotation)),
          });
          armature = { ...armature, pose: { ...armature.pose, ...result.pose } };
          results.push(result);
        });
        return { armature, results, before: own.armature };
      };
      const name = (id: string) => object.armature.bones.find((b) => b.id === id)!.name;
      const reportOf = (i: number, r: IkResult) => ({ bone: items[i].bone.name, chain: r.chain.map(name), solver: r.solver, error: round4(r.error), reached: r.error <= p.tolerance * 1.001, ...(r.limited.length > 0 ? { limited: r.limited.map(name) } : {}), ...(r.tooFar ? { tooFar: true } : {}) });

      if (!p.range) {
        const { results } = solveAt(p.frame ?? null);
        // A bone may be in several chains; the last result has it as it ends up.
        const pose: Record<string, BonePose> = Object.assign({}, ...results.map((r) => r.pose));
        if (!p.dryRun) setPose.run(ctx, { armatureId: object.id, ...(p.frame !== undefined ? { frame: p.frame } : {}), items: Object.entries(pose).map(([bone, v]) => ({ bone, rotation: v.rotation })) });
        return { id: object.id, ...(p.dryRun ? { dryRun: true } : {}), ...(p.frame !== undefined ? { frame: p.frame } : {}), items: results.map((r, i) => reportOf(i, r)) };
      }

      const [from, to] = p.range;
      const samples = new Map<string, PoseSample[]>();
      const worst = items.map(() => null as { result: IkResult; frame: number } | null);
      const missed = items.map(() => 0);
      await longWork(ctx, 'other', 'pose.ik', to - from + 1, (i) => {
        const frame = from + i;
        const { armature, results, before } = solveAt(frame);
        const edge = Math.min(i, to - frame);
        const weight = p.blend > 0 && edge < p.blend ? edge / p.blend : 1;
        for (const id of new Set(results.flatMap((r) => Object.keys(r.pose)))) {
          let list = samples.get(id);
          if (!list) samples.set(id, (list = []));
          list.push({ frame, pose: mixPose(before.pose?.[id], armature.pose?.[id], weight) });
        }
        results.forEach((r, k) => {
          if (r.error > p.tolerance) missed[k]++;
          if (!worst[k] || r.error > worst[k]!.result.error) worst[k] = { result: r, frame };
        });
      });
      const clip = viewClip(state, undefined).clip;
      const next = withBakedBones(clip, object, samples, fineKeys, ['rotation']);
      if (!p.dryRun) updateDocState(ctx, (s) => ({ ...s, animation: next }));
      return {
        id: object.id,
        ...(p.dryRun ? { dryRun: true } : {}),
        range: p.range,
        keys: keysOf(next, object.id, samples.keys()),
        items: worst.map((w, i) => ({ ...reportOf(i, w!.result), worstFrame: w!.frame, framesMissed: missed[i] })),
        ...(rangeWarning(next, to).warnings ? withWarnings(rangeWarning(next, to).warnings) : {}),
      };
    },
  }),
].map((c): AnyCommand => ({ ...c, formats: FREE_ONLY }));

/** Bones a Unity humanoid needs that the armature does not have. */
export const missingHumanBones = (armature: Armature): string[] => {
  const map = humanoidMap(armature);
  return requiredHumanBones.filter((n) => !map.has(n));
};
