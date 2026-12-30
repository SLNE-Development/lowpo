// Poses, bone keys and skin weights mirrored to the other side (across the plane x = 0 of the armature). Bones find their
// counterpart by name (mirrorNames.ts); their own axes may differ between the sides. DOM-free.
import type { Mat3 } from '../transformMath';
import type { Armature, BonePose, Key, MeshWeights, ObjectTrack, Vec3 } from '../types';
import { mirrorBoneMap } from './mirrorNames';
import { eulerMatrix, eulerOf, mul3, nearestEuler, transpose3, turn } from './rotation';
import { packInfluences, pairsOf } from './weights';

export const mirrorModes = ['flip', 'left_to_right', 'right_to_left'] as const;
/** 'flip' = both sides change places; the others copy one side onto the other. */
export type MirrorMode = (typeof mirrorModes)[number];

const MIRROR: Mat3 = [-1, 0, 0, 0, 1, 0, 0, 0, 1];
const tidy = (v: number) => Math.round(v * 1e6) / 1e6 + 0;

/** How the pose offset of one bone reads as the offset of its counterpart. */
class BoneMirror {
  private readonly across: Mat3;

  constructor(from: Vec3, to: Vec3) {
    // Out of the frame of the one bone, across the plane, into the frame of the other.
    this.across = mul3(transpose3(eulerMatrix(to)), mul3(MIRROR, eulerMatrix(from)));
  }

  position(v: Vec3): Vec3 {
    return turn(this.across, v).map(tidy) as Vec3;
  }

  rotation(v: Vec3): Vec3 {
    return eulerOf(mul3(mul3(this.across, eulerMatrix(v)), transpose3(this.across)));
  }

  scale(v: Vec3): Vec3 {
    const a = this.across;
    return [0, 1, 2].map((r) => tidy(a[r * 3] ** 2 * v[0] + a[r * 3 + 1] ** 2 * v[1] + a[r * 3 + 2] ** 2 * v[2])) as Vec3;
  }

  pose(p: BonePose): BonePose {
    return { ...(p.position ? { position: this.position(p.position) } : {}), ...(p.rotation ? { rotation: this.rotation(p.rotation) } : {}), ...(p.scale ? { scale: this.scale(p.scale) } : {}) };
  }
}

/** Per bone that changes: the bone its new pose comes from. */
export function mirrorSources(armature: Armature, mode: MirrorMode): Map<string, string> {
  const pairs = mirrorBoneMap(armature);
  const out = new Map<string, string>();
  for (const bone of armature.bones) {
    const other = pairs.get(bone.id);
    // A bone in the middle is mirrored onto itself, only when everything changes sides.
    if (other === undefined) {
      if (mode === 'flip') out.set(bone.id, bone.id);
      continue;
    }
    if (mode === 'flip') out.set(bone.id, other);
    else if (sideOf(bone.name) === (mode === 'left_to_right' ? 'right' : 'left')) out.set(bone.id, other);
  }
  return out;
}

/** The side a paired bone is on, by its name. */
function sideOf(name: string): 'left' | 'right' {
  const word = /left|right/i.exec(name);
  if (word) return word[0].toLowerCase() as 'left' | 'right';
  // `mirrorBoneMap` pairs by a lone L or R; the last one counts there too.
  const letters = name.match(/(?:^|[^A-Za-z]|(?<=[a-z0-9]))([lrLR])(?![A-Za-z])/g);
  return letters && letters[letters.length - 1].slice(-1).toLowerCase() === 'l' ? 'left' : 'right';
}

const restOf = (armature: Armature) => new Map(armature.bones.map((b) => [b.id, b.rotation]));

/** The mirrored pose: of `bones` only (default all bones the mode changes). */
export function mirrorPose(armature: Armature, pose: Readonly<Record<string, BonePose>>, mode: MirrorMode, only?: ReadonlySet<string>): { pose: Record<string, BonePose>; changed: string[] } {
  const rest = restOf(armature);
  const out: Record<string, BonePose> = { ...pose };
  const changed: string[] = [];
  for (const [to, from] of mirrorSources(armature, mode)) {
    if (only && !only.has(to)) continue;
    const source = pose[from];
    if (source) out[to] = new BoneMirror(rest.get(from)!, rest.get(to)!).pose(source);
    else delete out[to];
    if (source || pose[to]) changed.push(to);
  }
  return { pose: out, changed };
}

