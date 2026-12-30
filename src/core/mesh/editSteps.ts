// Several mesh operations one after the other, each on its own selection or on the result of the one before. DOM-free.
import { z } from 'zod';
import type { Edge, PolyMesh, Vec3 } from '../types';
import type { MeshSources } from './attributes';
import { edgeSelectSchema, faceSelectSchema, Selector, vertexSelectSchema, type EdgeSelect, type FaceSelect, type SelectContext, type VertexSelect } from './faceSelect';
import { withFaceMaterials } from './faceMaterials';
import { markEdges } from './marks';
import { bevelEdges } from './ops/bevel';
import { bridgeLoops } from './ops/bridge';
import { deleteElements } from './ops/delete';
import { dissolveEdges, dissolveFaces, dissolveVertices } from './ops/dissolve';
import { extrudeFaces, insetFaces } from './ops/extrude';
import { fillFace } from './ops/fill';
import { flipFaces } from './ops/flip';
import { connectVertices } from './ops/knife';
import { edgeRing, loopCut } from './ops/loops';
import { mergeByDistance, mergeVertices } from './ops/merge';
import { ripEdges } from './ops/rip';
import { slideEdges } from './ops/slide';
import { subdivideFaces } from './ops/subdivide';
import { transformVertices } from './ops/transform';
import { carried, type MeshOpResult } from './ops/types';
import { edgeChains, normalize, scale } from './ops/util';
import { selectionFromElements } from './selection';
import { edgeFaces, edgeKey } from './topology';

const num = z.number().finite();
const vec3 = z.tuple([num, num, num]);

const PREVIOUS = 'Default: "previous" = what the step before made or selected (in the first step: the select of the call).';
const select = z.union([z.literal('previous'), faceSelectSchema]).optional().describe(`The faces it works on. ${PREVIOUS}`);
const edges = z.union([z.literal('previous'), edgeSelectSchema]).optional().describe(`The edges it works on. ${PREVIOUS}`);
const vertices = z.union([z.literal('previous'), vertexSelectSchema]).optional().describe(`The vertices it works on. ${PREVIOUS}`);
const optional = z.boolean().optional().describe('true: skip the step when its selection is empty instead of failing.');

export const editStepSchema = z.discriminatedUnion('op', [
  z.strictObject({ op: z.literal('extrude'), select, distance: num.describe('Along the averaged normal; negative = inwards.'), direction: vec3.optional().describe('Move along this direction instead of the normal.'), individual: z.boolean().optional().describe('Every face by itself along its own normal.'), optional }),
  z.strictObject({ op: z.literal('inset'), select, thickness: num.min(0), depth: num.default(0), individual: z.boolean().default(false), optional }),
  z.strictObject({ op: z.literal('bevel'), edges, width: num.positive(), segments: z.number().int().min(1).max(32).default(1), optional }),
  z.strictObject({ op: z.literal('subdivide'), select, cuts: z.number().int().min(1).max(20).default(1), optional }),
  z.strictObject({ op: z.literal('delete'), select, edges, vertices, optional }),
  z.strictObject({ op: z.literal('dissolve'), select, edges, vertices, optional }),
  z.strictObject({ op: z.literal('merge'), vertices, at: z.enum(['center', 'first', 'last']).default('center'), optional }),
  z.strictObject({ op: z.literal('merge_by_distance'), vertices: z.union([z.literal('previous'), vertexSelectSchema]).optional().describe('Default: all vertices.'), distance: num.min(0).default(0.0001), optional }),
  z.strictObject({
    op: z.literal('transform'),
    select,
    edges,
    vertices,
    translate: vec3.optional(),
    rotate: vec3.optional().describe('Euler XYZ in degrees.'),
    scale: z.union([num, vec3]).optional(),
    pivot: vec3.optional().describe('Centre of rotation and scale. Default: the centre of the bounding box of the selection.'),
    optional,
  }),
  z.strictObject({ op: z.literal('flip'), select, optional }),
  z.strictObject({ op: z.literal('fill'), edges: z.union([z.literal('previous'), edgeSelectSchema]).optional().describe(`The open edges around the holes; every closed loop gets one face. ${PREVIOUS}`), optional }),
  z.strictObject({ op: z.literal('bridge'), edges, segments: z.number().int().min(1).max(100).default(1), optional }),
  z.strictObject({ op: z.literal('detach'), select, optional }),
  z.strictObject({ op: z.literal('loop_cut'), edges: z.union([z.literal('previous'), edgeSelectSchema]).optional().describe('Edges of one ring across quads; the ring is cut.'), cuts: z.number().int().min(1).max(100).default(1), optional }),
  z.strictObject({ op: z.literal('slide'), edges, factor: num.min(-1).max(1), toward: z.number().int().nonnegative().optional().describe('A vertex on the side to slide to.'), optional }),
  z.strictObject({ op: z.literal('connect'), vertices, optional }),
  z.strictObject({ op: z.literal('assign_material'), select, materialId: z.string().nullable().describe('Material id or name; null = the material of the object.'), optional }),
  z.strictObject({ op: z.literal('mark'), edges, mark: z.enum(['seam', 'sharp']), clear: z.boolean().default(false), optional }),
  z.strictObject({ op: z.literal('save_selection'), select, name: z.string().min(1).max(100), optional }),
  z.strictObject({ op: z.literal('select'), select: faceSelectSchema.optional(), edges: edgeSelectSchema.optional(), vertices: vertexSelectSchema.optional(), optional }),
]);
export type EditStep = z.infer<typeof editStepSchema>;

