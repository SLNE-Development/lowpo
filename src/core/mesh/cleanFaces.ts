// Tidying a mesh after booleans: doubled vertices, slivers, coplanar triangles that are one polygon, and vertices in the
// middle of straight edges. The shape, its materials, marked edges, saved selections and UVs stay. DOM-free.
import type { Edge, PolyMesh, Vec3 } from '../types';
import { carry, copiedSources, indices } from './attributes';
import { normalAngle } from './angles';
import { mergeByDistance } from './ops/merge';
import { carried } from './ops/types';
import { cross, dot, dropUnused, keptVertices, length, position, sub, vertexCount } from './ops/util';
import { newell } from './polymesh';
import { edgeFaces, edgeKey, makeEdge, markNames, type EdgeMarks } from './topology';

export interface CleanOptions {
  /** Vertices closer than this become one. 0 = leave them. */
  mergeDistance?: number;
  /** Faces narrower than this are taken out, their neighbours close up. 0 = leave them. */
  sliverWidth?: number;
  /** Faces whose normals differ by at most this many degrees count as one plane; null = do not join faces. */
  angle?: number | null;
}

export interface CleanResult {
  mesh: PolyMesh;
  mergedVertices: number;
  slivers: number;
  joinedFaces: number;
  straightVertices: number;
}

const UV_TOLERANCE = 1e-4;

export function cleanFaces(input: PolyMesh, { mergeDistance = 1e-5, sliverWidth = 1e-4, angle = 0.1 }: CleanOptions = {}): CleanResult {
  const mesh = mergeDistance > 0 ? merged(input, mergeDistance) : input;
  const mergedVertices = (input.positions.length - mesh.positions.length) / 3;
  const work = new Work(mesh);
  const slivers = sliverWidth > 0 ? work.removeSlivers(sliverWidth) : 0;
  const joinedFaces = angle === null ? 0 : work.joinCoplanar(angle, Math.max(sliverWidth, 1e-6));
  const straightVertices = angle === null ? 0 : work.removeStraightVertices(Math.max(mergeDistance, 1e-6));
  if (slivers + joinedFaces + straightVertices === 0) return { mesh, mergedVertices, slivers, joinedFaces, straightVertices };
  return { mesh: work.result(), mergedVertices, slivers, joinedFaces, straightVertices };
}

/** The edges of more than two faces. */
const crowded = (mesh: PolyMesh): Edge[] => [...edgeFaces(mesh)].flatMap(([key, faces]) => (faces.length > 2 ? [key.split(':').map(Number) as unknown as Edge] : []));

/** Doubled vertices as one, except where bodies only touch along an edge: that would give the edge four faces. */
function merged(input: PolyMesh, distance: number): PolyMesh {
  const before = new Set(crowded(input).flat());
  const apart = new Set<number>();
  for (;;) {
    const vertices = indices(vertexCount(input)).filter((v) => !apart.has(v));
    const result = mergeByDistance(input, vertices, distance);
    const remap = result.sources().remap!;
    const bad = new Set(crowded(result.mesh).flat());
    const size = apart.size;
    if (bad.size > 0) for (const v of vertices) if (bad.has(remap[v]) && !before.has(v)) apart.add(v);
    if (apart.size === size) return carried(input, result);
  }
}

/** The faces while they are changed; a removed face is null. */
class Work {
  private readonly faces: (number[] | null)[];
  private readonly uvs: number[][] | null;
  /** Per directed edge the face that has it. */
  private readonly at = new Map<string, number>();
  /** Directed edges that more than one face has: nothing is changed around them. */
  private readonly doubled = new Set<string>();
  private readonly marks = new Map<string, number>();
  private readonly kind: string[];

