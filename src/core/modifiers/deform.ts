// Modifiers that only move vertices: bend / twist / taper, lattice and displacement. Faces and their data stay. DOM-free.
import { noise3 } from '../mesh/noise';
import { vertexNormals } from '../mesh/normals';
import { boundingBox } from '../mesh/polymesh';
import type { AxisName, ModifierOf, PolyMesh, Vec3 } from '../types';
import type { HeightImage } from './heightImage';

const AXES: Record<AxisName, number> = { x: 0, y: 1, z: 2 };

/** The mesh with other positions. Fixed normals no longer fit and are left out. */
export function moved(mesh: PolyMesh, positions: readonly number[]): PolyMesh {
  const { normals: _, ...rest } = mesh;
  return { ...rest, positions };
}

/** The vertices of a named selection, or null for "all". Throws if there is no such selection. */
export function selectionVertices(mesh: PolyMesh, name: string | null): Set<number> | null {
  if (name === null) return null;
  const faces = mesh.selections?.[name];
  if (!faces) throw new Error(`The mesh has no saved selection "${name}"${mesh.selections ? ` (it has: ${Object.keys(mesh.selections).join(', ')})` : ''}; save one with mesh.save_selection`);
  return new Set(faces.flatMap((f) => mesh.faces[f]));
}

/** Bends, twists or tapers the mesh along a local axis. Beyond the range the shape goes on straight. */
export function deform(mesh: PolyMesh, m: Omit<ModifierOf<'deform'>, 'id' | 'enabled' | 'type'>): PolyMesh {
  const box = boundingBox(mesh);
  if (!box) return mesh;
  const a = AXES[m.axis];
  const [from, to] = m.range;
  if (!(to > from)) throw new Error('The range is empty: its second number must be greater than the first');
  const extent = box.max[a] - box.min[a];
  if (!(extent > 1e-9)) throw new Error(`The mesh has no length along ${m.axis}`);
  const start = box.min[a] + from * extent;
  const length = (to - from) * extent;
  const fixed = m.fixed === 'start' ? 0 : m.fixed === 'end' ? 1 : 0.5;
  const middle = [0, 1, 2].map((k) => (box.min[k] + box.max[k]) / 2);
  const positions = [...mesh.positions];
  const radians = (m.angle * Math.PI) / 180;

  if (m.deformation === 'bend') {
    const b = AXES[m.toward ?? (m.axis === 'x' ? 'y' : 'x')];
    if (b === a) throw new Error('A shape cannot bend towards the axis it is bent along: choose another "toward"');
    if (radians === 0) return mesh;
    const radius = length / radians;
    const origin = start + fixed * length;
    for (let i = 0; i < positions.length; i += 3) {
      const s = positions[i + a] - origin;
      const d = positions[i + b] - middle[b];
      const inside = Math.max(-fixed * length, Math.min((1 - fixed) * length, s));
      const turn = inside / radius;
      const beyond = s - inside;
      positions[i + a] = origin + Math.sin(turn) * (radius - d) + Math.cos(turn) * beyond;
      positions[i + b] = middle[b] + radius - Math.cos(turn) * (radius - d) + Math.sin(turn) * beyond;
    }
    return moved(mesh, positions);
  }

  const u = (a + 1) % 3;
  const v = (a + 2) % 3;
  for (let i = 0; i < positions.length; i += 3) {
    const t = Math.max(0, Math.min(1, (positions[i + a] - start) / length));
    const x = positions[i + u] - middle[u];
    const y = positions[i + v] - middle[v];
    if (m.deformation === 'twist') {
      const turn = radians * (t - fixed);
      positions[i + u] = middle[u] + x * Math.cos(turn) - y * Math.sin(turn);
      positions[i + v] = middle[v] + x * Math.sin(turn) + y * Math.cos(turn);
    } else {
      const share = m.fixed === 'center' ? Math.abs(2 * t - 1) : Math.abs(t - fixed);
      const factor = 1 + (m.factor - 1) * share;
      positions[i + u] = middle[u] + x * factor;
      positions[i + v] = middle[v] + y * factor;
    }
  }
  return moved(mesh, positions);
}

