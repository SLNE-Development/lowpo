// Puts the joints of a ready-made skeleton (skeletons.ts) into a mesh: the body is cut into slices, and joints go to the
// middle of the slices of legs, arms, trunk and neck. What a slice does not show (a skirt, arms at the sides) keeps the
// place it has in an average body of that size, and the caller is told. DOM-free.
//
// Points are in the space of the new armature: ground at y = 0, the figure looks along +Z.
import type { Vec3 } from '../types';
import { add, distance, dot, madd, mix, mulS, sub, unit } from './rotation';
import { animalJoints, animals, humanJoints, type AnimalJoints, type AnimalKind, type AnimalProportions, type HumanJoints, type HumanProportions, type HumanSide } from './skeletons';

/** One closed outline of a slice. */
export interface Outline {
  /** Middle of the outline (mean of the line, weighted by length). */
  center: Vec3;
  min: Vec3;
  max: Vec3;
  /** Length of the outline. */
  length: number;
}

/** The outlines in which a plane cuts triangles (9 numbers each); outlines that lie in each other are one. */
export function slice(triangles: ArrayLike<number>, origin: Vec3, normal: Vec3): Outline[] {
  const parent: number[] = [];
  const find = (i: number): number => {
    while (parent[i] !== i) i = parent[i] = parent[parent[i]];
    return i;
  };
  const nodes = new Map<string, number>();
  const node = (p: Vec3) => {
    const key = p.map((v) => Math.round(v * 1e5)).join(',');
    let i = nodes.get(key);
    if (i === undefined) {
      i = parent.push(parent.length) - 1;
      nodes.set(key, i);
    }
    return i;
  };
  const segments: { a: Vec3; b: Vec3; at: number }[] = [];
  const offset = dot(origin, normal);
  for (let t = 0; t + 8 < triangles.length; t += 9) {
    const d = [0, 1, 2].map((k) => triangles[t + k * 3] * normal[0] + triangles[t + k * 3 + 1] * normal[1] + triangles[t + k * 3 + 2] * normal[2] - offset);
    const above = d.map((v) => v >= 0);
    if (above[0] === above[1] && above[1] === above[2]) continue;
    const ends: Vec3[] = [];
    for (let k = 0; k < 3; k++) {
      const n = (k + 1) % 3;
      if (above[k] === above[n]) continue;
      // Always from the lower vertex up, so that both triangles of an edge get the very same point.
      const [lo, hi] = above[k] ? [n, k] : [k, n];
      const f = d[lo] / (d[lo] - d[hi]);
      const at = (c: number) => triangles[t + lo * 3 + c] + (triangles[t + hi * 3 + c] - triangles[t + lo * 3 + c]) * f;
      ends.push([at(0), at(1), at(2)]);
    }
    const [i, j] = [node(ends[0]), node(ends[1])];
    parent[find(i)] = find(j);
    segments.push({ a: ends[0], b: ends[1], at: i });
  }
  const groups = new Map<number, Outline>();
  for (const s of segments) {
    const root = find(s.at);
    let g = groups.get(root);
    if (!g) groups.set(root, (g = { center: [0, 0, 0], min: [Infinity, Infinity, Infinity], max: [-Infinity, -Infinity, -Infinity], length: 0 }));
    const l = distance(s.a, s.b);
    g.length += l;
    g.center = madd(g.center, mix(s.a, s.b, 0.5), l);
    for (const p of [s.a, s.b]) for (let c = 0; c < 3; c++) {
      g.min[c] = Math.min(g.min[c], p[c]);
      g.max[c] = Math.max(g.max[c], p[c]);
    }
  }
  let list = [...groups.values()].filter((g) => g.length > 1e-9).map((g) => ({ ...g, center: mulS(g.center, 1 / g.length) }));
  // Parts that overlap in the plane (a nested shell, a boot around a leg) belong together.
  list.sort((a, b) => b.length - a.length);
  const out: Outline[] = [];
  for (const g of list) {
    const host = out.find((o) => [0, 1, 2].every((c) => g.center[c] >= o.min[c] - 1e-9 && g.center[c] <= o.max[c] + 1e-9));
    if (!host) out.push(g);
  }
  list = out;
  return list;
}

const nearest = (outlines: readonly Outline[], p: Vec3): Outline | undefined => outlines.reduce<Outline | undefined>((best, o) => (!best || distance(o.center, p) < distance(best.center, p) ? o : best), undefined);

const boundsOf = (triangles: ArrayLike<number>): { min: Vec3; max: Vec3 } => {
  const min: Vec3 = [Infinity, Infinity, Infinity];
  const max: Vec3 = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < triangles.length; i++) {
    const c = i % 3;
    if (triangles[i] < min[c]) min[c] = triangles[i];
    if (triangles[i] > max[c]) max[c] = triangles[i];
  }
  return { min, max };
};

