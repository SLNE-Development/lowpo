// Rules about the surface itself: faces turned inwards, holes, edges with too many faces, faces without area, faces that
// are there twice, walls that are too thin. DOM-free.
import type { Vec3 } from '../types';
import type { CheckContext } from './context';
import type { Finding } from './finding';
import type { CheckScene } from './scene';
import type { Topology } from './topology';
import { cameraFor, round3 } from './visibility';

const dotNormals = (s: CheckScene, a: number, b: number): number => s.n[a * 3] * s.n[b * 3] + s.n[a * 3 + 1] * s.n[b * 3 + 1] + s.n[a * 3 + 2] * s.n[b * 3 + 2];

/** Whether two triangles of nearly one plane lie on the same side of their common edge: they cover each other instead of continuing. */
function foldsBack(s: CheckScene, g: number, h: number): boolean {
  const a = (g / 3) | 0;
  const b = (h / 3) | 0;
  if (dotNormals(s, a, b) < 0.95) return false;
  const third = (e: number, t: number) => t * 9 + ((e - t * 3 + 2) % 3) * 3;
  const { p, n } = s;
  const from = a * 9 + (g - a * 3) * 3;
  const to = a * 9 + ((g - a * 3 + 1) % 3) * 3;
  const e = [p[to] - p[from], p[to + 1] - p[from + 1], p[to + 2] - p[from + 2]];
  const [nx, ny, nz] = [n[a * 3], n[a * 3 + 1], n[a * 3 + 2]];
  // Points from the edge into triangle a.
  const inward = [ny * e[2] - nz * e[1], nz * e[0] - nx * e[2], nx * e[1] - ny * e[0]];
  const q = third(h, b);
  return (p[q] - p[from]) * inward[0] + (p[q + 1] - p[from + 1]) * inward[1] + (p[q + 2] - p[from + 2]) * inward[2] > 0;
}

/** Groups of triangles that are turned over, with why. */
export interface FlippedPatch {
  triangles: number[];
  why: 'neighbours' | 'inside_out' | 'against_wall';
  /** m² of it whose back can be seen. */
  visible: number;
}

/** What somebody could stand in may face inwards on purpose. */
const roomSize = (min: Vec3, max: Vec3) => max[1] - min[1] >= 1.8 && max[0] - min[0] >= 1 && max[2] - min[2] >= 1;

