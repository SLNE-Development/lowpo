// Booleans on meshes with holes. A loose part with openings (a box without a lid, a pipe) gets lids for the operation,
// which are taken away again; a part that is only a surface (terrain, a wall without a back) is cut like cloth.
import { carry, concatMeshes, copiedSources, indices, type VertexSource } from '../mesh/attributes';
import { pickFaces } from '../mesh/faceMaterials';
import { describeOpenEdges, openEdges, samePlaces } from '../mesh/openEdges';
import { looseParts } from '../mesh/parts';
import { deleteElements } from '../mesh/ops/delete';
import { mergeByDistance } from '../mesh/ops/merge';
import { carried } from '../mesh/ops/types';
import { boundsCentre, cross, dot, faceArea, length, normalize, position, sub, vertexCount } from '../mesh/ops/util';
import type { BooleanOperation, PolyMesh, Vec3 } from '../types';
import { boolean, type Mat } from './boolean';
import { solidify } from './solidify';

/** Names of selections that mark faces through an operation; users cannot give such names. */
const LID = '\u0000lid';
const FRONT = '\u0000front';

/** An open part whose lids are at least this share of its surface is a surface, not a container. */
const SHEET = 0.7;

function withoutMark(mesh: PolyMesh, name: string): PolyMesh {
  const { [name]: _marked, ...others } = mesh.selections ?? {};
  const { selections: _selections, ...bare } = mesh;
  return Object.keys(others).length > 0 ? { ...bare, selections: others } : bare;
}

const marked = (mesh: PolyMesh, name: string, faces: readonly number[]): PolyMesh => ({ ...mesh, selections: { ...mesh.selections, [name]: faces } });

/** The faces of a hole's lid (loop closing the hole); `centre` is the index of a new vertex, if one is needed. */
function lid(mesh: PolyMesh, loop: readonly number[], centre: number): { faces: number[][]; at: Vec3 | null } {
  if (loop.length === 3) return { faces: [[...loop]], at: null };
  const at = [0, 1, 2].map((a) => loop.reduce((sum, v) => sum + mesh.positions[v * 3 + a], 0) / loop.length) as unknown as Vec3;
  const fan = loop.map((v, i) => [v, loop[(i + 1) % loop.length], centre]);
  // A concave flat outline would be left by a fan: such a lid is one polygon, cut up by ear clipping.
  let normal: Vec3 = [0, 0, 0];
  const corners = loop.map((v) => position(mesh, v));
  corners.forEach((c, i) => {
    const n = cross(sub(c, at), sub(corners[(i + 1) % corners.length], at));
    normal = [normal[0] + n[0], normal[1] + n[1], normal[2] + n[2]];
  });
  normal = normalize(normal);
  const size = Math.max(...corners.map((c) => length(sub(c, at))));
  const flat = corners.every((c) => Math.abs(dot(sub(c, at), normal)) <= 1e-4 * size);
  const convex = corners.every((c, i) => dot(cross(sub(c, at), sub(corners[(i + 1) % corners.length], at)), normal) > 1e-9 * size * size);
  return flat && !convex ? { faces: [[...loop]], at: null } : { faces: fan, at };
}

/** `mesh` with lids on all its openings, their faces marked with the selection `LID`. */
export function withLids(mesh: PolyMesh): { mesh: PolyMesh; lidArea: number } {
  const { loops } = openEdges(mesh);
  if (loops.length === 0) return { mesh: marked(mesh, LID, []), lidArea: 0 };
  const count = vertexCount(mesh);
  const positions = [...mesh.positions];
  const faces: number[][] = mesh.faces.map((f) => [...f]);
  const added: VertexSource[] = [];
  for (const loop of loops) {
    const cap = lid(mesh, loop, count + added.length);
    faces.push(...cap.faces);
    if (cap.at) {
      positions.push(...cap.at);
      added.push({ from: loop.map((v) => [v, 1 / loop.length] as const), on: false });
    }
  }
  const same = copiedSources(indices(count), [...indices(mesh.faces.length), ...new Array<number>(faces.length - mesh.faces.length).fill(-1)]);
  const closed = carry(mesh, { positions, faces }, () => ({ vertices: [...same.vertices, ...added], faces: same.faces }));
  const lids = indices(faces.length).slice(mesh.faces.length);
  return { mesh: marked(closed, LID, lids), lidArea: lids.reduce((sum, f) => sum + faceArea(closed, faces[f]), 0) };
}

