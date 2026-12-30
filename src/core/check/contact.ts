// How the parts of a model meet: parts that run into each other, and parts that touch nothing. DOM-free.
import type { Vec3 } from '../types';
import type { CheckContext } from './context';
import type { Finding, Severity } from './finding';
import { triangleCut } from './hidden';
import type { CheckScene } from './scene';
import { UnionFind, type Part, type Topology } from './topology';
import { cameraFor, round3, type View } from './visibility';

const NO_VIEW: View = { open: 0, direction: [0.5774, 0.5774, 0.5774], distance: 1000 };

/** Pairs of parts whose boxes, grown by `margin`, overlap: sweep along x. */
export function partPairs(parts: readonly Part[], margin: number, found: (a: number, b: number) => boolean | void): void {
  const order = parts.map((_, i) => i).sort((a, b) => parts[a].min[0] - parts[b].min[0] || a - b);
  const active: number[] = [];
  for (const i of order) {
    const q = parts[i];
    let kept = 0;
    for (const j of active) {
      const o = parts[j];
      if (o.max[0] + margin < q.min[0]) continue;
      active[kept++] = j;
      if (o.min[1] <= q.max[1] + margin && q.min[1] <= o.max[1] + margin && o.min[2] <= q.max[2] + margin && q.min[2] <= o.max[2] + margin) {
        if (found(Math.min(i, j), Math.max(i, j)) === false) return;
      }
    }
    active.length = kept;
    active.push(i);
  }
}

/** Squared distance from a point to triangle t. */
export function pointTriangle(p: Float64Array, t: number, x: number, y: number, z: number): number {
  const k = t * 9;
  const abx = p[k + 3] - p[k], aby = p[k + 4] - p[k + 1], abz = p[k + 5] - p[k + 2];
  const acx = p[k + 6] - p[k], acy = p[k + 7] - p[k + 1], acz = p[k + 8] - p[k + 2];
  const apx = x - p[k], apy = y - p[k + 1], apz = z - p[k + 2];
  const d1 = abx * apx + aby * apy + abz * apz;
  const d2 = acx * apx + acy * apy + acz * apz;
  let u: number;
  let v: number;
  const d3 = d1 - (abx * abx + aby * aby + abz * abz);
  const d4 = d2 - (abx * acx + aby * acy + abz * acz);
  const d5 = d1 - (abx * acx + aby * acy + abz * acz);
  const d6 = d2 - (acx * acx + acy * acy + acz * acz);
  const vc = d1 * d4 - d3 * d2;
  const vb = d5 * d2 - d1 * d6;
  const va = d3 * d6 - d5 * d4;
  if (d1 <= 0 && d2 <= 0) [u, v] = [0, 0];
  else if (d3 >= 0 && d4 <= d3) [u, v] = [1, 0];
  else if (vc <= 0 && d1 >= 0 && d3 <= 0) [u, v] = [d1 / (d1 - d3 || 1), 0];
  else if (d6 >= 0 && d5 <= d6) [u, v] = [0, 1];
  else if (vb <= 0 && d2 >= 0 && d6 <= 0) [u, v] = [0, d2 / (d2 - d6 || 1)];
  else if (va <= 0 && d4 - d3 >= 0 && d5 - d6 >= 0) {
    const f = (d4 - d3) / (d4 - d3 + (d5 - d6) || 1);
    [u, v] = [1 - f, f];
  } else {
    const f = 1 / (va + vb + vc || 1);
    [u, v] = [vb * f, vc * f];
  }
  return (apx - abx * u - acx * v) ** 2 + (apy - aby * u - acy * v) ** 2 + (apz - abz * u - acz * v) ** 2;
}

/** Squared distance between the segments p1-q1 and p2-q2, given as offsets into a list of numbers. */
function segmentSegment(p: Float64Array, a: number, b: number, c: number, d: number): number {
  const ux = p[b] - p[a], uy = p[b + 1] - p[a + 1], uz = p[b + 2] - p[a + 2];
  const vx = p[d] - p[c], vy = p[d + 1] - p[c + 1], vz = p[d + 2] - p[c + 2];
  const wx = p[a] - p[c], wy = p[a + 1] - p[c + 1], wz = p[a + 2] - p[c + 2];
  const uu = ux * ux + uy * uy + uz * uz;
  const vv = vx * vx + vy * vy + vz * vz;
  const uv = ux * vx + uy * vy + uz * vz;
  const uw = ux * wx + uy * wy + uz * wz;
  const vw = vx * wx + vy * wy + vz * wz;
  const clamp = (x: number) => Math.min(1, Math.max(0, x));
  const det = uu * vv - uv * uv;
  let s = det > 1e-12 * uu * vv ? clamp((uv * vw - vv * uw) / det) : 0;
  let t = vv > 0 ? (uv * s + vw) / vv : 0;
  if (t < 0 || t > 1) {
    t = clamp(t);
    s = uu > 0 ? clamp((uv * t - uw) / uu) : 0;
  }
  return (wx + ux * s - vx * t) ** 2 + (wy + uy * s - vy * t) ** 2 + (wz + uz * s - vz * t) ** 2;
}

