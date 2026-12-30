// Simple physics written as keys: falling, swinging, ropes and cloth. The simulation runs in the call and is gone
// afterwards; what stays are ordinary keys that every export understands.
import { z } from 'zod';
import { animatedState, boneTracksOf, defaultAnimation, withTracks, worldTransformAt } from '../animation';
import { collisionWarnings, withWrites } from '../animWrites';
import { surfaceOf, requireMeshes, type Surface } from '../cloth/surface';
import { createTube } from '../mesh/tube';
import { transformMatrix } from '../modifiers/boolean';
import { initModifiers } from '../modifiers/evaluate';
import { boundsOfPoints } from '../motion/sample';
import { everyFrameNote, isAnimated, writeMotion } from '../parentKeys';
import { BoneFitter, controlWeights, spreadPoints, waysFrom, type Influence, type Placement } from '../physics/boneFit';
import { aimChain, pathLength, resample, sagging } from '../physics/chain';
import { closeLoop, Particles, type Goals, type Link } from '../physics/particles';
import { bodyShape, RigidWorld, type BodyState } from '../physics/rigid';
import { REFS_HINT, resolveGroupId, resolveObjectId, resolveObjectIds } from '../refs';
import { bakedTrack, type KeyTolerance, type PoseSample } from '../rig/bakeKeys';
import { addBones, spaceOf } from '../rig/edit';
import { requireBone } from '../rig/model';
import { boneEnds, invert, MAT, mul, poseMatrices, transformPoint } from '../rig/pose';
import { poseBetween } from '../rig/poseEdit';
import { add, axisAngle, cross, distance, length, mul3, sub, unit } from '../rig/rotation';
import { packInfluences } from '../rig/weights';
import { seededRandom } from '../scatter/random';
import { newId, own, uniqueName } from '../state';
import { matrixEuler, rotateAbout, type Mat3 } from '../transformMath';
import type { AnimWrite, BonePose, DocState, MeshWeights, SceneObject, Transform, Vec3 } from '../types';
import { commit, rangeWarning, targets } from './anim';
import { armatureAt, armatureOf, dryRunParam, frameParam, keysOf, longWork, round3, round4, roundVec, shortList, withBakedBones, type ArmatureObject } from './figureShared';
import { defineCommand, docState, updateDocState, vec3, withWarnings, type AnyCommand, type CommandContext } from './registry';
import { checkBindable, skinCommands, withWeights } from './skin';

const G = 9.81;
const RAD = Math.PI / 180;
const bind = skinCommands.find((c) => c.id === 'skin.bind')!;

const fromParam = frameParam.default(0).describe('First frame; the motion starts from how things stand there.');
const toParam = frameParam.optional().describe('Last frame. Default: the last frame of the animation (anim.set_range), with `loop` the frame after it, which closes the loop.');
const gravityParam = z.number().min(0).max(1000).default(G).describe('Downwards, m/s².');
const collidersParam = z.array(z.string()).default([]).describe(`Objects that are in the way: ${REFS_HINT}.`);
const groundParam = z.number().nullable();
const windParam = vec3.default([0, 0, 0]).describe('World, m/s: 2 = light breeze, 8 = fresh wind.');
const gustsParam = z.number().min(0).max(1).default(0.3).describe('How much the wind changes.');
const seedParam = z.number().int().min(0).max(1_000_000).default(1).describe('Another number gives another variation; the same one always the same result.');
const loopParam = z.boolean().default(false).describe('The motion ends as it began: it is simulated for one round before, and the remaining gap is spread over the frames.');

function rangeOf(state: DocState, p: { fromFrame: number; toFrame?: number; loop?: boolean }): { from: number; to: number; fps: number } {
  const clip = state.animation ?? defaultAnimation();
  const to = p.toFrame ?? (p.loop ? clip.frameCount : clip.frameCount - 1);
  if (to <= p.fromFrame) throw new Error(`The last frame (${to}) must be after the first (${p.fromFrame})`);
  return { from: p.fromFrame, to, fps: clip.fps };
}

/** Whether what is seen of an object changes with the frame. */
function moves(state: DocState, id: string): boolean {
  if (isAnimated(state, id)) return true;
  const armature = state.objects[id].skin?.armatureId;
  return armature !== undefined && (isAnimated(state, armature) || Object.keys(boneTracksOf(state.animation ?? defaultAnimation(), armature) ?? {}).length > 0);
}

/** The surfaces of obstacles at a frame; those that stand still are built once. */
function obstacles(state: DocState, refs: readonly string[], frame: number, not: readonly string[]): { at: (frame: number) => Surface[]; moving: string[] } {
  if (refs.length === 0) return { at: () => [], moving: [] };
  const ids = requireMeshes(state, resolveObjectIds(state, refs).filter((id) => !not.includes(id)), 'an obstacle');
  const moving = ids.filter((id) => moves(state, id));
  const still = ids.filter((id) => !moving.includes(id));
  const fixed = still.length > 0 ? [surfaceOf(animatedState(state, frame), still).surface] : [];
  let last: { frame: number; surfaces: Surface[] } | null = null;
  return {
    moving,
    at(f) {
      if (moving.length === 0) return fixed;
      if (last?.frame !== f) last = { frame: f, surfaces: [...fixed, surfaceOf(animatedState(state, f), moving).surface] };
      return last.surfaces;
    },
  };
}

const holderParam = z
  .object({ object: z.string().describe('Object id or name.'), bone: z.string().optional().describe('When the object is an armature: the bone.') })
  .describe('Something whose motion it follows, e.g. { object: "Ship" } or { object: "Human", bone: "UpperChest" }.');

/** How far something has moved since `start`: a matrix that takes points of then to where they are at a frame. */
function follower(state: DocState, holder: z.infer<typeof holderParam>, start: number, what: readonly string[] = []): (frame: number) => ArrayLike<number> {
  const id = resolveObjectId(state, holder.object);
  if (what.includes(id)) throw new Error(`"${state.objects[id].name}" cannot hold itself`);
  let index = -1;
  if (holder.bone !== undefined) {
    const { armature } = armatureOf(state, id);
    const bone = requireBone(armature, holder.bone);
    index = armature.bones.indexOf(bone);
  }
  const placeAt = (frame: number): ArrayLike<number> => {
    const world = transformMatrix(worldTransformAt(state, id, frame));
    return index < 0 ? world : mul(world, poseMatrices(armatureAt(state, id, frame).armature).subarray(index * MAT, index * MAT + MAT));
  };
  const back = invert(placeAt(start));
  if (!back) throw new Error(`"${state.objects[id].name}" has a scale of 0`);
  let last: { frame: number; m: ArrayLike<number> } | null = null;
  return (frame) => {
    if (last?.frame !== frame) last = { frame, m: mul(placeAt(frame), back) };
    return last.m;
  };
}

