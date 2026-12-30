import { describe, expect, it } from 'vitest';
import { archPoints, circlePoints, contourCrossing, makeShape, nestContours, polygonArea, rectPoints, roundRectPoints, shapeArea, triangulateShape, type Shape2D, type Vec2 } from './outline2d';

function areaOf(shape: Shape2D): number {
  const points = [...shape.outer, ...shape.holes.flat()];
  const triangles = triangulateShape(shape);
  // No triangle is turned around or without area, and every outline edge is used.
  for (const t of triangles) expect(polygonArea(t.map((i) => points[i]))).toBeGreaterThan(0);
  const edges = new Set(triangles.flatMap((t) => t.map((v, i) => `${v}:${t[(i + 1) % 3]}`)));
  let start = 0;
  for (const contour of [shape.outer, ...shape.holes]) {
    contour.forEach((_, i) => expect(edges.has(`${start + i}:${start + ((i + 1) % contour.length)}`)).toBe(true));
    start += contour.length;
  }
  return triangles.reduce((sum, t) => sum + polygonArea(t.map((i) => points[i])), 0);
}

describe('outlines', () => {
  it('fills a plate with several holes without new points', () => {
    const holes = [0, 1, 2, 3, 4, 5, 6, 7, 8].map((i) => circlePoints(0.3, 16, 1 + (i % 3), 1 + Math.floor(i / 3)));
    const shape = makeShape(rectPoints(0, 0, 4, 4), holes);
    expect(shape.holes.every((h) => polygonArea(h) < 0)).toBe(true);
    expect(areaOf(shape)).toBeCloseTo(16 - 9 * polygonArea(circlePoints(0.3, 16)), 9);
    expect(triangulateShape(shape)).toHaveLength(4 + 9 * 16 + 2 * 9 - 2);
  });

  it('fills concave outlines, also with collinear points and holes that touch no edge', () => {
    const comb: Vec2[] = [[0, 0], [7, 0], [7, 3], [6, 3], [6, 1], [5, 1], [5, 3], [4, 3], [4, 1], [3, 1], [3, 3], [2, 3], [2, 1], [1, 1], [1, 3], [0, 3], [0, 2], [0, 1]];
    expect(areaOf(makeShape(comb))).toBeCloseTo(7 + 4 * 2, 9);
    const frame = makeShape(rectPoints(0, 0, 3, 3), [rectPoints(0.5, 0.5, 2.5, 1), rectPoints(0.5, 1.5, 2.5, 2.5)]);
    expect(areaOf(frame)).toBeCloseTo(9 - 1 - 2, 9);
    expect(shapeArea(frame)).toBeCloseTo(6, 9);
  });

  it('accepts either direction and refuses what cannot be filled', () => {
    expect(polygonArea(makeShape([...rectPoints(0, 0, 1, 1)].reverse()).outer)).toBe(1);
    expect(() => makeShape([[0, 0], [1, 1], [1, 0], [0, 1]])).toThrow(/crosses/);
    expect(() => makeShape([[0, 0], [1, 0]])).toThrow(/at least 3 points/);
    expect(() => makeShape(rectPoints(0, 0, 1, 1), [rectPoints(2, 2, 3, 3)])).toThrow(/outside/);
    expect(() => makeShape(rectPoints(0, 0, 1, 1), [rectPoints(0.5, 0.5, 2, 0.8)])).toThrow(/crosses/);
    expect(() => makeShape(rectPoints(0, 0, 9, 9), [rectPoints(1, 1, 8, 8), rectPoints(2, 2, 3, 3)])).toThrow(/inside hole/);
    // A spike that runs back over itself.
    expect(contourCrossing([[[0, 0], [2, 0], [1, 0], [1, 1]]])).not.toBeNull();
    expect(contourCrossing([rectPoints(0, 0, 1, 1), rectPoints(1.1, 0, 2, 1)])).toBeNull();
  });

  it('nests contours by both fill rules', () => {
    const [a, b, c] = [rectPoints(0, 0, 9, 9), rectPoints(1, 1, 8, 8), rectPoints(2, 2, 3, 3)];
    const odd = nestContours([a, b, c], 'evenodd');
    expect(odd.map(shapeArea).sort((x, y) => x - y)).toEqual([1, 81 - 49]);
    expect(nestContours([a, b, c], 'nonzero').map(shapeArea)).toEqual([81]);
    expect(nestContours([a, [...b].reverse()], 'nonzero').map(shapeArea)).toEqual([81 - 49]);
  });

  it('rounds rectangles and arches', () => {
    expect(polygonArea(roundRectPoints(0, 0, 2, 1, 0.1, 1))).toBeCloseTo(2 - 4 * 0.005, 9);
    expect(roundRectPoints(0, 0, 2, 2, 5, 4)).toHaveLength(16);
    const arch = archPoints(0, 2, 1, 1, 32);
    expect(arch[0]).toEqual([2, 1]);
    expect(arch[32]).toEqual([0, 1]);
    expect(arch[16][1]).toBeCloseTo(2, 9);
    expect(() => archPoints(0, 2, 0, 1.5, 8)).toThrow(/at most 1 m/);
  });
});
