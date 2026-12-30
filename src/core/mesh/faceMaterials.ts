// Materials per face. An object has one material (`SceneObject.materialId`); `PolyMesh.faceMaterials` names another
// one for single faces: a material id, or null for the object's own. Placed assets have parts instead. DOM-free.
import type { PolyMesh } from '../types';
import { carry, copiedSources } from './attributes';
import { cornerNormals, vertexNormals, type NormalShading } from './normals';

/** A face's own material, null = the object's. */
export type FaceMaterials = readonly (string | null)[];

/** `mesh` with these face materials; the field is left out when every face shows the object's material. */
export function withFaceMaterials(mesh: PolyMesh, list: FaceMaterials | undefined): PolyMesh {
  const { faceMaterials: old, ...bare } = mesh;
  if (!list || list.every((id) => id === null)) return old ? bare : mesh;
  if (list.length !== mesh.faces.length) throw new Error('faceMaterials must have one entry per face');
  if (old && old.length === list.length && old.every((id, f) => id === list[f])) return mesh;
  return { ...bare, faceMaterials: list };
}

/** The mesh with every face material passed through `map`. The same mesh when nothing changes. */
export function mapFaceMaterials(mesh: PolyMesh, map: (id: string) => string | null): PolyMesh {
  if (!mesh.faceMaterials) return mesh;
  const known = new Map<string, string | null>();
  const list = mesh.faceMaterials.map((id) => {
    if (id === null) return null;
    let to = known.get(id);
    if (to === undefined) known.set(id, (to = map(id)));
    return to;
  });
  return withFaceMaterials(mesh, list);
}

/** The material every face shows. */
export const shownFaceMaterial = (mesh: PolyMesh, face: number, own: string | null): string | null => mesh.faceMaterials?.[face] ?? own;

/** The distinct materials the faces show, in the order of their first face; just `own` for a mesh without face materials. */
export function meshMaterials(mesh: PolyMesh, own: string | null): (string | null)[] {
  if (!mesh.faceMaterials || mesh.faces.length === 0) return [own];
  return [...new Set(mesh.faceMaterials.map((id) => id ?? own))];
}

/** The given faces as a mesh of their own (unused vertices dropped, all data kept). */
export function pickFaces(mesh: PolyMesh, faces: readonly number[]): PolyMesh {
  const remap = new Map<number, number>();
  const positions: number[] = [];
  const loops = faces.map((f) =>
    mesh.faces[f].map((v) => {
      let n = remap.get(v);
      if (n === undefined) {
        n = positions.length / 3;
        remap.set(v, n);
        positions.push(mesh.positions[v * 3], mesh.positions[v * 3 + 1], mesh.positions[v * 3 + 2]);
      }
      return n;
    }),
  );
  const { uvs, normals } = mesh;
  const part: PolyMesh = { positions, faces: loops, ...(uvs ? { uvs: faces.map((f) => uvs[f]) } : {}), ...(normals ? { normals: faces.map((f) => normals[f]) } : {}) };
  return carry(mesh, part, () => copiedSources([...remap.keys()], faces));
}

/** The normals a smooth mesh shows at every face corner, to be fixed (`PolyMesh.normals`) before the mesh is cut apart. */
export function shownNormals(mesh: PolyMesh, shading: NormalShading, grouped: boolean): number[][] {
  if (!grouped) {
    const n = vertexNormals(mesh);
    return mesh.faces.map((face) => face.flatMap((v) => [n[v * 3], n[v * 3 + 1], n[v * 3 + 2]]));
  }
  const { normals, corner } = cornerNormals(mesh, shading);
  let at = 0;
  return mesh.faces.map((face) =>
    face.flatMap(() => {
      const g = corner[at++] * 3;
      return [normals[g], normals[g + 1], normals[g + 2]];
    }),
  );
}

/** One mesh per material the faces show. A mesh with a single one comes back as it is (without the field). */
export function splitByMaterial(mesh: PolyMesh, own: string | null): { materialId: string | null; mesh: PolyMesh; faces: readonly number[] | null }[] {
  const ids = meshMaterials(mesh, own);
  if (ids.length === 1) return [{ materialId: ids[0], mesh: withFaceMaterials(mesh, undefined), faces: null }];
  const lists = new Map<string | null, number[]>(ids.map((id) => [id, []]));
  mesh.faces.forEach((_, f) => lists.get(shownFaceMaterial(mesh, f, own))!.push(f));
  const bare = withFaceMaterials(mesh, undefined);
  return [...lists].map(([materialId, faces]) => ({ materialId, mesh: pickFaces(bare, faces), faces }));
}
