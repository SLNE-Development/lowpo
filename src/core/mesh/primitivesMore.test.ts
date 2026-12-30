import { describe, expect, it } from 'vitest';
import type { PolyMesh } from '../types';
import { boundingBox } from './polymesh';
import { createPrimitive, type PrimitiveShape } from './primitives';
import type { MoreType } from './primitivesMore';
import { meshSurface } from './solid';
import { expectSolid, faceVector } from './solidTesting';

const size = (mesh: PolyMesh) => {
  const { min, max } = boundingBox(mesh)!;
  min.forEach((v, i) => expect(v + max[i]).toBeCloseTo(0, 6));
  return max.map((v, i) => +(v - min[i]).toFixed(6));
};
/** Area of a regular polygon in a circle of radius 1. */
const disc = (n: number) => (n / 2) * Math.sin((2 * Math.PI) / n);

const cases: [MoreType, Partial<PrimitiveShape>, number | undefined, number[]][] = [
  // A chamfered box: the box minus 12 edge prisms and 8 corners.
  ['rounded_cube', { dimensions: [2, 3, 4], bevel: 0.5, bevelSegments: 1 }, 1 * 2 * 3 + 2 * 0.5 * (2 * 3 + 1 * 3 + 1 * 2) + 4 * 0.125 * (1 + 2 + 3) + 8 * (0.125 / 6), [2, 3, 4]],
  ['rounded_cube', { bevelSegments: 5 }, undefined, [2, 2, 2]],
  ['capsule', { radius: 0.5, height: 1, segments: 16, rings: 8 }, undefined, [1, 2, 1]],
  ['hemisphere', { segments: 16 }, undefined, [2, 1, 2]],
  ['wedge', { dimensions: [1, 2, 3] }, 3, [1, 2, 3]],
  ['pyramid', { dimensions: [1, 2, 3] }, 2, [1, 2, 3]],
  ['pipe', { innerRadius: 0.5, outerRadius: 1, height: 3, segments: 24 }, disc(24) * 0.75 * 3, [2, 3, 2]],
  ['stairs', { steps: 4, stepHeight: 0.2, stepDepth: 0.3, width: 1.5 }, 0.2 * 0.3 * 1.5 * 10, [1.5, 0.8, 1.2]],
  ['stairs', { steps: 1 }, 0.175 * 0.28, [1, 0.175, 0.28]],
  ['ramp', { length: 4, rise: 1, width: 2, landing: 1 }, 6, [2, 1, 5]],
  ['ramp', {}, 0.75, [1, 0.5, 3]],
  ['arch', { width: 2, rise: 1, legHeight: 1, thickness: 0.5, depth: 0.4, segments: 64 }, ((disc(128) / 2) * (2.25 - 1) + 1) * 0.4, [3, 2.5, 0.4]],
  ['arch', { width: 2, rise: 0.4, legHeight: 0 }, undefined, []],
  ['arch', { width: 2, rise: 0.4, legHeight: 1 }, undefined, []],
];

describe('more primitives', () => {
  it.each(cases)('%s %j is closed, faces outwards and has its size', (type, shape, volume, extent) => {
    const mesh = createPrimitive(type, shape);
    expectSolid(mesh, volume);
    if (extent.length > 0) expect(size(mesh)).toEqual(extent);
    expect(mesh.uvs).toBeUndefined();
  });

  it('comes close to the round volumes', () => {
    const v = (type: MoreType, shape: Partial<PrimitiveShape>) => meshSurface(createPrimitive(type, shape)).volume!;
    expect(v('capsule', { radius: 1, height: 2, segments: 96, rings: 64 }) / (Math.PI * (2 + 4 / 3))).toBeCloseTo(1, 2);
    expect(v('hemisphere', { segments: 96, rings: 64 }) / ((Math.PI * 2) / 3)).toBeCloseTo(1, 2);
    // Steiner's formula for a rounded box.
    const [a, r] = [1.6, 0.2];
    expect(v('rounded_cube', { bevel: r, bevelSegments: 16 }) / (a ** 3 + 6 * a * a * r + 3 * Math.PI * r * r * a + (4 / 3) * Math.PI * r ** 3)).toBeCloseTo(1, 3);
  });

  it('spirals up with treads of the right height', () => {
    const steps = 16;
    const mesh = createPrimitive('spiral_stairs', { steps, turn: 720, innerRadius: 0.1, width: 0.9 });
    expectSolid(mesh);
    expect(size(mesh)[1]).toBeCloseTo(steps * 0.175, 6);
    const treads = new Set(mesh.faces.filter((f) => faceVector(mesh, f)[1] > 1e-6).map((f) => (mesh.positions[f[0] * 3 + 1] + (steps * 0.175) / 2).toFixed(4)));
    expect([...treads].sort()).toEqual(Array.from({ length: steps }, (_, i) => ((i + 1) * 0.175).toFixed(4)).sort());
    expectSolid(createPrimitive('spiral_stairs', { steps: 1, turn: 60 }));
    expect(() => createPrimitive('spiral_stairs', { steps: 3, turn: 360 })).toThrow(/at most 90/);
    expect(() => createPrimitive('spiral_stairs', { innerRadius: 0 })).toThrow(/greater than 0/);
  });

  it('makes a grid of upward quads', () => {
    const mesh = createPrimitive('grid', { dimensions: [3, 1, 2], cellsX: 3, cellsZ: 4 });
    expect(mesh.faces).toHaveLength(12);
    expect(mesh.positions).toHaveLength(60);
    expect(size(mesh)).toEqual([3, 0, 2]);
    expect(mesh.faces.every((f) => faceVector(mesh, f)[1] > 0)).toBe(true);
    expect(meshSurface(mesh)).toEqual({ closed: false, area: 6 });
  });

  it('refuses impossible measures', () => {
    expect(() => createPrimitive('rounded_cube', { size: 0.1, bevel: 0.1 })).toThrow(/smaller than half/);
    expect(() => createPrimitive('pipe', { innerRadius: 1, outerRadius: 1 })).toThrow(/innerRadius/);
    expect(() => createPrimitive('arch', { width: 1, rise: 0.8 })).toThrow(/half circle/);
  });
});
