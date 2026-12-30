// Choosing faces, edges and vertices by what they are (material, angle, size, place, direction) instead of by number.
// The schemas are for commands; all numbers are in the space of the mesh that is given (see `inWorld`). DOM-free.
import { z } from 'zod';
import type { Edge, PolyMesh, Vec3 } from '../types';
import { edgeAngles, normalAngle } from './angles';
import { shownFaceMaterial } from './faceMaterials';
import { samePlaces } from './openEdges';
import { faceArea, faceCentroid, faceNormals, normalize, position, sub, vertexCount } from './ops/util';
import { looseParts } from './parts';
import { triangulateFace } from './polymesh';
import { edgeFaces, edgeKey, makeEdge } from './topology';

const num = z.number().finite();
const vec3 = z.tuple([num, num, num]);
const index = z.number().int().nonnegative();
const range = z.object({ min: num.optional(), max: num.optional() });
type Range = z.infer<typeof range>;

const box = z
  .object({ min: vec3, max: vec3, mode: z.enum(['center', 'inside', 'intersects']).default('center') })
  .describe('In this axis-aligned box: "center" (default) = the centre is inside, "inside" = all corners, "intersects" = at least one corner or the centre.');
const near = z.object({ point: vec3, distance: num.min(0) }).describe('No farther than distance from the point (measured to the nearest place of the element).');

export interface FaceSelect {
  all?: true;
  faces?: number[];
  material?: string | null | (string | null)[];
  direction?: { toward: Vec3; angle?: number };
  area?: Range;
  box?: z.input<typeof box>;
  near?: z.input<typeof near>;
  edgeAngle?: Range;
  boundary?: boolean;
  named?: string;
  part?: FaceSelect;
  grow?: { of: FaceSelect; steps?: number };
  and?: FaceSelect[];
  or?: FaceSelect[];
  not?: FaceSelect;
}

export interface EdgeSelect {
  all?: true;
  edges?: [number, number][];
  of?: FaceSelect;
  outline?: FaceSelect;
  angle?: Range;
  boundary?: boolean;
  marked?: 'seam' | 'sharp';
  materialBorder?: boolean;
  length?: Range;
  along?: { axis: Vec3; angle?: number };
  box?: z.input<typeof box>;
  near?: z.input<typeof near>;
  and?: EdgeSelect[];
  or?: EdgeSelect[];
  not?: EdgeSelect;
}

export interface VertexSelect {
  all?: true;
  vertices?: number[];
  of?: FaceSelect;
  boundary?: boolean;
  box?: z.input<typeof box>;
  near?: z.input<typeof near>;
  and?: VertexSelect[];
  or?: VertexSelect[];
  not?: VertexSelect;
}

const notEmpty = (value: object) => Object.values(value).some((v) => v !== undefined);
const EMPTY = { message: 'Give at least one criterion, e.g. { all: true } or { material: "Glass" }' };

/** Faces by their features. Several criteria in one object must all hold; `and`, `or` and `not` combine selections. */
export const faceSelectSchema: z.ZodType<FaceSelect, FaceSelect> = z
  .lazy(() =>
    z
      .strictObject({
        all: z.literal(true).optional().describe('Every face.'),
        faces: z.array(index).optional().describe('Faces by index.'),
        material: z.union([z.string().nullable(), z.array(z.string().nullable())]).optional().describe('Faces that show this material (id or name; a list = one of them; null = no material).'),
        direction: z.object({ toward: vec3, angle: num.min(0).max(180).optional() }).optional().describe('Faces that look toward this direction, at most angle degrees off (default 45), e.g. { toward: [0, 1, 0], angle: 10 } = the tops.'),
        area: range.optional().describe('Face area { min?, max? } in square units.'),
        box: box.optional(),
        near: near.optional(),
        edgeAngle: range.optional().describe('Faces with an edge where the two faces meet at such an angle in degrees (0 = flat, 90 = the edge of a cube).'),
        boundary: z.boolean().optional().describe('true: faces at an open edge; false: faces without one.'),
        named: z.string().optional().describe('The faces of a selection saved with mesh.save_selection.'),
        part: faceSelectSchema.optional().describe('Everything connected with the faces of this selection (whole loose parts).'),
        grow: z.object({ of: faceSelectSchema, steps: z.number().int().min(1).max(100).optional() }).optional().describe('The selection plus steps (default 1) rings of neighbouring faces.'),
        and: z.array(faceSelectSchema).min(1).optional(),
        or: z.array(faceSelectSchema).min(1).optional(),
        not: faceSelectSchema.optional(),
      })
      .refine(notEmpty, EMPTY),
  )
  .meta({ id: 'FaceSelect' });

