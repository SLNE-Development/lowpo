// Repairs what the checks find without changing how the model looks: extra faces are removed, turned faces turned back,
// small holes closed, and of two faces in one plane the upper one is lifted (or the lower one cut out). DOM-free.
import { assertNotPlaced } from '../assets/refs';
import { carry, locate, type Blend, type VertexSource } from '../mesh/attributes';
import { deleteElements } from '../mesh/ops/delete';
import { flipFaces } from '../mesh/ops/flip';
import { carried } from '../mesh/ops/types';
import { dropUnused, keptVertices } from '../mesh/ops/util';
import { transformMatrix } from '../modifiers/boolean';
import type { DocState, PolyMesh, SceneObject, Vec3 } from '../types';
import { pointTriangle } from './contact';
import { CheckContext } from './context';
import { coplanarPairs, lookDifference } from './coplanar';
import { hiddenTriangles } from './hidden';
import type { CheckLimits } from './options';
import { polygonArea, subtractPolygon, type Polygon } from './polygon';
import { buildScene, centroid, type CheckObject, type CheckScene } from './scene';
import { degenerateFaces, duplicateFaces, findHoles, flippedPatches } from './surface';
import { UnionFind } from './topology';
import { planeBasis } from './visibility';

/** In the order in which they are repaired. */
export const fixRules = ['degenerate', 'duplicate', 'hidden', 'flipped', 'open_edge', 'coplanar'] as const;
export type FixRule = (typeof fixRules)[number];

export interface FixOptions {
  rules: readonly FixRule[];
  /** Metres between two layers afterwards. */
  lift: number;
  mode: 'lift' | 'cut';
  /** Holes up to this size (metres, longest side) are closed. */
  hole: number;
  limits: CheckLimits;
  /** Only change these objects; the others still count as surroundings. */
  ids?: readonly string[];
}

export interface FixReport {
  /** Faces without area, copies and faces inside solids that were removed. */
  removed: { degenerate: number; duplicate: number; hidden: number };
  turned: number;
  holesClosed: number;
  /** Flat areas that were lifted, and the farthest one in millimetres. */
  lifted: number;
  largestLift: number;
  /** Faces something was cut out of. */
  cut: number;
  /** Objects that changed. */
  objects: string[];
  notes: string[];
}

/** Rounds of lifting: a lifted face may come to lie in the plane of a third one. */
const ROUNDS = 6;

/** A mesh being rebuilt; every new vertex and face knows where it comes from. */
class MeshEdit {
  readonly positions: number[];
  private readonly sources: VertexSource[];
  faces: { loop: number[]; source: number }[];

  constructor(private readonly mesh: PolyMesh) {
    this.positions = mesh.positions.slice();
    this.sources = Array.from({ length: mesh.positions.length / 3 }, (_, v) => ({ from: [[v, 1]], on: true }));
    this.faces = mesh.faces.map((loop, source) => ({ loop: loop.slice(), source }));
  }

  vertex(p: Vec3, from: Blend): number {
    this.positions.push(...p);
    return this.sources.push({ from, on: true }) - 1;
  }

  finish(): PolyMesh {
    const { mesh, remap } = dropUnused({ positions: this.positions, faces: this.faces.map((f) => f.loop) });
    const kept = keptVertices(remap);
    return carry(this.mesh, mesh, () => ({ vertices: kept.map((v) => this.sources[v]), faces: this.faces.map((f) => f.source) }));
  }
}

/** Turns a direction in world space into the space of an object: the inverse of the linear part of its matrix. */
function toLocal(matrix: readonly number[]): { direction(v: Vec3): Vec3; point(v: Vec3): Vec3 } {
  const [a, b, c, tx, d, e, f, ty, g, h, i, tz] = matrix;
  const det = a * (e * i - f * h) - b * (d * i - f * g) + c * (d * h - e * g);
  const m = [e * i - f * h, c * h - b * i, b * f - c * e, f * g - d * i, a * i - c * g, c * d - a * f, d * h - e * g, b * g - a * h, a * e - b * d].map((v) => v / det);
  const direction = ([x, y, z]: Vec3): Vec3 => [m[0] * x + m[1] * y + m[2] * z, m[3] * x + m[4] * y + m[5] * z, m[6] * x + m[7] * y + m[8] * z];
  return { direction, point: ([x, y, z]) => direction([x - tx, y - ty, z - tz]) };
}

