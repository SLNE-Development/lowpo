// Several models placed together (house, interior, doors, signs): what goes wrong between them. DOM-free.
import { transformMatrix } from '../modifiers/boolean';
import { applyMat } from '../transformMath';
import type { DocState, Vec3 } from '../types';
import { Bvh } from './bvh';
import { checkIntersect, touchingParts } from './contact';
import { CheckContext } from './context';
import { checkCoplanar } from './coplanar';
import type { CheckRule, Finding, Severity } from './finding';
import { hiddenTriangles, triangleCut } from './hidden';
import type { CheckLimits } from './options';
import { compareFindings, type CheckResult } from './run';
import { buildScene, type CheckScene } from './scene';
import { cameraFor, round3, type View } from './visibility';

/** The rules between models; the others look at one model alone (model.check). */
export const assemblyRules = ['coplanar', 'intersect', 'hidden', 'loose', 'gap', 'sign', 'sweep'] as const satisfies readonly CheckRule[];
export type AssemblyRule = (typeof assemblyRules)[number];

export interface AssemblyModel {
  name: string;
  state: DocState;
  position: Vec3;
  /** Degrees, Euler XYZ. */
  rotation: Vec3;
  scale: Vec3;
  /** It is a door leaf: millimetres the slit to its frame may have. */
  gap?: { max: number };
  /** It is a sign on a wall: millimetres it may stand off, and the share of it that may stick out over the edge. */
  sign?: { maxDistance: number; overhang: number };
  /** It turns: about `axis` through `pivot`, both in the model's own space, from `from` to `to` degrees. */
  sweep?: { axis: Vec3; pivot: Vec3; from: number; to: number; step: number; clearance: number };
}

interface Placed {
  scene: CheckScene;
  models: readonly AssemblyModel[];
  matrices: number[][];
  /** Triangle ranges per model. */
  ranges: [number, number][];
}

/** 1 for the triangles of one model. */
const maskOf = ({ scene, ranges }: Placed, model: number): Uint8Array => {
  const mask = new Uint8Array(scene.count);
  mask.fill(1, ranges[model][0], ranges[model][1]);
  return mask;
};
const without = (mask: Uint8Array): Uint8Array => mask.map((v) => 1 - v);

/** A model's box in its own space, its thin horizontal side, and the way back into the world. */
function frameOf(placed: Placed, m: number) {
  const { scene: s, matrices, ranges } = placed;
  const matrix = matrices[m];
  const own = buildScene([{ name: '', state: placed.models[m].state }]);
  const size = own.max.map((v, i) => v - own.min[i]);
  const point = (p: readonly number[]): Vec3 => applyMat(matrix, p[0], p[1], p[2]);
  const zero = point([0, 0, 0]);
  const direction = (d: readonly number[]): Vec3 => {
    const to = point(d);
    const v = to.map((x, i) => x - zero[i]);
    const l = Math.hypot(v[0], v[1], v[2]) || 1;
    return [v[0] / l, v[1] / l, v[2] / l];
  };
  const thin = size[0] <= size[2] ? 0 : 2;
  return { s, min: own.min, max: own.max, size, point, direction, thin, wide: 2 - thin, range: ranges[m] };
}

const unit = (axis: number, sign = 1): Vec3 => [0, 1, 2].map((a) => (a === axis ? sign : 0)) as Vec3;
const side = (placed: Placed, m: number) => {
  const { scene: s, ranges } = placed;
  const t = ranges[m][0];
  return { object: s.objects[s.object[t]].name, material: s.materials[s.material[t]].id === null ? null : s.materials[s.material[t]].name, model: s.models[m] };
};
const sideAt = ({ scene: s }: Placed, t: number) => ({ object: s.objects[s.object[t]].name, material: s.materials[s.material[t]].id === null ? null : s.materials[s.material[t]].name, model: s.models[s.objects[s.object[t]].model] });
const viewFrom = (direction: Vec3): View => ({ open: 1, direction, distance: 1000 });
const mm = (metres: number) => `${Number((metres * 1000).toFixed(1))} mm`;

