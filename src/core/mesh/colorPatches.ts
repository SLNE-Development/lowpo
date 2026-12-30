// Vertex colours for operations that lay new faces over an old surface (decimate, remesh): every new corner takes the
// colour of the places it comes from, on its own side of a hard colour border. DOM-free.
import type { PolyMesh } from '../types';
import type { MeshSources } from './attributes';
import { colorStep, type CornerColors } from './cornerColors';

/** Corners of two faces that differ by more than this (linear, per channel) have a border between them. */
const BORDER = 0.02;

/** Whether the colours of corner i of face f and corner j of face g differ visibly. */
export function colorsDiffer(colors: CornerColors, f: number, i: number, g: number, j: number): boolean {
  for (let k = 0; k < 4; k++) if (Math.abs(colors[f][i * 4 + k] - colors[g][j * 4 + k]) > BORDER) return true;
  return false;
}

/** Per face the number of its patch: faces joined by edges without a colour border. */
function colorPatches(mesh: PolyMesh, colors: CornerColors): Int32Array {
  const parent = Int32Array.from(mesh.faces, (_, f) => f);
  const root = (f: number) => {
    while (parent[f] !== f) f = parent[f] = parent[parent[f]];
    return f;
  };
  const count = mesh.positions.length / 3;
  const edges = new Map<number, [face: number, low: number, high: number]>();
  mesh.faces.forEach((face, f) => {
    face.forEach((v, i) => {
      const j = (i + 1) % face.length;
      const [low, high] = v < face[j] ? [i, j] : [j, i];
      const key = face[low] * count + face[high];
      const other = edges.get(key);
      if (!other) edges.set(key, [f, low, high]);
      else if (!colorsDiffer(colors, f, low, other[0], other[1]) && !colorsDiffer(colors, f, high, other[0], other[2])) parent[root(f)] = root(other[0]);
    });
  });
  return Int32Array.from(parent, (_, f) => root(f));
}

/** The colours of `faces`, whose vertices and faces come from `sources` of `before`; every face needs an old face. */
export function patchedColors(before: PolyMesh, colors: CornerColors, faces: readonly (readonly number[])[], { vertices, faces: origin }: MeshSources): CornerColors {
  const patches = colorPatches(before, colors);
  const around = new Map<number, [face: number, corner: number][]>();
  before.faces.forEach((face, f) =>
    face.forEach((v, i) => {
      const list = around.get(v);
      if (list) list.push([f, i]);
      else around.set(v, [[f, i]]);
    }),
  );
  return faces.map((face, i) => {
    const f = origin[i];
    return face.flatMap((w) => {
      const sum = [0, 0, 0, 0];
      let total = 0;
      for (const [v, factor] of vertices[w].from) {
        const places = around.get(v) ?? [];
        const place = places.find(([g]) => g === f) ?? places.find(([g]) => patches[g] === patches[f]);
        if (!place) continue;
        for (let k = 0; k < 4; k++) sum[k] += colors[place[0]][place[1] * 4 + k] * factor;
        total += factor;
      }
      // No source on this side of the border: a colour of the old face rather than one from across it.
      return total > 1e-6 ? sum.map((x) => colorStep(x / total)) : colors[f].slice(0, 4);
    });
  });
}
