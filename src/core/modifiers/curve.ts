import { carry, copiedSources, indices } from '../mesh/attributes';
import type { ModifierOf, PolyMesh, Vec3 } from '../types';

/** Steps between two points of a rounded path. */
const STEPS = 16;
const MAX_COPIES = 10_000;

/** The path as a line through many points; `rounded`: a Catmull-Rom curve through the given ones. */
function pathPoints(points: readonly Vec3[], closed: boolean, rounded: boolean): Vec3[] {
  const n = points.length;
  if (!rounded || n < 3) return closed ? [...points, points[0]] : [...points];
  const at = (i: number): Vec3 => {
    if (closed) return points[((i % n) + n) % n];
    if (i < 0) return points[0].map((v, a) => 2 * v - points[1][a]) as unknown as Vec3;
    if (i >= n) return points[n - 1].map((v, a) => 2 * v - points[n - 2][a]) as unknown as Vec3;
    return points[i];
  };
  const out: Vec3[] = [];
  const spans = closed ? n : n - 1;
  for (let i = 0; i < spans; i++) {
    const [a, b, c, d] = [at(i - 1), at(i), at(i + 1), at(i + 2)];
    for (let s = 0; s < STEPS; s++) {
      const t = s / STEPS;
      out.push([0, 1, 2].map((k) => b[k] + (t * (c[k] - a[k]) + t * t * (2 * a[k] - 5 * b[k] + 4 * c[k] - d[k]) + t ** 3 * (3 * b[k] - a[k] - 3 * c[k] + d[k])) / 2) as unknown as Vec3);
    }
  }
  out.push(at(spans));
  return out;
}

/** Copies of the mesh lined up along a path: the origin of the object stands on the path, its Y axis stays upright as far as the path allows. */
export function curveArray(mesh: PolyMesh, m: Omit<ModifierOf<'curve'>, 'id' | 'enabled' | 'type'>): PolyMesh {
  if (m.points.length < 2) throw new Error('The path needs at least two points');
  const line = pathPoints(m.points, m.closed, m.rounded).filter((p, i, all) => i === 0 || Math.hypot(...p.map((v, a) => v - all[i - 1][a])) > 1e-9);
  const ends = [0];
  for (let i = 1; i < line.length; i++) ends.push(ends[i - 1] + Math.hypot(...line[i].map((v, a) => v - line[i - 1][a])));
  const total = ends[ends.length - 1];
  if (!(total > 0)) throw new Error('The points of the path are all in one place');
  // On a closed path the last place is the first one again.
  const count = m.spacing === null ? m.count : m.closed ? Math.max(1, Math.round(total / m.spacing)) : Math.floor(total / m.spacing + 1e-6) + 1;
  if (count > MAX_COPIES) throw new Error(`The path would hold ${count} copies; at most ${MAX_COPIES} are possible. Use a larger spacing`);
  const step = m.closed ? total / count : m.spacing !== null ? m.spacing : count > 1 ? total / (count - 1) : 0;

  const vertexCount = mesh.positions.length / 3;
  const positions: number[] = [];
  const faces: number[][] = [];
  const uvs: (readonly number[])[] = [];
  const sign = m.forward[0] === '-' ? -1 : 1;
  const alongX = m.forward.endsWith('x');
  let segment = 1;
  for (let c = 0; c < count; c++) {
    const s = Math.min(total, c * step);
    while (segment < line.length - 1 && ends[segment] < s - 1e-9) segment++;
    const [from, to] = [line[segment - 1], line[segment]];
    const t = Math.min(1, (s - ends[segment - 1]) / (ends[segment] - ends[segment - 1]));
    const at = from.map((v, a) => v + (to[a] - v) * t);
    // Columns: where the local x, y and z axes of the copy point.
    let x: Vec3 = [1, 0, 0];
    let y: Vec3 = [0, 1, 0];
    let z: Vec3 = [0, 0, 1];
    if (m.align) {
      const unit = (v: readonly number[]): Vec3 => {
        const l = Math.hypot(...v) || 1;
        return [v[0] / l, v[1] / l, v[2] / l];
      };
      const own = unit(to.map((v, a) => v - from[a]));
      // At a corner of the path a copy looks halfway between both directions.
      const next = s >= ends[segment] - 1e-9 ? (segment < line.length - 1 ? unit(line[segment + 1].map((v, a) => v - to[a])) : own) : s <= ends[segment - 1] + 1e-9 && segment === 1 && m.closed ? unit(line[line.length - 1].map((v, a) => v - line[line.length - 2][a])) : own;
      const both = own.map((v, a) => v + next[a]);
      const tangent = unit(Math.hypot(...both) > 1e-6 ? both : own);
      const ahead = tangent.map((v) => v * sign) as unknown as Vec3;
      // Straight up there is no "upright": the copy leans back over its third axis.
      const up: Vec3 = Math.abs(ahead[1]) > 0.999 ? (alongX ? [0, 0, 1] : [1, 0, 0]) : [0, 1, 0];
      const along = up[0] * ahead[0] + up[1] * ahead[1] + up[2] * ahead[2];
      y = unit(up.map((v, a) => v - ahead[a] * along));
      if (alongX) {
        x = ahead;
        z = [x[1] * y[2] - x[2] * y[1], x[2] * y[0] - x[0] * y[2], x[0] * y[1] - x[1] * y[0]];
      } else {
        z = ahead;
        x = [y[1] * z[2] - y[2] * z[1], y[2] * z[0] - y[0] * z[2], y[0] * z[1] - y[1] * z[0]];
      }
    }
    for (let i = 0; i < mesh.positions.length; i += 3) {
      const [px, py, pz] = [mesh.positions[i], mesh.positions[i + 1], mesh.positions[i + 2]];
      for (let a = 0; a < 3; a++) positions.push(at[a] + x[a] * px + y[a] * py + z[a] * pz + 0);
    }
    for (const face of mesh.faces) faces.push(face.map((v) => v + c * vertexCount));
    if (mesh.uvs) for (const uv of mesh.uvs) uvs.push(uv);
  }
  const out: PolyMesh = mesh.uvs ? { positions, faces, uvs } : { positions, faces };
  return carry(mesh, out, () => copiedSources(indices(count * vertexCount).map((v) => v % vertexCount), indices(faces.length).map((f) => f % mesh.faces.length)));
}
