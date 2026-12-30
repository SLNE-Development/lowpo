import { describe, expect, it } from 'vitest';
import type { Vec3 } from '../types';
import { circlePoints, makeShape, polygonArea, rectPoints, type Vec2 } from './outline2d';
import { boundingBox } from './polymesh';
import { presetProfiles, presetShape } from './profiles2d';
import { isClosedMesh, meshSurface } from './solid';
import { expectSolid, expectUvs, faceVector, uvStretch } from './solidTesting';
import { createExtrusion, createLathe, createLoft, createSweep } from './sweep';

const rounded = (mesh: Parameters<typeof boundingBox>[0]) => {
  const b = boundingBox(mesh)!;
  return [b.min, b.max].map((v) => v.map((c) => +c.toFixed(6) + 0));
};

describe('createSweep', () => {
  const profile = { shape: makeShape(rectPoints(-0.1, 0, 0.1, 0.05)) };

  it('keeps x right and y up along a straight path', () => {
    // Along -Z, right is +X.
    const { mesh, length } = createSweep({ shape: makeShape(rectPoints(0, 0, 0.3, 0.1)) }, { points: [[0, 0, 0], [0, 0, -2]] });
    expectSolid(mesh, 0.06);
    expect(length).toBe(2);
    expect(rounded(mesh)).toEqual([[0, 0, -2], [0.3, 0.1, 0]]);
    expect(uvStretch(mesh)).toBeLessThan(1e-4);
  });

  it('mitres corners exactly: volume is area times centre line, UVs keep their size', () => {
    const { mesh, folds } = createSweep(profile, { points: [[0, 0, 0], [2, 0, 0], [2, 0, 3], [4, 0, 5]] });
    expect(folds).toEqual([]);
    expectSolid(mesh, 0.01 * (5 + Math.hypot(2, 2)));
    expect(uvStretch(mesh)).toBeLessThan(1e-4);
    // The corner at 90 degrees reaches 0.1 past the centre line on both sides.
    expect(rounded(mesh)[0][2]).toBeCloseTo(-0.1, 9);
  });

  it('closes a frame, also a tilted one, and one that climbs', () => {
    const square: Vec3[] = [[0, 0, 0], [2, 0, 0], [2, 0, 2], [0, 0, 2]];
    const { mesh } = createSweep(profile, { points: square, closed: true });
    expectSolid(mesh, 0.01 * 8);
    expect(mesh.faces).toHaveLength(16);
    const standing = createSweep(profile, { points: square.map(([x, y, z]) => [x, z, y]), closed: true });
    expectSolid(standing.mesh);
    const helix = Array.from({ length: 40 }, (_, i): Vec3 => [Math.cos(i / 4), i / 20, Math.sin(i / 4)]);
    expectSolid(createSweep(profile, { points: helix }).mesh);
    // A closed loop in space: the turn of the frame is taken back.
    const knot = Array.from({ length: 60 }, (_, i): Vec3 => {
      const t = (i / 60) * 2 * Math.PI;
      return [Math.sin(t) + 2 * Math.sin(2 * t), Math.cos(t) - 2 * Math.cos(2 * t), -Math.sin(3 * t)];
    });
    expectSolid(createSweep(profile, { points: knot, closed: true }, { frame: 'minimal' }).mesh);
  });

  it('goes straight up and carries holes, twist and size', () => {
    const tube = { shape: makeShape(circlePoints(0.5, 24), [circlePoints(0.4, 24)]) };
    const area = polygonArea(circlePoints(0.5, 24)) - polygonArea(circlePoints(0.4, 24));
    expectSolid(createSweep(tube, { points: [[0, 0, 0], [0, 3, 0]] }).mesh, area * 3);
    // x of the profile points to +X on the way up.
    const up = createSweep({ shape: makeShape(rectPoints(0, 0, 0.3, 0.1)) }, { points: [[0, 0, 0], [0, 1, 0]] }).mesh;
    expect(rounded(up)[1][0]).toBeCloseTo(0.3, 9);
    // Half the size at the end: a cone frustum, volume h/3 (A + B + sqrt(AB)).
    const cone = createSweep({ shape: makeShape(rectPoints(-1, -1, 1, 1)) }, { points: [[0, 0, 0], [3, 0, 0]], scales: [[1, 1], [0.5, 0.5]] }).mesh;
    expectSolid(cone, (3 / 3) * (4 + 1 + 2));
    const points = Array.from({ length: 91 }, (_, i): Vec3 => [i / 30, 0, 0]);
    const twisted = createSweep({ shape: makeShape(rectPoints(-0.5, -0.1, 0.5, 0.1)) }, { points, twists: points.map((_, i) => i) }).mesh;
    expectSolid(twisted, 0.6, 1);
    // Clockwise seen along the path: at 90 degrees the profile's right side points down.
    const end = twisted.positions.slice(-12);
    expect(end[4]).toBeCloseTo(-0.5, 6);
  });

  it('rounds corners and reports folds', () => {
    const path: Vec3[] = [[0, 0, 0], [2, 0, 0], [2, 0, 2]];
    const round = createSweep(profile, { points: path }, { cornerRadius: 0.5, cornerSegments: 16 });
    expect(round.length).toBeCloseTo(3 + (Math.PI / 2) * 0.5, 2);
    expectSolid(round.mesh, round.length * 0.01, 4);
    const tight = createSweep({ shape: makeShape(rectPoints(-1, -1, 1, 1)) }, { points: [[0, 0, 0], [2, 0, 0], [2, 0, 0.2], [-1, 0, 0.2]] });
    expect(tight.folds).toEqual([1]);
  });

  it('makes sheets from open lines and shells without caps', () => {
    const sheet = createSweep({ line: [[0, 0], [0, 1]] }, { points: [[0, 0, 0], [3, 0, 0]] }).mesh;
    expect(sheet.faces).toHaveLength(1);
    expect(meshSurface(sheet)).toEqual({ closed: false, area: 3 });
    expect(createSweep(profile, { points: [[0, 0, 0], [1, 0, 0]] }, { caps: false }).mesh.faces).toHaveLength(4);
  });

  it('fits UVs into 0..1 or leaves them out', () => {
    const { mesh } = createSweep(profile, { points: [[0, 0, 0], [2, 0, 0], [2, 0, 3]] }, { uv: 'unit' });
    expectUvs(mesh);
    expect(Math.max(...mesh.uvs!.flat())).toBeLessThanOrEqual(1.1);
    expect(createSweep(profile, { points: [[0, 0, 0], [2, 0, 0]] }, { uv: 'none' }).mesh.uvs).toBeUndefined();
  });

  it('refuses impossible paths', () => {
    expect(() => createSweep(profile, { points: [[0, 0, 0], [1, 0, 0], [0, 0, 0]] })).toThrow(/turns back/);
    expect(() => createSweep(profile, { points: [[1, 1, 1], [1, 1, 1]] })).toThrow(/at least 2 different/);
    expect(() => createSweep(profile, { points: [[0, 0, 0], [0, 1, 0]] }, { frame: 'upright' })).toThrow(/upright/);
    expect(() => createSweep(profile, { points: [[0, 0, 0], [0, 1, 0]], twists: [1] })).toThrow(/one entry per point/);
  });

  it('sweeps every ready-made profile', () => {
    for (const type of presetProfiles) {
      const shape = presetShape(type, { width: 0.2, height: 0.12, thickness: 0.02, radius: 0.03, segments: 16 });
      const box = [shape.outer.map((p) => p[0]), shape.outer.map((p) => p[1])].map((v) => [Math.min(...v), Math.max(...v)].map((c) => +c.toFixed(9) + 0));
      expect(box).toEqual([[0, 0.2], [0, 0.12]]);
      expectSolid(createSweep({ shape }, { points: [[0, 0, 0], [1, 0, 0], [1, 0, 1]] }).mesh);
    }
    expect(() => presetShape('u', { width: 0.1, height: 0.1, thickness: 0.06, radius: 0, segments: 8 })).toThrow(/thickness/);
  });
});