interface Run {
  from: number;
  to: number;
  loop: boolean;
  settle: number;
  pins: (frame: number) => Float64Array;
  surfaces: (frame: number) => Surface[];
  goals?: (frame: number) => Goals;
}

/** Simulates and returns the points at every frame from `from` to `to`. */
async function record(ctx: CommandContext, title: string, sims: readonly { particles: Particles; run: Run }[]): Promise<Float64Array[][]> {
  const out = sims.map((): Float64Array[] => []);
  const { from, to, loop, settle } = sims[0].run;
  const round = Array.from({ length: to - from }, (_, i) => from + 1 + i);
  const steps = [...Array.from({ length: settle }, () => ({ frame: from, keep: false })), ...(loop ? round.map((frame) => ({ frame, keep: false })) : []), ...round.map((frame) => ({ frame, keep: true }))];
  const first = steps.length - round.length;
  await longWork(ctx, 'other', title, steps.length, (i) => {
    const { frame, keep } = steps[i];
    sims.forEach(({ particles, run }, k) => {
      if (i === first) out[k].push(particles.points.slice());
      particles.advance(run.pins(frame), run.surfaces(frame), run.goals?.(frame));
      if (keep) out[k].push(particles.points.slice());
    });
  });
  if (out.some((frames) => frames.some((f) => f.some((v) => !Number.isFinite(v))))) throw new Error('The simulation became unstable; use less wind or gravity');
  return loop ? out.map(closeLoop) : out;
}

const pointAt = (all: ArrayLike<number>, i: number): Vec3 => [all[i * 3], all[i * 3 + 1], all[i * 3 + 2]];
const spread = (points: readonly Vec3[]): Float64Array => Float64Array.from(points.flat());
const upper = (m: ArrayLike<number>): Mat3 => [m[0], m[1], m[2], m[4], m[5], m[6], m[8], m[9], m[10]];

/** Arithmetic-geometric mean: the exact period of a pendulum that swings far. */
function agm(a: number, b: number): number {
  for (let k = 0; k < 40; k++) [a, b] = [(a + b) / 2, Math.sqrt(a * b)];
  return a;
}

/** Writes world poses of objects (one per frame) as position and rotation keys. */
function writeObjects(ctx: CommandContext, state: DocState, ids: readonly string[], range: { from: number; to: number }, unit: boolean, poseAt: (id: string, i: number) => Transform, tolerance: KeyTolerance, by: string, dryRun: boolean) {
  const animation = state.animation ?? defaultAnimation();
  const channels = ['position', 'rotation'] as const;
  const frames = Array.from({ length: range.to - range.from + 1 }, (_, i) => range.from + i);
  const { entries, every } = writeMotion(state, ids, {
    from: range.from,
    to: range.to,
    unit,
    channels,
    posesAt: (id) => ({ frames, poses: frames.map((_, i) => poseAt(id, i)) }),
    write(id, local) {
      const samples = local.frames.map((frame, i): PoseSample => ({ frame, pose: local.poses[i] }));
      return bakedTrack(samples, tolerance, own(animation.tracks, id), state.objects[id].transform, channels);
    },
  });
  const written = withTracks(animation, entries);
  const fresh = ids.flatMap((id) => channels.map((channel): AnimWrite => ({ id, channel, from: range.from, to: range.to, by })));
  const warnings = [
    ...collisionWarnings(state, animation, fresh, 'replaced', (w) => own(written.tracks, w.id)?.[w.channel as 'position' | 'rotation']),
    ...everyFrameNote(state, every),
    ...(rangeWarning(written, range.to).warnings ?? []),
  ];
  if (!dryRun) commit(ctx, withWrites(written, fresh));
  const keys = entries.reduce((sum, [, t]) => sum + (t.position?.length ?? 0) + (t.rotation?.length ?? 0), 0);
  return { keys, warnings };
}

const toleranceParam = z.number().min(0).max(0.1).default(0.001).describe('Keys are left out where the motion stays this close (meters) without them; 0 = a key on every frame.');
/** Turns count by what they move over a hand's breadth. */
const toleranceOf = (meters: number): KeyTolerance => ({ position: meters, degrees: meters * 200, scale: meters });

/** From a first bone down to where the chain ends or `end`. */
function chainFrom(object: ArmatureObject, first: string, end: string | undefined): number[] {
  const { bones } = object.armature;
  const start = requireBone(object.armature, first);
  if (end !== undefined) {
    const chain: number[] = [];
    for (let bone = requireBone(object.armature, end); ; ) {
      chain.unshift(bones.indexOf(bone));
      if (bone === start) return chain;
      const parent = bones.find((b) => b.id === bone.parentId);
      if (!parent) throw new Error(`"${end}" is not below "${first}"`);
      bone = parent;
    }
  }
  const chain = [bones.indexOf(start)];
  for (;;) {
    const last = bones[chain[chain.length - 1]];
    const children = bones.filter((b) => b.parentId === last.id);
    if (children.length === 0) return chain;
    if (children.length > 1) throw new Error(`The chain branches at "${last.name}" (${children.map((b) => b.name).join(', ')}): give the last bone with \`endBone\`, or list the branches in \`bones\``);
    chain.push(bones.indexOf(children[0]));
  }
}

