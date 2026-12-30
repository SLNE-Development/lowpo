// The loose parts of a mesh. DOM-free.
import type { PolyMesh } from '../types';

/**
 * The faces of every loose part (connected through shared vertices), ordered by their first face. `same` names one
 * vertex for all that count as one (see `samePlaces`), so that split seams do not separate faces.
 */
export function looseParts(mesh: PolyMesh, same?: ArrayLike<number>): number[][] {
  const root = Int32Array.from({ length: mesh.positions.length / 3 }, (_, v) => v);
  const find = (v: number): number => {
    while (root[v] !== v) v = root[v] = root[root[v]];
    return v;
  };
  const at = (v: number) => find(same ? same[v] : v);
  for (const face of mesh.faces) {
    const first = at(face[0]);
    for (let i = 1; i < face.length; i++) root[at(face[i])] = first;
  }
  const parts = new Map<number, number[]>();
  mesh.faces.forEach((face, f) => {
    const key = at(face[0]);
    const list = parts.get(key);
    if (list) list.push(f);
    else parts.set(key, [f]);
  });
  return [...parts.values()];
}