describe('createLathe', () => {
  const exact = (n: number) => (n / 2) * Math.sin((2 * Math.PI) / n);

  it('turns a rectangle into a cylinder whatever the direction', () => {
    const line: Vec2[] = [[1, 0], [1, 2]];
    for (const points of [line, [...line].reverse()]) {
      const mesh = createLathe(points, { segments: 32 });
      expectSolid(mesh, exact(32) * 2);
      expect(mesh.faces).toHaveLength(32 * 3);
      expect(mesh.positions.length / 3).toBe(66);
    }
  });

  it('makes vessels, rings and slices', () => {
    // A cup with a wall: outside up, inside down.
    const cup = createLathe([[0, 0], [0.5, 0], [0.5, 1], [0.4, 1], [0.4, 0.1], [0, 0.1]], { segments: 24 });
    expectSolid(cup, exact(24) * (0.25 * 1 - 0.16 * 0.9));
    const ring = createLathe([[2, 0], [3, 0], [3, 0.5], [2, 0.5]], { profileClosed: true, segments: 48 });
    expectSolid(ring, exact(48) * (9 - 4) * 0.5);
    for (const points of [[[0, 0], [1, 0], [1, 1], [0, 1]], [[2, 0], [3, 0], [3, 1], [2, 1]]] as Vec2[][]) {
      const slice = createLathe(points, { angle: 90, segments: 8, profileClosed: points[0][0] > 0 });
      expectSolid(slice, (exact(32) / 4) * (points[1][0] ** 2 - points[0][0] ** 2));
      expect(rounded(slice)[0][2]).toBeCloseTo(-points[1][0], 6);
    }
    // Without caps it stays open.
    expect(isClosedMesh(createLathe([[1, 0], [1, 1]], { caps: false }))).toBe(false);
  });

  it('gives UVs in meters and in 0..1', () => {
    const mesh = createLathe([[1, 0], [1, 2]], { segments: 64 });
    expect(uvStretch(mesh)).toBeLessThan(0.002);
    const unit = createLathe([[0.2, 0], [1, 0.5], [0.3, 2]], { uv: 'unit' });
    expectSolid(unit);
    const values = unit.uvs!.flat();
    expect(Math.min(...values)).toBeGreaterThanOrEqual(0);
    expect(Math.max(...values)).toBeLessThanOrEqual(1);
  });

  it('refuses profiles across or on the axis', () => {
    expect(() => createLathe([[-1, 0], [1, 1]])).toThrow(/negative radius/);
    expect(() => createLathe([[0, 0], [0, 1]])).toThrow(/on the axis/);
  });
});