const scratch = new Float64Array(6);

/** Whether two triangles come as close as `gap`, or cut each other. */
export function trianglesTouch(s: CheckScene, a: number, b: number, gap: number): boolean {
  const { p, n } = s;
  const limit = gap * gap;
  for (let c = 0; c < 3; c++) {
    if (pointTriangle(p, a, p[b * 9 + c * 3], p[b * 9 + c * 3 + 1], p[b * 9 + c * 3 + 2]) <= limit) return true;
    if (pointTriangle(p, b, p[a * 9 + c * 3], p[a * 9 + c * 3 + 1], p[a * 9 + c * 3 + 2]) <= limit) return true;
  }
  for (let c = 0; c < 3; c++) {
    for (let e = 0; e < 3; e++) {
      if (segmentSegment(p, a * 9 + c * 3, a * 9 + ((c + 1) % 3) * 3, b * 9 + e * 3, b * 9 + ((e + 1) % 3) * 3) <= limit) return true;
    }
  }
  return triangleCut(p, n, a, b, 0, 0, 0, scratch);
}

/** Groups of parts that touch each other, as a union over the part numbers. */
export function touchingParts(s: CheckScene, topo: Topology, gap: number, stop: () => boolean = () => false): { groups: UnionFind; complete: boolean } {
  const { part, parts, place } = topo;
  const groups = new UnionFind(parts.length);
  // A shared corner is contact enough, and quick to see.
  const owner = new Int32Array(topo.placeCount).fill(-1);
  for (let h = 0; h < place.length; h++) {
    const q = part[(h / 3) | 0];
    if (owner[place[h]] < 0) owner[place[h]] = q;
    else groups.join(owner[place[h]], q);
  }
  let complete = true;
  for (let t = 0; t < s.count; t++) {
    if ((t & 127) === 0 && stop()) {
      complete = false;
      break;
    }
    if (s.area[t] === 0) continue;
    const k = t * 9;
    const { p } = s;
    s.bvh.query(
      Math.min(p[k], p[k + 3], p[k + 6]) - gap, Math.min(p[k + 1], p[k + 4], p[k + 7]) - gap, Math.min(p[k + 2], p[k + 5], p[k + 8]) - gap,
      Math.max(p[k], p[k + 3], p[k + 6]) + gap, Math.max(p[k + 1], p[k + 4], p[k + 7]) + gap, Math.max(p[k + 2], p[k + 5], p[k + 8]) + gap,
      (b) => {
        if (b > t && groups.find(part[b]) !== groups.find(part[t]) && trianglesTouch(s, t, b, gap)) groups.join(part[b], part[t]);
      },
    );
  }
  return { groups, complete };
}

export function checkLoose(ctx: CheckContext): Finding[] {
  const { s, limits } = ctx;
  const { parts } = ctx.topo;
  if (parts.length < 2) return [];
  const { groups, complete } = touchingParts(s, ctx.topo, limits.looseGap / 1000, ctx.stop);
  if (!complete) {
    ctx.incomplete.add('loose');
    return [];
  }
  const members = new Map<number, number[]>();
  parts.forEach((q, i) => {
    if (q.area < 1e-10) return;
    const root = groups.find(i);
    const list = members.get(root);
    if (list) list.push(i);
    else members.set(root, [i]);
  });
  if (members.size < 2) return [];
  const all = [...members.values()].map((list) => ({ list, area: list.reduce((sum, i) => sum + parts[i].area, 0), low: Math.min(...list.map((i) => parts[i].min[1])) }));
  const largest = all.reduce((best, g) => (g.area > best.area ? g : best));
  // What reaches the ground stands on it.
  const loose = all.filter((g) => g !== largest && g.low > s.min[1] + 0.02);
  const byObject = new Map<number, typeof loose>();
  for (const g of loose) {
    const o = parts[g.list[0]].object;
    byObject.set(o, [...(byObject.get(o) ?? []), g]);
  }
  return [...byObject].map(([object, list]) => {
    list.sort((a, b) => b.area - a.area);
    const triangles = list.flatMap((g) => g.list.flatMap((i) => Array.from(parts[i].triangles)));
    const first = list[0].list.flatMap((i) => Array.from(parts[i].triangles));
    const look = ctx.bestLook(first);
    const seen = look.view.open >= 0.2;
    const severity: Severity = seen && list[0].area > 1e-3 ? 'medium' : 'low';
    return {
      file: ctx.file,
      rule: 'loose' as const,
      severity,
      area: ctx.roundArea(list.reduce((sum, g) => sum + g.area, 0)),
      count: list.length,
      position: round3(look.at),
      a: ctx.partOf(look.triangle),
      camera: cameraFor(look.at, ctx.radius(first) * 1.6, look.view, look.normal),
      triangles: ctx.sample(triangles, severity),
      message: `${list.length === 1 ? 'A part' : `${list.length} parts`} of "${s.objects[object].name}" ${list.length === 1 ? 'touches' : 'touch'} nothing`,
      fix: 'move the part to what holds it, or remove it',
    };
  });
}