export function flippedPatches(ctx: CheckContext): FlippedPatch[] {
  const { s } = ctx;
  const { twin, against, part, parts } = ctx.topo;
  const patches: FlippedPatch[] = [];
  /** 0 or 1: which way round a triangle is compared to the first one of its cluster. */
  const parity = new Int8Array(s.count).fill(-1);
  const inCluster = new Uint8Array(s.count);
  const seenArea = (list: readonly number[]) => {
    const sorted = [...list].sort((a, b) => s.area[b] - s.area[a] || a - b).slice(0, 40);
    let looked = 0;
    let open = 0;
    for (const t of sorted) {
      looked += s.area[t];
      if (ctx.look(t, -1).view.open >= 0.2) open += s.area[t];
    }
    return looked > 0 ? (open / looked) * ctx.areaOf(list) : 0;
  };
  for (let h = 0; h < against.length; h++) {
    if (against[h] < 0 || parity[(h / 3) | 0] >= 0) continue;
    const first = (h / 3) | 0;
    const cluster = [first];
    parity[first] = 0;
    let closed = true;
    let turned = false;
    for (let i = 0; i < cluster.length; i++) {
      const t = cluster[i];
      for (let c = 0; c < 3; c++) {
        const e = t * 3 + c;
        let other = twin[e];
        let same = true;
        if (other < 0 && against[e] >= 0 && !foldsBack(s, e, against[e])) {
          other = against[e];
          same = false;
          turned = true;
        }
        if (other < 0) {
          closed = false;
          continue;
        }
        const q = (other / 3) | 0;
        if (parity[q] >= 0) continue;
        parity[q] = same ? parity[t] : 1 - parity[t];
        cluster.push(q);
      }
    }
    if (!turned) continue;
    const sides: number[][] = [[], []];
    for (const t of cluster) sides[parity[t]].push(t);
    if (sides[1].length === 0) continue;
    const areas = sides.map((l) => ctx.areaOf(l));
    let wrong: number;
    if (closed) {
      const [ox, oy, oz] = [s.p[first * 9], s.p[first * 9 + 1], s.p[first * 9 + 2]];
      let volume = 0;
      for (const t of cluster) {
        const k = t * 9;
        const d = (s.p[k] - ox) * s.n[t * 3] + (s.p[k + 1] - oy) * s.n[t * 3 + 1] + (s.p[k + 2] - oz) * s.n[t * 3 + 2];
        volume += (d * s.area[t] * (parity[t] === 0 ? 1 : -1)) / 3;
      }
      wrong = volume >= 0 ? 1 : 0;
    } else {
      wrong = areas[0] < areas[1] ? 0 : 1;
      // Two sheets of about the same size that meet: nothing says which one is wrong.
      if (areas[wrong] > 0.4 * (areas[0] + areas[1])) continue;
    }
    for (const t of cluster) inCluster[t] = 1;
    const list = sides[wrong];
    const back = seenArea(list);
    // A face whose front can be seen better than its back is as it should be, whatever its neighbours do.
    if (!closed && ctx.bestLook(list).view.open >= ctx.bestLook(list, -1).view.open) continue;
    patches.push({ triangles: list.sort((a, b) => a - b), why: 'neighbours', visible: back });
  }
  parts.forEach((q, i) => {
    if (inCluster[q.triangles[0]] || q.area < 1e-8) return;
    if (q.closed) {
      if (q.volume >= -1e-10 || q.volume > -1e-6 * q.area) return;
      if (roomSize(q.min, q.max)) {
        // A room holds something, a solid does not.
        const holds = parts.some((o, j) => j !== i && o.min.every((v, a) => v > q.min[a] - 0.01) && o.max.every((v, a) => v < q.max[a] + 0.01));
        if (holds) return;
      }
      patches.push({ triangles: Array.from(q.triangles), why: 'inside_out', visible: seenArea(Array.from(q.triangles)) });
      return;
    }
    // A loose sheet that shows its front to a wall right behind it.
    if (q.triangles.length > 5000) return;
    const biggest = Array.from(q.triangles).sort((a, b) => s.area[b] - s.area[a] || a - b).slice(0, 6);
    for (const t of biggest) {
      if (part[t] !== i || s.area[t] < 1e-6) return;
      const { at, normal, view } = ctx.look(t);
      if (view.open > 0) return;
      const hit = s.bvh.nearest(at[0] + normal[0] * 1e-5, at[1] + normal[1] * 1e-5, at[2] + normal[2] * 1e-5, normal[0], normal[1], normal[2], 0, 0.05);
      if (hit < 0 || part[hit] === i || dotNormals(s, t, hit) > -0.7) return;
      if (ctx.look(t, -1).view.open < 0.2) return;
    }
    patches.push({ triangles: Array.from(q.triangles), why: 'against_wall', visible: q.area });
  });
  return patches;
}

export function checkFlipped(ctx: CheckContext): Finding[] {
  const { s, limits } = ctx;
  const findings: Finding[] = [];
  const byKey = new Map<string, { object: number; patches: FlippedPatch[]; why: FlippedPatch['why'] }>();
  for (const patch of flippedPatches(ctx)) {
    const object = s.object[patch.triangles[0]];
    const key = `${object}|${patch.why}`;
    const entry = byKey.get(key);
    if (entry) entry.patches.push(patch);
    else byKey.set(key, { object, patches: [patch], why: patch.why });
  }
  for (const { object, patches, why } of byKey.values()) {
    const visible = patches.reduce((sum, p) => sum + p.visible, 0);
    patches.sort((a, b) => b.visible - a.visible || ctx.areaOf(b.triangles) - ctx.areaOf(a.triangles));
    const list = patches.flatMap((p) => p.triangles);
    const severity = visible >= limits.highArea && why !== 'against_wall' ? 'high' : visible >= limits.highArea / 10 ? 'medium' : 'low';
    const name = s.objects[object].name;
    const found = ctx.faces('flipped', severity, list, {
      area: ctx.roundArea(ctx.areaOf(list)),
      visibleArea: ctx.roundArea(visible),
      count: patches.length,
      message:
        why === 'neighbours' ? `${list.length} triangles of "${name}" are turned the other way round than their neighbours`
        : why === 'inside_out' ? `${patches.length === 1 ? 'A closed part' : `${patches.length} closed parts`} of "${name}" face inwards`
        : `${patches.length === 1 ? 'A sheet' : `${patches.length} sheets`} of "${name}" show their front to the wall behind and their back to the viewer`,
      fix: 'turn the faces round',
    }, -1);
    findings.push(found);
  }
  return findings;
}