  constructor(private readonly mesh: PolyMesh) {
    this.faces = mesh.faces.map((face) => [...face]);
    this.uvs = mesh.uvs ? mesh.uvs.map((uv) => [...uv]) : null;
    this.faces.forEach((_, f) => this.link(f));
    markNames.forEach((name, n) => {
      for (const [a, b] of mesh[name] ?? []) this.marks.set(edgeKey(a, b), (this.marks.get(edgeKey(a, b)) ?? 0) | (1 << n));
    });
    // Faces are only joined with faces of the same material and the same saved selections.
    const inSelections = Object.values(mesh.selections ?? {}).map((list) => new Set(list));
    this.kind = mesh.faces.map((_, f) => `${mesh.faceMaterials?.[f] ?? ''}|${inSelections.map((set) => (set.has(f) ? 1 : 0)).join('')}`);
  }

  private p = (v: number): Vec3 => position(this.mesh, v);

  private link(f: number): void {
    const face = this.faces[f]!;
    face.forEach((a, i) => {
      const key = `${a}>${face[(i + 1) % face.length]}`;
      if (this.at.has(key) && this.at.get(key) !== f) this.doubled.add(key);
      this.at.set(key, f);
    });
  }

  private unlink(f: number): void {
    const face = this.faces[f]!;
    face.forEach((a, i) => {
      const key = `${a}>${face[(i + 1) % face.length]}`;
      if (this.at.get(key) === f) this.at.delete(key);
    });
  }

  private across(a: number, b: number): number | undefined {
    if (this.doubled.has(`${a}>${b}`) || this.doubled.has(`${b}>${a}`)) return undefined;
    return this.at.get(`${b}>${a}`);
  }

  /** The texture mapping of a face carried on to any point of its plane, or null without UVs or without a proper triangle. */
  private mapping(f: number): ((p: Vec3) => [number, number]) | null {
    const face = this.faces[f]!;
    const uv = this.uvs![f];
    let best = 0;
    let found: ((p: Vec3) => [number, number]) | null = null;
    for (let i = 1; i + 1 < face.length; i++) {
      const o = this.p(face[0]);
      const u = sub(this.p(face[i]), o);
      const v = sub(this.p(face[i + 1]), o);
      const size = length(cross(u, v));
      if (size <= best) continue;
      best = size;
      const [uu, uw, ww] = [dot(u, u), dot(u, v), dot(v, v)];
      const det = uu * ww - uw * uw;
      found = (p) => {
        const w = sub(p, o);
        const [a, b] = [dot(w, u), dot(w, v)];
        const [s, t] = [(ww * a - uw * b) / det, (uu * b - uw * a) / det];
        return [0, 1].map((k) => uv[k] + s * (uv[i * 2 + k] - uv[k]) + t * (uv[i * 2 + 2 + k] - uv[k])) as [number, number];
      };
    }
    return found;
  }

  removeSlivers(width: number): number {
    let removed = 0;
    for (let again = true; again; ) {
      again = false;
      for (let f = 0; f < this.faces.length; f++) {
        const face = this.faces[f];
        if (!face) continue;
        const n = face.length;
        let long = 0;
        let longest = -1;
        for (let i = 0; i < n; i++) {
          const l = length(sub(this.p(face[(i + 1) % n]), this.p(face[i])));
          if (l > longest) [long, longest] = [i, l];
        }
        const [a, b] = [face[long], face[(long + 1) % n]];
        const others = Array.from({ length: n - 2 }, (_, k) => face[(long + 2 + k) % n]);
        // All other corners lie on the longest edge, in the order in which the outline comes back.
        const [from, to] = [this.p(b), this.p(a)];
        const d = sub(to, from);
        let last = 0;
        const thin = others.every((v) => {
          const w = sub(this.p(v), from);
          const t = longest > 0 ? dot(w, d) / (longest * longest) : 0;
          const ordered = t > last && t < 1;
          last = t;
          return ordered && length(sub(w, [d[0] * t, d[1] * t, d[2] * t])) < width;
        });
        if (!thin) continue;
        const g = this.across(a, b);
        if (g === undefined ? this.at.get(`${b}>${a}`) !== undefined : g === f) continue;
        if (g !== undefined) {
          const neighbour = this.faces[g]!;
          if (others.some((v) => neighbour.includes(v))) continue;
          const i = neighbour.indexOf(b);
          const next = (i + 1) % neighbour.length;
          let uv: number[] = [];
          if (this.uvs) {
            const old = this.uvs[g];
            uv = others.flatMap((v) => {
              const t = dot(sub(this.p(v), from), d) / (longest * longest);
              return [0, 1].map((k) => old[i * 2 + k] + (old[next * 2 + k] - old[i * 2 + k]) * t);
            });
          }
          this.unlink(g);
          this.unlink(f);
          neighbour.splice(i + 1, 0, ...others);
          this.uvs?.[g].splice(i * 2 + 2, 0, ...uv);
          this.faces[f] = null;
          this.link(g);
          // A mark on the edge goes on along its parts.
          const mark = this.marks.get(edgeKey(a, b));
          if (mark) [b, ...others].forEach((v, k) => this.marks.set(edgeKey(v, others[k] ?? a), mark | (this.marks.get(edgeKey(v, others[k] ?? a)) ?? 0)));
        } else {
          this.unlink(f);
          this.faces[f] = null;
        }
        removed++;
        again = true;
      }
    }
    return removed;
  }