/** Why an object cannot be changed, or null. */
function obstacle(state: DocState, o: CheckObject): string | null {
  const obj = state.objects[o.id];
  if (!obj) return 'is not an object of the document';
  try {
    assertNotPlaced(state, obj, 'repair the asset itself');
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  if (obj.instances) return 'is a set of instances';
  if (obj.cuboid) return 'is a Minecraft element';
  if (obj.mesh.weights) return 'is bound to an armature';
  if (o.mesh !== obj.mesh) return 'has modifiers (apply them first)';
  return null;
}

class Fixer {
  readonly report: FixReport = { removed: { degenerate: 0, duplicate: 0, hidden: 0 }, turned: 0, holesClosed: 0, lifted: 0, largestLift: 0, cut: 0, objects: [], notes: [] };
  private readonly only: ReadonlySet<string> | null;
  private readonly notes = new Set<string>();
  /** m² of faces in one plane on the underside the model stands on. */
  private standing = 0;
  /** Objects of the scene that may be changed. */
  private editable: boolean[] = [];
  private s!: CheckScene;
  private ctx!: CheckContext;

  constructor(
    public state: DocState,
    private readonly options: FixOptions,
  ) {
    this.only = options.ids ? new Set(options.ids) : null;
    this.look();
  }

  private look(): void {
    this.s = buildScene([{ name: '', state: this.state }]);
    this.ctx = new CheckContext('', this.s, { rules: [], limits: this.options.limits });
    this.editable = this.s.objects.map((o) => {
      if (this.only && !this.only.has(o.id)) return false;
      const why = obstacle(this.state, o);
      if (why) this.notes.add(why.startsWith('"') ? why : `"${o.name}" ${why} and was left as it is`);
      return why === null;
    });
  }

  private commit(meshes: Map<number, PolyMesh>): void {
    if (meshes.size === 0) return;
    const objects: Record<string, SceneObject> = { ...this.state.objects };
    const gone: string[] = [];
    for (const [o, mesh] of meshes) {
      const { id, name } = this.s.objects[o];
      objects[id] = { ...objects[id], mesh };
      if (mesh.faces.length === 0) gone.push(name);
    }
    if (gone.length > 0) this.notes.add(`Nothing is left of ${gone.map((n) => `"${n}"`).join(', ')}; the empty objects were kept`);
    this.state = { ...this.state, objects, edit: null };
    for (const o of meshes.keys()) if (!this.report.objects.includes(this.s.objects[o].name)) this.report.objects.push(this.s.objects[o].name);
    this.look();
  }

  /** Deletes faces (object -> faces). Returns how many. */
  private remove(faces: Map<number, Set<number>>): number {
    const meshes = new Map<number, PolyMesh>();
    let count = 0;
    for (const [o, set] of faces) {
      if (!this.editable[o] || set.size === 0) continue;
      const { mesh } = this.s.objects[o];
      meshes.set(o, carried(mesh, deleteElements(mesh, { faces: [...set] })));
      count += set.size;
    }
    this.commit(meshes);
    return count;
  }

  private group(list: Iterable<{ object: number; face: number }>): Map<number, Set<number>> {
    const out = new Map<number, Set<number>>();
    for (const { object, face } of list) out.set(object, (out.get(object) ?? new Set()).add(face));
    return out;
  }

  degenerate(): void {
    this.report.removed.degenerate += this.remove(this.group(degenerateFaces(this.s)));
  }

  duplicate(): void {
    const { s } = this;
    const same = duplicateFaces(s, this.ctx.topo).filter(({ copy, original }) => lookDifference(s, copy, original, centroid(s, copy)) === 'none' && s.materials[s.material[copy]].name === s.materials[s.material[original]].name);
    this.report.removed.duplicate += this.remove(this.group(same.map(({ copy }) => ({ object: s.object[copy], face: s.face[copy] }))));
  }

  hidden(): void {
    const { s } = this;
    const { hidden } = hiddenTriangles(s);
    const faces = new Map<number, Set<number>>();
    for (let t = 0; t < s.count; ) {
      const from = t;
      let all = true;
      while (t < s.count && s.object[t] === s.object[from] && s.face[t] === s.face[from]) all = hidden[t++] === 1 && all;
      if (all && this.editable[s.object[from]]) faces.set(s.object[from], (faces.get(s.object[from]) ?? new Set()).add(s.face[from]));
    }
    // On a smooth surface a face also shapes the shading of those it shares corners with.
    for (const [o, set] of faces) {
      if (!this.state.objects[s.objects[o].id].smooth) continue;
      const { mesh } = s.objects[o];
      const at = new Map<number, number[]>();
      mesh.faces.forEach((loop, f) => {
        for (const v of loop) at.set(v, [...(at.get(v) ?? []), f]);
      });
      const todo = mesh.faces.flatMap((_, f) => (set.has(f) ? [] : [f]));
      while (todo.length > 0) {
        for (const v of mesh.faces[todo.pop()!]) for (const f of at.get(v)!) if (set.delete(f)) todo.push(f);
      }
    }
    const before = { state: this.state, objects: [...this.report.objects] };
    const count = this.remove(faces);
    if (count === 0) return;
    if (compareLook(s, this.s, 1e-6).changed > 0) {
      this.state = before.state;
      this.report.objects = before.objects;
      this.look();
      this.notes.add('The hidden faces were kept: without them the model would look different from some directions');
      return;
    }
    this.report.removed.hidden += count;
  }

  flipped(): void {
    const { s } = this;
    const faces = this.group(flippedPatches(this.ctx).flatMap((p) => p.triangles.map((t) => ({ object: s.object[t], face: s.face[t] }))));
    const meshes = new Map<number, PolyMesh>();
    for (const [o, set] of faces) {
      if (!this.editable[o]) continue;
      const { mesh } = s.objects[o];
      meshes.set(o, carried(mesh, flipFaces(mesh, [...set])));
      this.report.turned += set.size;
    }
    this.commit(meshes);
  }

  holes(): void {
    const { s, ctx } = this;
    const added = new Map<number, number[][]>();
    let large = 0;
    let unseen = 0;
    let torn = 0;
    for (const hole of findHoles(s, ctx.topo)) {
      const object = s.object[(hole.halves[0] / 3) | 0];
      if (!this.editable[object]) continue;
      let size = 0;
      const corners = hole.halves.map((h) => [0, 1, 2].map((a) => s.p[h * 3 + a]));
      for (const a of corners) for (const b of corners) size = Math.max(size, Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]));
      const open = ctx.visibility.view(hole.center[0], hole.center[1], hole.center[2], hole.normal, 1e-3).open > 0;
      if (size > this.options.hole) {
        if (open) large++;
        continue;
      }
      if (!open) {
        unseen++;
        continue;
      }
      if (hole.halves.some((h) => s.object[(h / 3) | 0] !== object)) {
        torn++;
        continue;
      }
      const { vertexStart } = s.objects[object];
      added.set(object, [...(added.get(object) ?? []), hole.halves.map((h) => s.corner[h] - vertexStart).reverse()]);
    }
    const meshes = new Map<number, PolyMesh>();
    for (const [o, loops] of added) {
      const edit = new MeshEdit(s.objects[o].mesh);
      for (const loop of loops) edit.faces.push({ loop, source: -1 });
      meshes.set(o, edit.finish());
      this.report.holesClosed += loops.length;
    }
    this.commit(meshes);
    if (large > 0) this.notes.add(`${large} larger ${large === 1 ? 'hole was' : 'holes were'} left open (see "hole")`);
    if (unseen > 0) this.notes.add(`${unseen} small ${unseen === 1 ? 'hole' : 'holes'} out of sight were left open`);
    if (torn > 0) this.notes.add(`${torn} small ${torn === 1 ? 'hole' : 'holes'} between several objects were left open`);
  }

  // ---- Faces in one plane ------------------------------------------------------------------------

  /** Which flat areas cover each other. Returns false when nothing (more) can be done. */
  coplanar(): boolean {
    const { s, ctx } = this;
    const { topo } = ctx;
    const { lift, limits } = this.options;
    const gap = limits.coplanarGap / 1000;
    // Flat areas: triangles of one part, object and material that continue each other in one plane.
    const areas = new UnionFind(s.count);
    const flat = (a: number, b: number) => s.n[a * 3] * s.n[b * 3] + s.n[a * 3 + 1] * s.n[b * 3 + 1] + s.n[a * 3 + 2] * s.n[b * 3 + 2] > 0.99985;
    for (let h = 0; h < topo.twin.length; h++) {
      const a = (h / 3) | 0;
      const b = (topo.twin[h] / 3) | 0;
      if (topo.twin[h] > h && s.object[a] === s.object[b] && s.material[a] === s.material[b] && flat(a, b)) areas.join(a, b);
    }
    for (let t = 1; t < s.count; t++) if (s.object[t] === s.object[t - 1] && s.face[t] === s.face[t - 1]) areas.join(t, t - 1);
    const size = new Map<number, number>();
    const members = new Map<number, number[]>();
    for (let t = 0; t < s.count; t++) {
      const r = areas.find(t);
      size.set(r, (size.get(r) ?? 0) + s.area[t]);
      const list = members.get(r);
      if (list) list.push(t);
      else members.set(r, [t]);
    }
    /** The largest triangle speaks for its area: a sliver without direction may come first. */
    const speakers = new Map<number, number>();
    for (const [r, list] of members) speakers.set(r, list.reduce((best, t) => (s.area[t] > s.area[best] ? t : best)));
    const isClear = (r: number) => s.clear[speakers.get(r)!] === 1;

    interface Contact {
      a: number;
      b: number;
      area: number;
      conflict: number;
      /** Sum of distance x area; b in front of a counts positive. */
      ahead: number;
    }
    const contacts = new Map<string, Contact>();
    const shared: { a: number; b: number; polygon: Polygon }[] = [];
    coplanarPairs(s, Math.max(gap, 2 * lift), ({ a, b, polygon, area, distance }) => {
      let ra = areas.find(a);
      let rb = areas.find(b);
      if (ra === rb) return;
      let d = distance;
      if (ra > rb) [ra, rb, d] = [rb, ra, -d];
      const key = `${ra}|${rb}`;
      let c = contacts.get(key);
      if (!c) contacts.set(key, (c = { a: ra, b: rb, area: 0, conflict: 0, ahead: 0 }));
      c.area += area;
      c.ahead += d * area;
      if (Math.abs(d) <= gap + 2e-6) {
        c.conflict += area;
        if (this.options.mode === 'cut') shared.push({ a, b, polygon: polygon.slice() });
      }
    });
    // What the model stands on is never seen, and lifting it would push it into the ground.
    let standing = 0;
    for (const [key, c] of contacts) {
      const t = speakers.get(c.a)!;
      if (s.n[t * 3 + 1] > -0.999 || s.p[t * 9 + 1] > s.min[1] + 2 * lift) continue;
      standing += c.conflict;
      contacts.delete(key);
    }
    this.standing = standing;
    if (![...contacts.values()].some((c) => c.conflict >= limits.coplanarArea)) return false;
    // What each area lies on, and how much farther from it it has to go.
    const below = new Map<number, { on: number; need: number; conflict: boolean }[]>();
    for (const c of contacts.values()) {
      const distance = c.ahead / c.area;
      const [sa, sb] = [size.get(c.a)!, size.get(c.b)!];
      // The front one stays in front. In one plane glass lies on what is solid and the smaller face on the larger one.
      const bUp = Math.abs(distance) > 1e-5 ? distance > 0 : isClear(c.a) !== isClear(c.b) ? isClear(c.b) : Math.abs(sa - sb) > 1e-9 * (sa + sb) ? sb < sa : true;
      const [up, on] = bUp ? [c.b, c.a] : [c.a, c.b];
      const conflict = c.conflict >= limits.coplanarArea;
      const d = Math.abs(distance);
      below.set(up, [...(below.get(up) ?? []), { on, need: (conflict ? lift : Math.min(d, lift)) - d, conflict }]);
    }
    const canMove = (r: number) => this.editable[s.object[r]];
    const height = new Map<number, number>();
    const open = new Set<number>();
    /** Pairs in a circle (a on b on c on a) cannot all be lifted in one go. */
    const skipped = new Set<string>();
    const rise = (r: number): number => {
      const known = height.get(r);
      if (known !== undefined) return known;
      open.add(r);
      let most = 0;
      for (const { on, need } of below.get(r) ?? []) {
        if (open.has(on)) {
          skipped.add(`${r}|${on}`);
          continue;
        }
        const under = this.options.mode === 'lift' || isClear(r) ? rise(on) : (rise(on), 0);
        if (need + under > 1e-9) most = Math.max(most, need + under);
      }
      open.delete(r);
      if (this.options.mode === 'cut' && !isClear(r)) most = 0;
      if (!canMove(r)) most = 0;
      height.set(r, most);
      return most;
    };
    for (const r of [...below.keys()].sort((a, b) => a - b)) rise(r);

    if (this.options.mode === 'cut') {
      const under = new Set<string>();
      for (const [up, list] of below) for (const { on, conflict } of list) if (conflict && !isClear(up) && !skipped.has(`${up}|${on}`)) under.add(`${up}|${on}`);
      const cutters = new Map<number, { by: number; polygon: Polygon }[]>();
      for (const { a, b, polygon } of shared) {
        const [ra, rb] = [areas.find(a), areas.find(b)];
        const target = under.has(`${ra}|${rb}`) ? b : under.has(`${rb}|${ra}`) ? a : -1;
        if (target < 0 || !this.editable[s.object[target]]) continue;
        const list = cutters.get(target);
        // The polygon is given in the plane of `a`.
        const entry = { by: a, polygon };
        if (list) list.push(entry);
        else cutters.set(target, [entry]);
      }
      if (cutters.size > 0) {
        this.cutOut(cutters);
        return true;
      }
    }
    const lifted = [...height].filter(([, h]) => h > 1e-7);
    if (lifted.length === 0) return false;
    this.raise(lifted, members, below, (t) => height.get(areas.find(t)) ?? 0);
    return true;
  }

  /**
   * Moves flat areas out along their normals. What continues them round the corner moves along at the shared corners, so
   * that a box stays a box; another face in the same plane stays where it is, and the step to it gets a side.
   */
  private raise(lifted: [number, number][], members: Map<number, number[]>, below: Map<number, { on: number }[]>, heightOf: (t: number) => number): void {
    const { s, ctx } = this;
    const { topo } = ctx;
    /** object -> face|vertex -> the ways that corner has to go. */
    const moves = new Map<number, Map<string, { n: Vec3; by: number }[]>>();
    const cornerAt = (t: number, place: number) => (topo.place[t * 3] === place ? 0 : topo.place[t * 3 + 1] === place ? 1 : topo.place[t * 3 + 2] === place ? 2 : -1);
    const push = (t: number, c: number, n: Vec3, by: number) => {
      const o = s.object[t];
      let corners = moves.get(o);
      if (!corners) moves.set(o, (corners = new Map()));
      const key = `${s.face[t]}|${s.corner[t * 3 + c] - s.objects[o].vertexStart}`;
      let list = corners.get(key);
      if (!list) corners.set(key, (list = []));
      const same = list.find((m) => m.n[0] * n[0] + m.n[1] * n[1] + m.n[2] * n[2] > 0.999);
      if (same) same.by = Math.max(same.by, by);
      else list.push({ n, by });
    };
    const skirts = new Map<number, { a: number; b: number; face: number }[]>();
    for (const [r, by] of lifted) {
      this.report.largestLift = Math.max(this.report.largestLift, Math.round(by * 1e5) / 100);
      const own = new Set(members.get(r)!);
      const under = new Set((below.get(r) ?? []).map((b) => b.on));
      const visited = new Set<string>();
      for (const t of own) {
        const n: Vec3 = [s.n[t * 3], s.n[t * 3 + 1], s.n[t * 3 + 2]];
        if (n[0] === 0 && n[1] === 0 && n[2] === 0) continue;
        const beside = (q: number) => !own.has(q) && s.n[q * 3] * n[0] + s.n[q * 3 + 1] * n[1] + s.n[q * 3 + 2] * n[2] > 0.9998;
        for (let c = 0; c < 3; c++) {
          const place = topo.place[t * 3 + c];
          const start = `${t}|${place}`;
          if (!visited.has(start)) {
            visited.add(start);
            const fan = [t];
            while (fan.length > 0) {
              const q = fan.pop()!;
              const k = cornerAt(q, place);
              push(q, k, n, by);
              // Over the two edges that meet at this corner.
              for (const h of [q * 3 + k, q * 3 + ((k + 2) % 3)]) {
                const next = topo.twin[h] < 0 ? -1 : (topo.twin[h] / 3) | 0;
                if (next < 0 || visited.has(`${next}|${place}`) || beside(next) || !this.editable[s.object[next]] || cornerAt(next, place) < 0) continue;
                visited.add(`${next}|${place}`);
                fan.push(next);
              }
            }
          }
          // The slit between the lifted face and what its edge touched is closed.
          const h = t * 3 + c;
          const d = (c + 1) % 3;
          if (topo.place[h] === topo.place[t * 3 + d]) continue;
          const next = topo.twin[h] < 0 ? -1 : (topo.twin[h] / 3) | 0;
          const step = next < 0 ? this.touched(t, c, d, own, under) : (beside(next) && Math.abs(heightOf(next) - by) > 1e-7) || !this.editable[s.object[next]];
          if (!step) continue;
          const o = s.object[t];
          const { vertexStart } = s.objects[o];
          skirts.set(o, [...(skirts.get(o) ?? []), { a: s.corner[h] - vertexStart, b: s.corner[t * 3 + d] - vertexStart, face: s.face[t] }]);
        }
      }
    }
    this.report.lifted += lifted.length;

    const meshes = new Map<number, PolyMesh>();
    for (const [index, corners] of moves) {
      const o = s.objects[index];
      const edit = new MeshEdit(o.mesh);
      const local = toLocal(transformMatrix(o.transform));
      const known = new Map<string, number>();
      const at = (face: number, v: number): number => {
        const list = corners.get(`${face}|${v}`);
        if (!list) return v;
        const by = combine(list);
        const key = `${v}|${by.map((x) => Math.round(x * 1e7)).join()}`;
        let to = known.get(key);
        if (to === undefined) {
          const d = local.direction(by);
          known.set(key, (to = edit.vertex([0, 1, 2].map((a) => o.mesh.positions[v * 3 + a] + d[a]) as Vec3, [[v, 1]])));
        }
        return to;
      };
      edit.faces.forEach((face, f) => (face.loop = face.loop.map((v) => at(f, v))));
      for (const { a, b, face } of skirts.get(index) ?? []) edit.faces.push({ loop: [at(face, b), at(face, a), a, b], source: face });
      meshes.set(index, edit.finish());
    }
    this.commit(meshes);
  }

  /** Whether something other than what the sheet lies on touches it from outside along an edge. */
  private touched(t: number, c: number, d: number, own: ReadonlySet<number>, under: ReadonlySet<number>): boolean {
    const { s } = this;
    const i = t * 9 + c * 3;
    const j = t * 9 + d * 3;
    const e = [s.p[j] - s.p[i], s.p[j + 1] - s.p[i + 1], s.p[j + 2] - s.p[i + 2]];
    const l = Math.hypot(e[0], e[1], e[2]) || 1;
    const n = [s.n[t * 3], s.n[t * 3 + 1], s.n[t * 3 + 2]];
    const out = [(e[1] * n[2] - e[2] * n[1]) / l, (e[2] * n[0] - e[0] * n[2]) / l, (e[0] * n[1] - e[1] * n[0]) / l];
    const REACH = 1.5e-4;
    for (const f of [0.5, 0.15, 0.85]) {
      const [x, y, z] = [0, 1, 2].map((a) => s.p[i + a] + e[a] * f + out[a] * 5e-5);
      let hit = false;
      s.bvh.query(x - REACH, y - REACH, z - REACH, x + REACH, y + REACH, z + REACH, (q) => {
        if (hit || own.has(q)) return;
        const same = s.n[q * 3] * n[0] + s.n[q * 3 + 1] * n[1] + s.n[q * 3 + 2] * n[2] > 0.9998;
        if (same && under.size > 0) return;
        if (pointTriangle(s.p, q, x, y, z) <= REACH * REACH) hit = true;
      });
      if (hit) return true;
    }
    return false;
  }

  /** Takes the polygons out of the triangles they cover. */
  private cutOut(cutters: Map<number, { by: number; polygon: Polygon }[]>): void {
    const { s, ctx } = this;
    const { topo } = ctx;
    /** object|face -> what is left of it, as polygons in world space. */
    const left = new Map<string, { object: number; face: number; pieces: Vec3[][] }>();
    const faces = new Map<string, number[]>();
    for (const t of cutters.keys()) {
      const key = `${s.object[t]}|${s.face[t]}`;
      if (faces.has(key)) continue;
      let from = t;
      while (from > 0 && s.object[from - 1] === s.object[t] && s.face[from - 1] === s.face[t]) from--;
      const list: number[] = [];
      for (let q = from; q < s.count && s.object[q] === s.object[t] && s.face[q] === s.face[t]; q++) list.push(q);
      faces.set(key, list);
    }
    for (const [key, triangles] of faces) {
      const pieces: Vec3[][] = [];
      let changed = false;
      for (const t of triangles) {
        const n: Vec3 = [s.n[t * 3], s.n[t * 3 + 1], s.n[t * 3 + 2]];
        if (s.area[t] < 1e-12) continue;
        const { u, w } = planeBasis(n);
        const height = s.p[t * 9] * n[0] + s.p[t * 9 + 1] * n[1] + s.p[t * 9 + 2] * n[2];
        const flat = (x: number, y: number, z: number): [number, number] => [x * u[0] + y * u[1] + z * u[2], x * w[0] + y * w[1] + z * w[2]];
        const whole = [0, 1, 2].flatMap((c) => flat(s.p[t * 9 + c * 3], s.p[t * 9 + c * 3 + 1], s.p[t * 9 + c * 3 + 2]));
        let rest: Polygon[] = [whole];
        for (const { by, polygon } of cutters.get(t) ?? []) {
          const m: Vec3 = [s.n[by * 3], s.n[by * 3 + 1], s.n[by * 3 + 2]];
          const basis = planeBasis(m);
          const h = s.p[by * 9] * m[0] + s.p[by * 9 + 1] * m[1] + s.p[by * 9 + 2] * m[2];
          const cutter: Polygon = [];
          for (let i = 0; i < polygon.length; i += 2) {
            cutter.push(...flat(polygon[i] * basis.u[0] + polygon[i + 1] * basis.w[0] + h * m[0], polygon[i] * basis.u[1] + polygon[i + 1] * basis.w[1] + h * m[1], polygon[i] * basis.u[2] + polygon[i + 1] * basis.w[2] + h * m[2]));
          }
          rest = rest.flatMap((piece) => subtractPolygon(piece, cutter, 1e-9));
        }
        if (rest.length !== 1 || rest[0] !== whole) changed = true;
        for (const piece of rest) {
          if (polygonArea(piece) < 1e-9) continue;
          const loop: Vec3[] = [];
          for (let i = 0; i < piece.length; i += 2) loop.push([0, 1, 2].map((a) => piece[i] * u[a] + piece[i + 1] * w[a] + height * n[a]) as Vec3);
          pieces.push(loop);
        }
      }
      if (changed) left.set(key, { object: s.object[triangles[0]], face: s.face[triangles[0]], pieces });
    }

    // New points on the outer edges go into the faces on the other side too, so that no crack opens there.
    const near = (a: readonly number[], b: readonly number[]) => Math.abs(a[0] - b[0]) < 2e-6 && Math.abs(a[1] - b[1]) < 2e-6 && Math.abs(a[2] - b[2]) < 2e-6;
    /** Where on a -> b (0..1) the point lies, or -1. */
    const along = (a: readonly number[], b: readonly number[], p: readonly number[]): number => {
      const e = [b[0] - a[0], b[1] - a[1], b[2] - a[2]];
      const l2 = e[0] ** 2 + e[1] ** 2 + e[2] ** 2;
      if (l2 < 1e-14) return -1;
      const f = ((p[0] - a[0]) * e[0] + (p[1] - a[1]) * e[1] + (p[2] - a[2]) * e[2]) / l2;
      if (f <= 0 || f >= 1 || near(a, p) || near(b, p)) return -1;
      return Math.hypot(a[0] + e[0] * f - p[0], a[1] + e[1] * f - p[1], a[2] + e[2] * f - p[2]) < 2e-6 ? f : -1;
    };
    const placeAt = (v: number): Vec3 => [topo.places[v * 3], topo.places[v * 3 + 1], topo.places[v * 3 + 2]];
    const splits = new Map<string, Vec3[]>();
    const edgeKey = (a: number, b: number) => (a < b ? `${a}|${b}` : `${b}|${a}`);
    const placesOf = (object: number, face: number) => s.objects[object].mesh.faces[face].map((v) => topo.placeOf[s.objects[object].vertexStart + v]);
    for (const { object, face, pieces } of left.values()) {
      const loop = placesOf(object, face);
      const points = pieces.flat();
      loop.forEach((a, i) => {
        const b = loop[(i + 1) % loop.length];
        if (a === b) return;
        const on = points.filter((p) => along(placeAt(a), placeAt(b), p) >= 0);
        if (on.length > 0) splits.set(edgeKey(a, b), [...(splits.get(edgeKey(a, b)) ?? []), ...on]);
      });
    }

    const meshes = new Map<number, PolyMesh>();
    s.objects.forEach((o, index) => {
      if (!this.editable[index]) return;
      const { mesh } = o;
      const local = toLocal(transformMatrix(o.transform));
      const edit = new MeshEdit(mesh);
      const out: typeof edit.faces = [];
      let changed = false;
      // New vertices on the edges of the old mesh: the faces on both sides share them, so that the mesh stays joined.
      const onEdges = new Map<string, { p: Vec3; v: number }[]>();
      edit.faces.forEach((entry, f) => {
        const cut = left.get(`${index}|${f}`);
        const places = placesOf(index, f);
        const extra: Vec3[] = [];
        places.forEach((a, i) => extra.push(...(splits.get(edgeKey(a, places[(i + 1) % places.length])) ?? [])));
        if (!cut && extra.length === 0) {
          out.push(entry);
          return;
        }
        changed = true;
        const vertices: { p: Vec3; v: number }[] = places.map((place, i) => ({ p: placeAt(place), v: mesh.faces[f][i] }));
        const vertexAt = (p: Vec3): number => {
          const known = vertices.find((x) => near(x.p, p));
          if (known) return known.v;
          const side = places.findIndex((a, i) => along(placeAt(a), placeAt(places[(i + 1) % places.length]), p) >= 0);
          const shared = side < 0 ? undefined : edgeKey(mesh.faces[f][side], mesh.faces[f][(side + 1) % places.length]);
          const there = shared === undefined ? [] : (onEdges.get(shared) ?? []);
          let v = there.find((x) => near(x.p, p))?.v;
          if (v === undefined) {
            const point = local.point(p);
            v = edit.vertex(point, locate(mesh, mesh.faces[f], point));
            if (shared !== undefined) onEdges.set(shared, [...there, { p, v }]);
          }
          vertices.push({ p, v });
          return v;
        };
        const loops = cut ? cut.pieces : [places.map(placeAt)];
        const all = [...extra, ...(cut ? cut.pieces.flat() : [])];
        for (const loop of loops) {
          const dense: number[] = [];
          loop.forEach((a, i) => {
            const b = loop[(i + 1) % loop.length];
            const first = cut ? vertexAt(a) : mesh.faces[f][i];
            if (dense[dense.length - 1] !== first) dense.push(first);
            const between = all.map((p) => ({ p, f: along(a, b, p) })).filter((x) => x.f >= 0).sort((x, y) => x.f - y.f);
            for (const { p } of between) {
              const v = vertexAt(p);
              if (dense[dense.length - 1] !== v) dense.push(v);
            }
          });
          if (dense.length > 1 && dense[0] === dense[dense.length - 1]) dense.pop();
          if (new Set(dense).size >= 3) out.push({ loop: dense, source: f });
        }
      });
      if (!changed) return;
      edit.faces = out;
      meshes.set(index, edit.finish());
    });
    this.report.cut += left.size;
    this.commit(meshes);
  }

  run(): { state: DocState; report: FixReport } {
    const wants = (rule: FixRule) => this.options.rules.includes(rule);
    if (wants('degenerate')) this.degenerate();
    if (wants('duplicate')) this.duplicate();
    if (wants('hidden')) this.hidden();
    if (wants('flipped')) this.flipped();
    if (wants('open_edge')) this.holes();
    if (wants('coplanar')) {
      let left = true;
      for (let round = 0; round < ROUNDS && left; round++) left = this.coplanar();
      if (wants('degenerate')) this.degenerate();
      if (this.standing >= this.options.limits.coplanarArea) this.notes.add(`${this.ctx.square(this.standing)} of faces in one plane on the underside, on which the model stands, were left as they are`);
    }
    this.report.notes = [...this.notes];
    return { state: this.state, report: this.report };
  }
}