// ---- Parts that run into each other --------------------------------------------------------------

interface Crossing {
  a: number;
  b: number;
  length: number;
  /** The longest single cut: where to look. */
  at: Vec3;
  best: number;
  triangle: number;
  triangles: Set<number>;
}

/** Whether a point is inside one closed part, by a slightly slanted ray. */
function insidePart(s: CheckScene, q: Part, x: number, y: number, z: number): boolean {
  const d = [0.5718, 0.7071, 0.4161];
  let depth = 0;
  for (const t of q.triangles) {
    const k = t * 9;
    const { p } = s;
    const e1x = p[k + 3] - p[k], e1y = p[k + 4] - p[k + 1], e1z = p[k + 5] - p[k + 2];
    const e2x = p[k + 6] - p[k], e2y = p[k + 7] - p[k + 1], e2z = p[k + 8] - p[k + 2];
    const hx = d[1] * e2z - d[2] * e2y, hy = d[2] * e2x - d[0] * e2z, hz = d[0] * e2y - d[1] * e2x;
    const det = e1x * hx + e1y * hy + e1z * hz;
    if (Math.abs(det) < 1e-14) continue;
    const sx = x - p[k], sy = y - p[k + 1], sz = z - p[k + 2];
    const u = (sx * hx + sy * hy + sz * hz) / det;
    if (u < 0 || u > 1) continue;
    const qx = sy * e1z - sz * e1y, qy = sz * e1x - sx * e1z, qz = sx * e1y - sy * e1x;
    const v = (d[0] * qx + d[1] * qy + d[2] * qz) / det;
    if (v < 0 || u + v > 1) continue;
    if ((e2x * qx + e2y * qy + e2z * qz) / det > 0) depth += det > 0 ? -1 : 1;
  }
  return depth !== 0;
}

/** How deep two closed parts are in each other: the farthest corner inside, else how far one must move to get clear. */
function depthOf(s: CheckScene, topo: Topology, a: Part, b: Part): number {
  const corners = (q: Part): number[] => [...new Set(Array.from(q.triangles).flatMap((t) => [topo.place[t * 3], topo.place[t * 3 + 1], topo.place[t * 3 + 2]]))];
  let deepest = 0;
  for (const [from, into] of [[a, b], [b, a]] as const) {
    if (!into.closed) continue;
    let tried = 0;
    for (const v of corners(from)) {
      const x = topo.places[v * 3], y = topo.places[v * 3 + 1], z = topo.places[v * 3 + 2];
      if (x < into.min[0] || y < into.min[1] || z < into.min[2] || x > into.max[0] || y > into.max[1] || z > into.max[2]) continue;
      if (++tried > 48) break;
      if (!insidePart(s, into, x, y, z)) continue;
      let near = Infinity;
      for (const t of into.triangles) near = Math.min(near, pointTriangle(s.p, t, x, y, z));
      deepest = Math.max(deepest, Math.sqrt(near));
    }
  }
  // A corner on the surface of the other part says nothing about the depth.
  if (deepest > 1e-4) return deepest;
  // Straight through, like two crossed bars: the shortest way out along one of their faces.
  let least = Infinity;
  const tried = new Set<string>();
  for (const q of [a, b]) {
    for (const t of q.triangles) {
      if (tried.size > 40) break;
      const n = [s.n[t * 3], s.n[t * 3 + 1], s.n[t * 3 + 2]];
      const key = n.map((v) => Math.round(Math.abs(v) * 20)).join();
      if (tried.has(key)) continue;
      tried.add(key);
      const span = (o: Part) => {
        let low = Infinity, high = -Infinity;
        for (const x of o.triangles) {
          for (let c = 0; c < 3; c++) {
            const d = s.p[x * 9 + c * 3] * n[0] + s.p[x * 9 + c * 3 + 1] * n[1] + s.p[x * 9 + c * 3 + 2] * n[2];
            if (d < low) low = d;
            if (d > high) high = d;
          }
        }
        return [low, high];
      };
      const [al, ah] = span(a);
      const [bl, bh] = span(b);
      least = Math.min(least, ah - bl, bh - al, ah - al, bh - bl);
    }
  }
  return least === Infinity ? 0 : Math.max(0, least);
}

