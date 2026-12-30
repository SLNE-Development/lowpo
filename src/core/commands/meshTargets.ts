// What the commands that change meshes without edit mode have in common: which objects they take, in which space they
// select, and how several objects become one mesh.
import { z } from 'zod';
import { assertOwnMesh } from '../assets/refs';
import { shownFaceMaterial, withFaceMaterials } from '../mesh/faceMaterials';
import type { SelectContext } from '../mesh/faceSelect';
import { meshStats } from '../mesh/polymesh';
import { inWorld, throughMatrix } from '../mesh/worldMesh';
import { relativeMatrix } from '../modifiers/boolean';
import { evaluateObject, initModifiers } from '../modifiers/evaluate';
import { needsEngine } from '../modifiers/kinds';
import { REFS_HINT, resolveMaterialId, resolveObjectId, resolveObjectIds } from '../refs';
import { determinant } from '../transformMath';
import type { DocState, PolyMesh, SceneObject } from '../types';

export const spaceParam = z
  .enum(['world', 'local'])
  .default('world')
  .describe('What all numbers of the call (points, boxes, directions, distances, areas) are in: "world" (default, meters) or the "local" space of the mesh.');
export const dryRunParam = z.boolean().default(false).describe('true: only report what would happen, change nothing.');
export const idsParam = (fallback: string) => z.array(z.string()).min(1).optional().describe(`Objects: ${REFS_HINT}. ${fallback}`);

/** Throws unless the object has a mesh of its own that a command may write. */
export function assertEditable(state: DocState, object: SceneObject, what: string): void {
  if (object.empty || object.armature) throw new Error(`"${object.name}" is an ${object.empty ? 'empty' : 'armature'}: it has no mesh to ${what}`);
  if (object.cuboid) throw new Error(`"${object.name}" is a cuboid element of a Minecraft model, whose mesh is rebuilt from the cuboid; use the cuboid commands or a free (polygon) object`);
  assertOwnMesh(state, object);
}

/** One object to edit: the given one, else the one in edit mode, else the active one. */
export function oneObject(state: DocState, ref: string | undefined, what: string): SceneObject {
  const id = ref !== undefined ? resolveObjectId(state, ref) : (state.edit?.objectId ?? state.activeId);
  if (!id) throw new Error('No objectId given and there is no active object');
  const object = state.objects[id];
  assertEditable(state, object, what);
  return object;
}

export function manyObjects(state: DocState, refs: readonly string[] | undefined, what: string): SceneObject[] {
  const ids = refs ? resolveObjectIds(state, refs) : [...new Set(state.selection)];
  if (ids.length === 0) throw new Error('No objects given and nothing is selected');
  return ids.map((id) => {
    assertEditable(state, state.objects[id], what);
    return state.objects[id];
  });
}

/** The mesh of an object in the space of the call, and the way back. */
export const inSpace = (object: SceneObject, space: 'world' | 'local', mesh: PolyMesh = object.mesh): { mesh: PolyMesh; back: (mesh: PolyMesh) => PolyMesh } =>
  space === 'world' ? inWorld(mesh, object.transform) : { mesh, back: (changed) => changed };

export const materialContext = (state: DocState, object: Pick<SceneObject, 'materialId'>): Omit<SelectContext, 'mesh'> => ({
  materialId: object.materialId,
  material: (ref) => resolveMaterialId(state, ref),
});

/** The first entries of a list and how many there are in all. */
export function short<T>(list: readonly T[], limit = 20): { count: number; first: T[] } {
  return { count: list.length, first: list.slice(0, limit) };
}

export const materialName = (state: DocState, id: string | null) => (id === null ? null : (state.materials[id]?.name ?? id));

export const sizeOf = (mesh: PolyMesh) => {
  const { vertices, faces, triangles } = meshStats(mesh);
  return { vertices, faces, triangles };
};

