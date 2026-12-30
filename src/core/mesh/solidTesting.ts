// Checks shared by the tests of generated shapes.
import { expect } from 'vitest';
import type { PolyMesh, Vec3 } from '../types';
import { dot3, isClosedMesh, length3, loopNormal, solidVolume, unit3 } from './solid';
import { triangulateFace } from './polymesh';
import { uvArea } from './uv';

export const pointAt = (mesh: PolyMesh, v: number): Vec3 => [mesh.positions[v * 3], mesh.positions[v * 3 + 1], mesh.positions[v * 3 + 2]];
export const faceVector = (mesh: PolyMesh, face: readonly number[]): Vec3 => loopNormal(face.map((v) => pointAt(mesh, v)));
export const faceArea = (mesh: PolyMesh, face: readonly number[]): number => length3(faceVector(mesh, face)) / 2;

/** Closed, facing outwards, no face without area, texture nowhere mirrored; with `volume` also that. */
export function expectSolid(mesh: PolyMesh, volume?: number, digits = 6): void {
  expect(isClosedMesh(mesh)).toBe(true);
  expect(solidVolume(mesh)).toBeGreaterThan(0);
  if (volume !== undefined) expect(solidVolume(mesh)).toBeCloseTo(volume, digits);
  expect(mesh.faces.filter((f) => faceArea(mesh, f) < 1e-10)).toEqual([]);
  expect(mesh.positions.every(Number.isFinite)).toBe(true);
  expect(mesh.positions.some((v) => Object.is(v, -0))).toBe(false);
  expectUvs(mesh);
}

export function expectUvs(mesh: PolyMesh): void {
  if (!mesh.uvs) return;
  expect(mesh.uvs).toHaveLength(mesh.faces.length);
  mesh.uvs.forEach((uv, f) => expect(uv).toHaveLength(mesh.faces[f].length * 2));
  expect(mesh.uvs.map(uvArea).filter((a) => !(a > 0))).toEqual([]);
}

/** Largest relative difference between a face's area and that of its UVs (0 = the texture keeps its size everywhere). */
export function uvStretch(mesh: PolyMesh): number {
  return Math.max(...mesh.faces.map((f, i) => Math.abs(uvArea(mesh.uvs![i]) / faceArea(mesh, f) - 1)));
}

const cross2 = (a: readonly number[], b: readonly number[], c: readonly number[]) => (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);

/** Area two counter-clockwise triangles share. */
function sharedArea(a: readonly number[][], b: readonly number[][]): number {
  let poly = a.map((p) => [...p]);
  for (let i = 0; i < 3 && poly.length > 0; i++) {
    const [p, q] = [b[i], b[(i + 1) % 3]];
    const next: number[][] = [];
    poly.forEach((v, k) => {
      const w = poly[(k + 1) % poly.length];
      const [dv, dw] = [cross2(p, q, v), cross2(p, q, w)];
      if (dv >= 0) next.push(v);
      if (dv >= 0 !== dw >= 0) next.push([v[0] + ((w[0] - v[0]) * dv) / (dv - dw), v[1] + ((w[1] - v[1]) * dv) / (dv - dw)]);
    });
    poly = next;
  }
  let sum = 0;
  for (let i = 1; i + 1 < poly.length; i++) sum += cross2(poly[0], poly[i], poly[i + 1]) / 2;
  return sum;
}

/** Pairs of faces that lie in the same plane, look the same way and overlap: they would flicker. */
export function flickeringFaces(meshes: readonly PolyMesh[]): string[] {
  interface Tri { owner: string; points: Vec3[]; n: Vec3 }
  const planes = new Map<string, Tri[]>();
  meshes.forEach((mesh, m) =>
    mesh.faces.forEach((face, f) => {
      const n = unit3(faceVector(mesh, face));
      const corners: number[] = [];
      triangulateFace(mesh, face, corners);
      for (let i = 0; i < corners.length; i += 3) {
        const points = corners.slice(i, i + 3).map((v) => pointAt(mesh, v));
        const d = dot3(n, points[0]);
        const key = [...n, d].map((v) => Math.round(v * 5000) + 0).join();
        const list = planes.get(key);
        if (list) list.push({ owner: `${m}:${f}`, points, n });
        else planes.set(key, [{ owner: `${m}:${f}`, points, n }]);
      }
    }),
  );
  const found = new Set<string>();
  for (const list of planes.values()) {
    for (let i = 0; i < list.length; i++) for (let k = i + 1; k < list.length; k++) {
      const [a, b] = [list[i], list[k]];
      if (a.owner === b.owner) continue;
      const drop = [0, 1, 2].reduce((best, x) => (Math.abs(a.n[x]) > Math.abs(a.n[best]) ? x : best), 0);
      const flat = (t: Tri) => {
        const q = t.points.map((p) => p.filter((_, x) => x !== drop));
        return cross2(q[0], q[1], q[2]) < 0 ? q.reverse() : q;
      };
      if (sharedArea(flat(a), flat(b)) > 1e-7) found.add(`${a.owner} ${b.owner}`);
    }
  }
  return [...found];
}