export const physicsCommands: readonly AnyCommand[] = [
  defineCommand({
    id: 'physics.drop',
    title: 'Fallen lassen',
    description:
      'Let objects fall, bounce, tumble and come to rest, and write the motion as keys (position, rotation). Mass and balance come from the volume of each mesh (same density for all); objects also hit each other and the `colliders`, which stand still as they are at `fromFrame`. Objects fall from where they stand at `fromFrame`, optionally thrown with `velocity` and `spin`. ' +
      'An object counts as solid with its real shape; contacts are taken at vertices, so two edges that cross each other between vertices can sink in a little. ' +
      'Example: { ids: ["Crate*"], colliders: ["Table"], bounce: 0.2, randomSpin: 90, toFrame: 72 }. Returns per object the final place, the frame at which it came to rest (`restFrame`, null = still moving at the end), and the number of keys. Existing position and rotation keys in the range are replaced. dryRun: only the report. One undo step.',
    params: z.object({
      ids: z.array(z.string()).optional().describe(`What falls: ${REFS_HINT}. Default (without groupId): the selection.`),
      groupId: z.string().optional().describe('All objects in this group fall, each by itself.'),
      fromFrame: fromParam,
      toFrame: toParam,
      ground: groundParam.default(0).describe('Height of an endless floor; null = none.'),
      colliders: collidersParam,
      velocity: vec3.default([0, 0, 0]).describe('Speed at the start, world m/s.'),
      spin: vec3.default([0, 0, 0]).describe('Turning at the start, degrees per second about the world axes.'),
      randomVelocity: z.number().min(0).max(100).default(0).describe('Extra speed in a random direction per object, up to this (m/s).'),
      randomSpin: z.number().min(0).max(3600).default(0).describe('Extra turning per object, up to this (degrees per second).'),
      seed: seedParam,
      bounce: z.number().min(0).max(1).default(0.3).describe('0 = lands dead, 1 = rubber ball without loss.'),
      friction: z.number().min(0).max(2).default(0.5),
      gravity: gravityParam,
      tolerance: toleranceParam,
      dryRun: dryRunParam,
    }),
    async run(ctx, p) {
      await initModifiers().catch(() => {});
      const state = docState(ctx);
      const ids = requireMeshes(state, targets(state, p.ids, p.groupId), 'dropped');
      if (ids.length > 200) throw new Error(`${ids.length} objects are too many to simulate at once (at most 200)`);
      for (const id of ids) if (state.objects[id].skin) throw new Error(`"${state.objects[id].name}" is moved by an armature; it cannot fall by itself`);
      const range = rangeOf(state, p);
      const now = animatedState(state, range.from);
      const walls = obstacles(state, p.colliders, range.from, ids);
      const random = seededRandom(p.seed);
      const any = (most: number): Vec3 => {
        const v: Vec3 = [random() * 2 - 1, random() * 2 - 1, random() * 2 - 1];
        const f = (most * random()) / (length(v) || 1);
        return [v[0] * f, v[1] * f, v[2] * f];
      };
      const shapes = ids.map((id) => bodyShape(surfaceOf(now, [id]).surface));
      const start = ids.map(() => ({ velocity: add(p.velocity, any(p.randomVelocity)), spin: add(p.spin, any(p.randomSpin)).map((v) => v * RAD) as Vec3 }));
      const surfaces = walls.at(range.from);
      const inside = ids.filter((_, i) =>
        shapes[i].points.some((r) => {
          const q = add(shapes[i].center, r);
          if (p.ground !== null && q[1] < p.ground - 0.001) return true;
          return [...surfaces, ...shapes.filter((_, k) => k !== i).map((s) => s.surface)].some((s) => (s.nearest(q, 0.2)?.signed ?? 0) < -0.001);
        }),
      );
      const world = new RigidWorld(shapes, start, { gravity: [0, -p.gravity, 0], bounce: p.bounce, friction: p.friction, ...(p.ground !== null ? { groundY: p.ground } : {}), obstacles: surfaces, fps: range.fps });
      const track: BodyState[][] = [world.states];
      await longWork(ctx, 'other', 'physics.drop', range.to - range.from, () => {
        world.advance();
        track.push(world.states);
      });
      const poseAt = (id: string, i: number): Transform => {
        const k = ids.indexOf(id);
        const body = track[i][k];
        const turned = rotateAbout(now.objects[id].transform, shapes[k].center, body.turn);
        return { ...turned, position: roundVec(add(turned.position, sub(body.position, shapes[k].center)), 6) };
      };
      const { keys, warnings } = writeObjects(ctx, state, ids, range, false, poseAt, toleranceOf(p.tolerance), 'physics.drop', p.dryRun);
      const names = (list: readonly string[]) => shortList(list.map((id) => state.objects[id].name), 5).items.join(', ');
      const objects = ids.map((id, k) => {
        const last = track[track.length - 1][k];
        let rest = track.length - 1;
        while (rest > 0 && distance(track[rest - 1][k].position, last.position) < 1e-4 && track[rest - 1][k].turn.every((v, i) => Math.abs(v - last.turn[i]) < 1e-3)) rest--;
        const end = poseAt(id, track.length - 1);
        return { id, name: state.objects[id].name, position: roundVec(end.position), rotation: roundVec(end.rotation, 2), restFrame: rest === track.length - 1 ? null : range.from + rest };
      });
      const moving = objects.filter((o) => o.restFrame === null);
      if (inside.length > 0) warnings.push(`${names(inside)}: already inside the floor, a collider or another falling object at frame ${range.from}, so it is pushed out. Give it some room.`);
      if (walls.moving.length > 0) warnings.push(`${names(walls.moving)}: animated colliders are taken as they stand at frame ${range.from}.`);
      if (moving.length > 0) warnings.push(`${names(moving.map((o) => o.id))}: still moving at frame ${range.to}; use a later toFrame to let it come to rest.`);
      const list = shortList(objects);
      return { ...(p.dryRun ? { dryRun: true } : {}), fromFrame: range.from, toFrame: range.to, objects: list.items, ...(list.more ? { more: list.more } : {}), keys, ...withWarnings(warnings.length > 0 ? warnings : undefined) };
    },
  }),

  defineCommand({
    id: 'physics.pendulum',
    title: 'Pendeln lassen',
    description:
      'Let something swing like a pendulum and write the motion as keys: a lamp, a sign, a swing (`ids`, moved as one unit about `pivot`), or a bone (`armatureId` + `bone`, about its head, on top of its animation: an earring, a tail, a dangling arm). How it stands at `fromFrame` is the middle of the swing. ' +
      'The time of a swing follows from the distance between the pivot and the middle of the objects (`length` or `period` set it directly), also for wide swings. `loop: true` fits a whole number of swings into the range so that it repeats without a jump (`swings` sets how many). ' +
      'Example: { ids: ["Lamp"], pivot: [0, 2.6, 0], angle: 15, axis: [1, 0, 0], loop: true } or { armatureId: "Human", bone: "LeftLowerArm", angle: 20, damping: 0.8 }. Returns period, number of swings and keys. dryRun: only the report. One undo step.',
    params: z.object({
      ids: z.array(z.string()).optional().describe(`Objects that swing as one: ${REFS_HINT}. Default (without armatureId): the selection.`),
      armatureId: z.string().optional(),
      bone: z.string().optional(),
      pivot: vec3.optional().describe('Where it hangs, world. Default: the middle of the top of the objects.'),
      axis: vec3.default([0, 0, 1]).describe('The horizontal world axis it turns about: [0, 0, 1] = left and right, [1, 0, 0] = back and forth.'),
      angle: z.number().min(-170).max(170).default(20).describe('How far it swings out, degrees.'),
      start: z.enum(['side', 'middle']).default('side').describe('side: let go at `angle`. middle: starts hanging down with a push, so it joins the pose before without a jump.'),
      length: z.number().positive().max(10_000).optional().describe('Length of the pendulum in meters.'),
      period: z.number().positive().max(1000).optional().describe('Seconds for one swing there and back; instead of `length`.'),
      damping: z.number().min(0).max(20).default(0).describe('How fast it calms down, per second: 0.3 = slowly, 2 = within a second or two.'),
      loop: z.boolean().default(false).describe('A whole number of swings (without damping).'),
      swings: z.number().int().min(1).max(10_000).optional().describe('With loop: how many.'),
      fromFrame: fromParam,
      toFrame: toParam,
      gravity: gravityParam,
      tolerance: toleranceParam,
      dryRun: dryRunParam,
    }),
    async run(ctx, p) {
      await initModifiers().catch(() => {});
      const state = docState(ctx);
      if ((p.armatureId === undefined) !== (p.bone === undefined)) throw new Error('A bone needs both `armatureId` and `bone`');
      if (p.armatureId !== undefined && (p.ids || p.pivot)) throw new Error('A bone swings about its head: `ids` and `pivot` are for objects');
      if (p.loop && p.damping > 0) throw new Error('A swing that calms down does not repeat: use `loop` without `damping`');
      if (p.swings !== undefined && !p.loop) throw new Error('`swings` needs `loop: true`');
      if (p.length !== undefined && p.period !== undefined) throw new Error('Give `length` or `period`, not both');
      if (p.angle === 0) throw new Error('`angle` must not be 0');
      if (length(p.axis) < 1e-9) throw new Error('`axis` has no direction');
      const range = rangeOf(state, p);
      const axis = unit(p.axis);
      const now = animatedState(state, range.from);

      let pivot: Vec3;
      let arm: number;
      let ids: string[] = [];
      let object: ArmatureObject | null = null;
      let index = -1;
      if (p.armatureId !== undefined) {
        object = armatureOf(state, p.armatureId);
        const bone = requireBone(object.armature, p.bone!);
        index = object.armature.bones.indexOf(bone);
        const shown = now.objects[object.id] as ArmatureObject;
        const ends = boneEnds(poseMatrices(shown.armature).subarray(index * MAT, index * MAT + MAT), bone);
        const m = transformMatrix(shown.transform);
        pivot = transformPoint(m, ends.head);
        arm = distance(pivot, transformPoint(m, ends.tail));
      } else {
        ids = targets(state, p.ids, undefined);
        const solid = ids.filter((id) => !state.objects[id].armature && !state.objects[id].empty && !state.objects[id].instances && state.objects[id].mesh.faces.length > 0);
        const box = solid.length > 0 ? boundsOfPoints((function* () { const { points } = surfaceOf(now, solid).surface; for (let i = 0; i < points.length / 3; i++) yield pointAt(points, i); })()) : null;
        if (!box && !p.pivot) throw new Error('These objects have no faces, so give the `pivot`');
        pivot = p.pivot ?? [(box!.min[0] + box!.max[0]) / 2, box!.max[1], (box!.min[2] + box!.max[2]) / 2];
        const middle: Vec3 = box ? [(box.min[0] + box.max[0]) / 2, (box.min[1] + box.max[1]) / 2, (box.min[2] + box.max[2]) / 2] : now.objects[ids[0]].transform.position;
        arm = distance(pivot, middle);
      }
      const most = Math.abs(p.angle) * RAD;
      const shape = agm(1, Math.cos(most / 2));
      const seconds = (range.to - range.from) / range.fps;
      if (p.period === undefined && !p.swings && !((p.length ?? arm) > 1e-6 && p.gravity > 0)) throw new Error('The pivot is in the middle of the objects (or there is no gravity), so the time of a swing is unknown: give `length` or `period`');
      const natural = p.period ?? (2 * Math.PI * Math.sqrt((p.length ?? arm) / p.gravity)) / shape;
      const swings = p.loop ? (p.swings ?? Math.max(1, Math.round(seconds / natural))) : seconds / natural;
      const period = p.loop ? seconds / swings : natural;
      const k = ((2 * Math.PI) / (period * shape)) ** 2;

      // Runge-Kutta with small steps for angle and speed.
      const sign = Math.sign(p.angle);
      let [a, w] = p.start === 'side' ? [most * sign, 0] : [0, 2 * Math.sqrt(k) * Math.sin(most / 2) * sign];
      const parts = Math.max(16, Math.ceil(400 / (period * range.fps)));
      const h = 1 / range.fps / parts;
      const pull = (x: number, v: number) => -k * Math.sin(x) - 2 * p.damping * v;
      const angles = [a];
      for (let f = range.from; f < range.to; f++) {
        for (let s = 0; s < parts; s++) {
          const [a1, w1] = [w, pull(a, w)];
          const [a2, w2] = [w + (h / 2) * w1, pull(a + (h / 2) * a1, w + (h / 2) * w1)];
          const [a3, w3] = [w + (h / 2) * w2, pull(a + (h / 2) * a2, w + (h / 2) * w2)];
          const [a4, w4] = [w + h * w3, pull(a + h * a3, w + h * w3)];
          a += (h / 6) * (a1 + 2 * a2 + 2 * a3 + a4);
          w += (h / 6) * (w1 + 2 * w2 + 2 * w3 + w4);
        }
        angles.push(a);
      }
      if (p.loop) angles[angles.length - 1] = angles[0];

      const result = { pivot: roundVec(pivot), period: round4(period), swings: round3(swings), lastAngle: round3(angles[angles.length - 1] / RAD) };
      const head = { ...(p.dryRun ? { dryRun: true } : {}), fromFrame: range.from, toFrame: range.to, ...result };
      if (object) {
        const bone = object.armature.bones[index];
        const parent = object.armature.bones.findIndex((b) => b.id === bone.parentId);
        const samples = angles.map((angle, i): PoseSample => {
          const frame = range.from + i;
          const { armature, transform } = armatureAt(state, object.id, frame);
          const all = poseMatrices(armature);
          const now = Array.from(all.subarray(index * MAT, index * MAT + MAT));
          // The world axis in the space of the armature.
          const back = invert(transformMatrix({ ...transform, position: [0, 0, 0], scale: [1, 1, 1] }))!;
          const turned = mul3(axisAngle(unit(transformPoint(back, axis)), angle), upper(now));
          for (let r = 0; r < 3; r++) for (let c = 0; c < 3; c++) now[r * 4 + c] = turned[r * 3 + c];
          const { [bone.id]: _own, ...others } = armature.pose ?? {};
          const base = poseMatrices(armature, parent < 0 ? {} : others).subarray(index * MAT, index * MAT + MAT);
          return { frame, pose: { rotation: roundVec(poseBetween(base, now).rotation, 6) } };
        });
        const clip = state.animation ?? defaultAnimation();
        const next = withBakedBones(clip, object, new Map([[bone.id, samples]]), toleranceOf(p.tolerance), ['rotation']);
        if (!p.dryRun) commit(ctx, next);
        return { ...head, id: object.id, bone: bone.name, keys: keysOf(next, object.id, [bone.id]), ...rangeWarning(next, range.to) };
      }
      const { keys, warnings } = writeObjects(ctx, state, ids, range, true, (id, i) => rotateAbout(now.objects[id].transform, pivot, axisAngle(axis, angles[i])), toleranceOf(p.tolerance), 'physics.pendulum', p.dryRun);
      return { ...head, ids, keys, ...withWarnings(warnings.length > 0 ? warnings : undefined) };
    },
  }),

  defineCommand({
    id: 'physics.rope',
    title: 'Seil simulieren',
    description:
      'Simulate ropes, chains, cables, hair, tails, ribbons and write the motion as bone keys. Two ways: ' +
      '(1) `points`: makes a new rope - a round tube with an armature of `segments` bones bound to it - along these world points; with exactly two points and `length` it hangs through between them. ' +
      '(2) `armatureId` + `bones`: existing chains of bones, each given by its first bone and followed to its end (several strands at once; a chain that branches needs `endBone`). The first joint follows the animation of the skeleton, the rest swings behind; `stiffness` pulls it back to the animated pose. ' +
      '`hold`: which ends are held; a held end follows `startHolder` / `endHolder` when given. `colliders` may be animated (the body for hair). Bones keep their length; pieces of a strand do not hit each other. Example: { points: [[0,3,0],[2,3,0]], length: 2.6, radius: 0.02, hold: "both", wind: [0,0,4] } or { armatureId: "Human", bones: ["Tail1"], colliders: ["Body"], stiffness: 2 }. ' +
      'Returns the ids, the keys and the lowest point. dryRun: only the report. One undo step.',
    params: z.object({
      points: z.array(vec3).min(2).max(1000).optional(),
      length: z.number().positive().max(10_000).optional().describe('With two points: length of the rope in meters, at least their distance.'),
      radius: z.number().positive().max(100).default(0.02).describe('Of the rope, and the distance bones keep from colliders (meters).'),
      segments: z.number().int().min(2).max(200).default(16).describe('Bones of a new rope.'),
      sides: z.number().int().min(3).max(64).default(8).describe('Sides of the tube.'),
      name: z.string().min(1).optional(),
      groupId: z.string().nullable().default(null),
      materialId: z.string().nullable().default(null),
      armatureId: z.string().optional(),
      bones: z.array(z.string()).min(1).max(200).optional().describe('First bone of every strand.'),
      endBone: z.string().optional().describe('Last bone, with a single strand.'),
      hold: z.enum(['start', 'both', 'none']).default('start'),
      startHolder: holderParam.optional(),
      endHolder: holderParam.optional(),
      stiffness: z.number().min(0).max(20).default(0).describe('Springs back to the animated shape, as swings per second: 0 = limp, 1 = heavy tail that sags, 3 = springy hair, 10 = nearly rigid.'),
      bending: z.number().min(0).max(1).default(0.1).describe('Resistance against kinks: 0 = chain, 1 = stiff cable.'),
      damping: z.number().min(0).max(20).default(0.6),
      friction: z.number().min(0).max(2).default(0.4),
      wind: windParam,
      gusts: gustsParam,
      seed: seedParam,
      gravity: gravityParam,
      ground: groundParam.default(null).describe('Height of a floor; null = none.'),
      colliders: collidersParam,
      settle: z.number().int().min(0).max(2000).default(0).describe('Frames it may calm down before the first one.'),
      loop: loopParam,
      fromFrame: fromParam,
      toFrame: toParam,
      tolerance: toleranceParam,
      dryRun: dryRunParam,
    }),
    async run(ctx, p) {
      await initModifiers().catch(() => {});
      const before = docState(ctx);
      if ((p.points === undefined) === (p.armatureId === undefined)) throw new Error('Give either `points` for a new rope or `armatureId` with `bones`');
      if (p.armatureId !== undefined && !p.bones) throw new Error('Give the first bone of every strand in `bones`');
      if (p.points && (p.bones || p.endBone)) throw new Error('`bones` and `endBone` belong to `armatureId`');
      if (p.armatureId !== undefined && (p.length !== undefined || p.startHolder)) throw new Error('`length` and `startHolder` are for a new rope; bones start at the joint of their skeleton');
      if (p.endBone !== undefined && p.bones!.length > 1) throw new Error('`endBone` is for a single strand');
      if (p.endHolder && p.hold !== 'both') throw new Error('`endHolder` needs `hold: "both"`');
      if (p.startHolder && p.hold === 'none') throw new Error('`startHolder` needs a held start');
      const range = rangeOf(before, p);

      // A new rope is put into a draft of the document first; nothing is stored before it has been simulated.
      let state = before;
      let mesh: SceneObject | null = null;
      let object: ArmatureObject;
      if (p.points) {
        let path = p.points;
        if (p.length !== undefined) {
          if (path.length !== 2) throw new Error('`length` needs exactly two points');
          const gap = distance(path[0], path[1]);
          if (p.length < gap - 1e-6) throw new Error(`The rope (${p.length} m) is shorter than the distance of its ends (${round3(gap)} m)`);
          if (p.length > gap + 1e-6) path = sagging(path[0], path[1], p.length);
        }
        const total = pathLength(path);
        if (!(total > 1e-6)) throw new Error('The points are all the same');
        const joints = resample(path, p.segments);
        const origin = joints[0];
        const local = joints.map((q) => sub(q, origin));
        const names = Object.values(state.objects).map((o) => o.name);
        const name = uniqueName(names, p.name ?? 'Rope');
        const transform: Transform = { position: origin, rotation: [0, 0, 0], scale: [1, 1, 1] };
        const base = { visible: true, transform, modifiers: [], groupId: p.groupId === null ? null : resolveGroupId(state, p.groupId) };
        const { armature } = addBones({ bones: [] }, local.slice(1).map((tail, i) => ({ name: `${name} ${i + 1}`, head: local[i], tail, ...(i > 0 ? { parent: `${name} ${i}`, connected: true } : {}) })), spaceOf('armature', transform));
        object = { ...base, id: newId(), name: uniqueName([...names, name], `${name} Bones`), mesh: { positions: [], faces: [] }, smooth: false, materialId: null, armature };
        // Two rings per bone; weights run from the middle of one bone to the middle of the next.
        const rings = local.flatMap((q, i) => (i === 0 ? [q] : [[0, 1, 2].map((a) => (local[i - 1][a] + q[a]) / 2) as Vec3, q]));
        const tube = createTube(rings, { radius: p.radius, segments: p.sides });
        const vertices = Array.from({ length: tube.positions.length / 3 }, (_, v) => {
          const at = Math.floor(v / p.sides) / 2 - 0.5;
          const bone = Math.max(0, Math.min(p.segments - 1, Math.floor(at)));
          const share = Math.max(0, Math.min(1, at - bone));
          return packInfluences(share > 0 && bone + 1 < p.segments ? [[bone, 1 - share], [bone + 1, share]] : [[bone, 1]]);
        });
        const weights: MeshWeights = { bones: armature.bones.map((b) => b.id), vertices };
        mesh = { ...base, id: newId(), name, mesh: { ...tube, weights }, smooth: true, materialId: p.materialId, skin: { armatureId: object.id } };
        state = { ...state, objects: { ...state.objects, [object.id]: object, [mesh.id]: mesh }, order: [...state.order, object.id, mesh.id] };
      } else object = armatureOf(state, p.armatureId!);

      const { bones } = object.armature;
      const chains = p.bones ? p.bones.map((b) => chainFrom(object, b, p.endBone)) : [bones.map((_, i) => i)];
      const used = new Set<number>();
      for (const i of chains.flat()) {
        if (used.has(i)) throw new Error(`"${bones[i].name}" is in more than one strand`);
        used.add(i);
      }
      const walls = obstacles(state, p.colliders, range.from, mesh ? [mesh.id] : []);
      let shown: { frame: number; joints: Vec3[][] } | null = null;
      /** The joints of all strands as animated, world. */
      const animated = (frame: number): Vec3[][] => {
        if (shown?.frame === frame) return shown.joints;
        const at = armatureAt(state, object.id, frame);
        const [all, world] = [poseMatrices(at.armature), transformMatrix(at.transform)];
        const joints = chains.map((chain) => {
          const list = chain.map((i) => transformPoint(world, [all[i * MAT + 3], all[i * MAT + 7], all[i * MAT + 11]]));
          const last = chain[chain.length - 1];
          return [...list, transformPoint(world, boneEnds(all.subarray(last * MAT, last * MAT + MAT), bones[last]).tail)];
        });
        shown = { frame, joints };
        return joints;
      };
      const holdStart = p.startHolder ? follower(state, p.startHolder, range.from, [object.id]) : null;
      const holdEnd = p.endHolder ? follower(state, p.endHolder, range.from, [object.id]) : null;
      const first = animated(range.from);
      const sims = first.map((joints, s) => {
        const n = joints.length;
        const links: Link[] = joints.slice(1).map((q, i) => ({ a: i, b: i + 1, rest: distance(joints[i], q), compliance: 0 }));
        if (links.some((l) => l.rest < 1e-6)) throw new Error('A bone of the strand has no length between its joints');
        if (p.bending > 0) for (let i = 0; i + 2 < n; i++) links.push({ a: i, b: i + 2, rest: distance(joints[i], joints[i + 2]), compliance: 10 ** (-1 - 5 * p.bending) });
        const pinned = joints.map((_, i) => (i === 0 ? p.hold !== 'none' : i === n - 1 && p.hold === 'both'));
        const particles = new Particles({ start: spread(joints), pinned, links, fps: range.fps, gravity: [0, -p.gravity, 0], wind: p.wind, gusts: p.gusts, seed: p.seed + s, damping: p.damping, radius: p.radius, friction: p.friction, ...(p.ground !== null ? { groundY: p.ground } : {}), substeps: Math.max(24, Math.min(96, n * 2)) });
        const run: Run = {
          from: range.from,
          to: range.to,
          loop: p.loop,
          settle: p.settle,
          pins: (frame) => {
            const at = animated(frame)[s];
            const out = spread(at);
            if (holdStart) out.set(transformPoint(holdStart(frame), joints[0]), 0);
            if (p.hold === 'both') out.set(holdEnd ? transformPoint(holdEnd(frame), joints[n - 1]) : at[n - 1], (n - 1) * 3);
            return out;
          },
          surfaces: walls.at,
          ...(p.stiffness > 0 ? { goals: (frame: number) => ({ points: spread(animated(frame)[s]), frequency: p.stiffness }) } : {}),
        };
        return { particles, run };
      });
      const recorded = await record(ctx, 'physics.rope', sims);

      const samples = new Map<string, PoseSample[]>([...used].map((i) => [bones[i].id, []]));
      let gap = 0;
      let lowest: Vec3 = [0, Infinity, 0];
      for (let f = 0; f <= range.to - range.from; f++) {
        const frame = range.from + f;
        const at = armatureAt(state, object.id, frame);
        const world = transformMatrix(at.transform);
        const back = invert(world);
        if (!back) throw new Error(`"${object.name}" has a scale of 0`);
        const matrices = poseMatrices(at.armature);
        const pose: Record<string, BonePose> = { ...at.armature.pose };
        chains.forEach((chain, s) => {
          const points = Array.from({ length: chain.length + 1 }, (_, i) => transformPoint(back, pointAt(recorded[s][f], i)));
          // Only the start of a new or loose rope leaves its place in the skeleton.
          for (const [i, q] of aimChain(at.armature, matrices, chain, points, mesh !== null || p.hold === 'none')) {
            pose[bones[i].id] = q;
            samples.get(bones[i].id)!.push({ frame, pose: q });
          }
        });
        const after = poseMatrices(object.armature, pose);
        chains.forEach((chain, s) => {
          const last = chain[chain.length - 1];
          const ends = [...chain.map((i) => transformPoint(world, [after[i * MAT + 3], after[i * MAT + 7], after[i * MAT + 11]])), transformPoint(world, boneEnds(after.subarray(last * MAT, last * MAT + MAT), bones[last]).tail)];
          ends.forEach((q, i) => {
            gap = Math.max(gap, distance(q, pointAt(recorded[s][f], i)));
            if (q[1] < lowest[1]) lowest = q;
          });
        });
      }
      const channels = mesh !== null || p.hold === 'none' ? (['position', 'rotation'] as const) : (['rotation'] as const);
      const clip = withBakedBones(state.animation ?? defaultAnimation(), object, samples, toleranceOf(p.tolerance), channels);
      if (!p.dryRun) {
        updateDocState(ctx, (s) =>
          mesh
            ? { ...s, objects: { ...s.objects, [object.id]: object, [mesh.id]: mesh }, order: [...s.order, object.id, mesh.id], selection: [mesh.id], activeId: mesh.id, edit: null, animation: clip }
            : { ...s, animation: clip },
        );
        if (mesh) await bind.run(ctx, { ids: [mesh.id], armatureId: object.id, weights: 'keep' });
      }
      const warnings = [
        ...(gap > 0.02 ? [`The bones are up to ${round3(gap)} m from the simulated points, because bones keep their length: an end that is held is pulled farther than the strand reaches.`] : []),
        ...(rangeWarning(clip, range.to).warnings ?? []),
      ];
      return {
        ...(p.dryRun ? { dryRun: true, ...(mesh ? { name: mesh.name } : {}) } : { ...(mesh ? { id: mesh.id, name: mesh.name } : {}), armatureId: object.id }),
        fromFrame: range.from,
        toFrame: range.to,
        strands: chains.length,
        bones: used.size,
        length: round4(first.reduce((sum, joints) => sum + pathLength(joints), 0)),
        lowest: roundVec(lowest),
        maxDeviation: round4(gap),
        keys: keysOf(clip, object.id, samples.keys()),
        ...withWarnings(warnings.length > 0 ? warnings : undefined),
      };
    },
  }),

  defineCommand({
    id: 'physics.cloth',
    title: 'Stoff simulieren',
    description:
      'Simulate a mesh as cloth - flag, curtain, cape, table cloth, banner - and write the motion as bone keys. Every vertex is simulated; then `controlBones` bones spread over the cloth are placed in every frame so that the skinned mesh follows the simulation as closely as possible. So the result is an ordinary skinned mesh that glTF, Unity and Unreal play, with a few bones instead of a shape per frame; `deviation` says how far it is from the simulation (more bones = finer folds). ' +
      'The mesh needs enough vertices to bend (subdivide a plane first, about 10 x 10 or more) and must not be bound to an armature yet; UVs, materials and modifiers stay. ' +
      '`pin` says what is held: "top" / "bottom" edge, "left" / "right" edge (lower / higher end of the longer horizontal side), "corners", "top_corners" or "none", plus `pinVertices`. `holder` makes the held vertices follow an object or bone. `colliders` may be animated. The cloth does not hit itself. ' +
      'Example: { id: "Flag", pin: "left", wind: [5, 0, 1], loop: true } or { id: "Cape", pin: "top", holder: { object: "Human", bone: "UpperChest" }, colliders: ["Body"] }. ' +
      'Returns the new armature, number of keys, deviation and the lowest point. dryRun: only the report. One undo step.',
    params: z.object({
      id: z.string().describe('The mesh: object id or name.'),
      pin: z.enum(['top', 'bottom', 'left', 'right', 'corners', 'top_corners', 'none']).default('top'),
      pinVertices: z.array(z.number().int().min(0)).max(100_000).default([]).describe('Vertices that are held as well.'),
      holder: holderParam.optional(),
      controlBones: z.number().int().min(4).max(128).default(24),
      bending: z.number().min(0).max(1).default(0.2).describe('Resistance against folds: 0 = silk, 1 = stiff leather.'),
      thickness: z.number().min(0).max(1).default(0.01).describe('Distance to keep from colliders and the floor, meters.'),
      damping: z.number().min(0).max(20).default(0.8),
      friction: z.number().min(0).max(2).default(0.4),
      wind: windParam,
      gusts: gustsParam,
      seed: seedParam,
      gravity: gravityParam,
      ground: groundParam.default(null).describe('Height of a floor; null = none.'),
      colliders: collidersParam,
      settle: z.number().int().min(0).max(2000).default(0).describe('Frames it may calm down before the first one. The cloth then starts hanging instead of as modelled.'),
      loop: loopParam,
      fromFrame: fromParam,
      toFrame: toParam,
      tolerance: toleranceParam,
      dryRun: dryRunParam,
    }),
    async run(ctx, p) {
      await initModifiers().catch(() => {});
      const state = docState(ctx);
      const id = resolveObjectId(state, p.id);
      const obj = state.objects[id];
      checkBindable(state, obj);
      if (obj.skin) throw new Error(`"${obj.name}" is already moved by an armature. For a second try undo the first one or unbind it (skin.unbind); for clothes on a body cut out the loose part, e.g. the cape, as its own object`);
      if (isAnimated(state, id)) throw new Error(`"${obj.name}" is animated itself. Leave it still and let its held edge follow something with \`holder\``);
      const range = rangeOf(state, p);
      const { surface } = surfaceOf(state, [id], 'base');
      // Vertices at the same place are one point.
      const number = new Map<number, number>();
      const place = Array.from(surface.welded, (w) => {
        if (!number.has(w)) number.set(w, number.size);
        return number.get(w)!;
      });
      const n = number.size;
      if (n < 9) throw new Error(`"${obj.name}" has only ${n} vertices, so it cannot bend. Subdivide it first (e.g. mesh.subdivide)`);
      if (n > 20_000) throw new Error(`"${obj.name}" has ${n} vertices; cloth takes at most 20000`);
      const start = new Float64Array(n * 3);
      place.forEach((at, v) => start.set(pointAt(surface.points, v), at * 3));
      const triangles = Uint32Array.from(surface.corners, (v) => place[v]);

      // Edges keep their length; the diagonals inside faces and the far corners of neighbouring triangles resist less.
      const edges = new Map<number, { a: number; b: number; far: number[]; faces: Set<number> }>();
      for (let c = 0; c < triangles.length; c++) {
        const o = c - (c % 3);
        const [a, b, far] = [triangles[c], triangles[o + ((c + 1) % 3)], triangles[o + ((c + 2) % 3)]];
        if (a === b) continue;
        const key = Math.min(a, b) * n + Math.max(a, b);
        const edge = edges.get(key) ?? { a: Math.min(a, b), b: Math.max(a, b), far: [], faces: new Set<number>() };
        edge.far.push(far);
        edge.faces.add(surface.faces[o / 3]);
        edges.set(key, edge);
      }
      const links: Link[] = [];
      const neighbours: [number, number][][] = Array.from({ length: n }, () => []);
      const link = (a: number, b: number, compliance: number): number => {
        const rest = distance(pointAt(start, a), pointAt(start, b));
        links.push({ a, b, rest, compliance });
        return rest;
      };
      for (const { a, b, far, faces } of edges.values()) {
        const rest = link(a, b, far.length > 1 && faces.size === 1 ? 1e-5 : 0);
        neighbours[a].push([b, rest]);
        neighbours[b].push([a, rest]);
        if (far.length === 2 && far[0] !== far[1]) link(far[0], far[1], 10 ** (-1.5 - 4.5 * p.bending));
      }

      // What is held.
      const all = Array.from({ length: n }, (_, v) => pointAt(start, v));
      const box = boundsOfPoints(all)!;
      const size = sub(box.max, box.min);
      const long = size[0] >= size[2] ? 0 : 2;
      const pinned = new Array<boolean>(n).fill(false);
      const edgeOf = (axis: number, high: boolean) => all.forEach((q, v) => (high ? box.max[axis] - q[axis] : q[axis] - box.min[axis]) <= Math.max(1e-5, size[axis] * 0.01) && (pinned[v] = true));
      if (p.pin === 'top' || p.pin === 'bottom') {
        if (size[1] < 1e-4) throw new Error(`"${obj.name}" lies flat, so it has no ${p.pin} edge; use another \`pin\``);
        edgeOf(1, p.pin === 'top');
      } else if (p.pin === 'left' || p.pin === 'right') edgeOf(long, p.pin === 'right');
      else if (p.pin !== 'none') {
        // The two directions the cloth stretches in most.
        const axes = p.pin === 'top_corners' ? [long, 1] : [0, 1, 2].sort((a, b) => size[b] - size[a]).slice(0, 2);
        for (const high of p.pin === 'top_corners' ? [[false, true], [true, true]] : [[false, false], [true, false], [false, true], [true, true]]) {
          const corner = axes.map((axis, i) => (high[i] ? box.max[axis] : box.min[axis]));
          let best = 0;
          const off = (v: number) => Math.hypot(...axes.map((axis, i) => all[v][axis] - corner[i]));
          all.forEach((_, v) => off(v) < off(best) - 1e-9 && (best = v));
          pinned[best] = true;
        }
      }
      for (const v of p.pinVertices) {
        if (v >= place.length) throw new Error(`Vertex ${v} does not exist ("${obj.name}" has ${place.length})`);
        pinned[place[v]] = true;
      }
      const held = pinned.filter(Boolean).length;
      if (held === n) throw new Error('All vertices would be held, so nothing could move; use another `pin`');
      if (p.holder && held === 0) throw new Error('`holder` needs held vertices (`pin` or `pinVertices`)');

      const hold = p.holder ? follower(state, p.holder, range.from, [id]) : null;
      const walls = obstacles(state, p.colliders, range.from, [id]);
      const particles = new Particles({ start, pinned, links, triangles, fps: range.fps, gravity: [0, -p.gravity, 0], wind: p.wind, gusts: p.gusts, seed: p.seed, damping: p.damping, radius: p.thickness, friction: p.friction, ...(p.ground !== null ? { groundY: p.ground } : {}) });
      const pins = (frame: number): Float64Array => {
        if (!hold) return start;
        const m = hold(frame);
        const out = start.slice();
        pinned.forEach((is, v) => is && out.set(transformPoint(m, all[v]), v * 3));
        return out;
      };
      const [recorded] = await record(ctx, 'physics.cloth', [{ particles, run: { from: range.from, to: range.to, loop: p.loop, settle: p.settle, pins, surfaces: walls.at } }]);

      // Bones spread over the cloth, weights along its surface.
      const controls = spreadPoints(start, Math.min(p.controlBones, n), (v) => neighbours[v].length > 0);
      const heads = controls.map((v) => all[v]);
      const weights = controlWeights(controls.map((v) => waysFrom(v, neighbours)), n).map((list, v): Influence => {
        if (list.length > 0) return list;
        // A piece of its own without a bone follows the nearest one.
        let best = 0;
        heads.forEach((h, b) => distance(h, all[v]) < distance(heads[best], all[v]) && (best = b));
        return [[best, 1]];
      });
      const fitter = new BoneFitter(start, heads, weights);
      const placed: Placement[][] = [];
      let mean = 0;
      let max = 0;
      let lowest: Vec3 = [0, Infinity, 0];
      await longWork(ctx, 'other', 'physics.cloth', recorded.length, (f) => {
        const fit = fitter.fit(recorded[f]);
        placed.push(fit.bones);
        mean += fit.mean / recorded.length;
        max = Math.max(max, fit.max);
        for (let v = 0; v < n; v++) if (recorded[f][v * 3 + 1] < lowest[1]) lowest = pointAt(recorded[f], v);
      });
      if (p.loop) placed[placed.length - 1] = placed[0];

      const spacing = Math.max(0.01, Math.sqrt((size[0] * size[1] + size[1] * size[2] + size[0] * size[2]) / controls.length) * 0.4);
      const transform: Transform = { position: [0, 0, 0], rotation: [0, 0, 0], scale: [1, 1, 1] };
      const { armature } = addBones({ bones: [] }, heads.map((h, i) => ({ name: `Cloth ${i + 1}`, position: h, rotation: [0, 0, 0] as Vec3, length: spacing })), spaceOf('armature', transform));
      const object: ArmatureObject = {
        id: newId(), name: uniqueName(Object.values(state.objects).map((o) => o.name), `${obj.name} Bones`), visible: true, transform, mesh: { positions: [], faces: [] },
        modifiers: [], smooth: false, groupId: obj.groupId, materialId: null, armature,
      };
      // The bones rest unturned, so their offsets are simply the way and the turn.
      const samples = new Map(
        armature.bones.map((bone, b) => [bone.id, placed.map((bones, f): PoseSample => ({ frame: range.from + f, pose: { position: roundVec(sub(bones[b].position, bone.position), 6), rotation: roundVec(matrixEuler(bones[b].turn), 6) } }))]),
      );
      const clip = withBakedBones(state.animation ?? defaultAnimation(), object, samples, toleranceOf(p.tolerance), ['position', 'rotation']);
      const keys = keysOf(clip, object.id);
      if (!p.dryRun) {
        const packed = weights.map((list) => packInfluences(list));
        const skin: MeshWeights = { bones: armature.bones.map((b) => b.id), vertices: place.map((at) => packed[at]) };
        updateDocState(ctx, (s) => ({ ...s, objects: { ...s.objects, [object.id]: object, [id]: withWeights({ ...s.objects[id], skin: { armatureId: object.id } }, skin) }, order: [...s.order, object.id], animation: clip }));
        await bind.run(ctx, { ids: [id], armatureId: object.id, weights: 'keep' });
      }
      const extent = length(size);
      const warnings = [
        ...(max > extent * 0.03 ? [`Some folds are up to ${round3(max)} m from the simulation; more \`controlBones\` or more \`bending\` bring them closer.`] : []),
        ...(rangeWarning(clip, range.to).warnings ?? []),
      ];
      return {
        id,
        ...(p.dryRun ? { dryRun: true } : { armatureId: object.id, armature: object.name }),
        fromFrame: range.from,
        toFrame: range.to,
        vertices: n,
        pinned: held,
        bones: controls.length,
        keys,
        deviation: { mean: round4(mean), max: round4(max) },
        lowest: roundVec(lowest),
        ...withWarnings(warnings.length > 0 ? warnings : undefined),
      };
    },
  }),
];
