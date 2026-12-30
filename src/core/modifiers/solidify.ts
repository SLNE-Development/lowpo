import { carry, copiedSources, indices } from '../mesh/attributes';
import { faceNormals } from '../mesh/ops/util';
import { edgeFaces, edgeKey } from '../mesh/topology';
import type { ModifierOf, PolyMesh, Vec3 } from '../types';

/** At a very sharp corner the shell would run away: a vertex moves at most this many times the thickness. */
const MITER = 6;

/**
 * Per vertex the vector that moves every face around it by 1 along its normal. That is the solution of n_i * o = 1 for
 * the normals n_i around the vertex, exact for up to three planes and the best fit for more.
 */
export function shellDirections(mesh: PolyMesh): Float64Array {
  const count = mesh.positions.length / 3;
  const normals = faceNormals(mesh);
  // The upper half of sum(n nT) and sum(n), each corner weighted by its angle so that the triangulation does not matter.
  const m = new Float64Array(count * 6);
  const b = new Float64Array(count * 3);
  const p = mesh.positions;
  mesh.faces.forEach((face, f) => {
    const [x, y, z] = normals[f];
    if (x === 0 && y === 0 && z === 0) return;
    face.forEach((v, i) => {
      const before = face[(i + face.length - 1) % face.length];
      const after = face[(i + 1) % face.length];
      const u = [0, 1, 2].map((a) => p[before * 3 + a] - p[v * 3 + a]);
      const w = [0, 1, 2].map((a) => p[after * 3 + a] - p[v * 3 + a]);
      const lengths = Math.hypot(...u) * Math.hypot(...w);
      const weight = lengths > 0 ? Math.max(1e-3, Math.acos(Math.max(-1, Math.min(1, (u[0] * w[0] + u[1] * w[1] + u[2] * w[2]) / lengths)))) : 0;
      [x * x, x * y, x * z, y * y, y * z, z * z].forEach((value, k) => (m[v * 6 + k] += value * weight));
      b[v * 3] += x * weight;
      b[v * 3 + 1] += y * weight;
      b[v * 3 + 2] += z * weight;
    });
  });
  const out = new Float64Array(count * 3);
  for (let v = 0; v < count; v++) {
    const o = v * 6;
    const trace = m[o] + m[o + 3] + m[o + 5];
    if (!(trace > 0)) continue;
    // Keeps directions the normals say nothing about (all of them in one plane) at zero.
    const e = 1e-7 * trace;
    const [a, h, g, c, f, d] = [m[o] + e, m[o + 1], m[o + 2], m[o + 3] + e, m[o + 4], m[o + 5] + e];
    const [bx, by, bz] = [b[v * 3], b[v * 3 + 1], b[v * 3 + 2]];
    const det = a * (c * d - f * f) - h * (h * d - f * g) + g * (h * f - c * g);
    const solve = (x: number, y: number, z: number): Vec3 => [
      (x * (c * d - f * f) - h * (y * d - f * z) + g * (y * f - c * z)) / det,
      (a * (y * d - f * z) - x * (h * d - f * g) + g * (h * z - y * g)) / det,
      (a * (c * z - y * f) - h * (h * z - y * g) + x * (h * f - c * g)) / det,
    ];
    // The second pass takes out what `e` added.
    const first = solve(bx, by, bz);
    let move = solve(bx + e * first[0], by + e * first[1], bz + e * first[2]);
    const length = Math.hypot(...move);
    if (!Number.isFinite(length)) {
      const n = Math.hypot(bx, by, bz) || 1;
      move = [bx / n, by / n, bz / n];
    } else if (length > MITER) move = move.map((k) => (k * MITER) / length) as unknown as Vec3;
    out.set(move, v * 3);
  }
  return out;
}

/**
 * A shell of the given thickness: the surface, a second one at an even distance with its faces turned round, and
 * (`rim`) strips along the open edges. `side` is where the thickness goes, seen from the front of the faces.
 */
export function solidify(mesh: PolyMesh, { thickness, side, rim }: Pick<ModifierOf<'solidify'>, 'thickness' | 'side' | 'rim'>): PolyMesh {
  if (thickness === 0 || mesh.faces.length === 0) return mesh;
  const count = mesh.positions.length / 3;
  const directions = shellDirections(mesh);
  const outer = side === 'in' ? 0 : side === 'out' ? thickness : thickness / 2;
  const inner = outer - thickness;
  const shifted = (by: number) => (by === 0 ? mesh.positions : mesh.positions.map((value, i) => value + directions[i] * by));
  const positions = [...shifted(outer), ...shifted(inner)];
  const faces: number[][] = mesh.faces.map((face) => [...face]);
  for (const face of mesh.faces) faces.push([...face].reverse().map((v) => v + count));
  const sources = [...indices(mesh.faces.length), ...indices(mesh.faces.length)];
  const like = [...sources];
  if (rim) {
    const uses = edgeFaces(mesh);
    mesh.faces.forEach((face, f) =>
      face.forEach((a, i) => {
        const b = face[(i + 1) % face.length];
        if (uses.get(edgeKey(a, b))!.length !== 1) return;
        faces.push([b, a, a + count, b + count]);
        sources.push(-1);
        like.push(f);
      }),
    );
  }
  return carry(mesh, { positions, faces }, () => ({ ...copiedSources(indices(count * 2).map((v) => v % count), sources), like }));
}