/** Slits between a door leaf and what surrounds it, measured in the plane of the leaf. */
function checkGap(placed: Placed, m: number, file: string): Finding[] {
  const { max } = placed.models[m].gap!;
  const f = frameOf(placed, m);
  const { s } = f;
  const leaf = maskOf(placed, m);
  const rest = without(leaf);
  const findings: Finding[] = [];
  const sides: { name: string; axis: number; sign: 1 | -1 }[] = [
    { name: 'left', axis: f.wide, sign: -1 },
    { name: 'right', axis: f.wide, sign: 1 },
    { name: 'top', axis: 1, sign: 1 },
    { name: 'bottom', axis: 1, sign: -1 },
  ];
  let framed = 0;
  for (const { name, axis, sign } of sides) {
    const along = axis === 1 ? f.wide : 1;
    const out = f.direction(unit(axis, sign));
    const back: Vec3 = [-out[0], -out[1], -out[2]];
    let widest: { gap: number; at: Vec3; hit: number } | null = null;
    let hits = 0;
    let samples = 0;
    for (let i = 0; i < 15; i++) {
      // Handles and hinges stick out in thickness only, so the narrowest of three depths counts.
      let least: { gap: number; at: Vec3; hit: number } | null = null;
      let found = false;
      for (const depth of [0.2, 0.5, 0.8]) {
        const start: Vec3 = [0, 0, 0];
        start[along] = f.min[along] + f.size[along] * ((i + 0.5) / 15);
        start[f.thin] = f.min[f.thin] + f.size[f.thin] * depth;
        start[axis] = sign > 0 ? f.max[axis] + 0.01 : f.min[axis] - 0.01;
        const o = f.point(start);
        // The edge of the leaf as it really is at this height.
        if (s.bvh.nearest(o[0], o[1], o[2], back[0], back[1], back[2], 0, Infinity, rest) < 0) continue;
        const edge = o.map((v, a) => v + back[a] * s.bvh.lastDistance) as Vec3;
        found = true;
        const hit = s.bvh.nearest(edge[0], edge[1], edge[2], out[0], out[1], out[2], 0, 0.5, leaf);
        if (hit < 0) continue;
        const gap = s.bvh.lastDistance;
        if (!least || gap < least.gap) least = { gap, at: edge.map((v, a) => v + (out[a] * gap) / 2) as Vec3, hit };
      }
      if (found) samples++;
      if (!least) continue;
      hits++;
      if (!widest || least.gap > widest.gap) widest = { ...least };
    }
    // Less than half of the side has something beside it: that is an open side, not a slit.
    if (!widest || hits * 2 < samples) continue;
    framed++;
    if (widest.gap <= max / 1000 + 1e-6) continue;
    const look = f.direction(unit(f.thin));
    const seen = [look, look.map((v) => -v) as Vec3].map((d) => ({ d, free: s.bvh.nearest(widest.at[0], widest.at[1], widest.at[2], d[0], d[1], d[2], 0, Infinity) < 0 }));
    const from = (seen.find((v) => v.free) ?? seen[0]).d;
    const severity: Severity = widest.gap > (max / 1000) * 3 ? 'high' : 'medium';
    findings.push({
      file,
      rule: 'gap',
      severity,
      position: round3(widest.at),
      a: side(placed, m),
      b: sideAt(placed, widest.hit),
      camera: cameraFor(widest.at, 0.25, viewFrom(from), from),
      message: `The slit at the ${name} of "${s.models[m]}" is ${mm(widest.gap)} wide, at most ${max} mm are allowed`,
      fix: 'make the leaf wider or move it',
    });
  }
  if (framed === 0) {
    const at = f.point([0, 1, 2].map((a) => (f.min[a] + f.max[a]) / 2));
    const from = f.direction(unit(f.thin));
    findings.push({ file, rule: 'gap', severity: 'medium', position: round3(at), a: side(placed, m), camera: cameraFor(at, Math.max(...f.size) / 2, viewFrom(from), from), message: `"${s.models[m]}" has no frame within 0.5 m on any side`, fix: 'move the leaf into its frame' });
  }
  return findings;
}