const UP: Vec3 = [0, 1, 0];

export interface Fitted<J> {
  joints: J;
  /** Which parts of the body were found in the mesh, and which were placed by proportion. */
  found: string[];
  estimated: string[];
}

/** The joints of a human in the triangles of a body in T- or A-pose. */
export function fitHuman(triangles: ArrayLike<number>, proportions: HumanProportions, armAngle: number): Fitted<HumanJoints> {
  const box = boundsOf(triangles);
  const height = box.max[1] - box.min[1];
  const ground = box.min[1];
  const cx = (box.min[0] + box.max[0]) / 2;
  const lowest: Vec3 = [cx, ground, (box.min[2] + box.max[2]) / 2];
  const base = humanJoints(height, proportions, armAngle);
  const shift = (p: Vec3): Vec3 => add(p, lowest);
  const moved = (s: HumanSide): HumanSide => Object.fromEntries(Object.entries(s).map(([k, v]) => [k, shift(v as Vec3)])) as unknown as HumanSide;
  const joints: HumanJoints = { hips: shift(base.hips), neck: shift(base.neck), headBase: shift(base.headBase), headTop: shift(base.headTop), left: moved(base.left), right: moved(base.right) };
  const found: string[] = [];
  const estimated: string[] = [];
  const at = (f: number) => slice(triangles, [cx, ground + f * height, 0], UP);

  // Legs: one outline on either side of the middle, from the shins up to the crotch.
  const legs = (f: number): { left: Outline; right: Outline } | null => {
    const o = at(f);
    const left = o.filter((g) => g.min[0] > cx - 0.004 * height).sort((a, b) => a.center[0] - b.center[0])[0];
    const right = o.filter((g) => g.max[0] < cx + 0.004 * height).sort((a, b) => b.center[0] - a.center[0])[0];
    return left && right && !o.some((g) => g.min[0] < cx - 0.01 * height && g.max[0] > cx + 0.01 * height) ? { left, right } : null;
  };
  let crotch: number | null = null;
  for (let f = 0.15; f <= 0.66; f += 0.01) {
    if (!legs(f)) break;
    crotch = f;
  }
  if (crotch !== null && crotch > 0.25) {
    found.push('legs');
    const hipF = Math.min(crotch + 0.045, 0.7);
    const top = legs(crotch - 0.02) ?? legs(crotch)!;
    const middle = nearest(at(hipF), [cx, ground + hipF * height, lowest[2]]);
    const ankleF = 0.055;
    const kneeF = ankleF + (hipF - ankleF) * 0.495;
    for (const side of ['left', 'right'] as const) {
      const ankle = legs(ankleF)?.[side];
      const knee = legs(kneeF)?.[side];
      const j = joints[side];
      j.hip = [cx + (top[side].center[0] - cx) * 0.95, ground + hipF * height, middle?.center[2] ?? top[side].center[2]];
      j.knee = knee?.center ?? mix(j.hip, top[side].center, 0.5);
      if (ankle) j.ankle = ankle.center;
      // The foot: the points below the ankle on this side.
      let tip: Vec3 | null = null;
      for (let i = 0; i < triangles.length; i += 3) {
        const p: Vec3 = [triangles[i], triangles[i + 1], triangles[i + 2]];
        if (p[1] < j.ankle[1] && (side === 'left' ? p[0] > cx : p[0] < cx) && Math.abs(p[0] - j.ankle[0]) < 0.12 * height && (!tip || p[2] > tip[2])) tip = p;
      }
      if (tip && tip[2] - j.ankle[2] > 0.02 * height) {
        const reach = tip[2] - j.ankle[2];
        const y = ground + 0.014 * height;
        const x = j.ankle[0] + (tip[0] - j.ankle[0]) * 0.5;
        j.toe = [x, y, j.ankle[2] + reach * 0.66];
        j.toeTip = [x, y, j.ankle[2] + reach * 0.96];
      }
    }
    joints.hips = [cx, joints.left.hip[1] + 0.012 * height, middle?.center[2] ?? joints.hips[2]];
  } else estimated.push('legs (no gap between them)');

  // Arms: from the tip of the hand inwards until the outline grows into the trunk.
  let arms = 0;
  for (const [side, s] of [['left', 1], ['right', -1]] as const) {
    let tip: Vec3 | null = null;
    for (let i = 0; i < triangles.length; i += 3) {
      const x = (triangles[i] - cx) * s;
      if (triangles[i + 1] > ground + 0.3 * height && (!tip || x > (tip[0] - cx) * s)) tip = [triangles[i], triangles[i + 1], triangles[i + 2]];
    }
    if (!tip || (tip[0] - cx) * s < 0.24 * height) continue;
    const reach = (tip[0] - cx) * s;
    const line: Vec3[] = [];
    const sizes: number[] = [];
    let root: number | null = null;
    let last = tip;
    for (let x = reach - 0.012 * height; x > 0.03 * height; x -= 0.01 * height) {
      const o = nearest(slice(triangles, [cx + s * x, 0, 0], [1, 0, 0]), last);
      if (!o) continue;
      const size = o.max[1] - o.min[1];
      const usual = sizes.length > 4 ? [...sizes].sort((a, b) => a - b)[sizes.length >> 1] : Infinity;
      if (size > Math.max(usual * 2, 0.1 * height)) {
        root = x;
        break;
      }
      sizes.push(size);
      line.push(o.center);
      last = o.center;
    }
    if (root === null || line.length < 8) continue;
    arms++;
    // The arm's direction from its outer to its inner half, taken on to the shoulder just inside the trunk.
    const mean = (list: readonly Vec3[]) => mulS(list.reduce<Vec3>((a, p) => add(a, p), [0, 0, 0]), 1 / list.length);
    const inner = mean(line.slice(-Math.ceil(line.length / 3)));
    const outer = mean(line.slice(Math.floor(line.length / 4), Math.ceil(line.length / 2)));
    const out = unit(sub(outer, inner), [s, 0, 0]);
    const shoulderX = cx + s * Math.max(0.05 * height, root - 0.012 * height);
    const shoulder = madd(inner, out, (shoulderX - inner[0]) / (out[0] || s));
    const along = sub(tip, shoulder);
    const middle = (t: number): Vec3 => {
      const guess = add(shoulder, mulS(along, t));
      const o = nearest(slice(triangles, guess, unit(along)), guess);
      return o && distance(o.center, guess) < 0.06 * height ? o.center : guess;
    };
    const j = joints[side];
    j.shoulder = shoulder;
    j.elbow = middle(0.396);
    j.wrist = middle(0.758);
    j.handTip = [tip[0], j.wrist[1] + (tip[1] - j.wrist[1]) * 0.9, tip[2]];
  }
  if (arms === 2) found.push('arms');
  else estimated.push('arms (not stretched out to the side)');

  // Neck: the narrowest slice above the shoulders.
  const shoulderF = (Math.min(joints.left.shoulder[1], joints.right.shoulder[1]) - ground) / height;
  let neck: { f: number; width: number; center: Vec3 } | null = null;
  for (let f = Math.min(0.9, shoulderF + 0.015); f < 0.94; f += 0.005) {
    const o = nearest(at(f), [cx, ground + f * height, lowest[2]]);
    if (!o) continue;
    const width = o.max[0] - o.min[0];
    if (!neck || width < neck.width - 1e-6) neck = { f, width, center: o.center };
  }
  const head = neck && nearest(at((neck.f + 1) / 2), [cx, 0, neck.center[2]]);
  if (neck && head && neck.width < (head.max[0] - head.min[0]) * 0.95) {
    found.push('neck');
    joints.neck = [cx, ground + Math.max(shoulderF + 0.01, neck.f - 0.02) * height, neck.center[2]];
    joints.headBase = [cx, Math.max(joints.neck[1] + 0.02 * height, ground + (neck.f + 0.02) * height), neck.center[2]];
    joints.headTop = [cx, ground + height, joints.headBase[2]];
  } else {
    estimated.push('neck (no narrow place found)');
    if (joints.neck[1] < joints.hips[1] + 0.15 * height) joints.neck = [cx, joints.hips[1] + 0.2 * height, joints.hips[2]];
  }
  return { joints, found, estimated };
}