  joinCoplanar(angle: number, distance: number): number {
    const p = this.mesh.positions;
    const normals = this.faces.map((face) => (face ? newell(p, face) : ([0, 0, 0] as Vec3)));
    const sizes = normals.map((n) => Math.hypot(...n));
    const seen = new Uint8Array(this.faces.length);
    let joined = 0;
    // The largest face of a region gives the plane and the texture mapping.
    const order = this.faces.flatMap((face, f) => (face && sizes[f] > 0 ? [f] : [])).sort((a, b) => sizes[b] - sizes[a] || a - b);
    for (const seed of order) {
      if (seen[seed]) continue;
      seen[seed] = 1;
      const unit = normals[seed].map((v) => v / sizes[seed]) as unknown as Vec3;
      const o = this.p(this.faces[seed]![0]);
      const map = this.uvs ? this.mapping(seed) : null;
      const fits = (g: number) =>
        !seen[g] &&
        sizes[g] > 0 &&
        this.kind[g] === this.kind[seed] &&
        normalAngle(normals[g].map((v) => v / sizes[g]) as unknown as Vec3, unit) <= angle &&
        this.faces[g]!.every((v) => Math.abs(dot(sub(this.p(v), o), unit)) <= distance) &&
        (!this.uvs || (map !== null && this.follows(g, map)));
      const region = [seed];
      for (let k = 0; k < region.length; k++) {
        const face = this.faces[region[k]]!;
        face.forEach((a, i) => {
          const b = face[(i + 1) % face.length];
          const g = this.marks.has(edgeKey(a, b)) ? undefined : this.across(a, b);
          if (g === undefined || !fits(g)) return;
          seen[g] = 1;
          region.push(g);
        });
      }
      if (region.length === 1) continue;
      joined += this.fuse(region) ? region.length - 1 : this.joinPairs(region, angle, distance);
    }
    return joined;
  }

  /** Whether the UVs of a face are those of a texture mapping. */
  private follows(f: number, map: (p: Vec3) => [number, number]): boolean {
    return this.faces[f]!.every((v, c) => {
      const [x, y] = map(this.p(v));
      return Math.abs(x - this.uvs![f][c * 2]) <= UV_TOLERANCE && Math.abs(y - this.uvs![f][c * 2 + 1]) <= UV_TOLERANCE;
    });
  }

