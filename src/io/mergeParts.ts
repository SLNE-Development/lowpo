// Readers give one object per material. This puts the pieces of one mesh of the file back together, as one object with
// materials per face (`materials: 'faces'` of an import).
import { carry, concatMeshes, copiedSources } from '../core/mesh/attributes';
import { withFaceMaterials } from '../core/mesh/faceMaterials';
import { edges } from '../core/mesh/polymesh';
import { keptVertices, weld } from '../core/mesh/ops/util';
import type { ImportedScene, PolyMesh } from '../core/types';

type Imported = ImportedScene['objects'][number];

/** The scene without the notes about pieces; with `join` the pieces of every mesh are one object. */
export function mergeParts(scene: ImportedScene, join: boolean): ImportedScene {
  const bare = ({ part: _part, ...object }: Imported): Imported => object;
  if (!join) return scene.objects.some((o) => o.part !== undefined) ? { ...scene, objects: scene.objects.map(bare) } : scene;

  const pieces = new Map<number, Imported[]>();
  for (const object of scene.objects) if (object.part !== undefined) pieces.set(object.part, [...(pieces.get(object.part) ?? []), object]);
  /** What takes the place of an object; null = it went into another one. */
  const instead = new Map<Imported, Imported | null>();
  /** Keys of pieces that are gone, and the key of what they are in now. */
  const keys = new Map<string, string>();
  for (const list of pieces.values()) {
    const place = JSON.stringify(list[0].transform);
    if (list.length < 2 || list.some((o) => JSON.stringify(o.transform) !== place || o.skinKey !== list[0].skinKey)) continue;
    // A node with several primitives has become an empty with the pieces as its children: it gets the mesh itself.
    const first = list[0];
    const host = scene.objects.find((o) => o.empty && o.key !== undefined && o.key === first.parentKey && JSON.stringify(o.transform) === place && list.every((p) => p.parentKey === o.key));
    const { empty: _empty, ...above } = host ?? first;
    const smooth = list.some((o) => o.smooth);
    const materials = list.map((o) => o.material);
    // Without a material on some faces the object has none: a face cannot say "none" next to the object's own.
    const material = materials.includes(null) ? null : first.material;
    const mesh = welded(
      list.map(({ mesh: piece, material: own, smooth: round }) =>
        withFaceMaterials(smooth && !round ? { ...piece, sharp: edges(piece) } : piece, piece.faces.map(() => (own === material || own === null ? null : String(own)))),
      ),
    );
    const shading = list.find((o) => o.autoSmooth !== undefined || o.weightedNormals);
    const joined: Imported = {
      ...above,
      mesh,
      smooth,
      material,
      ...(shading?.autoSmooth !== undefined ? { autoSmooth: shading.autoSmooth } : {}),
      ...(shading?.weightedNormals ? { weightedNormals: true } : {}),
      ...(first.skinKey !== undefined ? { skinKey: first.skinKey } : {}),    };
    // The group that only stood for the mesh of several pieces is the object itself now.
    const group = first.group;
    if (!host && first.partGroup && group !== null) joined.group = scene.groups[group].parent;
    for (const piece of list) {
      instead.set(piece, null);
      if (piece.key !== undefined && joined.key !== undefined && piece.key !== joined.key) keys.set(piece.key, joined.key);
    }
    instead.set(host ?? first, joined);
  }
  const objects = scene.objects.flatMap((object) => {
    const now = instead.has(object) ? instead.get(object)! : object;
    if (!now) return [];
    const { partGroup: _partGroup, ...rest } = bare(now);
    const parentKey = rest.parentKey !== undefined ? keys.get(rest.parentKey) : undefined;
    return [parentKey !== undefined ? { ...rest, parentKey } : rest];
  });
  return { ...scene, objects };
}

/** The meshes as one, joined where vertices of different ones are at the same place (with the same weights). */
function welded(meshes: readonly PolyMesh[]): PolyMesh {
  const mesh = concatMeshes(meshes);
  const p = mesh.positions;
  const target = Int32Array.from({ length: p.length / 3 }, (_, v) => v);
  const seen = new Map<string, { v: number; part: number }>();
  let v = 0;
  let found = false;
  meshes.forEach((part, n) => {
    for (const end = v + part.positions.length / 3; v < end; v++) {
      const key = `${p[v * 3]},${p[v * 3 + 1]},${p[v * 3 + 2]}|${mesh.weights?.vertices[v]?.join() ?? ''}`;
      const other = seen.get(key);
      if (!other) seen.set(key, { v, part: n });
      else if (other.part !== n) {
        target[v] = other.v;
        found = true;
      }
    }
  });
  if (!found) return mesh;
  const result = weld(mesh, target);
  // Faces on top of each other (a decal) would be lost: such meshes only stand side by side.
  if (result.faces.length !== mesh.faces.length) return mesh;
  const stays = Int32Array.from(result.remap, (now, old) => (target[old] === old ? now : -1));
  return carry(mesh, result.mesh, () => ({ ...copiedSources(keptVertices(stays), result.faces), remap: result.remap }));
}