describe('createLoft', () => {
  const ring = (z: number, r: number, n = 4, from = 0): Vec3[] => circlePoints(r, n).map(([x, y], i, all) => [all[(i + from) % n][0] + 0 * x * y, all[(i + from) % n][1], z]);
  const box = (z: number, w: number, h: number): Vec3[] => [[-w, -h, z], [w, -h, z], [w, h, z], [-w, h, z]];

  it('joins equal sections, in either direction and winding', () => {
    for (const sections of [[box(0, 1, 1), box(3, 1, 1)], [box(3, 1, 1), box(0, 1, 1)], [[...box(0, 1, 1)].reverse(), box(3, 1, 1)]]) expectSolid(createLoft(sections), 12);
    expectSolid(createLoft([box(0, 1, 1), box(3, 0.5, 0.5)]), 7);
  });

  it('lines up sections that start elsewhere', () => {
    const a = createLoft([ring(0, 1, 8), ring(1, 1, 8, 3)]);
    expectSolid(a, polygonArea(circlePoints(1, 8)));
    const twisted = createLoft([ring(0, 1, 8), ring(1, 1, 8, 3)], { align: false });
    expect(meshSurface(twisted).volume!).toBeLessThan(meshSurface(a).volume!);
  });

  it('matches different numbers of points and ends in tips', () => {
    const mesh = createLoft([box(0, 1, 1), ring(2, 1, 32)]);
    expectSolid(mesh);
    // All corners of both sections are there.
    const corners = new Set(Array.from({ length: mesh.positions.length / 3 }, (_, i) => mesh.positions.slice(i * 3, i * 3 + 3).map((v) => v.toFixed(5)).join()));
    for (const p of [...box(0, 1, 1), ...ring(2, 1, 32)]) expect(corners.has(p.map((v) => (v + 0).toFixed(5).replace('-0.00000', '0.00000')).join())).toBe(true);
    expectSolid(createLoft([[[0, 0, -1]], box(0, 1, 1), [[0, 0, 1]]]), (4 * 2) / 3);
  });

  it('smooths, closes to a ring and refuses nonsense', () => {
    const smooth = createLoft([ring(0, 0.2, 16), ring(1, 1, 16), ring(2, 0.2, 16)], { steps: 8 });
    expectSolid(smooth);
    expect(smooth.faces).toHaveLength(16 * 16 + 2);
    const torus = Array.from({ length: 12 }, (_, i): Vec3[] => {
      const a = (i / 12) * 2 * Math.PI;
      return circlePoints(0.3, 8).map(([x, y]) => [(2 + x) * Math.cos(a), y, (2 + x) * Math.sin(a)]);
    });
    const closed = createLoft(torus, { closed: true });
    expectSolid(closed);
    expect(closed.faces).toHaveLength(96);
    expect(() => createLoft([box(0, 1, 1)])).toThrow(/at least 2/);
    expect(() => createLoft([box(0, 1, 1), [[0, 0, 1]], box(2, 1, 1)])).toThrow(/single point/);
    expect(() => createLoft([box(0, 1, 1), [[0, 0, 1], [1, 0, 1]]])).toThrow(/at least 3/);
  });
});

describe('createExtrusion', () => {
  it('makes closed plates with holes', () => {
    const mesh = createExtrusion([makeShape(rectPoints(0, 0, 2, 1), [circlePoints(0.2, 12, 1, 0.5)])], 0.1);
    expectSolid(mesh, (2 - polygonArea(circlePoints(0.2, 12))) * 0.1);
    expect(uvStretch(mesh)).toBeLessThan(1e-3);
    expect(faceVector(mesh, mesh.faces[0])[1]).toBeLessThan(0);
    expectSolid(createExtrusion([makeShape(rectPoints(0, 0, 1, 1)), makeShape(rectPoints(2, 0, 3, 1))], 1), 2);
  });
});