  /** Makes a flat region one polygon if it has a single outline that touches itself nowhere and no mark inside. */
  private fuse(region: readonly number[]): boolean {
    const inside = new Set(region);
    const next = new Map<number, { to: number; f: number; i: number }>();
    for (const f of region) {
      const face = this.faces[f]!;
      for (let i = 0; i < face.length; i++) {
        const [a, b] = [face[i], face[(i + 1) % face.length]];
        const g = this.across(a, b);
        if (g !== undefined && g !== f && inside.has(g)) {
          if (this.marks.has(edgeKey(a, b))) return false;
          continue;
        }
        if (next.has(a)) return false;
        next.set(a, { to: b, f, i });
      }
    }
    if (next.size < 3) return false;
    const [first] = next.keys();
    const loop: number[] = [];
    const uv: number[] = [];
    let v = first;
    do {
      const step = next.get(v);
      if (!step) return false;
      loop.push(v);
      if (this.uvs) uv.push(this.uvs[step.f][step.i * 2], this.uvs[step.f][step.i * 2 + 1]);
      v = step.to;
    } while (v !== first && loop.length <= next.size);
    if (loop.length !== next.size) return false;
    for (const f of region) this.unlink(f);
    for (const f of region) this.faces[f] = null;
    const keep = Math.min(...region);
    this.faces[keep] = loop;
    if (this.uvs) this.uvs[keep] = uv;
    this.link(keep);
    return true;
  }

  /** Joins the faces of a region with holes two by two, as far as that goes. */
  private joinPairs(region: readonly number[], angle: number, distance: number): number {
    // Growing one face after the other gives the fewest pieces, but costs too much for thousands of faces.
    const grow = region.length <= 2000;
    let joined = 0;
    for (let again = true; again; ) {
      again = false;
      const done = new Set<number>();
      for (const f of region) {
        for (let i = 0; this.faces[f] && !done.has(f) && i < this.faces[f]!.length; i++) {
          const face = this.faces[f]!;
          const g = this.across(face[i], face[(i + 1) % face.length]);
          if (g === undefined || g === f || done.has(g) || !this.join(f, g, i, angle, distance)) continue;
          joined++;
          again = true;
          // The outline is another one now: look at all of it again, or in the next round.
          if (grow) i = -1;
          else done.add(f);
        }
      }
    }
    return joined;
  }

  /** Joins face g to f across edge i of f, if together they are one flat polygon without a hole. */
  private join(f: number, g: number, i: number, angle: number, distance: number): boolean {
    const [a, b] = [this.faces[f]!, this.faces[g]!];
    if (this.kind[f] !== this.kind[g]) return false;
    const [na, nb] = [newell(this.mesh.positions, a), newell(this.mesh.positions, b)];
    const [la, lb] = [Math.hypot(...na), Math.hypot(...nb)];
    if (!(la > 0 && lb > 0) || normalAngle([na[0] / la, na[1] / la, na[2] / la], [nb[0] / lb, nb[1] / lb, nb[2] / lb]) > angle) return false;
    // The larger face gives the plane.
    const [n, l, on, other] = la >= lb ? [na, la, a, b] : [nb, lb, b, a];
    const o = this.p(on[0]);
    if (other.some((v) => Math.abs(dot(sub(this.p(v), o), [n[0], n[1], n[2]])) / l > distance)) return false;

    // The common edges must be one stretch, and nothing else may touch.
    const inB = new Map(b.map((v, k) => [v, k]));
    const shared = (k: number) => {
      const [u, v] = [a[k % a.length], a[(k + 1) % a.length]];
      const at = inB.get(v);
      return at !== undefined && b[(at + 1) % b.length] === u;
    };
    let start = i;
    let run = 1;
    while (run < a.length && shared(start + a.length - 1)) {
      start = (start + a.length - 1) % a.length;
      run++;
    }
    while (run < a.length && shared(start + run)) run++;
    if (run >= a.length || run >= b.length) return false;
    for (let k = 0; k < run; k++) if (this.marks.has(edgeKey(a[(start + k) % a.length], a[(start + k + 1) % a.length]))) return false;
    if (a.filter((v) => inB.has(v)).length !== run + 1) return false;

    // From the end of the stretch around a to its start, then around b.
    const order = [
      ...Array.from({ length: a.length - run }, (_, k) => [f, (start + run + k) % a.length] as const),
      ...Array.from({ length: b.length - run }, (_, k) => [g, (inB.get(a[start])! + k) % b.length] as const),
    ];
    if (order.length < 3) return false;
    let uv: number[] | null = null;
    if (this.uvs) {
      const map = this.mapping(la >= lb ? f : g);
      if (!map || !this.follows(f, map) || !this.follows(g, map)) return false;
      uv = order.flatMap(([k, c]) => [this.uvs![k][c * 2], this.uvs![k][c * 2 + 1]]);
    }
    const loop = order.map(([k, c]) => this.faces[k]![c]);
    this.unlink(f);
    this.unlink(g);
    this.faces[f] = loop;
    this.faces[g] = null;
    if (uv) this.uvs![f] = uv;
    this.link(f);
    return true;
  }