/** A mesh from `withLids` whose lids are to stay. */
export const withoutLidMark = (mesh: PolyMesh): PolyMesh => withoutMark(mesh, LID);

const surfaceArea =(mesh: PolyMesh): number => mesh.faces.reduce((sum, face) => sum + faceArea(mesh, face), 0);

/** The mesh without the faces marked `name` (or, with `keep`, only those), and without the mark. */
function sorted(mesh: PolyMesh, name: string, keep: boolean): PolyMesh {
  const set = new Set(mesh.selections?.[name] ?? []);
  const gone = mesh.faces.flatMap((_, f) => (set.has(f) === keep ? [] : [f]));
  return withoutMark(gone.length === 0 ? mesh : carried(mesh, deleteElements(mesh, { faces: gone })), name);
}

function placed(target: PolyMesh, m: Mat): PolyMesh {
  const p = target.positions;
  const positions = p.map((_, i) => {
    const r = (i % 3) * 4;
    const at = i - (i % 3);
    return m[r] * p[at] + m[r + 1] * p[at + 1] + m[r + 2] * p[at + 2] + m[r + 3];
  });
  const moved = { ...target, positions };
  const mirrored = m[0] * (m[5] * m[10] - m[6] * m[9]) - m[1] * (m[4] * m[10] - m[6] * m[8]) + m[2] * (m[4] * m[9] - m[5] * m[8]) < 0;
  if (!mirrored) return moved;
  const faces = moved.faces.map((face) => [...face].reverse());
  const uvs = moved.uvs?.map((uv) => uv.map((_, i) => uv[uv.length - 2 - (i - (i % 2)) + (i % 2)]));
  return { ...moved, faces, ...(uvs ? { uvs } : {}) };
}

/**
 * As `boolean`, for meshes that need not be closed. What was open in `mesh` stays open; the target counts as closed.
 * Throws where that has no meaning: faces that branch, or a target that is only a surface.
 */
export function booleanOpen(mesh: PolyMesh, target: PolyMesh, matrices: readonly Mat[], operation: BooleanOperation): PolyMesh {
  for (const [what, m] of [['The mesh', mesh], ['The target mesh', target]] as const) {
    if (openEdges(m).bad.length > 0) throw new Error(`${what} cannot be closed: ${describeOpenEdges(m)}`);
  }
  const { mesh: closedTarget, lidArea } = withLids(target);
  if (lidArea >= SHEET * surfaceArea(target)) throw new Error('The target mesh is an open surface that encloses no volume, so it cannot be used for a boolean; give it a thickness first (solidify modifier)');
  const cutter = withoutMark(closedTarget, LID);

  // Split seams (imports) would count as openings of a surface: vertices at one place become one.
  if (samePlaces(mesh).some((first, v) => first !== v)) mesh = carried(mesh, mergeByDistance(mesh, null, 1e-6 * mesh.positions.reduce((far, v) => Math.max(far, Math.abs(v)), 0)));
  const solids: number[] = [];
  const sheets: number[] = [];
  for (const faces of looseParts(mesh)) {
    const part = pickFaces(mesh, faces);
    const isSheet = withLids(part).lidArea >= SHEET * surfaceArea(part);
    for (const f of faces) (isSheet ? sheets : solids).push(f);
  }

  const out: PolyMesh[] = [];
  if (solids.length > 0) {
    const part = sheets.length === 0 ? mesh : pickFaces(mesh, solids);
    out.push(sorted(boolean(withLids(part).mesh, cutter, matrices, operation), LID, false));
  } else if (operation === 'union') {
    const { uvs, ...bare } = cutter;
    out.push(...matrices.map((m) => placed(mesh.uvs && uvs ? { ...bare, uvs } : bare, m)));
  }
  if (sheets.length > 0) {
    const part = solids.length === 0 ? mesh : pickFaces(mesh, sheets);
    const centre = boundsCentre(part, indices(vertexCount(part)));
    const size = 2 * Math.max(...indices(vertexCount(part)).map((v) => length(sub(position(part, v), centre))));
    // The surface gets a thin back for the operation; only what is left of its front stays.
    const slab = marked(solidify(part, { thickness: size * 1e-3, side: 'in', rim: true }), FRONT, indices(part.faces.length));
    out.push(sorted(boolean(slab, cutter, matrices, operation === 'intersect' ? 'intersect' : 'difference'), FRONT, true));
  }
  return concatMeshes(out);
}