export function checkIntersect(ctx: CheckContext): Finding[] {
  const { s, limits } = ctx;
  const topo = ctx.topo;
  const { part, parts } = topo;
  const { p, n, area, bvh } = s;
  const crossings = new Map<number, Crossing>();
  const cut = new Float64Array(6);
  for (let t = 0; t < s.count; t++) {
    if ((t & 127) === 0 && ctx.stop()) {
      ctx.incomplete.add('intersect');
      break;
    }
    if (area[t] < 1e-10) continue;
    const k = t * 9;
    bvh.query(
      Math.min(p[k], p[k + 3], p[k + 6]), Math.min(p[k + 1], p[k + 4], p[k + 7]), Math.min(p[k + 2], p[k + 5], p[k + 8]),
      Math.max(p[k], p[k + 3], p[k + 6]), Math.max(p[k + 1], p[k + 4], p[k + 7]), Math.max(p[k + 2], p[k + 5], p[k + 8]),
      (o) => {
        if (o <= t || part[o] === part[t]) return;
        if (ctx.between && ctx.modelOf(o) === ctx.modelOf(t)) return;
        if (!triangleCut(p, n, t, o, 0, 0, 0, cut)) return;
        const length = Math.hypot(cut[3] - cut[0], cut[4] - cut[1], cut[5] - cut[2]);
        const a = Math.min(part[t], part[o]);
        const b = Math.max(part[t], part[o]);
        const key = a * parts.length + b;
        let c = crossings.get(key);
        if (!c) crossings.set(key, (c = { a, b, length: 0, at: [0, 0, 0], best: 0, triangle: t, triangles: new Set() }));
        c.length += length;
        c.triangles.add(t);
        c.triangles.add(o);
        if (length > c.best) {
          c.best = length;
          c.at = [(cut[0] + cut[3]) / 2, (cut[1] + cut[4]) / 2, (cut[2] + cut[5]) / 2];
          c.triangle = t;
        }
      },
    );
  }
  const least = limits.intersectDepth / 1000;
  const byPair = new Map<string, { list: (Crossing & { depth: number })[]; a: number; b: number }>();
  let work = 0;
  for (const c of crossings.values()) {
    // Each part has to be thicker than the depth to begin with.
    const a = parts[c.a];
    const b = parts[c.b];
    if (c.length < 1e-4) continue;
    work += a.triangles.length + b.triangles.length;
    if (work > 3e6 || ctx.stop()) {
      ctx.incomplete.add('intersect');
      break;
    }
    const depth = depthOf(s, topo, a, b);
    if (depth <= least) continue;
    const [x, y] = a.object <= b.object ? [a.object, b.object] : [b.object, a.object];
    const key = `${x}|${y}`;
    let entry = byPair.get(key);
    if (!entry) byPair.set(key, (entry = { list: [], a: x, b: y }));
    entry.list.push({ ...c, depth });
  }
  const findings: Finding[] = [];
  for (const { list, a, b } of byPair.values()) {
    list.sort((x, y) => y.depth * Math.min(y.length, 1) - x.depth * Math.min(x.length, 1));
    const worst = list[0];
    const deepest = Math.max(...list.map((c) => c.depth));
    const normal: Vec3 = [n[worst.triangle * 3], n[worst.triangle * 3 + 1], n[worst.triangle * 3 + 2]];
    const view = ctx.visibility.view(worst.at[0], worst.at[1], worst.at[2], normal, 2e-3);
    // Models are built from parts that stick in each other; between models placed together it is an accident.
    const severity: Severity = view.open >= 0.2 && deepest >= 0.05 && ctx.between ? 'high' : view.open >= 0.2 && deepest >= 0.1 ? 'medium' : 'low';
    const side = (o: number) => {
      const q = parts[parts[worst.a].object === o ? worst.a : worst.b];
      return ctx.part(o, s.material[q.triangles[0]]);
    };
    const names = a === b ? `Parts of "${s.objects[a].name}" run` : `"${s.objects[a].name}" and "${s.objects[b].name}" run`;
    findings.push({
      file: ctx.file,
      rule: 'intersect',
      severity,
      count: list.length,
      position: round3(worst.at),
      a: side(a),
      b: a === b ? side(a) : side(b),
      camera: cameraFor(worst.at, Math.min(2, Math.max(0.2, worst.best)), view.open > 0 ? view : NO_VIEW, normal),
      triangles: ctx.sample(worst.triangles, severity),
      message: `${names} into each other at ${list.length} ${list.length === 1 ? 'place' : 'places'}: ${Number((deepest * 1000).toFixed(0))} mm deep, the cuts are ${Number(list.reduce((sum, c) => sum + c.length, 0).toFixed(2))} m long`,
      fix: 'move them apart or join them with a boolean',
    });
  }
  return findings;
}