export const STEPS_HINT =
  'Steps: extrude { distance, direction?, individual? }, inset { thickness, depth?, individual? }, bevel { edges, width, segments? }, subdivide { cuts? }, delete, dissolve, merge { vertices, at? }, merge_by_distance { distance? }, transform { translate?, rotate?, scale?, pivot? }, flip, fill { edges }, bridge { edges, segments? }, detach (makes the faces come loose), loop_cut { edges, cuts? }, slide { edges, factor }, connect { vertices }, assign_material { materialId }, mark { edges, mark: "seam" | "sharp", clear? }, save_selection { name }, select (only sets what "previous" means next). ' +
  'Face steps take select, edge steps edges, vertex steps vertices; delete, dissolve and transform take any one of them.';

type Elements = { vertices?: readonly number[]; edges?: readonly Edge[]; faces?: readonly number[] };

export interface StepReport {
  step: number;
  op: EditStep['op'];
  /** How many elements it worked on, of which kind. */
  on: string;
  /** Faces of the mesh afterwards. */
  faces: number;
  skipped?: string;
}

/** The name of the selection that marks new surfaces while the steps run. */
const FRESH = '\u0000fresh';

const count = (n: number, kind: string) => `${n} ${n === 1 ? kind : kind === 'vertex' ? 'vertices' : `${kind}s`}`;

/**
 * Runs the steps on a mesh. `context` gives the materials; `first` is what "previous" means in the first step.
 * `fresh` are the faces of the result that are new surfaces (their UVs are only borrowed from their neighbours).
 */
export function runSteps(mesh: PolyMesh, context: Omit<SelectContext, 'mesh'>, first: FaceSelect | undefined, steps: readonly EditStep[]): { mesh: PolyMesh; reports: StepReport[]; fresh: number[]; last: Elements } {
  let now: PolyMesh = { ...mesh, selections: { ...mesh.selections, [FRESH]: [] } };
  let last: Elements | null = first ? { faces: new Selector({ ...context, mesh: now }).faces(first) } : null;
  const reports: StepReport[] = [];

  for (const [i, s] of steps.entries()) {
    const at = `Step ${i + 1} (${s.op})`;
    try {
      const chosen = choose(s, now, context, last);
      const size = chosen.faces ? count(chosen.faces.length, 'face') : chosen.edges ? count(chosen.edges.length, 'edge') : count(chosen.vertices!.length, 'vertex');
      if (![chosen.faces, chosen.edges, chosen.vertices].some((list) => list && list.length > 0)) {
        if (!s.optional) throw new Error('its selection is empty');
        reports.push({ step: i + 1, op: s.op, on: size, faces: now.faces.length, skipped: 'nothing selected' });
        last = chosen;
        continue;
      }
      const next = apply(s, now, chosen, context);
      now = next.mesh;
      last = next.elements;
      if (now.faces.length === 0) throw new Error('nothing of the mesh is left');
      reports.push({ step: i + 1, op: s.op, on: size, faces: now.faces.length });
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      throw new Error(`${at}: ${reason.replace(/\.$/, '')}. Nothing was changed.`);
    }
  }
  const { [FRESH]: fresh, ...selections } = now.selections!;
  const { selections: _selections, ...bare } = now;
  return { mesh: Object.keys(selections).length > 0 ? { ...bare, selections } : bare, reports, fresh: [...fresh], last: last ?? {} };
}