/** Edges by their features, combined like `faceSelectSchema`. */
export const edgeSelectSchema: z.ZodType<EdgeSelect, EdgeSelect> = z
  .lazy(() =>
    z
      .strictObject({
        all: z.literal(true).optional().describe('Every edge.'),
        edges: z.array(z.tuple([index, index])).optional().describe('Edges as pairs of vertex indices.'),
        of: faceSelectSchema.optional().describe('All edges of these faces.'),
        outline: faceSelectSchema.optional().describe('The outline of these faces: edges with one selected face.'),
        angle: range.optional().describe('Angle in degrees at which the two faces meet (0 = flat, 90 = the edge of a cube), e.g. { min: 60 }.'),
        boundary: z.boolean().optional().describe('true: open edges (one face), false: the others.'),
        marked: z.enum(['seam', 'sharp']).optional().describe('Edges with this mark.'),
        materialBorder: z.boolean().optional().describe('true: edges between faces of different materials.'),
        length: range.optional().describe('Edge length { min?, max? }.'),
        along: z.object({ axis: vec3, angle: num.min(0).max(90).optional() }).optional().describe('Edges parallel to axis, at most angle degrees off (default 10).'),
        box: box.optional(),
        near: near.optional(),
        and: z.array(edgeSelectSchema).min(1).optional(),
        or: z.array(edgeSelectSchema).min(1).optional(),
        not: edgeSelectSchema.optional(),
      })
      .refine(notEmpty, EMPTY),
  )
  .meta({ id: 'EdgeSelect' });

/** Vertices by their features, combined like `faceSelectSchema`. */
export const vertexSelectSchema: z.ZodType<VertexSelect, VertexSelect> = z
  .lazy(() =>
    z
      .strictObject({
        all: z.literal(true).optional().describe('Every vertex.'),
        vertices: z.array(index).optional().describe('Vertices by index.'),
        of: faceSelectSchema.optional().describe('All vertices of these faces.'),
        boundary: z.boolean().optional().describe('true: vertices of open edges, false: the others.'),
        box: box.optional(),
        near: near.optional(),
        and: z.array(vertexSelectSchema).min(1).optional(),
        or: z.array(vertexSelectSchema).min(1).optional(),
        not: vertexSelectSchema.optional(),
      })
      .refine(notEmpty, EMPTY),
  )
  .meta({ id: 'VertexSelect' });

export const SELECT_HINT =
  'A face selection is an object of criteria that must all hold: all, faces, material, direction { toward, angle }, area { min, max }, box { min, max, mode }, near { point, distance }, edgeAngle { min, max }, boundary, named (a saved selection), part (whole loose parts), grow, combined with and [..], or [..], not {..}. ' +
  'Example: { material: "Wood", direction: { toward: [0, 1, 0], angle: 20 }, not: { near: { point: [0, 1, 0], distance: 0.5 } } }.';

export interface SelectContext {
  readonly mesh: PolyMesh;
  /** The object's own material, which faces without one of their own show. */
  readonly materialId: string | null;
  /** The id of a material given by id or name; throws if there is none. */
  readonly material: (ref: string) => string;
}

/** The names of the saved selections, without the marks that operations put on a mesh while they run. */
export const selectionNames = (mesh: PolyMesh): string[] => Object.keys(mesh.selections ?? {}).filter((name) => !name.startsWith('\u0000'));

const EPS = 1e-9;
const within = (value: number, { min, max }: Range, slack = EPS) => (min === undefined || value >= min - slack) && (max === undefined || value <= max + slack);