/** A sign that is stuck in a wall, floats in front of it or sticks out over its edge. */
function checkSign(placed: Placed, m: number, file: string): Finding[] {
  const { maxDistance, overhang } = placed.models[m].sign!;
  const f = frameOf(placed, m);
  const { s } = f;
  const sign = maskOf(placed, m);
  const rest = without(sign);
  const far = 1;
  interface Look {
    front: Vec3;
    hits: { stand: number; inside: boolean; triangle: number; at: Vec3 }[];
    misses: Vec3[];
  }
  // Which of its two flat sides faces the wall is found out by looking both ways.
  const looks = ([1, -1] as const).map((way): Look => {
    const front = f.direction(unit(f.thin, way));
    const back: Vec3 = [-front[0], -front[1], -front[2]];
    const look: Look = { front, hits: [], misses: [] };
    for (let i = 0; i < 11; i++) {
      for (let j = 0; j < 7; j++) {
        const start: Vec3 = [0, 0, 0];
        start[f.wide] = f.min[f.wide] + f.size[f.wide] * (0.01 + (0.98 * i) / 10);
        start[1] = f.min[1] + f.size[1] * (0.01 + (0.98 * j) / 6);
        start[f.thin] = way > 0 ? f.max[f.thin] + 1 : f.min[f.thin] - 1;
        const o = f.point(start);
        if (s.bvh.nearest(o[0], o[1], o[2], back[0], back[1], back[2], 0, Infinity, rest) < 0) continue;
        const face = s.bvh.lastDistance;
        // The back of the sign along the same line.
        const all = s.bvh.all(o[0], o[1], o[2], back[0], back[1], back[2], 0, rest);
        const behind = all.distance[all.count - 1];
        const at = o.map((v, a) => v + back[a] * face) as Vec3;
        const hit = s.bvh.nearest(at[0] - back[0] * 1e-3, at[1] - back[1] * 1e-3, at[2] - back[2] * 1e-3, back[0], back[1], back[2], 0, behind - face + far, sign);
        if (hit < 0) {
          look.misses.push(at);
          continue;
        }
        const inside = s.n[hit * 3] * back[0] + s.n[hit * 3 + 1] * back[1] + s.n[hit * 3 + 2] * back[2] > 0;
        look.hits.push({ stand: s.bvh.lastDistance - 1e-3 - (behind - face), inside, triangle: hit, at });
      }
    }
    return look;
  });
  const median = (l: Look) => l.hits.map((h) => (h.inside ? 0 : Math.abs(h.stand))).sort((a, b) => a - b)[l.hits.length >> 1] ?? Infinity;
  const [a, b] = looks;
  const look = a.hits.length === 0 ? b : b.hits.length === 0 ? a : median(a) <= median(b) ? a : b;
  const total = look.hits.length + look.misses.length;
  const thickness = f.size[f.thin];
  const make = (severity: Severity, at: Vec3, message: string, fix: string, hit?: number): Finding => ({
    file,
    rule: 'sign',
    severity,
    position: round3(at),
    a: side(placed, m),
    ...(hit !== undefined ? { b: sideAt(placed, hit) } : {}),
    camera: cameraFor(at, Math.max(f.size[0], f.size[1], f.size[2]) / 2, viewFrom(look.front), look.front),
    message,
    fix,
  });
  const name = s.models[m];
  if (look.hits.length === 0) {
    const at = f.point([0, 1, 2].map((i) => (f.min[i] + f.max[i]) / 2));
    return [make('high', at, `Nothing is behind "${name}" within 1 m`, 'move the sign to its wall')];
  }
  const findings: Finding[] = [];
  // Stuck: the front lies in the wall, or barely in front of it although the sign is thicker.
  const stuck = look.hits.filter((h) => h.inside || h.stand < -Math.max(thickness * 0.5, thickness - 0.002));
  if (stuck.length >= Math.max(1, total * 0.05)) {
    findings.push(make('high', stuck[0].at, `"${name}" is stuck in "${sideAt(placed, stuck[0].triangle).object}" at ${Math.round((stuck.length / total) * 100)} % of its area`, 'move the sign out of the wall', stuck[0].triangle));
  } else {
    const nearest = look.hits.reduce((least, h) => (h.stand < least.stand ? h : least));
    if (nearest.stand > maxDistance / 1000 + 1e-6) {
      findings.push(make(nearest.stand > (maxDistance / 1000) * 3 ? 'high' : 'medium', nearest.at, `"${name}" floats ${mm(nearest.stand)} in front of "${sideAt(placed, nearest.triangle).object}", at most ${maxDistance} mm are allowed`, 'move the sign to the wall', nearest.triangle));
    }
  }
  // What stands far off although the rest touches is over an edge as well.
  const over = [...look.misses, ...look.hits.filter((h) => !h.inside && h.stand > Math.max(0.1, maxDistance / 1000) + Math.max(0, median(look))).map((h) => h.at)];
  if (over.length > total * overhang + 1e-9) {
    findings.push(make(over.length > total * 0.3 ? 'high' : 'medium', over[0], `"${name}" sticks out over the edge of what is behind it with ${Math.round((over.length / total) * 100)} % of its area`, 'move the sign or make it smaller', look.hits[0].triangle));
  }
  return findings;
}

