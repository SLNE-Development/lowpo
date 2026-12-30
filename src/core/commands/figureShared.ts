// What the commands for figures (skeletons, clothes, motion, physics) have in common.
import { z } from 'zod';
import { MAX_KEY_FRAME, animatedState, boneTracksOf, checkKeyLimit, defaultAnimation, withBoneTracks } from '../animation';
import { findClip } from '../clips';
import type { JobKind } from '../jobs';
import { resolveObjectId } from '../refs';
import { bakedTrack, type KeyTolerance, type PoseSample } from '../rig/bakeKeys';
import { isRestPose } from '../rig/pose';
import { requireArmature, requireBone } from '../rig/model';
import type { Animation, Armature, BonePose, DocState, SceneObject } from '../types';
import { read, write } from './clip';
import type { CommandContext } from './registry';

export const armatureRef = z.string().describe('The armature object: its id or exact name.');
export const dryRunParam = z.boolean().default(false).describe('true: only report what would change.');
export const frameParam = z.number().int().min(0).max(MAX_KEY_FRAME);
export const clipParam = z.string().min(1).optional().describe('A clip (id or name). Default: the active clip.');

export type ArmatureObject = SceneObject & { readonly armature: Armature };

export const armatureOf = (state: DocState, ref: string): ArmatureObject => requireArmature(state, resolveObjectId(state, ref));

export const bonesOf = (armature: Armature, refs: readonly string[] | undefined): Set<string> | undefined => (refs ? new Set(refs.map((r) => requireBone(armature, r).id)) : undefined);

/** `list` shortened, with how many there are when it was. */
export function shortList<T>(list: readonly T[], max = 20): { items: readonly T[]; more?: number } {
  return list.length > max ? { items: list.slice(0, max), more: list.length - max } : { items: list };
}

/** The armature with `pose` (rest offsets left out). */
export function withPose(armature: Armature, pose: Readonly<Record<string, BonePose>>): Armature {
  const { pose: _old, ...rest } = armature;
  const kept = Object.fromEntries(Object.entries(pose).filter(([, p]) => !isRestPose(p)));
  return Object.keys(kept).length > 0 ? { ...rest, pose: kept } : rest;
}

/** The document showing another clip, for reading only. */
export function viewClip(state: DocState, ref: string | undefined): { state: DocState; clip: Animation } {
  if (ref === undefined) return { state, clip: state.animation ?? defaultAnimation() };
  const { clips } = read(state);
  const clip = findClip(clips, ref);
  return { state: { ...state, animation: clip }, clip };
}

/** The document with a clip replaced by a changed one (the same place in the order, active if it was). */
export function replaceClip(state: DocState, before: Animation, after: Animation): DocState {
  if (before === (state.animation ?? before)) return { ...state, animation: after };
  const { clips, active } = read(state);
  return write(state, clips.map((c) => (c.clip!.id === before.clip!.id ? after : c)), active.clip!.id === before.clip!.id ? after : active);
}

/** The armature object as it stands at a frame of the clip of `state`. */
export const armatureAt = (state: DocState, id: string, frame: number): ArmatureObject => animatedState(state, frame).objects[id] as ArmatureObject;

/** The clip with sampled poses of bones written as linear keys over the sampled frames. */
export function withBakedBones(clip: Animation, object: ArmatureObject, samples: ReadonlyMap<string, readonly PoseSample[]>, tolerance: KeyTolerance, channels?: readonly ('position' | 'rotation' | 'scale')[]): Animation {
  const tracks = boneTracksOf(clip, object.id) ?? {};
  const next = withBoneTracks(
    clip,
    object.id,
    [...samples].map(([id, list]) => [id, bakedTrack(list, tolerance, Object.hasOwn(tracks, id) ? tracks[id] : undefined, object.armature.pose?.[id], channels)] as const),
  );
  checkKeyLimit(next, 'Use a shorter range of frames.');
  return next;
}

export const keysOf = (clip: Animation, armatureId: string, ids?: Iterable<string>): number => {
  const tracks = boneTracksOf(clip, armatureId) ?? {};
  let count = 0;
  for (const id of ids ?? Object.keys(tracks)) {
    const t = Object.hasOwn(tracks, id) ? tracks[id] : undefined;
    count += (t?.position?.length ?? 0) + (t?.rotation?.length ?? 0) + (t?.scale?.length ?? 0);
  }
  return count;
};

/**
 * Runs long work in the call: `step` is called with 0..total-1; every few hundredths of a second the window gets a turn
 * and the activity list shows how far it is. Stops with an error when the job is cancelled there.
 */
export async function longWork(ctx: CommandContext, kind: JobKind, title: string, total: number, step: (i: number) => void): Promise<void> {
  let cancelled = false;
  const started = Date.now();
  let job: ReturnType<NonNullable<CommandContext['services']['jobs']>['start']> | undefined;
  try {
    let breath = Date.now();
    for (let i = 0; i < total; i++) {
      step(i);
      const now = Date.now();
      if (now - breath < 40) continue;
      // Work that is done at once does not show up in the list.
      if (!job && now - started > 400) job = ctx.services.jobs?.start({ kind, title, total, cancel: () => (cancelled = true) });
      job?.progress(i + 1, total);
      await new Promise((resolve) => setTimeout(resolve, 0));
      if (cancelled) throw new Error('Cancelled');
      breath = Date.now();
    }
    job?.finish();
  } catch (error) {
    if (cancelled) job?.cancelled();
    else job?.fail(error);
    throw error;
  }
}

export const round3 = (v: number): number => Math.round(v * 1000) / 1000 + 0;
export const round4 = (v: number): number => Math.round(v * 10000) / 10000 + 0;
export const roundVec = (v: readonly number[], digits = 4): [number, number, number] => {
  const f = 10 ** digits;
  return [Math.round(v[0] * f) / f + 0, Math.round(v[1] * f) / f + 0, Math.round(v[2] * f) / f + 0];
};