function inBox(p: Vec3, { min, max }: { min: Vec3; max: Vec3 }): boolean {
  return p.every((v, a) => v >= min[a] - EPS && v <= max[a] + EPS);
}

function boxTest(corners: readonly Vec3[], centre: Vec3, b: z.input<typeof box>): boolean {
  if (b.mode === 'inside') return corners.every((p) => inBox(p, b));
  return inBox(centre, b) || (b.mode === 'intersects' && corners.some((p) => inBox(p, b)));
}

const distance = (a: Vec3, b: Vec3) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);

function segmentDistance(p: Vec3, a: Vec3, b: Vec3): number {
  const d = sub(b, a);
  const w = sub(p, a);
  const t = Math.max(0, Math.min(1, (w[0] * d[0] + w[1] * d[1] + w[2] * d[2]) / (d[0] ** 2 + d[1] ** 2 + d[2] ** 2 || 1)));
  return distance(p, [a[0] + d[0] * t, a[1] + d[1] * t, a[2] + d[2] * t]);
}

/** Distance from a point to a face: to its inside if the point is over it, else to its outline. */
function faceDistance(mesh: PolyMesh, face: readonly number[], p: Vec3): number {
  let best = Infinity;
  face.forEach((v, i) => (best = Math.min(best, segmentDistance(p, position(mesh, v), position(mesh, face[(i + 1) % face.length])))));
  const triangles: number[] = [];
  triangulateFace(mesh, face, triangles);
  for (let i = 0; i < triangles.length; i += 3) {
    const [a, b, c] = [position(mesh, triangles[i]), position(mesh, triangles[i + 1]), position(mesh, triangles[i + 2])];
    const [u, v, w] = [sub(b, a), sub(c, a), sub(p, a)];
    const dot = (x: Vec3, y: Vec3) => x[0] * y[0] + x[1] * y[1] + x[2] * y[2];
    const [uu, uv, vv, wu, wv] = [dot(u, u), dot(u, v), dot(v, v), dot(w, u), dot(w, v)];
    const det = uu * vv - uv * uv;
    if (!(det > 0)) continue;
    const [s, t] = [(vv * wu - uv * wv) / det, (uu * wv - uv * wu) / det];
    if (s >= 0 && t >= 0 && s + t <= 1) best = Math.min(best, distance(p, [a[0] + u[0] * s + v[0] * t, a[1] + u[1] * s + v[1] * t, a[2] + u[2] * s + v[2] * t]));
  }
  return best;
}

const pair = (key: string): Edge => {
  const at = key.indexOf(':');
  return [Number(key.slice(0, at)), Number(key.slice(at + 1))];
};

function direction(v: Vec3, name: string): Vec3 {
  if (Math.hypot(...v) === 0) throw new Error(`${name} must not be [0, 0, 0]`);
  return normalize(v);
}

/** Selects in one mesh; what several criteria need is worked out once. */
export class Selector {
  private readonly mesh: PolyMesh;
  private readonly known = new Map<string, unknown>();

  constructor(private readonly context: SelectContext) {
    this.mesh = context.mesh;
  }

  private once<T>(key: string, make: () => T): T {
    if (!this.known.has(key)) this.known.set(key, make());
    return this.known.get(key) as T;
  }
  private normals = () => this.once('normals', () => faceNormals(this.mesh));
  private uses = () => this.once('uses', () => edgeFaces(this.mesh));
  private angles = () => this.once('angles', () => edgeAngles(this.mesh));

  /** The indices of the faces, sorted. */
  faces(select: FaceSelect): number[] {
    const set = this.faceSet(select);
    return [...set].sort((a, b) => a - b);
  }