/** Turns a model about its axis and reports what it runs into on the way. */
function checkSweep(placed: Placed, m: number, file: string): Finding[] {
  const { axis, pivot, from, to, step, clearance } = placed.models[m].sweep!;
  const { scene: s, matrices, ranges } = placed;
  const [start, end] = ranges[m];
  const f = frameOf(placed, m);
  const own = Array.from({ length: end - start }, (_, i) => start + i).filter((t) => s.area[t] > 1e-10);
  const c0 = f.point(pivot);
  const k = f.direction(axis);
  // Slightly smaller, so that a leaf which just touches its frame does not count.
  const center = [0, 1, 2].map((a) => (f.min[a] + f.max[a]) / 2);
  const middle = applyMat(matrices[m], center[0], center[1], center[2]);
  const shrink = clearance / 1000;
  const count = s.count + own.length;
  const p = new Float64Array(count * 9);
  p.set(s.p);
  const n = new Float64Array(count * 3);
  n.set(s.n);
  const others = without(maskOf(placed, m));
  const bvh = new Bvh(s.p, Uint32Array.from({ length: s.count }, (_, t) => t).filter((t) => others[t] === 1 && s.area[t] > 1e-10));
  const half = [0, 1, 2].map((a) => Math.max(1e-6, ((f.max[a] - f.min[a]) / 2) * Math.hypot(...[0, 1, 2].map((r) => matrices[m][r * 4 + a]))));
  const axes = [0, 1, 2].map((a) => f.direction(unit(a)));
  const turn = (degrees: number) => {
    const cos = Math.cos((degrees * Math.PI) / 180);
    const sin = Math.sin((degrees * Math.PI) / 180);
    own.forEach((t, i) => {
      const out = (s.count + i) * 9;
      for (let c = 0; c < 9; c += 3) {
        const q: Vec3 = [s.p[t * 9 + c], s.p[t * 9 + c + 1], s.p[t * 9 + c + 2]];
        // Every side of the box moves in by the clearance.
        const d = q.map((v, a) => v - middle[a]);
        for (let a = 0; a < 3; a++) {
          const along = d[0] * axes[a][0] + d[1] * axes[a][1] + d[2] * axes[a][2];
          const by = (Math.max(-1, Math.min(1, along / half[a])) * Math.min(shrink, half[a] * 0.4));
          for (let b = 0; b < 3; b++) q[b] -= axes[a][b] * by;
        }
        const r = q.map((v, a) => v - c0[a]);
        const kr = (k[0] * r[0] + k[1] * r[1] + k[2] * r[2]) * (1 - cos);
        const x = [k[1] * r[2] - k[2] * r[1], k[2] * r[0] - k[0] * r[2], k[0] * r[1] - k[1] * r[0]];
        for (let a = 0; a < 3; a++) p[out + c + a] = c0[a] + r[a] * cos + x[a] * sin + k[a] * kr;
      }
      const e = (a: number, b: number) => p[out + a * 3 + b] - p[out + b];
      const nx = e(1, 1) * e(2, 2) - e(1, 2) * e(2, 1), ny = e(1, 2) * e(2, 0) - e(1, 0) * e(2, 2), nz = e(1, 0) * e(2, 1) - e(1, 1) * e(2, 0);
      const l = Math.hypot(nx, ny, nz) || 1;
      n.set([nx / l, ny / l, nz / l], (s.count + i) * 3);
    });
  };
  const cut = new Float64Array(6);
  /** Triangles of others that are cut now, with where. */
  const contacts = (): Map<number, Vec3> => {
    const found = new Map<number, Vec3>();
    for (let i = 0; i < own.length; i++) {
      const q = (s.count + i) * 9;
      const low = [0, 1, 2].map((a) => Math.min(p[q + a], p[q + 3 + a], p[q + 6 + a]));
      const high = [0, 1, 2].map((a) => Math.max(p[q + a], p[q + 3 + a], p[q + 6 + a]));
      bvh.query(low[0], low[1], low[2], high[0], high[1], high[2], (o) => {
        if (!found.has(o) && triangleCut(p, n, s.count + i, o, 0, 0, 0, cut)) found.set(o, [(cut[0] + cut[3]) / 2, (cut[1] + cut[4]) / 2, (cut[2] + cut[5]) / 2]);
      });
    }
    return found;
  };
  // What it already sticks in when closed (hinges) is not what it runs into.
  turn(from);
  const before = new Set(contacts().keys());
  const steps = Math.max(1, Math.ceil(Math.abs(to - from) / step));
  const met = new Map<number, { angle: number; at: Vec3; triangle: number; last: number }>();
  for (let i = 1; i <= steps; i++) {
    const angle = from + ((to - from) * i) / steps;
    turn(angle);
    for (const [t, at] of contacts()) {
      if (before.has(t)) continue;
      const known = met.get(s.object[t]);
      if (known) known.last = angle;
      else met.set(s.object[t], { angle, at, triangle: t, last: angle });
    }
  }
  return [...met].map(([, { angle, at, triangle, last }]) => {
    const up: Vec3 = [0.45, 0.65, 0.61];
    const from_ = [up, [-0.45, 0.65, 0.61] as Vec3, [0.45, 0.65, -0.61] as Vec3, [-0.45, 0.65, -0.61] as Vec3].find((d) => s.bvh.nearest(at[0] + d[0] * 0.01, at[1] + d[1] * 0.01, at[2] + d[2] * 0.01, d[0], d[1], d[2], 0, 3) < 0) ?? up;
    const b = sideAt(placed, triangle);
    const degrees = (v: number) => `${Number(v.toFixed(1))}°`;
    return {
      file,
      rule: 'sweep' as const,
      severity: 'high' as const,
      position: round3(at),
      a: side(placed, m),
      b,
      camera: cameraFor(at, 0.6, viewFrom(from_), from_),
      triangles: Array.from(s.p.subarray(triangle * 9, triangle * 9 + 9), (v) => Math.round(v * 1e4) / 1e4),
      message: `"${s.models[m]}" runs into "${b.object}" of "${b.model}" at ${degrees(angle)}${last !== angle ? ` (until ${degrees(last)})` : ''} of its turn from ${degrees(from)} to ${degrees(to)}`,
      fix: 'move the hinge, make the leaf smaller or limit the angle',
    };
  });
}