// ---- Holes ---------------------------------------------------------------------------------------

export interface Hole {
  part: number;
  /** Half-edges around it, one after the other (as their triangles run). */
  halves: number[];
  center: Vec3;
  /** Unit normal of the missing face, pointing out of the part. */
  normal: Vec3;
  area: number;
  length: number;
}

/** The closed loops of open edges that are holes in something: not the rim of a sheet, not a seam without a gap. */
export function findHoles(s: CheckScene, topo: Topology): Hole[] {
  const { twin, against, place, places, part, parts } = topo;
  const open: number[] = [];
  const from = new Map<number, number[]>();
  const end = (h: number) => {
    const t = (h / 3) | 0;
    return place[t * 3 + ((h - t * 3 + 1) % 3)];
  };
  for (let h = 0; h < twin.length; h++) {
    if (twin[h] >= 0 || against[h] >= 0 || place[h] === end(h)) continue;
    open.push(h);
    const list = from.get(place[h]);
    if (list) list.push(h);
    else from.set(place[h], [h]);
  }
  const used = new Set<number>();
  const holes: Hole[] = [];
  for (const h of open) {
    if (used.has(h)) continue;
    const loop: number[] = [];
    let e = h;
    const owner = part[(h / 3) | 0];
    let closed = false;
    while (!used.has(e)) {
      used.add(e);
      loop.push(e);
      const next = (from.get(end(e)) ?? []).filter((x) => !used.has(x) && part[(x / 3) | 0] === owner);
      if (end(e) === place[h]) {
        closed = true;
        break;
      }
      if (next.length === 0) break;
      e = next[0];
    }
    if (!closed || loop.length < 3) continue;
    const center: Vec3 = [0, 0, 0];
    for (const x of loop) for (let a = 0; a < 3; a++) center[a] += places[place[x] * 3 + a] / loop.length;
    let nx = 0, ny = 0, nz = 0, length = 0;
    for (const x of loop) {
      const a = place[x] * 3;
      const b = end(x) * 3;
      const ax = places[a] - center[0], ay = places[a + 1] - center[1], az = places[a + 2] - center[2];
      const bx = places[b] - center[0], by = places[b + 1] - center[1], bz = places[b + 2] - center[2];
      // The missing face runs against its neighbours.
      nx += bz * ay * -1 + by * az;
      ny += bx * az * -1 + bz * ax;
      nz += by * ax * -1 + bx * ay;
      length += Math.hypot(bx - ax, by - ay, bz - az);
    }
    const size = Math.hypot(nx, ny, nz);
    const area = size / 2;
    if (area < length * 1e-4) continue;
    holes.push({ part: owner, halves: loop, center, normal: [nx / size, ny / size, nz / size], area, length });
  }
  // The rim of a sheet closes about as much area as the sheet has.
  const largest = new Map<number, number>();
  for (const hole of holes) largest.set(hole.part, Math.max(largest.get(hole.part) ?? 0, hole.area));
  return holes.filter((hole) => largest.get(hole.part)! <= 0.34 * parts[hole.part].area);
}