/** The tracks of bones mirrored, key by key: the movement between the keys is mirrored exactly too. */
export function mirrorTracks(armature: Armature, tracks: Readonly<Record<string, ObjectTrack>>, mode: MirrorMode, only?: ReadonlySet<string>): Record<string, ObjectTrack> {
  const rest = restOf(armature);
  const out: Record<string, ObjectTrack> = { ...tracks };
  for (const [to, from] of mirrorSources(armature, mode)) {
    if (only && !only.has(to)) continue;
    const track = Object.hasOwn(tracks, from) ? tracks[from] : undefined;
    if (!track) {
      delete out[to];
      continue;
    }
    const m = new BoneMirror(rest.get(from)!, rest.get(to)!);
    const map = (keys: readonly Key<Vec3>[] | undefined, change: (v: Vec3) => Vec3, angles = false) => {
      let previous: Vec3 | undefined;
      return keys?.map((k) => {
        const value = angles ? nearestEuler(change(k.value), previous) : change(k.value);
        previous = value;
        return { ...k, value };
      });
    };
    out[to] = {
      ...(track.position ? { position: map(track.position, (v) => m.position(v)) } : {}),
      ...(track.rotation ? { rotation: map(track.rotation, (v) => m.rotation(v), true) } : {}),
      ...(track.scale ? { scale: map(track.scale, (v) => m.scale(v)) } : {}),
      ...(track.holdBefore ? { holdBefore: track.holdBefore } : {}),
    };
  }
  return out;
}

export interface WeightMirror {
  weights: MeshWeights;
  /** Vertices that got new weights. */
  changed: number;
  /** Vertices without a partner on the other side: their weights are those of the nearest place on the surface. */
  approximate: number;
  /** Vertices of the other side for which nothing was near enough. */
  missing: number;
}

/**
 * Weights copied across the plane x = `centre`. `points` are the vertices in armature space; `sample(p)` gives the
 * influences at the nearest place of the source surface as [bone id, weight], with its distance. Vertices on the plane get
 * the mean of both sides. `side` is the side copied FROM (+1 = positive x).
 */
export function mirrorWeights(
  armature: Armature,
  points: readonly number[],
  weights: MeshWeights,
  side: 1 | -1,
  centre: number,
  tolerance: number,
  sample: (p: Vec3) => { influences: [string, number][]; distance: number } | null,
  maxDistance: number,
): WeightMirror {
  const pairs = mirrorBoneMap(armature);
  const bones = [...weights.bones];
  const slots = new Map(bones.map((id, i) => [id, i]));
  const slot = (id: string) => {
    let i = slots.get(id);
    if (i === undefined) slots.set(id, (i = bones.push(id) - 1));
    return i;
  };
  const vertices = [...weights.vertices];
  // Exact partners first: a grid of the vertices.
  const cell = Math.max(tolerance, 1e-6);
  const grid = new Map<string, number[]>();
  const key = (x: number, y: number, z: number) => `${x},${y},${z}`;
  const cellOf = (v: number) => Math.floor(v / cell);
  for (let v = 0; v < points.length / 3; v++) {
    const k = key(cellOf(points[v * 3]), cellOf(points[v * 3 + 1]), cellOf(points[v * 3 + 2]));
    const list = grid.get(k);
    if (list) list.push(v);
    else grid.set(k, [v]);
  }
  const partner = (p: Vec3): number => {
    let best = -1;
    let least = tolerance;
    const [cx, cy, cz] = p.map(cellOf);
    for (let x = cx - 1; x <= cx + 1; x++) for (let y = cy - 1; y <= cy + 1; y++) for (let z = cz - 1; z <= cz + 1; z++) {
      for (const v of grid.get(key(x, y, z)) ?? []) {
        const d = Math.hypot(points[v * 3] - p[0], points[v * 3 + 1] - p[1], points[v * 3 + 2] - p[2]);
        if (d <= least) {
          least = d;
          best = v;
        }
      }
    }
    return best;
  };
  const report = { changed: 0, approximate: 0, missing: 0 };
  for (let v = 0; v < points.length / 3; v++) {
    const x = points[v * 3] - centre;
    const middle = Math.abs(x) <= tolerance;
    if (!middle && Math.sign(x) === side) continue;
    let list: number[];
    if (middle) {
      const own = pairsOf(weights.vertices[v]).map(([b, w]) => [weights.bones[b], w] as [string, number]);
      list = packInfluences([...own, ...own.map(([id, w]): [string, number] => [pairs.get(id) ?? id, w])].map(([id, w]) => [slot(id), w]));
    } else {
      const p: Vec3 = [2 * centre - points[v * 3], points[v * 3 + 1], points[v * 3 + 2]];
      const twin = partner(p);
      let found: [string, number][];
      if (twin >= 0) found = pairsOf(weights.vertices[twin]).map(([b, w]) => [weights.bones[b], w]);
      else {
        const near = sample(p);
        if (!near || near.distance > maxDistance) {
          report.missing++;
          continue;
        }
        report.approximate++;
        found = near.influences;
      }
      list = packInfluences(found.map(([id, w]) => [slot(pairs.get(id) ?? id), w]));
    }
    if (list.length !== weights.vertices[v].length || list.some((n, i) => Math.abs(n - weights.vertices[v][i]) > 1e-9)) report.changed++;
    vertices[v] = list;
  }
  return { weights: { bones, vertices }, ...report };
}
