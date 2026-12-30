// Where a mesh is not closed: its open edge loops and the edges with too many faces. DOM-free.
import type { Edge, PolyMesh, Vec3 } from '../types';

export interface OpenEdges {
  /** Loops of open edges (vertex indices), in the order that closes them: a face with this loop fits the faces around it. */
  loops: number[][];
  /** Edges of three or more faces, or of two faces that run the same way (turned against each other). */
  bad: Edge[];
}

/** Per vertex the first vertex at the same place (within a millionth of the size): split seams count as closed. */
export function samePlaces(mesh: PolyMesh): Int32Array {
  const p = mesh.positions;
  let size = 0;
  for (const v of p) size = Math.max(size, Math.abs(v));
  const cell = Math.max(size * 1e-6, 1e-12);
  const first = new Map<string, number>();
  const out = new Int32Array(p.length / 3);
  for (let v = 0; v < out.length; v++) {
    const key = `${Math.round(p[v * 3] / cell)},${Math.round(p[v * 3 + 1] / cell)},${Math.round(p[v * 3 + 2] / cell)}`;
    const found = first.get(key);
    if (found === undefined) first.set(key, v);
    out[v] = found ?? v;
  }
  return out;
}

/** The open places of `mesh`; vertices at the same place count as one (the loops name the first of them). */
export function openEdges(mesh: PolyMesh): OpenEdges {
  const same = samePlaces(mesh);
  const uses = new Map<string, { a: number; b: number; there: number; back: number }>();
  for (const face of mesh.faces) {
    face.forEach((from, i) => {
      const a = same[from];
      const b = same[face[(i + 1) % face.length]];
      if (a === b) return;
      const key = a < b ? `${a}:${b}` : `${b}:${a}`;
      let use = uses.get(key);
      if (!use) uses.set(key, (use = { a, b, there: 0, back: 0 }));
      if (use.a === a) use.there++;
      else use.back++;
    });
  }
  const bad: Edge[] = [];
  // Open edges turned around: that is how the closing face runs along them.
  const next = new Map<number, number[]>();
  for (const { a, b, there, back } of uses.values()) {
    if (there === 1 && back === 1) continue;
    if (there + back === 1) next.set(b, [...(next.get(b) ?? []), a]);
    else bad.push([Math.min(a, b), Math.max(a, b)]);
  }
  const loops: number[][] = [];
  for (const start of next.keys()) {
    while (next.get(start)!.length > 0) {
      const path = [start];
      for (;;) {
        const to = next.get(path[path.length - 1])?.shift();
        if (to === undefined) break; // Runs into an edge with too many faces: no loop.
        const at = path.indexOf(to);
        if (at === -1) {
          path.push(to);
          continue;
        }
        if (path.length - at >= 3) loops.push(path.slice(at));
        path.length = at + 1;
        if (at === 0 && next.get(start)!.length === 0) break;
      }
    }
  }
  return { loops, bad };
}

const point = (v: Vec3) => `[${v.map((c) => Math.round(c * 1000) / 1000 + 0).join(', ')}]`;

/** The open places in words, or '' for a closed mesh: "2 open edge loops (around [0, 1, 0], ...), 1 edge ...". */
export function describeOpenEdges(mesh: PolyMesh, shown = 3): string {
  const { loops, bad } = openEdges(mesh);
  const at = (vertices: readonly number[]): Vec3 => [0, 1, 2].map((a) => vertices.reduce((sum, v) => sum + mesh.positions[v * 3 + a], 0) / vertices.length) as Vec3;
  const list = (word: string, places: readonly (readonly number[])[]) =>
    `${word} ${places.slice(0, shown).map((vertices) => point(at(vertices))).join(', ')}${places.length > shown ? ` and ${places.length - shown} more` : ''}`;
  const parts: string[] = [];
  if (loops.length > 0) parts.push(`${loops.length} open edge loop${loops.length === 1 ? '' : 's'} (${list('around', loops)})`);
  if (bad.length > 0) parts.push(`${bad.length} edge${bad.length === 1 ? '' : 's'} with more than two faces or with faces turned against each other (${list('at', bad)})`);
  return parts.length > 0 ? `${parts.join('; ')}, in local coordinates of the mesh` : '';
}
