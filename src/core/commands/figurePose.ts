// Poses and clips carried to other skeletons and to the other side, mirrored weights, and the pose library.
import { z } from 'zod';
import { animatedState, boneTracksOf, checkKeyLimit, countKeys, withBoneTracks } from '../animation';
import { fileExtension, loadModel, requireBatch } from '../batch/load';
import { Surface } from '../cloth/surface';
import { FREE_ONLY } from '../formats';
import { triangulateFaceCorners } from '../mesh/polymesh';
import { transformMatrix } from '../modifiers/boolean';
import { resolveObjectId } from '../refs';
import { exactKeys, fineKeys, type PoseSample } from '../rig/bakeKeys';
import { invert, transformPoint } from '../rig/pose';
import { requireArmature, requireBone } from '../rig/model';
import { mirrorModes, mirrorPose, mirrorTracks, mirrorWeights } from '../rig/mirrorPose';
import { fitPose, mixPose, namedPose, readPoseFile, readyPoses, withoutSavedPoses, withSavedPose, writePoseFile } from '../rig/poseLibrary';
import { createRetargeter, mapBones } from '../rig/retarget';
import { influencesOf } from '../rig/weights';
import { newId, uniqueName } from '../state';
import type { Animation, Armature, BonePose, DocState, SavedPose, Vec3 } from '../types';
import { MAX_SAVED_POSES } from '../rig/file';
import { withArmature } from './armature';
import { read, write } from './clip';
import { armatureAt, armatureOf, armatureRef, bonesOf, clipParam, dryRunParam, frameParam, longWork, replaceClip, round3, shortList, viewClip, withBakedBones, withPose, type ArmatureObject } from './figureShared';
import { poseCommands } from './pose';
import { defineCommand, docState, updateDocState, withWarnings, type AnyCommand, type CommandContext } from './registry';
import { boundMesh, withWeights } from './skin';

const setPose = poseCommands.find((c) => c.id === 'pose.set')!;

/** Puts poses of bones in: static, or as keys on a frame. */
function writePose(ctx: CommandContext, object: ArmatureObject, bones: Readonly<Record<string, BonePose>>, frame: number | undefined): void {
  if (frame === undefined) {
    updateDocState(ctx, (s) => withArmature(s, object.id, withPose(object.armature, { ...object.armature.pose, ...bones })));
    return;
  }
  const tracks = boneTracksOf(docState(ctx).animation, object.id);
  const items = Object.entries(bones).map(([bone, p]) => {
    const track = tracks && Object.hasOwn(tracks, bone) ? tracks[bone] : undefined;
    const now = object.armature.pose?.[bone];
    // Channels at rest get a key only where something else would show.
    return {
      bone,
      rotation: p.rotation ?? [0, 0, 0],
      ...(p.position || track?.position?.length || now?.position ? { position: p.position ?? [0, 0, 0] } : {}),
      ...(p.scale || track?.scale?.length || now?.scale ? { scale: p.scale ?? [1, 1, 1] } : {}),
    };
  });
  if (items.length > 0) setPose.run(ctx, { armatureId: object.id, frame, items });
}

const sourceParams = {
  source: z.string().optional().describe('The armature to take from (id or name), in this document or in `sourceFile`. Default with a file: its only armature.'),
  sourceFile: z.string().optional().describe('A model file (.lowpo, .glb, .gltf) to take from, e.g. a downloaded motion.'),
  map: z.record(z.string(), z.string().nullable()).optional().describe('Bones that are not matched by themselves: { "source bone": "target bone" or null = leave out }.'),
  matchRest: z.boolean().default(true).describe('Make up for different rest poses (T-pose and A-pose). false: copy the turns away from rest as they are.'),
  rootMotion: z.boolean().default(true).describe('Carry the movement of the hips too, scaled by the leg length.'),
  scale: z.number().positive().optional().describe('Factor for movements instead of the ratio of the leg lengths.'),
  plantFeet: z.boolean().default(false).describe('Put the feet where the source has them (scaled) with inverse kinematics; good when the legs have other proportions.'),
  limits: z.boolean().default(false).describe('Keep the joint limits of the target.'),
};
type SourceParams = { source?: string; sourceFile?: string; map?: Record<string, string | null>; matchRest: boolean; rootMotion: boolean; scale?: number; plantFeet: boolean; limits: boolean };

