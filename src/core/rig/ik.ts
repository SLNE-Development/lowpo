// Inverse kinematics on a chain of bones: which rotations bring the end of the chain to a point. Two bones (arm, leg) are
// solved exactly, with the elbow or knee turned towards a pole; longer chains with FABRIK or CCD. Joint limits
// (limits.ts) are kept. Everything is in armature space; only pose rotations change, so bones keep their length.
// Deterministic. DOM-free.
import type { Mat3 } from '../transformMath';
import type { Armature, BonePose, Vec3 } from '../types';
import { clampRotation, hingeAxis } from './limits';
import { IDENTITY, invert, MAT, mul, poseMatrices, restMatrix, transformPoint } from './pose';
import { add, axisAngle, columnOf, cross, distance, dot, eulerMatrix, eulerOf, fromColumns, fromTo, IDENTITY3, length, madd, mul3, mulS, nearestEuler, perpendicular, reject, rotationOf, sub, swingTwist, transpose3, turn, unit } from './rotation';

export const ikSolvers = ['auto', 'two_bone', 'fabrik', 'ccd'] as const;
export type IkSolver = (typeof ikSolvers)[number];

export interface IkRequest {
  /** The armature in the pose to start from. */
  armature: Armature;
  /** The bone (id) that is brought to the target. */
  bone: string;
  /** 'head': its joint (the bones above it turn); 'tail': its tip (it turns too). */
  end: 'head' | 'tail';
  /** How many bones turn. */
  chain: number;
  target: Vec3;
  /** A point the middle joint (elbow, knee) is turned towards. */
  pole?: Vec3;
  solver?: IkSolver;
  limits?: boolean;
  /** Only with end 'head': what the bone itself does. 'follow' = it keeps its pose, 'keep' = it keeps its direction in space, or a rotation in armature space. */
  endRotation?: 'follow' | 'keep' | Mat3;
  /** Distance to the target that counts as reached. */
  tolerance?: number;
  iterations?: number;
}

export interface IkResult {
  /** The new poses of the bones that turned, by bone id. */
  pose: Record<string, BonePose>;
  /** The bones that turn, from the root of the chain. */
  chain: string[];
  /** How far the end stays from the target, meters. */
  error: number;
  reached: boolean;
  /** Bones (ids) that stand at a joint limit. */
  limited: string[];
  /** The target is farther away than the chain is long. */
  tooFar: boolean;
  solver: Exclude<IkSolver, 'auto'>;
}

interface Link {
  id: string;
  index: number;
  /** Rest matrix relative to the parent bone. */
  local: ArrayLike<number>;
  position: Vec3;
  scale: Vec3;
  rotation: Mat3;
}

/** The chain with its forward kinematics. */
class Chain {
  /** Matrix of every link in armature space, and the same without the link's own pose rotation. */
  readonly matrices: ArrayLike<number>[] = [];
  private readonly limited: boolean[];

  constructor(
    readonly armature: Armature,
    readonly links: Link[],
    private readonly parent: ArrayLike<number>,
    /** The end point in the frame of the last link. */
    readonly tip: Vec3,
    private readonly useLimits: boolean,
  ) {
    this.limited = links.map(() => false);
    this.update(0);
  }

  update(from: number): void {
    for (let i = from; i < this.links.length; i++) {
      const link = this.links[i];
      const above = i === 0 ? this.parent : this.matrices[i - 1];
      const r = link.rotation;
      const [s, p] = [link.scale, link.position];
      const own = [r[0] * s[0], r[1] * s[1], r[2] * s[2], p[0], r[3] * s[0], r[4] * s[1], r[5] * s[2], p[1], r[6] * s[0], r[7] * s[1], r[8] * s[2], p[2]];
      this.matrices[i] = mul(mul(above, link.local), own);
    }
  }

  /** The axes the pose rotation of link `i` is measured in. */
  frame(i: number): Mat3 {
    return rotationOf(mul(i === 0 ? this.parent : this.matrices[i - 1], this.links[i].local));
  }

  /** Joint `i` (the head of link i), or the end point for i = the number of links. */
  joint(i: number): Vec3 {
    if (i === this.links.length) return transformPoint(this.matrices[i - 1], this.tip);
    const m = this.matrices[i];
    return [m[3], m[7], m[11]];
  }

  joints(): Vec3[] {
    return Array.from({ length: this.links.length + 1 }, (_, i) => this.joint(i));
  }