/** The elements a step works on, of the kind it needs. */
function choose(s: EditStep, mesh: PolyMesh, context: Omit<SelectContext, 'mesh'>, last: Elements | null): Elements {
  const given = s as { select?: FaceSelect | 'previous'; edges?: EdgeSelect | 'previous'; vertices?: VertexSelect | 'previous' };
  const named = (['select', 'edges', 'vertices'] as const).filter((key) => given[key] !== undefined);
  if (named.length > 1) throw new Error(`give only one of ${named.join(', ')}`);
  const selector = new Selector({ ...context, mesh });
  if (s.op === 'merge_by_distance' && named.length === 0) return { vertices: selector.vertices({ all: true }) };
  if (s.op === 'select' && named.length === 0) throw new Error('give select, edges or vertices');

  const kinds = { select: 'face', edges: 'edge', vertices: 'vertex' } as const;
  const previous = (mode: 'face' | 'edge' | 'vertex'): Elements => {
    if (!last) throw new Error('there is no previous selection: give the call or this step a selection');
    const sel = selectionFromElements(mesh, mode, last);
    return mode === 'face' ? { faces: sel.faces } : mode === 'edge' ? { edges: sel.edges } : { vertices: sel.vertices };
  };
  const key = named[0];
  if (key) {
    const value = given[key]!;
    if (value === 'previous') return previous(kinds[key]);
    if (key === 'select') return { faces: selector.faces(value as FaceSelect) };
    if (key === 'edges') return { edges: selector.edges(value as EdgeSelect) };
    return { vertices: selector.vertices(value as VertexSelect) };
  }
  if (['bevel', 'fill', 'bridge', 'loop_cut', 'slide', 'mark'].includes(s.op)) return previous('edge');
  if (['merge', 'connect', 'merge_by_distance'].includes(s.op)) return previous('vertex');
  if (['delete', 'dissolve', 'transform'].includes(s.op) && last && !last.faces) return previous(last.edges ? 'edge' : 'vertex');
  return previous('face');
}

/** The result of an operation with its data; surfaces that are new are added to `FRESH`. */
function done(before: PolyMesh, result: MeshOpResult): { mesh: PolyMesh; elements: Elements } {
  let built: MeshSources | undefined;
  const mesh = carried(before, { ...result, sources: () => (built ??= result.sources()) });
  const added = built!.faces.flatMap((f, i) => (f < 0 ? [i] : []));
  const fresh = [...new Set([...(mesh.selections?.[FRESH] ?? []), ...added])].sort((a, b) => a - b);
  const elements: Elements = result.faces ? { faces: result.faces } : result.edges ? { edges: result.edges } : { vertices: result.vertices ?? [] };
  return { mesh: { ...mesh, selections: { ...mesh.selections, [FRESH]: fresh } }, elements };
}