const RETARGET_HELP =
  'Bones are matched by name and by what they are (Unity Humanoid, Mixamo, Unreal, Rigify, VRM and Biped names are known); correct single ones with `map`. The turn of every bone away from its rest pose is copied in the space of the figure, so bone axes, lengths and roll may differ, and the figures may look different ways.';

async function sourceOf(ctx: CommandContext, target: ArmatureObject, p: SourceParams): Promise<{ state: DocState; object: ArmatureObject }> {
  const state = p.sourceFile ? (await loadModel(ctx.services, p.sourceFile)).state : docState(ctx);
  if (p.source === undefined) {
    if (!p.sourceFile) throw new Error('Give `source` (an armature of this document) or `sourceFile`');
    const all = Object.values(state.objects).filter((o) => o.armature);
    if (all.length !== 1) throw new Error(all.length === 0 ? `"${p.sourceFile}" has no armature` : `"${p.sourceFile}" has ${all.length} armatures; name one in \`source\`: ${all.slice(0, 10).map((o) => o.name).join(', ')}`);
    return { state, object: all[0] as ArmatureObject };
  }
  const object = requireArmature(state, resolveObjectId(state, p.source));
  if (!p.sourceFile && object.id === target.id) throw new Error('Source and target are the same armature');
  return { state, object };
}

function retargeterFor(source: Armature, target: Armature, p: SourceParams) {
  const overrides = new Map(Object.entries(p.map ?? {}).map(([from, to]) => [requireBone(source, from).id, to === null ? null : requireBone(target, to).id]));
  const map = mapBones(source, target, overrides);
  if (map.size === 0) throw new Error('No bone of the source has a counterpart in the target. Give the pairs in `map`');
  const from = new Set(map.values());
  const name = (a: Armature, id: string) => a.bones.find((b) => b.id === id)!.name;
  const left = shortList(source.bones.filter((b) => !map.has(b.id)).map((b) => b.name), 30);
  const still = shortList(target.bones.filter((b) => !from.has(b.id)).map((b) => b.name), 30);
  return {
    retargeter: createRetargeter(source, target, map, p),
    report: {
      mapped: map.size,
      ...(p.map ? { map: Object.fromEntries([...map].map(([s, t]) => [name(source, s), name(target, t)])) } : {}),
      ...(left.items.length > 0 ? { sourceBonesLeftOut: left.more ? [...left.items, `and ${left.more} more`] : left.items } : {}),
      ...(still.items.length > 0 ? { targetBonesNotMoved: still.more ? [...still.items, `and ${still.more} more`] : still.items } : {}),
    },
  };
}

const mirrorModeParam = z.enum(mirrorModes).default('flip').describe('"flip": both sides change places. "left_to_right": the right side becomes the mirror image of the left, bones in the middle stay. "right_to_left": the other way.');
const poseName = z.string().trim().min(1).max(200);