  removeStraightVertices(distance: number): number {
    const around = new Map<number, number[]>();
    this.faces.forEach((face, f) => face?.forEach((v) => around.set(v, [...(around.get(v) ?? []), f])));
    let removed = 0;
    for (const [v, list] of around) {
      if (list.length > 2 || (list.length === 2 && list[0] === list[1])) continue;
      const places = list.map((f) => {
        const face = this.faces[f]!;
        const i = face.indexOf(v);
        return { f, i, before: face[(i + face.length - 1) % face.length], after: face[(i + 1) % face.length], size: face.length };
      });
      const { before, after } = places[0];
      if (places.length === 2 && (places[1].before !== after || places[1].after !== before)) continue;
      if (places.some((place) => place.size <= 3)) continue;
      const [a, b, p] = [this.p(before), this.p(after), this.p(v)];
      const d = sub(b, a);
      const size = dot(d, d);
      const t = size > 0 ? dot(sub(p, a), d) / size : -1;
      if (!(t > 0 && t < 1) || length(sub(sub(p, a), [d[0] * t, d[1] * t, d[2] * t])) > distance) continue;
      const mark = this.marks.get(edgeKey(before, v)) ?? 0;
      if (mark !== (this.marks.get(edgeKey(v, after)) ?? 0)) continue;
      if (this.at.has(`${before}>${after}`) || this.at.has(`${after}>${before}`)) continue;
      const straightUvs =
        !this.uvs ||
        places.every(({ f, i, size: n }) => {
          const uv = this.uvs![f];
          const [x, y] = [((i + n - 1) % n) * 2, ((i + 1) % n) * 2];
          // The second face runs the other way along the edge.
          const s = this.faces[f]![(i + n - 1) % n] === before ? t : 1 - t;
          return [0, 1].every((k) => Math.abs(uv[x + k] + (uv[y + k] - uv[x + k]) * s - uv[i * 2 + k]) <= UV_TOLERANCE);
        });
      if (!straightUvs) continue;
      for (const { f, i } of places) {
        this.unlink(f);
        this.faces[f]!.splice(i, 1);
        this.uvs?.[f].splice(i * 2, 2);
        this.link(f);
      }
      if (mark) this.marks.set(edgeKey(before, after), mark);
      removed++;
    }
    return removed;
  }

  result(): PolyMesh {
    const origins = this.faces.flatMap((face, f) => (face ? [f] : []));
    const faces = origins.map((f) => this.faces[f]!);
    const uvs = this.uvs && origins.map((f) => this.uvs![f]);
    const { mesh, remap } = dropUnused({ positions: this.mesh.positions, faces, ...(uvs ? { uvs } : {}) });
    const overrides: EdgeMarks = Object.fromEntries(
      markNames.map((name, n) => [
        name,
        [...this.marks].flatMap(([key, bits]): Edge[] => {
          const [a, b] = key.split(':').map((v) => remap[Number(v)]);
          return bits & (1 << n) && a >= 0 && b >= 0 ? [makeEdge(a, b)] : [];
        }),
      ]),
    );
    return carry(this.mesh, mesh, () => copiedSources(keptVertices(remap), origins), overrides);
  }
}