/** The shortest way that takes a corner out by every given distance along its normal. */
function combine(list: { n: Vec3; by: number }[]): Vec3 {
  // Gauss-Seidel towards the planes: exact after one step for right angles, a few dozen for slanted ones.
  const d: Vec3 = [0, 0, 0];
  const most = Math.max(...list.map((m) => m.by));
  for (let round = 0; round < 60; round++) {
    let error = 0;
    for (const { n, by } of list) {
      const missing = by - (d[0] * n[0] + d[1] * n[1] + d[2] * n[2]);
      error = Math.max(error, Math.abs(missing));
      for (let a = 0; a < 3; a++) d[a] += n[a] * missing;
    }
    if (error < 1e-9) break;
  }
  const l = Math.hypot(d[0], d[1], d[2]);
  // Nearly opposite normals would throw the corner far out.
  return l > 3 * most ? (d.map((v) => (v * 3 * most) / l) as Vec3) : d;
}

/** Looks at two versions of a model along the same rays from all around: how many of them meet something else. */
export function compareLook(before: CheckScene, after: CheckScene, tolerance: number, rays = 3000): { rays: number; changed: number } {
  if (before.count === 0) return { rays: 0, changed: 0 };
  const center = before.min.map((v, i) => (v + before.max[i]) / 2);
  const radius = Math.hypot(...before.max.map((v, i) => v - before.min[i])) / 2 + 1;
  const sum = new Float64Array(before.count);
  let total = 0;
  for (let t = 0; t < before.count; t++) sum[t] = total += before.area[t];
  let changed = 0;
  for (let i = 0; i < rays; i++) {
    // Even over the surface, from directions that are spread over the sphere.
    const want = ((i + 0.5) / rays) * total;
    let low = 0;
    let high = before.count - 1;
    while (low < high) {
      const mid = (low + high) >> 1;
      if (sum[mid] < want) low = mid + 1;
      else high = mid;
    }
    const z = 1 - (2 * (((i * 0.618034) % 1) * rays + 0.5)) / rays;
    const angle = i * 2.399963 + 0.4;
    const r = Math.sqrt(Math.max(0, 1 - z * z));
    const d = [r * Math.cos(angle), -Math.abs(z) * 0.9 + 0.05, r * Math.sin(angle)];
    const l = Math.hypot(d[0], d[1], d[2]);
    for (let a = 0; a < 3; a++) d[a] /= l;
    const f = (i * 0.7548776662) % 1;
    const g = ((i * 0.5698402909) % 1) * (1 - f);
    const k = low * 9;
    const target = [0, 1, 2].map((a) => before.p[k + a] * (1 - f - g) + before.p[k + 3 + a] * f + before.p[k + 6 + a] * g);
    const back = Math.hypot(...target.map((v, a) => v - center[a])) + radius;
    const [ox, oy, oz] = target.map((v, a) => v - d[a] * back);
    const a = before.bvh.nearest(ox, oy, oz, d[0], d[1], d[2], 0, Infinity);
    const ta = before.bvh.lastDistance;
    const b = after.bvh.nearest(ox, oy, oz, d[0], d[1], d[2], 0, Infinity);
    const tb = after.bvh.lastDistance;
    if (a < 0 || b < 0) {
      if (a >= 0 !== b >= 0) changed++;
      continue;
    }
    const cos = Math.abs(before.n[a * 3] * d[0] + before.n[a * 3 + 1] * d[1] + before.n[a * 3 + 2] * d[2]);
    const reach = tolerance / Math.max(cos, 0.05) + 1e-6;
    const name = (s: CheckScene, t: number) => s.materials[s.material[t]].name;
    let same = Math.abs(ta - tb) <= reach && name(before, a) === name(after, b);
    // Where two faces flickered, either of them is what was there.
    if (!same && Math.abs(ta - tb) <= reach) {
      const hits = before.bvh.all(ox, oy, oz, d[0], d[1], d[2], ta - 1e-7);
      for (let k = 0; k < hits.count && hits.distance[k] <= ta + reach && !same; k++) same = name(before, hits.triangle[k]) === name(after, b);
    }
    if (!same) changed++;
  }
  return { rays, changed };
}

export function fixDocument(state: DocState, options: FixOptions): { state: DocState; report: FixReport; look: { rays: number; changed: number } } {
  const { state: next, report } = new Fixer(state, options).run();
  if (next === state) return { state, report, look: { rays: 0, changed: 0 } };
  const tolerance = (Math.max(report.largestLift, options.limits.coplanarGap) / 1000) * 1.8;
  return { state: next, report, look: compareLook(buildScene([{ name: '', state }]), buildScene([{ name: '', state: next }]), tolerance) };
}