/** The joints of a standing animal that looks along +Z. */
export function fitAnimal(triangles: ArrayLike<number>, kind: AnimalKind, proportions: AnimalProportions): Fitted<AnimalJoints> {
  const box = boundsOf(triangles);
  const ground = box.min[1];
  const cx = (box.min[0] + box.max[0]) / 2;
  const found: string[] = [];
  const estimated: string[] = [];
  const t = animals[kind].side;
  // The back: how high the trunk is halfway along.
  const trunk = slice(triangles, [0, 0, (box.min[2] + box.max[2]) / 2], [0, 0, 1]).sort((a, b) => b.max[1] - a.max[1])[0];
  const back = trunk ? trunk.max[1] - ground : (box.max[1] - ground) * 0.75;
  const height = back / 1.02;
  const paws = slice(triangles, [0, ground + 0.12 * height, 0], UP);
  const zs = [...paws].sort((a, b) => b.center[2] - a.center[2]);
  const front = zs.slice(0, 2);
  const rear = zs.slice(-2);
  const pairs = paws.length >= 4 && [front, rear].every((p) => (p[0].center[0] - cx) * (p[1].center[0] - cx) < 0);
  const atLow = (a: Vec3, b: Vec3) => a[2] + ((a[1] - 0.12) / (a[1] - b[1])) * (b[2] - a[2]);
  const lowFront = atLow(t.wrist, t.paw);
  const lowRear = atLow(t.hock, t.toe);
  let body = proportions.body ?? 1;
  let width = proportions.width ?? 1;
  let z = (box.min[2] + box.max[2]) / 2;
  if (pairs) {
    found.push('legs');
    const mid = (p: Outline[]) => (p[0].center[2] + p[1].center[2]) / 2;
    const span = (mid(front) - mid(rear)) / height;
    // Only the trunk stretches; the legs hang on its ends.
    body = Math.max(0.3, (span - (lowFront - lowRear) + (t.shoulder[2] - t.hip[2])) / (t.shoulder[2] - t.hip[2]));
    width = Math.abs([...front, ...rear].reduce((a, p) => a + Math.abs(p.center[0] - cx), 0) / 4 / height / t.wrist[0]);
    z = mid(front) - (t.shoulder[2] * body + lowFront - t.shoulder[2]) * height;
  } else estimated.push('legs (no four separate legs near the ground)');
  const joints = animalJoints(kind, height, { ...proportions, body, width });
  const shift = (p: Vec3): Vec3 => add(p, [cx, ground, z]);
  const moved = <T extends object>(side: T): T => Object.fromEntries(Object.entries(side).map(([k, v]) => [k, shift(v as Vec3)])) as T;
  const out: AnimalJoints = {
    back: joints.back.map(shift) as AnimalJoints['back'],
    headBase: shift(joints.headBase),
    headTip: shift(joints.headTip),
    tail: joints.tail.map(shift) as AnimalJoints['tail'],
    left: moved(joints.left),
    right: moved(joints.right),
  };
  // Nose and tail: the points farthest to the front and to the back.
  let nose: Vec3 | null = null;
  let end: Vec3 | null = null;
  for (let i = 0; i < triangles.length; i += 3) {
    const p: Vec3 = [triangles[i], triangles[i + 1], triangles[i + 2]];
    if (p[1] > ground + 0.55 * height && (!nose || p[2] > nose[2])) nose = p;
    if (p[1] > ground + 0.2 * height && (!end || p[2] < end[2])) end = p;
  }
  const neckStart = out.back[3];
  if (nose && nose[2] > neckStart[2] + 0.15 * height) {
    found.push('head');
    const tip: Vec3 = [cx, nose[1], nose[2]];
    const plan = sub(out.headTip, neckStart);
    const share = distance(out.headBase, neckStart) / (distance(out.headBase, neckStart) + distance(out.headTip, out.headBase));
    // The crook of the neck keeps its place relative to the line from the shoulders to the nose.
    const bend = sub(sub(out.headBase, neckStart), mulS(plan, share));
    const scale = distance(tip, neckStart) / Math.hypot(...plan);
    out.headBase = add(add(neckStart, mulS(sub(tip, neckStart), share)), mulS(bend, scale));
    const top = nearest(slice(triangles, out.headBase, unit(sub(tip, out.headBase))), out.headBase);
    if (top && distance(top.center, out.headBase) < 0.3 * height) out.headBase = [cx, top.center[1], top.center[2]];
    out.headTip = tip;
  } else estimated.push('head');
  if (end && end[2] < out.back[0][2] - 0.2 * height) {
    found.push('tail');
    out.tail = [[cx, out.tail[0][1], Math.max(out.tail[0][2], out.back[0][2] - 0.12 * height)], [cx, end[1], end[2]]];
  } else estimated.push('tail');
  return { joints: out, found, estimated };
}

/** Both sides made mirror images of each other (their mean), about the plane through the hips. */
export function symmetric<S extends object, J extends { left: S; right: S }>(joints: J, centre: number): J {
  const flip = (p: Vec3): Vec3 => [2 * centre - p[0], p[1], p[2]];
  const left: Record<string, Vec3> = {};
  const right: Record<string, Vec3> = {};
  for (const [key, value] of Object.entries(joints.left) as [string, Vec3][]) {
    left[key] = mix(value, flip((joints.right as Record<string, Vec3>)[key]), 0.5);
    right[key] = flip(left[key]);
  }
  return { ...joints, left: left as S, right: right as S };
}