function apply(s: EditStep, mesh: PolyMesh, chosen: Elements, context: Omit<SelectContext, 'mesh'>): { mesh: PolyMesh; elements: Elements } {
  const faces = chosen.faces ?? [];
  const edgeList = chosen.edges ?? [];
  const vertexList = () => selectionFromElements(mesh, 'vertex', chosen).vertices;
  switch (s.op) {
    case 'extrude': {
      const along = (state: { mesh: PolyMesh; elements: Elements }) => {
        if (!s.direction) return state;
        const moved = transformVertices(state.mesh, selectionFromElements(state.mesh, 'vertex', state.elements).vertices, { translate: scale(unit(s.direction, 'direction'), s.distance) });
        return { mesh: done(state.mesh, moved).mesh, elements: state.elements };
      };
      const distance = s.direction ? 0 : s.distance;
      if (!s.individual) return along(done(mesh, extrudeFaces(mesh, faces, distance)));
      let now = { mesh, elements: chosen };
      // Extruding keeps the numbers of the faces; the sides are added at the end.
      for (const f of faces) now = along(done(now.mesh, extrudeFaces(now.mesh, [f], distance)));
      return { mesh: now.mesh, elements: chosen };
    }
    case 'inset':
      return done(mesh, insetFaces(mesh, faces, s.thickness, s.depth, s.individual));
    case 'bevel':
      return done(mesh, bevelEdges(mesh, edgeList, s.width, s.segments));
    case 'subdivide':
      return done(mesh, subdivideFaces(mesh, faces, s.cuts));
    case 'delete':
      return done(mesh, deleteElements(mesh, chosen.faces ? { faces } : chosen.edges ? { edges: edgeList } : { vertices: chosen.vertices! }));
    case 'dissolve':
      return done(mesh, chosen.faces ? dissolveFaces(mesh, faces) : chosen.edges ? dissolveEdges(mesh, edgeList) : dissolveVertices(mesh, chosen.vertices!));
    case 'merge':
      return done(mesh, mergeVertices(mesh, chosen.vertices!, s.at));
    case 'merge_by_distance':
      return done(mesh, mergeByDistance(mesh, chosen.vertices!, s.distance));
    case 'transform': {
      if (!s.translate && !s.rotate && s.scale === undefined) throw new Error('give translate, rotate or scale');
      const factors: Vec3 | undefined = typeof s.scale === 'number' ? [s.scale, s.scale, s.scale] : s.scale;
      const moved = done(mesh, transformVertices(mesh, vertexList(), { translate: s.translate, rotate: s.rotate, scale: factors, pivot: s.pivot }));
      return { mesh: moved.mesh, elements: chosen };
    }
    case 'flip':
      return done(mesh, flipFaces(mesh, faces));
    case 'fill': {
      const uses = edgeFaces(mesh);
      const open = edgeList.filter(([a, b]) => uses.get(edgeKey(a, b))?.length === 1);
      if (open.length === 0) throw new Error('there are no open edges in the selection, so there is no hole to fill');
      let now = mesh;
      const added: number[] = [];
      for (const chain of edgeChains(open)) {
        const loop = chain.vertices.map((v, k): Edge => [v, chain.vertices[(k + 1) % chain.vertices.length]]);
        const next = done(now, fillFace(now, [], chain.closed ? loop : loop.slice(0, -1)));
        now = next.mesh;
        added.push(...next.elements.faces!);
      }
      return { mesh: now, elements: { faces: added } };
    }
    case 'bridge':
      return done(mesh, bridgeLoops(mesh, edgeList, { segments: s.segments }));
    case 'detach': {
      const region = new Set(faces);
      const outline = [...edgeFaces(mesh)].flatMap(([key, list]) => (list.length === 2 && list.filter((f) => region.has(f)).length === 1 ? [key.split(':').map(Number) as unknown as Edge] : []));
      if (outline.length === 0) return { mesh, elements: chosen };
      return { mesh: done(mesh, ripEdges(mesh, outline, faces)).mesh, elements: chosen };
    }
    case 'loop_cut': {
      const ring = new Set(edgeRing(mesh, edgeList[0]).edges.map(([a, b]) => edgeKey(a, b)));
      const other = edgeList.find(([a, b]) => !ring.has(edgeKey(a, b)));
      if (other) throw new Error(`the ${edgeList.length} edges are not one ring: ${other.join('-')} is not across from ${edgeList[0].join('-')}; select fewer`);
      return done(mesh, loopCut(mesh, edgeList[0], s.cuts));
    }
    case 'slide':
      return { mesh: done(mesh, slideEdges(mesh, edgeList, s.factor, s.toward)).mesh, elements: chosen };
    case 'connect':
      return done(mesh, connectVertices(mesh, chosen.vertices!));
    case 'assign_material': {
      const id = s.materialId === null ? null : context.material(s.materialId);
      return { mesh: assignMaterial(mesh, faces, id, context.materialId), elements: chosen };
    }
    case 'mark':
      return { mesh: markEdges(mesh, s.mark === 'seam' ? 'seams' : 'sharp', edgeList, s.clear).mesh, elements: chosen };
    case 'save_selection':
      return { mesh: { ...mesh, selections: { ...mesh.selections, [checkedName(s.name)]: [...faces].sort((a, b) => a - b) } }, elements: chosen };
    case 'select':
      return { mesh, elements: chosen };
  }
}

function unit(v: Vec3, name: string): Vec3 {
  if (Math.hypot(...v) === 0) throw new Error(`${name} must not be [0, 0, 0]`);
  return normalize(v);
}

/** A name for a saved selection: no control characters, not only blanks. */
export function checkedName(name: string): string {
  const trimmed = name.trim();
  if (trimmed === '' || [...trimmed].some((c) => c < ' ') || trimmed === '__proto__') throw new Error('The name of a selection must be readable text');
  return trimmed;
}

/** The mesh with the material on these faces; `id` null = the object's own (`own`). */
export function assignMaterial(mesh: PolyMesh, faces: readonly number[], id: string | null, own: string | null): PolyMesh {
  const list = [...(mesh.faceMaterials ?? new Array<null>(mesh.faces.length).fill(null))];
  for (const f of faces) list[f] = id === own ? null : id;
  return withFaceMaterials(mesh, list);
}