  private faceSet(s: FaceSelect): Set<number> {
    const { mesh } = this;
    const count = mesh.faces.length;
    const tests: ((face: readonly number[], f: number) => boolean)[] = [];
    const member = (set: ReadonlySet<number>) => tests.push((_, f) => set.has(f));
    if (s.faces) {
      const wrong = s.faces.find((f) => f >= count);
      if (wrong !== undefined) throw new Error(`Face ${wrong} does not exist (the mesh has ${count} faces)`);
      member(new Set(s.faces));
    }
    if (s.material !== undefined) {
      const wanted = new Set((Array.isArray(s.material) ? s.material : [s.material]).map((ref) => (ref === null ? null : this.context.material(ref))));
      tests.push((_, f) => wanted.has(shownFaceMaterial(mesh, f, this.context.materialId)));
    }
    if (s.direction) {
      const toward = direction(s.direction.toward, 'toward');
      const limit = s.direction.angle ?? 45;
      tests.push((_, f) => Math.hypot(...this.normals()[f]) > 0 && normalAngle(this.normals()[f], toward) <= limit + 1e-6);
    }
    if (s.area) tests.push((face) => within(faceArea(mesh, face), s.area!));
    if (s.box) tests.push((face) => boxTest(face.map((v) => position(mesh, v)), faceCentroid(mesh, face), s.box!));
    if (s.near) tests.push((face) => faceDistance(mesh, face, s.near!.point) <= s.near!.distance + EPS);
    if (s.edgeAngle) member(new Set(this.angles().flatMap((e) => (within(e.angle, s.edgeAngle!, 1e-6) ? e.faces : []))));
    if (s.boundary !== undefined) {
      const open = this.once('openFaces', () => new Set([...this.uses().values()].flatMap((faces) => (faces.length === 1 ? faces : []))));
      tests.push((_, f) => open.has(f) === s.boundary);
    }
    if (s.named !== undefined) {
      const names = selectionNames(mesh);
      if (!names.includes(s.named)) throw new Error(`There is no saved selection "${s.named}" on this mesh${names.length > 0 ? ` (it has: ${names.map((n) => `"${n}"`).join(', ')})` : ''}`);
      const saved = mesh.selections![s.named];
      member(new Set(saved));
    }
    if (s.part) {
      const seeds = this.faceSet(s.part);
      member(new Set(this.once('parts', () => looseParts(mesh, samePlaces(mesh))).flatMap((part) => (part.some((f) => seeds.has(f)) ? part : []))));
    }
    if (s.grow) {
      const set = new Set(this.faceSet(s.grow.of));
      for (let step = 0; step < (s.grow.steps ?? 1); step++) {
        const vertices = new Set([...set].flatMap((f) => mesh.faces[f]));
        mesh.faces.forEach((face, f) => face.some((v) => vertices.has(v)) && set.add(f));
      }
      member(set);
    }
    for (const other of s.and ?? []) member(this.faceSet(other));
    if (s.or) member(new Set(s.or.flatMap((other) => [...this.faceSet(other)])));
    if (s.not) {
      const others = this.faceSet(s.not);
      tests.push((_, f) => !others.has(f));
    }
    return new Set(mesh.faces.flatMap((face, f) => (tests.every((test) => test(face, f)) ? [f] : [])));
  }

  /** The edges as [low, high] pairs, sorted. */
  edges(select: EdgeSelect): Edge[] {
    return [...this.edgeSet(select)].map(pair).sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  }

