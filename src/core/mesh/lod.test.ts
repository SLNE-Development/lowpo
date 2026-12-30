import { describe, expect, it } from 'vitest';
import { transformMatrix } from '../modifiers/boolean';
import type { PolyMesh, Vec3 } from '../types';
import { boxMesh } from './colliders';
import { triangleCount } from './decimate';
import { buildLods, type LodSource } from './lod';
import { deviation } from './nearest';
import { createPrimitive } from './primitives';

const at = (mesh: PolyMesh, [x, y, z]: Vec3): PolyMesh => ({ ...mesh, positions: mesh.positions.map((v, i) => v + [x, y, z][i % 3]) });
const source = (mesh: PolyMesh, material: string | null = null, position: Vec3 = [0, 0, 0], scale: Vec3 = [1, 1, 1], rotation: Vec3 = [0, 0, 0]): LodSource => ({
  mesh,
  material,
  matrix: transformMatrix({ position, rotation, scale }),
});
const sphere = (segments = 48) => createPrimitive('uv_sphere', { segments, rings: segments / 2 });

/** n x n quads from x0 to x1 and z = 0 to -1, with waves. */
function sheet(n: number, x0: number, x1: number, height: number): PolyMesh {
  const positions: number[] = [];
  const faces: number[][] = [];
  for (let j = 0; j <= n; j++) {
    for (let i = 0; i <= n; i++) {
      const x = x0 + ((x1 - x0) * i) / n;
      positions.push(x, height * Math.sin(x * 6) * Math.cos((j / n) * 5), -j / n);
    }
  }
  for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) faces.push([j * (n + 1) + i, j * (n + 1) + i + 1, (j + 1) * (n + 1) + i + 1, (j + 1) * (n + 1) + i]);
  return { positions, faces };
}