/** Faces that only the other models hide. */
function hiddenByOthers(ctx: CheckContext, placed: Placed): Finding[] {
  const { scene: s, models, matrices, ranges } = placed;
  const { hidden } = hiddenTriangles(s, ctx.stop);
  models.forEach((model, m) => {
    const [from, to] = ranges[m];
    if (!hidden.subarray(from, to).includes(1)) return;
    const alone = hiddenTriangles(buildScene([{ name: model.name, state: model.state, matrix: matrices[m] }])).hidden;
    for (let t = from; t < to; t++) if (alone[t - from]) hidden[t] = 0;
  });
  const list = Array.from(hidden.keys()).filter((t) => hidden[t] === 1);
  return [...ctx.byObject(list)].map(([o, triangles]) =>
    ctx.faces('hidden', 'low', triangles, {
      area: ctx.roundArea(ctx.areaOf(triangles)),
      count: triangles.length,
      message: `${triangles.length} triangles of "${s.objects[o].name}" of "${s.models[s.objects[o].model]}" lie inside other models`,
      fix: 'remove them if the models always stand like this',
    }),
  );
}

/** Models that touch no other one and do not stand on the ground. */
function looseModels(ctx: CheckContext, placed: Placed): Finding[] {
  const { scene: s, ranges } = placed;
  if (placed.models.length < 2) return [];
  const { parts } = ctx.topo;
  const { groups } = touchingParts(s, ctx.topo, ctx.limits.looseGap / 1000, ctx.stop);
  const inGroup = new Map<number, Set<number>>();
  parts.forEach((q, i) => {
    const root = groups.find(i);
    inGroup.set(root, (inGroup.get(root) ?? new Set()).add(q.model));
  });
  return placed.models.flatMap((_, m) => {
    const mine = parts.flatMap((q, i) => (q.model === m ? [i] : []));
    if (mine.length === 0 || mine.some((i) => inGroup.get(groups.find(i))!.size > 1)) return [];
    if (Math.min(...mine.map((i) => parts[i].min[1])) <= s.min[1] + 0.02) return [];
    const [from, to] = ranges[m];
    const list = Array.from({ length: to - from }, (_, i) => from + i);
    return [ctx.faces('loose', 'medium', list, { message: `"${s.models[m]}" touches no other model`, fix: 'move it to what holds it' })];
  });
}