  private edgeSet(s: EdgeSelect): Set<string> {
    const { mesh } = this;
    const uses = this.uses();
    const tests: ((edge: Edge, faces: readonly number[], key: string) => boolean)[] = [];
    const member = (set: ReadonlySet<string>) => tests.push((_, __, key) => set.has(key));
    if (s.edges) {
      for (const [a, b] of s.edges) if (a === b || !uses.has(edgeKey(a, b))) throw new Error(`The mesh has no edge between vertices ${a} and ${b}`);
      member(new Set(s.edges.map(([a, b]) => edgeKey(a, b))));
    }
    if (s.of) {
      const faces = this.faceSet(s.of);
      tests.push((_, list) => list.some((f) => faces.has(f)));
    }
    if (s.outline) {
      const faces = this.faceSet(s.outline);
      tests.push((_, list) => list.filter((f) => faces.has(f)).length === 1);
    }
    if (s.angle) member(new Set(this.angles().flatMap((e) => (within(e.angle, s.angle!, 1e-6) ? [edgeKey(...e.edge)] : []))));
    if (s.boundary !== undefined) tests.push((_, list) => (list.length === 1) === s.boundary);
    if (s.marked) member(new Set((mesh[s.marked === 'seam' ? 'seams' : 'sharp'] ?? []).map(([a, b]) => edgeKey(a, b))));
    if (s.materialBorder !== undefined) tests.push((_, list) => new Set(list.map((f) => shownFaceMaterial(mesh, f, this.context.materialId))).size > 1 === s.materialBorder);
    if (s.length) tests.push(([a, b]) => within(distance(position(mesh, a), position(mesh, b)), s.length!));
    if (s.along) {
      const axis = direction(s.along.axis, 'axis');
      const limit = s.along.angle ?? 10;
      tests.push(([a, b]) => {
        const d = normalize(sub(position(mesh, b), position(mesh, a)));
        const angle = normalAngle(d, axis);
        return Math.hypot(...d) > 0 && Math.min(angle, 180 - angle) <= limit + 1e-6;
      });
    }
    if (s.box) tests.push((edge) => boxTest(edge.map((v) => position(mesh, v)), faceCentroid(mesh, edge), s.box!));
    if (s.near) tests.push(([a, b]) => segmentDistance(s.near!.point, position(mesh, a), position(mesh, b)) <= s.near!.distance + EPS);
    for (const other of s.and ?? []) member(this.edgeSet(other));
    if (s.or) member(new Set(s.or.flatMap((other) => [...this.edgeSet(other)])));
    if (s.not) {
      const others = this.edgeSet(s.not);
      tests.push((_, __, key) => !others.has(key));
    }
    const out = new Set<string>();
    for (const [key, faces] of uses) {
      const edge = pair(key);
      if (edge[0] !== edge[1] && tests.every((test) => test(edge, faces, key))) out.add(edgeKey(...makeEdge(...edge)));
    }
    return out;
  }

  /** The indices of the vertices, sorted. */
  vertices(select: VertexSelect): number[] {
    return [...this.vertexSet(select)].sort((a, b) => a - b);
  }

  private vertexSet(s: VertexSelect): Set<number> {
    const { mesh } = this;
    const count = vertexCount(mesh);
    const tests: ((v: number) => boolean)[] = [];
    const member = (set: ReadonlySet<number>) => tests.push((v) => set.has(v));
    if (s.vertices) {
      const wrong = s.vertices.find((v) => v >= count);
      if (wrong !== undefined) throw new Error(`Vertex ${wrong} does not exist (the mesh has ${count} vertices)`);
      member(new Set(s.vertices));
    }
    if (s.of) member(new Set([...this.faceSet(s.of)].flatMap((f) => mesh.faces[f])));
    if (s.boundary !== undefined) {
      const open = this.once('openVertices', () => new Set([...this.uses()].flatMap(([key, faces]) => (faces.length === 1 ? pair(key) : []))));
      tests.push((v) => open.has(v) === s.boundary);
    }
    if (s.box) tests.push((v) => inBox(position(mesh, v), s.box!));
    if (s.near) tests.push((v) => distance(position(mesh, v), s.near!.point) <= s.near!.distance + EPS);
    for (const other of s.and ?? []) member(this.vertexSet(other));
    if (s.or) member(new Set(s.or.flatMap((other) => [...this.vertexSet(other)])));
    if (s.not) {
      const others = this.vertexSet(s.not);
      tests.push((v) => !others.has(v));
    }
    const out = new Set<number>();
    for (let v = 0; v < count; v++) if (tests.every((test) => test(v))) out.add(v);
    return out;
  }
}

/** The faces of a mesh that a selection means (indices, sorted). */
export const selectFaces = (context: SelectContext, select: FaceSelect): number[] => new Selector(context).faces(select);
export const selectEdges = (context: SelectContext, select: EdgeSelect): Edge[] => new Selector(context).edges(select);
export const selectVertices = (context: SelectContext, select: VertexSelect): number[] => new Selector(context).vertices(select);