  set(i: number, rotation: Mat3): void {
    const link = this.links[i];
    const bone = this.armature.bones[link.index];
    const { matrix, clamped } = this.useLimits ? clampRotation(rotation, bone.limits) : { matrix: rotation, clamped: false };
    link.rotation = matrix;
    this.limited[i] = clamped;
    this.update(i);
  }

  /** Turns link `i` so that its far joint points in `direction` (armature space), by the shortest way. */
  aim(i: number, direction: Vec3): void {
    const frame = transpose3(this.frame(i));
    const now = turn(frame, unit(sub(this.joint(i + 1), this.joint(i))));
    this.set(i, mul3(fromTo(now, turn(frame, direction)), this.links[i].rotation));
  }

  hinge(i: number): Vec3 | null {
    return this.useLimits ? hingeAxis(this.armature.bones[this.links[i].index]) : null;
  }

  atLimit(): string[] {
    return this.links.filter((_, i) => this.limited[i]).map((l) => l.id);
  }

  save(): Mat3[] {
    return this.links.map((l) => l.rotation);
  }

  restore(rotations: readonly Mat3[]): void {
    this.links.forEach((l, i) => (l.rotation = rotations[i]));
    // Which joints are at a limit is worked out again.
    rotations.forEach((r, i) => this.set(i, r));
  }
}

/** The bones above `index`, nearest first. */
function ancestors(armature: Armature, index: number): number[] {
  const out: number[] = [];
  const at = new Map(armature.bones.map((b, i) => [b.id, i]));
  for (let p = armature.bones[index].parentId; p !== null; ) {
    const i = at.get(p);
    if (i === undefined || out.includes(i)) break;
    out.push(i);
    p = armature.bones[i].parentId;
  }
  return out;
}

const REST: Vec3 = [0, 0, 0];

function twoBones(chain: Chain, target: Vec3, pole: Vec3 | undefined): void {
  const [a, b, c] = chain.joints();
  const l1 = distance(a, b);
  const l2 = distance(b, c);
  if (l1 < 1e-9 || l2 < 1e-9) return;
  const upper = rotationOf(chain.matrices[0]);
  const u = unit(sub(b, a));
  const lower = unit(sub(c, b));
  // The axis the lower bone bends about: its hinge, else the bend it has now, else its own X axis.
  const hinge = chain.hinge(1);
  const bend = cross(u, lower);
  const axis = hinge ? turn(chain.frame(1), hinge) : length(bend) > 1e-3 ? unit(bend) : columnOf(chain.frame(1), 0);
  const bendNow = unit(reject(axis, u), perpendicular(u));
  const along = unit(sub(target, a), unit(sub(c, a), u));
  const towards = pole ? reject(sub(pole, a), along) : ([0, 0, 0] as Vec3);
  let side: Vec3;
  if (length(towards) > 1e-6) side = unit(towards);
  else {
    // Without a pole the plane of the limb turns along with it, no more than needed.
    const carried = turn(fromTo(unit(sub(c, a), u), along), bendNow);
    side = unit(cross(along, reject(carried, along)), perpendicular(along));
  }
  const d = Math.max(Math.abs(l1 - l2) + 1e-6, Math.min(l1 + l2 - 1e-9, distance(a, target)));
  const cos = Math.max(-1, Math.min(1, (l1 * l1 + d * d - l2 * l2) / (2 * l1 * d)));
  const elbow = add(a, add(mulS(along, l1 * cos), mulS(side, l1 * Math.sqrt(1 - cos * cos))));
  const u2 = unit(sub(elbow, a));
  const h2 = cross(side, along);
  const from = fromColumns(u, bendNow, cross(u, bendNow));
  const to = fromColumns(u2, h2, cross(u2, h2));
  const world = mul3(mul3(to, transpose3(from)), upper);
  chain.set(0, mul3(transpose3(chain.frame(0)), world));
  // The lower bone keeps its twist and swings to the target.
  const frame = transpose3(chain.frame(1));
  const twist = axisAngle([0, 1, 0], (swingTwist(chain.links[1].rotation)[1] * Math.PI) / 180);
  const now = turn(twist, unit(chain.tip));
  chain.set(1, mul3(fromTo(now, turn(frame, unit(sub(target, chain.joint(1)), u2))), twist));
}