export function checkAssembly(models: readonly AssemblyModel[], file: string, options: { rules: readonly AssemblyRule[]; limits: CheckLimits }): CheckResult {
  const matrices = models.map(({ position, rotation, scale }) => [...transformMatrix({ position, rotation, scale })]);
  const scene = buildScene(models.map(({ name, state }, i) => ({ name, state, matrix: matrices[i] })));
  const ranges = models.map((model, m): [number, number] => {
    const own = scene.objects.filter((o) => o.model === m);
    if (own.length === 0) throw new Error(`"${model.name}" has no visible faces`);
    return [own[0].triangleStart, own[own.length - 1].triangleStart + own[own.length - 1].triangleCount];
  });
  const placed: Placed = { scene, models, matrices, ranges };
  const ctx = new CheckContext(file, scene, { rules: options.rules, limits: options.limits, between: true });
  const findings: Finding[] = [];
  const has = (rule: AssemblyRule) => options.rules.includes(rule);
  if (has('coplanar')) findings.push(...checkCoplanar(ctx));
  if (has('intersect')) findings.push(...checkIntersect(ctx));
  if (has('hidden')) findings.push(...hiddenByOthers(ctx, placed));
  if (has('loose')) findings.push(...looseModels(ctx, placed));
  models.forEach((model, m) => {
    if (has('gap') && model.gap) findings.push(...checkGap(placed, m, file));
    if (has('sign') && model.sign) findings.push(...checkSign(placed, m, file));
    if (has('sweep') && model.sweep) findings.push(...checkSweep(placed, m, file));
  });
  findings.sort(compareFindings);
  return { findings, triangles: scene.count, objects: scene.objects.length, incomplete: [...ctx.incomplete] };
}
