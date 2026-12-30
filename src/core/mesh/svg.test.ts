import { describe, expect, it } from 'vitest';
import { shapeArea } from './outline2d';
import { svgShapes } from './profiles2d';
import { flattenPath, parseSvg, parseTransform } from './svg';

const area = async (text: string, options = {}) => (await svgShapes(text, { scale: 1, ...options })).shapes.reduce((sum, s) => sum + shapeArea(s), 0);

describe('SVG path data', () => {
  it('reads every line command, absolute and relative', () => {
    expect(flattenPath('M1 2 3 4 l1-1H9h-2V8v.5.5z', 0.1)[0]).toEqual({
      points: [[1, 2], [3, 4], [4, 3], [9, 3], [7, 3], [7, 8], [7, 8.5], [7, 9]],
      closed: true,
    });
    const two = flattenPath('m1 1h1v1z m5 5h1v1z', 0.1);
    expect(two.map((s) => s.points[0])).toEqual([[1, 1], [6, 6]]);
  });

  it('follows Bézier curves and arcs within the tolerance', () => {
    // A circle of radius 10 from four cubic curves, from arcs with packed flags, and from smooth ones.
    const k = 5.5228475;
    const cubic = `M10 0C10 ${k} ${k} 10 0 10S-10 ${k} -10 0S${-k} -10 0 -10S10 ${-k} 10 0Z`;
    const arcs = 'M10 0a10 10 0 01-20 0a10 10 0 0120 0z';
    for (const path of [cubic, arcs]) {
      const points = flattenPath(path, 0.01)[0].points;
      expect(points.length).toBeGreaterThan(30);
      expect(points.length).toBeLessThan(200);
      for (const [x, y] of points) expect(Math.abs(Math.hypot(x, y) - 10)).toBeLessThan(0.01);
      for (let i = 1; i < points.length; i++) {
        const middle = Math.hypot((points[i][0] + points[i - 1][0]) / 2, (points[i][1] + points[i - 1][1]) / 2);
        expect(10 - middle).toBeLessThan(0.02);
      }
    }
    // Quadratic: the middle of the curve is known.
    const quad = flattenPath('M0 0Q5 10 10 0T20 0', 0.001)[0].points;
    expect(Math.max(...quad.map((p) => p[1]))).toBeCloseTo(5, 2);
    expect(Math.min(...quad.map((p) => p[1]))).toBeCloseTo(-5, 2);
    // The large arc goes the long way round.
    expect(Math.max(...flattenPath('M0 0A5 5 0 1 0 5 5', 0.01)[0].points.map((p) => p[1]))).toBeCloseTo(10, 1);
  });

  it('names what is wrong with a path', () => {
    expect(() => flattenPath('L1 1', 1)).toThrow(/start with a move/);
    expect(() => flattenPath('M1 1L1', 1)).toThrow(/number is expected/);
    expect(() => flattenPath('M1 1A1 1 0 2 0 1 1', 1)).toThrow(/flag/);
    expect(() => flattenPath('M1 1B2 2', 1)).toThrow(/Unknown SVG path command/);
  });
});

describe('SVG files', () => {
  it('combines nested transforms, use, basic shapes and styles', async () => {
    const svg = `<?xml version="1.0"?><!DOCTYPE svg [<!ENTITY a "b">]><!-- <rect width="999" height="999"/> -->
      <svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" viewBox="0 0 100 100" width="50mm">
        <defs><rect id="box" width="10" height="5"/></defs>
        <g transform="translate(10,20)"><g transform="scale(2) rotate(90)"><use xlink:href="#box" x="1"/></g></g>
        <g fill="none"><path d="M0 0H50V50Z"/><path style="fill:#f00" d="M60 60H70V70H60Z"/></g>
        <rect x="80" y="80" width="10" height="10" display="none"/>
        <text x="1" y="2">Hi</text>
      </svg>`;
    const drawing = parseSvg(svg);
    expect(drawing.outlines).toHaveLength(2);
    expect(drawing.metersPerUnit).toBeCloseTo(0.0005, 12);
    const xs = drawing.outlines[0].contours[0].map((p) => p.map((v) => +v.toFixed(6) + 0));
    // (x, y) in the box -> 2 * (-y, x) + (10, 20).
    expect(xs).toEqual([[10, 22], [10, 42], [0, 42], [0, 22]]);
    expect(drawing.skipped).toEqual(['1 x path without a fill', '1 x text']);
    const read = await svgShapes(svg);
    expect(read.scale).toBeCloseTo(0.0005, 12);
    expect(read.warnings[0]).toMatch(/Not read/);
    // y points up in the result.
    expect(Math.max(...read.shapes.flatMap((s) => s.outer.map((p) => p[1])))).toBeCloseTo(-22 * 0.0005, 9);
  });

  it('knows holes, both fill rules and crossing outlines', async () => {
    expect(await area('M0 0H10V10H0ZM2 2V8H8V2Z')).toBeCloseTo(64, 6);
    expect(await area('M0 0H10V10H0ZM2 2H8V8H2Z')).toBeCloseTo(100, 6);
    expect(await area('M0 0H10V10H0ZM2 2H8V8H2Z', { fillRule: 'evenodd' })).toBeCloseTo(64, 6);
    // Two crossing rectangles in one path, and overlapping elements.
    expect(await area('M0 0H10V10H0ZM5 5H15V15H5Z')).toBeCloseTo(175, 4);
    expect(await area('M0 0H10V10H0ZM5 5H15V15H5Z', { fillRule: 'evenodd' })).toBeCloseTo(150, 4);
    expect(await area('<svg><rect width="10" height="10"/><circle cx="5" cy="5" r="2"/></svg>')).toBeCloseTo(100, 4);
    const ellipse = await area('<svg><ellipse cx="3" cy="4" rx="3" ry="2"/></svg>', { tolerance: 0.001 });
    expect(ellipse).toBeCloseTo(Math.PI * 6, 1);
    const rounded = await area('<svg><rect width="10" height="10" rx="2"/></svg>', { tolerance: 0.001 });
    expect(rounded).toBeCloseTo(100 - (4 - Math.PI) * 4, 1);
  });

  it('fits a size and refuses drawings without an area', async () => {
    const { shapes } = await svgShapes('M0 0H20V10H0Z', { width: 1 });
    expect(shapeArea(shapes[0])).toBeCloseTo(0.5, 9);
    expect(shapeArea((await svgShapes('M0 0H20V10H0Z', { height: 1 })).shapes[0])).toBeCloseTo(2, 9);
    await expect(svgShapes('<svg><path fill="none" stroke="red" d="M0 0H9V9Z"/></svg>')).rejects.toThrow(/no filled outlines/);
    expect(() => parseSvg('<svg><g id="a"><use href="#a"/></g></svg>')).toThrow(/nested too deeply/);
    expect(() => parseSvg('<html></html>')).toThrow(/no <svg>/);
    expect(parseTransform('skewX(45) matrix(1 0 0 1 2 3)').map((v) => +v.toFixed(9))).toEqual([1, 0, 1, 1, 5, 3]);
  });
});