/** Moves the joints until the last one is on the target, keeping the distances between them. */
function fabrik(points: Vec3[], target: Vec3, tolerance: number, iterations: number): Vec3[] {
  const p = points.map((q) => [...q] as Vec3);
  const n = p.length - 1;
  const lengths = p.slice(1).map((q, i) => distance(q, p[i]));
  const total = lengths.reduce((a, l) => a + l, 0);
  const root = p[0];
  if (distance(root, target) >= total) {
    const dir = unit(sub(target, root));
    for (let i = 0; i < n; i++) p[i + 1] = madd(p[i], dir, lengths[i]);
    return p;
  }
  for (let k = 0; k < iterations && distance(p[n], target) > tolerance; k++) {
    p[n] = target;
    for (let i = n - 1; i >= 0; i--) p[i] = madd(p[i + 1], unit(sub(p[i], p[i + 1])), lengths[i]);
    p[0] = root;
    for (let i = 0; i < n; i++) p[i + 1] = madd(p[i], unit(sub(p[i + 1], p[i])), lengths[i]);
  }
  return p;
}

/** Turns the joints about the line from the first joint to the target so that the one farthest from that line looks at the pole. */
function facePole(points: Vec3[], target: Vec3, pole: Vec3): Vec3[] {
  const axis = unit(sub(target, points[0]));
  const offsets = points.map((p) => reject(sub(p, points[0]), axis));
  const farthest = offsets.reduce((best, o) => (length(o) > length(best) ? o : best), offsets[0]);
  const wanted = reject(sub(pole, points[0]), axis);
  if (length(farthest) < 1e-6 || length(wanted) < 1e-6) return points;
  const angle = Math.atan2(dot(axis, cross(farthest, wanted)), dot(farthest, wanted));
  const r = axisAngle(axis, angle);
  return points.map((p) => add(points[0], turn(r, sub(p, points[0]))));
}

function longChain(chain: Chain, target: Vec3, pole: Vec3 | undefined, tolerance: number, iterations: number): void {
  const n = chain.links.length;
  let best = Infinity;
  let kept = chain.save();
  for (let round = 0; round < 24; round++) {
    let points = chain.joints();
    const axis = unit(sub(target, points[0]));
    if (points.every((p) => length(reject(sub(p, points[0]), axis)) < 1e-4 * Math.max(1e-6, distance(points[0], points[n])))) {
      // All in one line with the target: FABRIK would only slide along it, so the chain is bent a little first.
      const towards = pole ? reject(sub(pole, points[0]), axis) : REST;
      const hinge = chain.hinge(Math.min(1, n - 1)) ?? [1, 0, 0];
      const side = length(towards) > 1e-6 ? unit(towards) : unit(cross(axis, reject(turn(chain.frame(Math.min(1, n - 1)), hinge), axis)), perpendicular(axis));
      const size = distance(points[0], points[n]) || 1;
      points = points.map((p, i) => madd(p, side, size * 0.05 * Math.sin((Math.PI * i) / n)));
      points[0] = chain.joint(0);
    }
    // Lengths stay those of the bones, whatever the nudge did.
    const real = chain.joints();
    const straight = [...points];
    for (let i = 0; i < n; i++) straight[i + 1] = madd(straight[i], unit(sub(points[i + 1], points[i])), distance(real[i + 1], real[i]));
    let solved = fabrik(straight, target, tolerance * 0.1, iterations);
    if (pole) solved = facePole(solved, target, pole);
    for (let i = 0; i < n; i++) chain.aim(i, unit(sub(solved[i + 1], chain.joint(i)), unit(sub(chain.joint(i + 1), chain.joint(i)))));
    const error = distance(chain.joint(n), target);
    if (error < best - 1e-7) {
      best = error;
      kept = chain.save();
    } else break;
    if (error <= tolerance) break;
  }
  chain.restore(kept);
}

/** Cyclic coordinate descent: joint after joint, from the end, is turned so that the end looks at the target. */
function ccd(chain: Chain, target: Vec3, tolerance: number, iterations: number): void {
  const n = chain.links.length;
  let best = distance(chain.joint(n), target);
  let kept = chain.save();
  let stuck = 0;
  for (let k = 0; k < iterations && best > tolerance && stuck < 8; k++) {
    for (let i = n - 1; i >= 0; i--) {
      const at = chain.joint(i);
      const end = sub(chain.joint(n), at);
      const goal = sub(target, at);
      const frame = chain.frame(i);
      const hinge = chain.hinge(i);
      let world: Mat3;
      if (hinge) {
        const axis = turn(frame, hinge);
        const [p, q] = [reject(end, axis), reject(goal, axis)];
        if (length(p) < 1e-9 || length(q) < 1e-9) continue;
        world = axisAngle(axis, Math.atan2(dot(axis, cross(p, q)), dot(p, q)));
      } else {
        if (length(end) < 1e-9 || length(goal) < 1e-9) continue;
        world = fromTo(unit(end), unit(goal));
      }
      chain.set(i, mul3(mul3(transpose3(frame), mul3(world, frame)), chain.links[i].rotation));
    }
    const error = distance(chain.joint(n), target);
    if (error < best - 1e-7) {
      stuck = error < best * 0.98 ? 0 : stuck + 1;
      best = error;
      kept = chain.save();
    } else stuck++;
  }
  chain.restore(kept);
}

