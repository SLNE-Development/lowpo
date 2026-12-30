// Keys from sampled motion (retargeting, inverse kinematics over a range, physics): one value per frame goes in, linear
// keys come out, without the ones that lie on the way between their neighbours anyway. DOM-free.
import { replaceRange } from '../animation';
import type { BonePose, Key, ObjectTrack, Vec3 } from '../types';
import { angleBetween, eulerMatrix, mixRotation, nearestEuler } from './rotation';

/** How far the motion may be from the samples after keys are left out. */
export interface KeyTolerance {
  /** Meters. */
  position: number;
  degrees: number;
  scale: number;
}

export const exactKeys: KeyTolerance = { position: 0, degrees: 0, scale: 0 };
/** Half a millimetre and a twentieth of a degree: not to be seen. */
export const fineKeys: KeyTolerance = { position: 5e-4, degrees: 0.05, scale: 5e-4 };

export interface Sample {
  readonly frame: number;
  readonly value: Vec3;
}

/** Douglas-Peucker over time: the frames that have to be keys so that linear interpolation stays within `tolerance`. */
function keep(samples: readonly Sample[], tolerance: number, deviation: (a: Sample, b: Sample, at: Sample) => number): boolean[] {
  const kept = samples.map((_, i) => i === 0 || i === samples.length - 1);
  if (tolerance <= 0) return samples.map(() => true);
  const todo: [number, number][] = [[0, samples.length - 1]];
  while (todo.length > 0) {
    const [a, b] = todo.pop()!;
    let worst = tolerance;
    let at = -1;
    for (let i = a + 1; i < b; i++) {
      const d = deviation(samples[a], samples[b], samples[i]);
      if (d > worst) {
        worst = d;
        at = i;
      }
    }
    if (at < 0) continue;
    kept[at] = true;
    todo.push([a, at], [at, b]);
  }
  return kept;
}

const share = (a: Sample, b: Sample, at: Sample) => (at.frame - a.frame) / (b.frame - a.frame);

/** Linear keys for a channel; one key when nothing moves. */
export function channelKeys(samples: readonly Sample[], channel: 'position' | 'rotation' | 'scale', tolerance: KeyTolerance): Key<Vec3>[] {
  if (samples.length === 0) return [];
  const kept =
    channel === 'rotation'
      ? keep(samples, tolerance.degrees, (a, b, at) => angleBetween(mixRotation(eulerMatrix(a.value), eulerMatrix(b.value), share(a, b, at)), eulerMatrix(at.value)))
      : keep(samples, channel === 'position' ? tolerance.position : tolerance.scale, (a, b, at) => {
          const t = share(a, b, at);
          return Math.hypot(...at.value.map((v, c) => v - (a.value[c] + (b.value[c] - a.value[c]) * t)));
        });
  let previous: Vec3 | undefined;
  const keys = samples.flatMap((s, i): Key<Vec3>[] => {
    if (!kept[i]) return [];
    const value = channel === 'rotation' ? nearestEuler(s.value, previous) : s.value;
    previous = value;
    return [{ frame: s.frame, value, interpolation: 'linear' }];
  });
  return keys.length === 2 && keys[0].value.every((v, c) => Math.abs(v - keys[1].value[c]) < 1e-9) ? [keys[0]] : keys;
}

export interface PoseSample {
  readonly frame: number;
  readonly pose: BonePose | undefined;
}

/**
 * The track of a bone with its keys from the first to the last sampled frame replaced by the samples. Channels that are
 * at rest all the time get no keys, unless the bone has a static value or keys there that would show instead.
 */
export function bakedTrack(samples: readonly PoseSample[], tolerance: KeyTolerance, before: ObjectTrack | undefined, fallback: BonePose | undefined, channels: readonly ('position' | 'rotation' | 'scale')[] = ['position', 'rotation', 'scale']): ObjectTrack {
  const [from, to] = [samples[0].frame, samples[samples.length - 1].frame];
  const out: { position?: readonly Key<Vec3>[]; rotation?: readonly Key<Vec3>[]; scale?: readonly Key<Vec3>[] } & ObjectTrack = { ...before };
  for (const channel of channels) {
    const rest: Vec3 = channel === 'scale' ? [1, 1, 1] : [0, 0, 0];
    const values = samples.map((s): Sample => ({ frame: s.frame, value: s.pose?.[channel] ?? rest }));
    const still = values.every((s) => s.value.every((v, c) => Math.abs(v - rest[c]) < 1e-7));
    if (still && !before?.[channel]?.length && !fallback?.[channel]) continue;
    const keys = channelKeys(values, channel, tolerance);
    // One key for a still channel would let earlier or later keys of the clip run through the range.
    const closed = keys.length === 1 && to > from && before?.[channel]?.length ? [keys[0], { ...keys[0], frame: to }] : keys;
    (out as Record<string, unknown>)[channel] = replaceRange(before?.[channel], from, to, closed);
  }
  return out;
}