describe('buildLods', () => {
  it('gives the triangles to the objects that need them', () => {
    const [level] = buildLods([source(sheet(40, 0, 1, 0.1), 'a'), source(sheet(40, 2, 3, 0), 'b')], [{ triangles: 400 }], 3.2);
    expect(level.reached).toBe(true);
    expect(level.triangles).toBeLessThanOrEqual(400);
    const [wavy, flat] = level.meshes.map((m) => triangleCount(m!));
    expect(flat).toBeLessThan(20);
    expect(wavy).toBeGreaterThan(300);
  });

  it('keeps objects together that share an edge', () => {
    const [left, right] = [sheet(24, 0, 1, 0.1), sheet(24, 1, 2, 0.1)];
    const levels = buildLods([source(left, 'a'), source(right, 'b')], [{ triangles: 600 }, { triangles: 200 }], 2.3);
    for (const { meshes } of levels) {
      const border = meshes.map((m) => {
        const points = new Set<string>();
        for (let v = 0; v < m!.positions.length; v += 3) {
          const [x, y, z] = m!.positions.slice(v, v + 3);
          if (Math.abs(x - 1) < 0.03) points.add(`${x.toFixed(6)},${y.toFixed(6)},${z.toFixed(6)}`);
        }
        return points;
      });
      const shared = [...border[0]].filter((p) => border[1].has(p));
      expect(shared.length).toBeGreaterThan(2);
      expect(shared.length).toBeLessThan(25);
      // The line runs from one end to the other in both.
      const depth = shared.map((p) => Number(p.split(',')[2]));
      expect(Math.min(...depth)).toBeCloseTo(-1, 2);
      expect(Math.max(...depth)).toBeCloseTo(0, 2);
    }
  });

  it('would rather miss the goal than let a shape collapse, and says so', () => {
    const balls = [0, 1, 2].map((i) => source(sphere(), `m${i}`, [i * 3, 0, 0]));
    const [level] = buildLods(balls, [{ triangles: 12 }], 8.3);
    expect(level.reached).toBe(false);
    expect(level.droppedParts).toBe(0);
    expect(level.triangles).toBeLessThan(400);
    expect(level.deviation).toBeLessThan(8.3 * 0.025);
    level.meshes.forEach((m, i) => expect(deviation(balls[i].mesh, m!).max).toBeLessThan(8.3 * 0.025));
  });

  it('leaves small and covered parts out as a whole', () => {
    const body = boxMesh([2, 2, 2]);
    const button = at({ ...sphere(16), positions: sphere(16).positions.map((v) => v * 0.002) }, [0, 0, 1]);
    // A plate of the same material just inside the body, and one of another material.
    const sources = [source(body, 'a'), source(button, 'b'), source(at(boxMesh([1, 1, 0.01]), [0, 0, 0.99]), 'a'), source(at(boxMesh([1, 1, 0.01]), [0, 0, -1.01]), 'c')];
    const [level] = buildLods(sources, [{ triangles: 24 }], 3.5);
    expect(level.meshes.map((m) => m !== null)).toEqual([true, false, false, true]);
    expect(level.droppedParts).toBe(2);
    // Untouched meshes stay the same object.
    expect(level.meshes[0]).toBe(body);
    const [all] = buildLods(sources, [{ triangles: 24, minPart: 0 }], 3.5);
    expect(all.droppedParts).toBe(0);
    expect(all.meshes.every((m) => m !== null)).toBe(true);
  });

  it('keeps a bottom whose rim lies on the sides', () => {
    const box = boxMesh([4, 1, 2]);
    const hull = { ...box, faces: box.faces.slice(0, 5) };
    const bottom: PolyMesh = { positions: box.positions.slice(), faces: [box.faces[5]] };
    const [level] = buildLods([source(hull, 'a'), source(bottom, 'a'), source(sphere(), 'b', [0, 3, 0])], [{ ratio: 0.3 }], 6);
    expect(level.meshes[1]).not.toBeNull();
    expect(level.droppedParts).toBe(0);
  });

  it('keeps both sides of a thin pane made of two sheets', () => {
    const front: PolyMesh = { positions: [-1, -1, 0.005, 1, -1, 0.005, 1, 1, 0.005, -1, 1, 0.005], faces: [[0, 1, 2, 3]] };
    const back: PolyMesh = { positions: front.positions.map((v, i) => (i % 3 === 2 ? -v : v)), faces: [[3, 2, 1, 0]] };
    const [level] = buildLods([source(front, 'glass'), source(back, 'glass'), source(sphere(), 'b', [0, 3, 0])], [{ ratio: 0.3 }], 6);
    expect(level.meshes.every((m) => m !== null)).toBe(true);
  });

  it('gives the meshes back in the space of their object, mirrored or turned', () => {
    const [level] = buildLods([source(sphere(), 'a', [5, 1, 2], [-2, 1, 0.5], [30, 40, 50]), source(sphere(), 'b', [-5, 0, 0])], [{ ratio: 0.2 }], 14);
    for (const m of level.meshes) expect(deviation(sphere(), m!).max).toBeLessThan(0.05);
    // Outward faces stay outward.
    const { positions: p, faces } = level.meshes[0]!;
    for (const [a, b, c] of faces) {
      const [u, w] = [b, c].map((v) => [0, 1, 2].map((k) => p[v * 3 + k] - p[a * 3 + k]));
      const n = [u[1] * w[2] - u[2] * w[1], u[2] * w[0] - u[0] * w[2], u[0] * w[1] - u[1] * w[0]];
      expect(n[0] * p[a * 3] + n[1] * p[a * 3 + 1] + n[2] * p[a * 3 + 2]).toBeGreaterThan(0);
    }
    expect(level.meshes[1]!.faceMaterials).toBeUndefined();
  });

  it('keeps every allowed deviation, whatever the order of the goals', () => {
    const goals = [{ maxError: 0.05 }, { triangles: 300 }, { maxError: 0.005 }];
    const levels = buildLods([source(sphere(64), 'a')], goals, 3.46);
    expect(levels[0].deviation).toBeLessThanOrEqual(0.05);
    expect(levels[2].deviation).toBeLessThanOrEqual(0.005);
    expect(levels[0].triangles).toBeLessThan(levels[2].triangles);
    expect(levels[2].triangles).toBeLessThan(levels[2].before * 0.6);
    expect(levels[1].triangles).toBeLessThanOrEqual(300);
  });
});