/** The largest chain `bone` can have: the bones above it, and itself with end 'tail'. */
export function longestChain(armature: Armature, bone: string, end: 'head' | 'tail'): number {
  const index = armature.bones.findIndex((b) => b.id === bone);
  return ancestors(armature, index).length + (end === 'tail' ? 1 : 0);
}

export function solveIk(request: IkRequest): IkResult {
  const { armature, target, pole, limits = true, tolerance = 1e-4, iterations = 64 } = request;
  const index = armature.bones.findIndex((b) => b.id === request.bone);
  const above = ancestors(armature, index);
  const picked = (request.end === 'tail' ? [index, ...above] : above).slice(0, request.chain).reverse();
  if (picked.length === 0) throw new Error(`"${armature.bones[index].name}" has no bone above it that could turn; use end "tail"`);
  const matrices = poseMatrices(armature);
  const matrixAt = (i: number) => Array.from(matrices.subarray(i * MAT, i * MAT + MAT));
  const parentOf = (i: number) => armature.bones.findIndex((b) => b.id === armature.bones[i].parentId);
  const links = picked.map((i): Link => {
    const pose = armature.pose?.[armature.bones[i].id];
    const p = parentOf(i);
    const rest = restMatrix(armature.bones[i]);
    return {
      id: armature.bones[i].id,
      index: i,
      local: p < 0 ? rest : mul(invert(restMatrix(armature.bones[p])) ?? IDENTITY, rest),
      position: pose?.position ?? REST,
      scale: pose?.scale ?? [1, 1, 1],
      rotation: pose?.rotation ? eulerMatrix(pose.rotation) : IDENTITY3,
    };
  });
  const last = picked[picked.length - 1];
  const first = parentOf(picked[0]);
  const own = matrixAt(index);
  const tip: Vec3 = request.end === 'tail' ? [0, armature.bones[last].length, 0] : transformPoint(invert(matrixAt(last)) ?? IDENTITY, [own[3], own[7], own[11]]);
  const chain = new Chain(armature, links, first < 0 ? IDENTITY : matrixAt(first), tip, limits);
  const n = links.length;
  const joints = chain.joints();
  const reach = joints.slice(1).reduce((sum, p, i) => sum + distance(p, joints[i]), 0);
  const tooFar = distance(joints[0], target) > reach + tolerance;

  const solver = request.solver === undefined || request.solver === 'auto' ? (n === 2 ? 'two_bone' : 'fabrik') : request.solver;
  if (solver === 'two_bone' && n !== 2) throw new Error(`The two_bone solver needs a chain of 2 bones, not ${n}`);
  if (solver === 'two_bone') twoBones(chain, target, pole);
  else if (solver === 'fabrik') longChain(chain, target, pole, tolerance, iterations);
  else ccd(chain, target, tolerance, iterations);
  // A joint that stopped at its limit is made up for by the others, as far as they can.
  if (solver !== 'ccd' && !tooFar && distance(chain.joint(n), target) > tolerance) ccd(chain, target, tolerance, iterations);

  const pose: Record<string, BonePose> = {};
  const write = (id: string, rotation: Mat3) => {
    const before = armature.pose?.[id];
    pose[id] = { ...before, rotation: nearestEuler(eulerOf(rotation), before?.rotation) };
  };
  links.forEach((link) => write(link.id, link.rotation));
  const limited = chain.atLimit();
  if (request.end === 'head' && request.endRotation !== undefined && request.endRotation !== 'follow') {
    const wanted = request.endRotation === 'keep' ? rotationOf(own) : request.endRotation;
    const bone = armature.bones[index];
    const local = mul(invert(restMatrix(armature.bones[last])) ?? IDENTITY, restMatrix(bone));
    const frame = rotationOf(mul(chain.matrices[n - 1], local));
    const { matrix, clamped } = limits ? clampRotation(mul3(transpose3(frame), wanted), bone.limits) : { matrix: mul3(transpose3(frame), wanted), clamped: false };
    write(bone.id, matrix);
    if (clamped) limited.push(bone.id);
  }
  const error = distance(chain.joint(n), target);
  return { pose, chain: links.map((l) => l.id), error, reached: error <= Math.max(tolerance, 1e-6), limited, tooFar, solver };
}