export function checkOpenEdges(ctx: CheckContext): Finding[] {
  const { s } = ctx;
  const byObject = new Map<number, { hole: Hole; open: number; view: ReturnType<CheckContext['visibility']['view']> }[]>();
  for (const hole of findHoles(s, ctx.topo)) {
    if (ctx.stop()) {
      ctx.incomplete.add('open_edge');
      break;
    }
    const object = s.object[(hole.halves[0] / 3) | 0];
    const view = ctx.visibility.view(hole.center[0], hole.center[1], hole.center[2], hole.normal, 1e-3);
    const list = byObject.get(object) ?? [];
    byObject.set(object, list);
    list.push({ hole, open: view.open >= 0.2 ? hole.area : 0, view });
  }
  const findings: Finding[] = [];
  for (const [object, holes] of [...byObject].sort((a, b) => a[0] - b[0])) {
    holes.sort((a, b) => b.open - a.open || b.hole.area - a.hole.area);
    const visible = holes.reduce((sum, h) => sum + h.open, 0);
    const { hole, view } = holes[0];
    const seen = holes.filter((h) => h.open > 0).length;
    const severity = visible >= 1e-3 ? 'medium' : 'low';
    const triangles = holes.flatMap((h) => h.hole.halves.map((e) => (e / 3) | 0));
    findings.push({
      file: ctx.file,
      rule: 'open_edge',
      severity,
      area: ctx.roundArea(holes.reduce((sum, h) => sum + h.hole.area, 0)),
      visibleArea: ctx.roundArea(visible),
      count: holes.length,
      position: round3(hole.center),
      a: ctx.partOf((hole.halves[0] / 3) | 0),
      camera: cameraFor(hole.center, Math.min(3, hole.length / 4), view, hole.normal),
      triangles: ctx.sample(new Set(triangles), severity),
      message: `"${s.objects[object].name}" has ${holes.length === 1 ? 'a hole' : `${holes.length} holes`}${seen === 0 ? ', none of them in sight' : holes.length > 1 ? `, ${seen} in sight` : ''}`,
      fix: 'close the hole',
    });
  }
  return findings;
}

export function checkNonManifold(ctx: CheckContext): Finding[] {
  const { s } = ctx;
  const { twin, valence } = ctx.topo;
  const bad: number[] = [];
  let count = 0;
  for (let h = 0; h < twin.length; h++) {
    if (twin[h] >= 0 || valence[h] < 3) continue;
    count++;
    bad.push((h / 3) | 0);
  }
  if (count === 0) return [];
  const findings: Finding[] = [];
  for (const [object, list] of ctx.byObject(new Set(bad))) {
    findings.push(ctx.faces('non_manifold', 'low', list, {
      count: list.length,
      message: `${list.length} triangles of "${s.objects[object].name}" have an edge at which three or more faces meet`,
      fix: 'separate the parts or remove the extra face',
    }));
  }
  return findings;
}

/** Faces without area: [object, face, first triangle]. */
export function degenerateFaces(s: CheckScene): { object: number; face: number; triangle: number }[] {
  const out: { object: number; face: number; triangle: number }[] = [];
  for (let t = 0; t < s.count; ) {
    const from = t;
    let area = 0;
    let longest = 0;
    while (t < s.count && s.object[t] === s.object[from] && s.face[t] === s.face[from]) {
      area += s.area[t];
      const k = t * 9;
      for (let c = 0; c < 3; c++) {
        const a = k + c * 3;
        const b = k + ((c + 1) % 3) * 3;
        longest = Math.max(longest, Math.hypot(s.p[a] - s.p[b], s.p[a + 1] - s.p[b + 1], s.p[a + 2] - s.p[b + 2]));
      }
      t++;
    }
    // Lower than a micrometre.
    if (area <= Math.max(1e-12, longest * 5e-7)) out.push({ object: s.object[from], face: s.face[from], triangle: from });
  }
  return out;
}

export function checkDegenerate(ctx: CheckContext): Finding[] {
  const { s } = ctx;
  const byObject = new Map<number, number[]>();
  for (const { object, triangle } of degenerateFaces(s)) byObject.set(object, [...(byObject.get(object) ?? []), triangle]);
  return [...byObject].map(([object, list]) => {
    const t = list[0];
    const at = [0, 1, 2].map((a) => s.p[t * 9 + a]);
    return {
      file: ctx.file,
      rule: 'degenerate' as const,
      severity: 'low' as const,
      count: list.length,
      position: round3(at),
      a: ctx.partOf(t),
      camera: cameraFor(at, 0.2, { open: 0, direction: [0.5, 0.5, 0.7071], distance: 1000 }, [0.5, 0.5, 0.7071]),
      triangles: ctx.sample(list, 'low'),
      message: `${list.length} ${list.length === 1 ? 'face' : 'faces'} of "${s.objects[object].name}" ${list.length === 1 ? 'has' : 'have'} no area`,
      fix: 'remove them',
    };
  });
}