/** Factors of the control points around `t` (0..1) in a row of `n`: a line, or a curve through all of them (Catmull-Rom). */
function rowWeights(t: number, n: number, smooth: boolean): [index: number, factor: number][] {
  const at = Math.max(0, Math.min(1, t)) * (n - 1);
  const i = Math.min(n - 2, Math.floor(at));
  const x = at - i;
  if (!smooth || n === 2) return [[i, 1 - x], [i + 1, x]];
  const w = [(-x + 2 * x * x - x ** 3) / 2, (2 - 5 * x * x + 3 * x ** 3) / 2, (x + 4 * x * x - 3 * x ** 3) / 2, (-x * x + x ** 3) / 2];
  // Beyond the ends the row goes on straight: p[-1] = 2 p[0] - p[1].
  const out = new Map<number, number>();
  const give = (k: number, f: number) => out.set(k, (out.get(k) ?? 0) + f);
  w.forEach((f, k) => {
    const j = i - 1 + k;
    if (j < 0) {
      give(0, 2 * f);
      give(1, -f);
    } else if (j > n - 1) {
      give(n - 1, 2 * f);
      give(n - 2, -f);
    } else give(j, f);
  });
  return [...out];
}

/** Moves the mesh with the control points of a box around it. */
export function lattice(mesh: PolyMesh, m: Pick<ModifierOf<'lattice'>, 'divisions' | 'handles' | 'interpolation' | 'box'>): PolyMesh {
  const box = m.box ?? boundingBox(mesh);
  if (!box || m.handles.length === 0) return mesh;
  if (box.max.some((v, a) => v < box.min[a])) throw new Error('The lattice box is empty: max must not be below min');
  const n = m.divisions;
  const offsets = new Map<number, Vec3>();
  for (const { at, offset } of m.handles) {
    if (at.some((i, a) => i >= n[a])) throw new Error(`The lattice has no control point [${at.join(', ')}]: it has ${n.join(' x ')}, counted from 0`);
    const key = at[0] + n[0] * (at[1] + n[1] * at[2]);
    const old = offsets.get(key);
    offsets.set(key, old ? [old[0] + offset[0], old[1] + offset[1], old[2] + offset[2]] : offset);
  }
  const smooth = m.interpolation === 'smooth';
  const positions = [...mesh.positions];
  for (let i = 0; i < positions.length; i += 3) {
    const rows = [0, 1, 2].map((a) => {
      const size = box.max[a] - box.min[a];
      return rowWeights(size > 0 ? (mesh.positions[i + a] - box.min[a]) / size : 0, n[a], smooth);
    });
    for (const [x, fx] of rows[0]) {
      for (const [y, fy] of rows[1]) {
        for (const [z, fz] of rows[2]) {
          const offset = offsets.get(x + n[0] * (y + n[1] * z));
          if (offset) for (let a = 0; a < 3; a++) positions[i + a] += offset[a] * fx * fy * fz;
        }
      }
    }
  }
  return moved(mesh, positions);
}

/** Moves every vertex by noise or by the brightness of an image under its UVs. */
export function displace(mesh: PolyMesh, m: Omit<ModifierOf<'displace'>, 'id' | 'enabled' | 'type' | 'textureId'>, image: HeightImage | null): PolyMesh {
  const only = selectionVertices(mesh, m.selection);
  const count = mesh.positions.length / 3;
  const values = new Float64Array(count);
  if (m.pattern === 'noise') {
    if (m.noiseSize.some((s) => Math.abs(s) < 1e-9)) throw new Error('noiseSize must not be 0');
    for (let v = 0; v < count; v++) {
      const at = [0, 1, 2].map((a) => mesh.positions[v * 3 + a] / m.noiseSize[a]);
      values[v] = (noise3(at[0], at[1], at[2], m.seed, m.octaves) + 1) / 2;
    }
  } else {
    if (!image) throw new Error('No texture is set (textureId)');
    if (!mesh.uvs) throw new Error('Displacement by a texture needs UVs: unwrap the mesh first');
    // A vertex on a seam has several UVs: their average keeps the surface closed.
    const uses = new Int32Array(count);
    mesh.faces.forEach((face, f) =>
      face.forEach((v, c) => {
        values[v] += image.sample(mesh.uvs![f][c * 2], mesh.uvs![f][c * 2 + 1]);
        uses[v]++;
      }),
    );
    for (let v = 0; v < count; v++) values[v] = uses[v] > 0 ? values[v] / uses[v] : m.midlevel;
  }
  const normals = m.along === 'normal' ? vertexNormals(mesh) : null;
  const axis = m.along === 'normal' ? 0 : AXES[m.along];
  const positions = [...mesh.positions];
  for (let v = 0; v < count; v++) {
    if (only && !only.has(v)) continue;
    const by = (values[v] - m.midlevel) * m.strength;
    if (normals) for (let a = 0; a < 3; a++) positions[v * 3 + a] += normals[v * 3 + a] * by;
    else positions[v * 3 + axis] += by;
  }
  return moved(mesh, positions);
}