/** Loads what the modifiers of these objects need before their meshes are evaluated. */
export async function prepare(objects: readonly SceneObject[], always = false): Promise<void> {
  if (!always && !objects.some((o) => needsEngine(o.modifiers))) return;
  try {
    await initModifiers();
  } catch {
    throw new Error('The boolean engine failed to load');
  }
}

/** The mesh with its modifiers. Throws if one of them fails, instead of leaving it out. */
export function finalMesh(state: DocState, object: SceneObject): PolyMesh {
  const { mesh, errors } = evaluateObject(state, object.id);
  const failed = object.modifiers.find((m) => errors[m.id]);
  if (failed) throw new Error(`The ${failed.type} modifier of "${object.name}" fails: ${errors[failed.id]}`);
  const { normals: _normals, ...bare } = mesh;
  return bare;
}

export interface Source {
  object: SceneObject;
  /** In the space of the object the sources go into. */
  mesh: PolyMesh;
}

/** The mesh in the space of `into`, whichever way either is mirrored. */
export function movedInto(mesh: PolyMesh, from: SceneObject, into: SceneObject): PolyMesh {
  if (from.id === into.id) return mesh;
  if (from.transform.scale.includes(0)) throw new Error(`"${from.name}" has a scale of 0`);
  const m = relativeMatrix(from.transform, into.transform);
  if (!m) throw new Error(`"${into.name}" has a scale of 0, so nothing can be put into its mesh`);
  const moved = throughMatrix(mesh, m, determinant(m) < 0);
  return { ...moved, positions: moved.positions.map((v) => Math.round(v * 1e9) / 1e9 + 0) };
}

/**
 * The meshes with materials that stay right in one object: `materialId` is the common object material, faces that show
 * another one name it. Without a material on some face the object gets none, since a face cannot say "none".
 */
export function commonMaterials(sources: readonly Source[], preferred: string | null): { materialId: string | null; meshes: PolyMesh[] } {
  const shown = sources.map(({ object, mesh }) => mesh.faces.map((_, f) => shownFaceMaterial(mesh, f, object.materialId)));
  const all = new Set(shown.flat());
  const materialId = all.has(null) ? null : all.size === 1 ? [...all][0] : preferred !== null && all.has(preferred) ? preferred : ([...all][0] ?? preferred);
  return { materialId, meshes: sources.map(({ mesh }, i) => withFaceMaterials(mesh, shown[i].map((id) => (id === materialId ? null : id)))) };
}

/** Objects without the `gone` ones, whose children go to `heir`, which now holds their meshes. */
export function withoutJoined(state: DocState, gone: ReadonlySet<string>, heir: SceneObject): Pick<DocState, 'objects' | 'order'> {
  const objects: Record<string, SceneObject> = { ...state.objects, [heir.id]: heir };
  const above = new Set<string>();
  for (let id = heir.parentId; id !== undefined && !above.has(id); id = state.objects[id]?.parentId) above.add(id);
  for (const object of Object.values(state.objects)) {
    if (gone.has(object.id)) delete objects[object.id];
    // An object above the heir cannot become its child; it moves up like any child of a deleted object.
    else if (object.parentId !== undefined && object.id !== heir.id && gone.has(object.parentId) && !above.has(object.id)) objects[object.id] = { ...object, parentId: heir.id };
  }
  return { objects, order: state.order.filter((id) => !gone.has(id)) };
}

/** A warning about modifiers of other objects whose target is gone, if there are any. */
export function lostTargets(state: DocState, gone: ReadonlySet<string>): string | undefined {
  const names = Object.values(state.objects).flatMap((o) => (!gone.has(o.id) && o.modifiers.some((m) => 'targetId' in m && m.targetId !== null && gone.has(m.targetId)) ? [`"${o.name}"`] : []));
  return names.length > 0 ? `Modifiers of ${names.slice(0, 5).join(', ')}${names.length > 5 ? ` and ${names.length - 5} more` : ''} had a target that no longer exists` : undefined;
}