/** Faces that are there twice, same corners and same side: the later copy (first triangle) and the one it repeats. */
export function duplicateFaces(s: CheckScene, topo: Topology): { copy: number; original: number }[] {
  const seen = new Map<string, number[]>();
  const out: { copy: number; original: number }[] = [];
  for (let t = 0; t < s.count; t++) {
    if (t > 0 && s.object[t] === s.object[t - 1] && s.face[t] === s.face[t - 1]) continue;
    const { mesh, vertexStart } = s.objects[s.object[t]];
    const corners = [...new Set(mesh.faces[s.face[t]].map((v) => topo.placeOf[vertexStart + v]))].sort((a, b) => a - b);
    if (corners.length < 3 || s.area[t] === 0) continue;
    const key = corners.join(',');
    const list = seen.get(key);
    if (!list) {
      seen.set(key, [t]);
      continue;
    }
    const original = list.find((o) => dotNormals(s, o, t) > 0);
    if (original !== undefined) out.push({ copy: t, original });
    else list.push(t);
  }
  return out;
}

/** All triangles of the face that triangle t begins. */
export function trianglesOfFace(s: CheckScene, t: number): number[] {
  const out = [t];
  for (let q = t + 1; q < s.count && s.object[q] === s.object[t] && s.face[q] === s.face[t]; q++) out.push(q);
  return out;
}

export function checkDuplicates(ctx: CheckContext): Finding[] {
  const { s } = ctx;
  const byPair = new Map<string, { a: number; b: number; copies: number[]; faces: number }>();
  for (const { copy, original } of duplicateFaces(s, ctx.topo)) {
    const key = `${s.object[original]}|${s.object[copy]}|${s.material[original]}|${s.material[copy]}`;
    let entry = byPair.get(key);
    if (!entry) byPair.set(key, (entry = { a: copy, b: original, copies: [], faces: 0 }));
    entry.copies.push(...trianglesOfFace(s, copy));
    entry.faces++;
  }
  return [...byPair.values()].map(({ a, b, copies, faces }) => ({
    ...ctx.faces('duplicate', 'low', copies, {
      area: ctx.roundArea(ctx.areaOf(copies)),
      count: faces,
      message: `${faces} ${faces === 1 ? 'face' : 'faces'} of "${s.objects[s.object[a]].name}" ${faces === 1 ? 'is' : 'are'} there twice`,
      fix: 'remove the copies',
    }),
    a: ctx.partOf(a),
    b: ctx.partOf(b),
  }));
}

export function checkThin(ctx: CheckContext): Finding[] {
  const { s, limits } = ctx;
  const { part } = ctx.topo;
  const limit = limits.thin / 1000;
  const found: number[] = [];
  let least = Infinity;
  const thinnest = new Map<number, number>();
  for (let t = 0; t < s.count; t++) {
    if ((t & 255) === 0 && ctx.stop()) {
      ctx.incomplete.add('thin');
      break;
    }
    // Faces that are themselves no wider than that have no thickness to speak of.
    if (s.area[t] < limit * limit * 2) continue;
    const k = t * 9;
    const x = (s.p[k] + s.p[k + 3] + s.p[k + 6]) / 3, y = (s.p[k + 1] + s.p[k + 4] + s.p[k + 7]) / 3, z = (s.p[k + 2] + s.p[k + 5] + s.p[k + 8]) / 3;
    const hit = s.bvh.nearest(x, y, z, -s.n[t * 3], -s.n[t * 3 + 1], -s.n[t * 3 + 2], 5e-5, limit);
    // Two sides of a card at no distance are a card, not a wall.
    if (hit < 0 || part[hit] !== part[t] || dotNormals(s, hit, t) > -0.7) continue;
    const width = s.bvh.lastDistance;
    found.push(t);
    least = Math.min(least, width);
    thinnest.set(s.object[t], Math.min(thinnest.get(s.object[t]) ?? Infinity, width));
  }
  return [...ctx.byObject(found)].map(([object, list]) =>
    ctx.faces('thin', 'low', list, {
      area: ctx.roundArea(ctx.areaOf(list) / 2),
      count: list.length,
      message: `"${s.objects[object].name}" is only ${Number((thinnest.get(object)! * 1000).toFixed(2))} mm thick in places`,
      fix: `make it at least ${limits.thin} mm thick`,
    }),
  );
}