export const figurePoseCommands = [
  defineCommand({
    id: 'pose.retarget',
    title: 'Pose übertragen',
    description: `Carry the pose of one skeleton over to another one. ${RETARGET_HELP} The static pose of the source is taken, or its pose at \`sourceFrame\` of its active clip; it becomes the static pose of the target, or keys on \`frame\`. Example: { armatureId: "Boss", source: "Human" }. Returns how many bones were matched and which were not. dryRun: only the report. One undo step.`,
    params: z.object({ armatureId: armatureRef, ...sourceParams, sourceFrame: z.number().min(0).max(1_000_000).optional(), frame: frameParam.optional(), dryRun: dryRunParam }),
    async run(ctx, p) {
      const target = armatureOf(docState(ctx), p.armatureId);
      const from = await sourceOf(ctx, target, p);
      const source = p.sourceFrame === undefined ? from.object : (animatedState(from.state, p.sourceFrame).objects[from.object.id] as ArmatureObject);
      const { retargeter, report } = retargeterFor(source.armature, target.armature, p);
      const pose = retargeter.pose(source.armature.pose);
      const all = Object.fromEntries([...retargeter.map.values()].map((id) => [id, pose[id] ?? {}]));
      if (!p.dryRun) writePose(ctx, target, all, p.frame);
      return { id: target.id, ...(p.dryRun ? { dryRun: true } : {}), ...(p.frame !== undefined ? { frame: p.frame } : {}), posed: Object.keys(pose).length, scale: round3(retargeter.scale), ...report };
    },
  }),

  defineCommand({
    id: 'clip.retarget',
    title: 'Clip übertragen',
    description: `Carry motions of one skeleton over to another one, e.g. a walk from a motion file to your character. ${RETARGET_HELP} \`clips\` are clips of the source (default: all in which it moves). Every one becomes a new clip with the same name, length and rate for the target (\`name\` for a single one, \`prefix\` for several), or with \`into: "same"\` (only a source in this document) its keys go into the same clip, so that both figures move together. Every frame is worked out and keys that make no difference are left out (\`tolerance\` in degrees; 0 keeps a key per frame). Example: { armatureId: "Human", sourceFile: "C:/motions/walk.glb", plantFeet: true }. Check the result with clip.check. Returns the clips with their keys and the bones that were (not) matched. dryRun: only the report. One undo step.`,
    params: z.object({
      armatureId: armatureRef,
      ...sourceParams,
      clips: z.array(z.string()).min(1).optional(),
      into: z.enum(['new', 'same']).default('new'),
      name: z.string().min(1).optional(),
      prefix: z.string().default(''),
      tolerance: z.number().min(0).max(5).default(0.05),
      activate: z.boolean().default(false).describe('Make the (first) new clip the active one.'),
      dryRun: dryRunParam,
    }),
    async run(ctx, p) {
      const state = docState(ctx);
      const target = armatureOf(state, p.armatureId);
      const from = await sourceOf(ctx, target, p);
      if (p.into === 'same' && p.sourceFile) throw new Error('`into: "same"` needs a source in this document');
      const moving = read(from.state).clips.filter((c) => boneTracksOf(c, from.object.id));
      const wanted = p.clips ? p.clips.map((ref) => viewClip(from.state, ref).clip) : moving;
      if (wanted.length === 0) throw new Error(`"${from.object.name}" does not move in any clip`);
      if (p.name && wanted.length > 1) throw new Error(`\`name\` is for one clip, but ${wanted.length} would be made; use \`prefix\` or choose with \`clips\``);
      const { retargeter, report } = retargeterFor(from.object.armature, target.armature, p);
      const tolerance = p.tolerance === 0 ? exactKeys : { ...fineKeys, degrees: p.tolerance };
      const warnings: string[] = [];
      const made: { source: Animation; samples: Map<string, PoseSample[]> }[] = wanted.map((source) => ({ source, samples: new Map([...retargeter.map.values()].map((id) => [id, []])) }));
      // A key on the frame after the last one closes a loop.
      const frames = made.flatMap((m, k) => Array.from({ length: m.source.frameCount + (hasKeyOn(m.source, from.object.id, m.source.frameCount) ? 1 : 0) }, (_, f) => [k, f] as const));
      const views = wanted.map((clip) => ({ ...from.state, animation: clip }));
      await longWork(ctx, 'other', 'clip.retarget', frames.length, (i) => {
        const [k, frame] = frames[i];
        const pose = retargeter.pose(armatureAt(views[k], from.object.id, frame).armature.pose);
        for (const [id, list] of made[k].samples) list.push({ frame, pose: pose[id] });
      });
      if (wanted.some((c) => c.tracks[from.object.id])) warnings.push('The source armature object itself is animated; only the movement of its bones was carried over. Use clips whose motion is in the hips, or key the target object with anim.set_key.');

      let next = docState(ctx);
      const clips: { name: string; frames: number; keys: number }[] = [];
      let first: string | null = null;
      for (const { source, samples } of made) {
        if (p.into === 'same') {
          const clip = viewClip(next, source.clip?.id ?? undefined).clip;
          const baked = withBakedBones(clip, target, samples, tolerance);
          next = replaceClip(next, clip, baked);
          clips.push({ name: source.clip?.name ?? 'Animation', frames: source.frameCount, keys: Object.values(boneTracksOf(baked, target.id) ?? {}).reduce((a, t) => a + (t.position?.length ?? 0) + (t.rotation?.length ?? 0) + (t.scale?.length ?? 0), 0) });
          continue;
        }
        const list = read(next);
        const name = uniqueName(list.clips.map((c) => c.clip!.name), p.name ?? `${p.prefix}${source.clip?.name ?? 'Animation'}`);
        const info = source.clip;
        const empty: Animation = { fps: source.fps, frameCount: source.frameCount, tracks: {}, camera: [], clip: { id: newId(), name, ...(info?.loop !== undefined ? { loop: info.loop } : {}), ...(info?.rootMotion !== undefined ? { rootMotion: info.rootMotion } : {}) } };
        const clip = withBakedBones(empty, target, samples, tolerance);
        clips.push({ name, frames: clip.frameCount, keys: countKeys(clip) });
        const activate = p.activate && first === null;
        first ??= name;
        next = write(next, [...list.clips, clip], activate ? clip : list.active);
      }
      if (!p.dryRun) updateDocState(ctx, () => next);
      return { id: target.id, ...(p.dryRun ? { dryRun: true } : {}), clips, scale: round3(retargeter.scale), ...report, ...withWarnings(warnings.length > 0 ? warnings : undefined) };
    },
  }),

  defineCommand({
    id: 'pose.mirror',
    title: 'Pose spiegeln',
    description:
      'Mirror the pose of an armature across its middle (x = 0 in armature space). Bones are paired by name (LeftHand / RightHand, Arm.L / Arm.R, arm_l / arm_r, ...); the axes of the two bones may differ. Works on the static pose, or with `frame` on the pose at that frame of the active clip (written as keys there). `bones`: only these bones get a new pose. Example: { armatureId: "Human", mode: "left_to_right" }. Returns the changed bones. dryRun: only the report. One undo step.',
    params: z.object({ armatureId: armatureRef, mode: mirrorModeParam, bones: z.array(z.string()).optional(), frame: frameParam.optional(), dryRun: dryRunParam }),
    run(ctx, p) {
      const state = docState(ctx);
      const object = armatureOf(state, p.armatureId);
      const shown = p.frame === undefined ? object : armatureAt(state, object.id, p.frame);
      const { pose, changed } = mirrorPose(object.armature, shown.armature.pose ?? {}, p.mode, bonesOf(object.armature, p.bones));
      if (!p.dryRun && changed.length > 0) writePose(ctx, object, Object.fromEntries(changed.map((id) => [id, pose[id] ?? {}])), p.frame);
      return { id: object.id, ...(p.dryRun ? { dryRun: true } : {}), mode: p.mode, changed: changed.map((id) => object.armature.bones.find((b) => b.id === id)!.name) };
    },
  }),

  defineCommand({
    id: 'clip.mirror',
    title: 'Clip spiegeln',
    description:
      'Mirror a motion across the middle of the armature: a wave with the left hand becomes one with the right. Every key is mirrored where it is, so timing and interpolation stay. By default a new clip is made (`name`, default the old name with "Left"/"Right" exchanged or " Mirrored" added); `replace: true` changes the clip itself. `mode` as in pose.mirror. Only bones of this armature are mirrored, other tracks are copied. Example: { armatureId: "Human", clip: "WaveLeft" }. Returns the clip and the number of keys. dryRun: only the report. One undo step.',
    params: z.object({ armatureId: armatureRef, clip: clipParam, mode: mirrorModeParam, bones: z.array(z.string()).optional(), name: z.string().min(1).optional(), replace: z.boolean().default(false), activate: z.boolean().default(false), dryRun: dryRunParam }),
    run(ctx, p) {
      const state = docState(ctx);
      const object = armatureOf(state, p.armatureId);
      const list = read(state);
      const source = p.clip === undefined ? list.active : viewClip(state, p.clip).clip;
      const tracks = boneTracksOf(source, object.id);
      if (!tracks) throw new Error(`No bone of "${object.name}" has keys in the clip "${source.clip!.name}"`);
      const mirrored = mirrorTracks(object.armature, tracks, p.mode, bonesOf(object.armature, p.bones));
      const cleared = Object.keys(tracks).filter((id) => !Object.hasOwn(mirrored, id)).map((id) => [id, {}] as const);
      const next = withBoneTracks(source, object.id, [...Object.entries(mirrored), ...cleared]);
      checkKeyLimit(next);
      if (p.replace) {
        if (!p.dryRun) updateDocState(ctx, (s) => write(s, list.clips.map((c) => (c === source ? next : c)), list.active === source ? next : list.active));
        return { id: object.id, ...(p.dryRun ? { dryRun: true } : {}), clip: source.clip!.name, keys: countKeys(next) };
      }
      const swapped = source.clip!.name.replace(/left|right/gi, (w) => (/left/i.test(w) ? (w === 'left' ? 'right' : w === 'LEFT' ? 'RIGHT' : 'Right') : w === 'right' ? 'left' : w === 'RIGHT' ? 'LEFT' : 'Left'));
      const name = uniqueName(list.clips.map((c) => c.clip!.name), p.name ?? (swapped !== source.clip!.name ? swapped : `${source.clip!.name} Mirrored`));
      const copy: Animation = { ...next, clip: { ...source.clip!, id: newId(), name } };
      const at = list.clips.indexOf(source) + 1;
      if (!p.dryRun) updateDocState(ctx, (s) => write(s, [...list.clips.slice(0, at), copy, ...list.clips.slice(at)], p.activate ? copy : list.active));
      return { id: object.id, ...(p.dryRun ? { dryRun: true } : {}), clip: name, keys: countKeys(copy) };
    },
  }),

  defineCommand({
    id: 'skin.mirror_weights',
    title: 'Gewichte spiegeln',
    description:
      'Copy the skin weights of one side of a bound mesh to the other side, with the bones exchanged for their counterparts (by name, as in pose.mirror). The mirror plane is x = `center` in armature space. Vertices with an exact mirror partner (within `tolerance` meters) get its weights; others get those of the nearest place on the mirrored surface, up to `maxDistance` away. Vertices on the plane get the mean of both sides, so that the middle stays symmetrical. ' +
      'Example: { id: "Body", from: "left" }. Returns changed, approximate and missing vertices. dryRun: only the report. One undo step.',
    params: z.object({
      id: z.string().describe('The bound mesh: its id or exact name.'),
      from: z.enum(['left', 'right']).default('left').describe('The side to copy from: left = +X of the armature.'),
      center: z.number().default(0),
      tolerance: z.number().positive().max(1).default(0.0005),
      maxDistance: z.number().positive().max(100).default(0.05),
      dryRun: dryRunParam,
    }),
    run(ctx, p) {
      const state = docState(ctx);
      const { obj, armature, weights } = boundMesh(state, p.id);
      const owner = state.objects[obj.skin!.armatureId];
      const into = invert(transformMatrix(owner.transform));
      if (!into) throw new Error(`The armature "${owner.name}" has a scale of 0`);
      const model = transformMatrix(obj.transform);
      const points = new Float64Array(obj.mesh.positions.length);
      for (let i = 0; i < points.length; i += 3) points.set(transformPoint(into, transformPoint(model, [obj.mesh.positions[i], obj.mesh.positions[i + 1], obj.mesh.positions[i + 2]])), i);
      const corners: number[] = [];
      for (const face of obj.mesh.faces) {
        const list: number[] = [];
        triangulateFaceCorners(obj.mesh, face, list);
        for (const c of list) corners.push(face[c]);
      }
      const surface = new Surface(points, Uint32Array.from(corners));
      const result = mirrorWeights(armature, [...points], weights, p.from === 'left' ? 1 : -1, p.center, p.tolerance, (q) => {
        const near = surface.nearest(q, p.maxDistance);
        if (!near) return null;
        const mixed = new Map<string, number>();
        near.weights.forEach((w, c) => {
          if (w > 0) for (const [bone, share] of influencesOf(weights, corners[near.triangle * 3 + c])) mixed.set(bone, (mixed.get(bone) ?? 0) + share * w);
        });
        return { influences: [...mixed], distance: near.distance };
      }, p.maxDistance);
      if (!p.dryRun && result.changed > 0) updateDocState(ctx, (s) => ({ ...s, objects: { ...s.objects, [obj.id]: withWeights(s.objects[obj.id], result.weights) } }));
      return {
        id: obj.id,
        ...(p.dryRun ? { dryRun: true } : {}),
        changed: result.changed,
        approximate: result.approximate,
        missing: result.missing,
        ...withWarnings(result.missing > 0 ? [`${result.missing} vertices have nothing within ${p.maxDistance} m on the other side and kept their weights: is the mesh symmetrical about x = ${p.center}?`] : undefined),
      };
    },
  }),

  defineCommand({
    id: 'pose.save',
    title: 'Pose speichern',
    description:
      'Save the pose of an armature under a name in its pose library (kept in the document, not exported to glTF). Without `frame` the static pose, else the pose at that frame of the active clip. `bones`: only these (a hand pose, for example); applying it leaves the others alone. A pose of the same name is replaced only with `overwrite: true`. Example: { armatureId: "Human", name: "Guard", tags: ["fight"] }. Returns the name and the number of bones.',
    params: z.object({ armatureId: armatureRef, name: poseName, frame: frameParam.optional(), bones: z.array(z.string()).min(1).optional(), tags: z.array(poseName).max(50).optional(), overwrite: z.boolean().default(false) }),
    run(ctx, p) {
      const state = docState(ctx);
      const object = armatureOf(state, p.armatureId);
      const old = object.armature.poses?.find((s) => s.name === p.name);
      if (old && !p.overwrite) throw new Error(`There is a pose "${p.name}" already (overwrite: true replaces it)`);
      if (!old && (object.armature.poses?.length ?? 0) >= MAX_SAVED_POSES) throw new Error(`An armature can have at most ${MAX_SAVED_POSES} saved poses`);
      const shown = p.frame === undefined ? object : armatureAt(state, object.id, p.frame);
      const only = bonesOf(object.armature, p.bones);
      // A whole pose names every bone, so that applying it also puts the ones at rest back.
      const bones = Object.fromEntries(object.armature.bones.filter((b) => !only || only.has(b.id)).map((b) => [b.id, shown.armature.pose?.[b.id] ?? {}]));
      const saved: SavedPose = { name: p.name, ...(p.tags?.length ? { tags: p.tags } : {}), bones };
      updateDocState(ctx, (s) => withArmature(s, object.id, withSavedPose(object.armature, saved)));
      return { id: object.id, name: p.name, bones: Object.keys(bones).length, poses: (object.armature.poses?.length ?? 0) + (old ? 0 : 1) };
    },
  }),

  defineCommand({
    id: 'pose.list_saved',
    title: 'Gespeicherte Posen auflisten',
    description: 'List the saved poses of an armature (name, tags, number of bones, of posed bones) and the names of the ready-made poses for human skeletons that pose.apply also takes. `tag` filters. Changes nothing.',
    params: z.object({ armatureId: armatureRef, tag: z.string().optional() }),
    history: false,
    run(ctx, p) {
      const { armature, id } = armatureOf(docState(ctx), p.armatureId);
      return {
        id,
        saved: (armature.poses ?? []).filter((s) => !p.tag || s.tags?.includes(p.tag)).map((s) => ({ name: s.name, ...(s.tags ? { tags: s.tags } : {}), bones: Object.keys(s.bones).length, posed: Object.values(s.bones).filter((b) => b.position || b.rotation || b.scale).length })),
        ready: readyPoses,
      };
    },
  }),

  defineCommand({
    id: 'pose.apply',
    title: 'Gespeicherte Pose anwenden',
    description:
      `Put an armature into a saved pose, or a ready-made one for human skeletons: ${readyPoses.join(', ')} (fitted to the skeleton through its bone names, whatever its proportions and rest pose). Without \`frame\` the static pose changes, else keys are set on that frame of the active clip. \`blend\` 0..1 goes only part of the way from the present pose; \`mirror: true\` applies the mirror image; \`bones\` limits it to these bones. ` +
      'Example: { armatureId: "Human", name: "sit" }. Returns the number of bones. dryRun: only the report. One undo step.',
    params: z.object({ armatureId: armatureRef, name: poseName, frame: frameParam.optional(), blend: z.number().min(0).max(1).default(1), mirror: z.boolean().default(false), bones: z.array(z.string()).optional(), dryRun: dryRunParam }),
    run(ctx, p) {
      const state = docState(ctx);
      const object = armatureOf(state, p.armatureId);
      const found = namedPose(object.armature, p.name);
      let bones = found.bones;
      if (p.mirror) {
        const { pose } = mirrorPose(object.armature, bones, 'flip');
        const all = { ...bones, ...pose };
        // What the pose leaves alone is left alone on the other side.
        const { pose: marks } = mirrorPose(object.armature, Object.fromEntries(Object.keys(bones).map((id) => [id, { scale: [1, 1, 1] as Vec3 }])), 'flip');
        bones = Object.fromEntries(Object.keys(marks).map((id) => [id, id in pose ? all[id] : {}]));
      }
      const only = bonesOf(object.armature, p.bones);
      const shown = p.frame === undefined ? object : armatureAt(state, object.id, p.frame);
      const next = Object.fromEntries(Object.entries(bones).filter(([id]) => !only || only.has(id)).map(([id, pose]) => [id, mixPose(shown.armature.pose?.[id], pose, p.blend) ?? {}]));
      if (Object.keys(next).length === 0) throw new Error(`The pose "${p.name}" has none of these bones`);
      if (!p.dryRun) writePose(ctx, object, next, p.frame);
      const missing = shortList(found.unmapped);
      return { id: object.id, ...(p.dryRun ? { dryRun: true } : {}), name: p.name, readyMade: found.ready, bones: Object.keys(next).length, ...(p.frame !== undefined ? { frame: p.frame } : {}), ...(missing.items.length > 0 && !found.ready ? withWarnings([`Without a counterpart here: ${missing.items.join(', ')}`]) : {}) };
    },
  }),

  defineCommand({
    id: 'pose.delete_saved',
    title: 'Gespeicherte Posen löschen',
    description: 'Delete saved poses of an armature by name. Example: { armatureId: "Human", names: ["Guard"] }. Returns the names that are left. One undo step.',
    params: z.object({ armatureId: armatureRef, names: z.array(z.string()).min(1) }),
    run(ctx, p) {
      const object = armatureOf(docState(ctx), p.armatureId);
      const known = new Set((object.armature.poses ?? []).map((s) => s.name));
      const missing = p.names.filter((n) => !known.has(n));
      if (missing.length > 0) throw new Error(`There is no saved pose ${missing.map((n) => `"${n}"`).join(', ')}. Saved: ${[...known].join(', ') || 'none'}`);
      const armature = withoutSavedPoses(object.armature, new Set(p.names));
      updateDocState(ctx, (s) => withArmature(s, object.id, armature));
      return { id: object.id, deleted: p.names.length, left: (armature.poses ?? []).map((s) => s.name) };
    },
  }),

  defineCommand({
    id: 'pose.export_library',
    title: 'Posenbibliothek speichern',
    description: 'Write saved poses of an armature to a pose library file (.json). The file also holds the skeleton, so that pose.import_library fits the poses to other skeletons. `names`: only these. An existing file is replaced only with `overwrite: true`. Example: { armatureId: "Human", file: "C:/game/poses.json" }. Returns the file and the number of poses.',
    params: z.object({ armatureId: armatureRef, file: z.string().min(1), names: z.array(z.string()).min(1).optional(), overwrite: z.boolean().default(false) }),
    history: false,
    async run(ctx, p) {
      const { armature } = armatureOf(docState(ctx), p.armatureId);
      const poses = p.names ? p.names.map((n) => armature.poses?.find((s) => s.name === n) ?? { name: n, bones: namedPose(armature, n).bones }) : (armature.poses ?? []);
      if (poses.length === 0) throw new Error('The armature has no saved poses (pose.save)');
      if (fileExtension(p.file) !== 'json') throw new Error('The file name of a pose library must end in .json');
      const { files } = requireBatch(ctx.services);
      if (!p.overwrite && (await files.stat(p.file))) throw new Error(`"${p.file}" exists already (overwrite: true replaces it)`);
      await files.writeText(p.file, writePoseFile(armature, poses));
      return { file: p.file, poses: poses.map((s) => s.name) };
    },
  }),

  defineCommand({
    id: 'pose.import_library',
    title: 'Posenbibliothek laden',
    description: 'Read a pose library file (pose.export_library) into the saved poses of an armature. Poses of a different skeleton are fitted through the bone names and the rest poses. `names`: only these. Poses whose name is taken are skipped unless `overwrite: true`. Example: { armatureId: "Boss", file: "C:/game/poses.json" }. Returns added, replaced and skipped names. dryRun: only the report. One undo step.',
    params: z.object({ armatureId: armatureRef, file: z.string().min(1), names: z.array(z.string()).min(1).optional(), overwrite: z.boolean().default(false), dryRun: dryRunParam }),
    async run(ctx, p) {
      const library = readPoseFile(await requireBatch(ctx.services).files.readText(p.file));
      const object = armatureOf(docState(ctx), p.armatureId);
      const missing = (p.names ?? []).filter((n) => !library.poses.some((s) => s.name === n));
      if (missing.length > 0) throw new Error(`The file has no pose ${missing.map((n) => `"${n}"`).join(', ')}. It has: ${library.poses.slice(0, 50).map((s) => s.name).join(', ')}`);
      let armature = object.armature;
      const out = { added: [] as string[], replaced: [] as string[], skipped: [] as string[] };
      const unmapped = new Set<string>();
      for (const pose of library.poses.filter((s) => !p.names || p.names.includes(s.name))) {
        const taken = armature.poses?.some((s) => s.name === pose.name) ?? false;
        if (taken && !p.overwrite) {
          out.skipped.push(pose.name);
          continue;
        }
        const fitted = fitPose(library.armature, pose.bones, object.armature);
        fitted.unmapped.forEach((n) => unmapped.add(n));
        armature = withSavedPose(armature, { ...pose, bones: fitted.bones });
        (taken ? out.replaced : out.added).push(pose.name);
      }
      if ((armature.poses?.length ?? 0) > MAX_SAVED_POSES) throw new Error(`An armature can have at most ${MAX_SAVED_POSES} saved poses`);
      if (!p.dryRun && armature !== object.armature) updateDocState(ctx, (s) => withArmature(s, object.id, armature));
      return { id: object.id, ...(p.dryRun ? { dryRun: true } : {}), ...out, ...withWarnings(unmapped.size > 0 ? [`Bones without a counterpart here were left out: ${[...unmapped].slice(0, 20).join(', ')}`] : undefined) };
    },
  }),
].map((c): AnyCommand => ({ ...c, formats: FREE_ONLY }));

/** Whether a bone of the armature has a key on this very frame. */
function hasKeyOn(clip: Animation, armatureId: string, frame: number): boolean {
  return Object.values(boneTracksOf(clip, armatureId) ?? {}).some((t) => [t.position, t.rotation, t.scale].some((keys) => keys?.some((k) => k.frame === frame)));
}
