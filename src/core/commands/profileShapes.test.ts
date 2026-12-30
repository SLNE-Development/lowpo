import { beforeEach, describe, expect, it } from 'vitest';
import { memoryBatch } from '../batch/testing';
import { expectSolid } from '../mesh/solidTesting';
import { testContext } from './testContext';

let t: ReturnType<typeof testContext>;
beforeEach(() => {
  t = testContext({ batch: memoryBatch({ 'C:/a/logo.svg': '<svg width="10cm" viewBox="0 0 100 50"><path d="M0 0H100V50H0ZM20 10V40H80V10Z"/><line x1="0" x2="5"/></svg>' }) });
});

describe('scene.add_sweep', () => {
  it('lays a skirting along two walls', async () => {
    const r = await t.run('scene.add_sweep', { points: [[1, 0, 5], [4, 0, 5], [4, 0, 2]], profile: { type: 'skirting', width: 0.02, height: 0.08, radius: 0.01, anchor: 'bottom_left' }, name: 'Leiste' });
    expect(r).toMatchObject({ name: 'Leiste', transform: { position: [1, 0, 5] }, closed: true, length: 6 });
    // Seen along +X, right is +Z: the leaf stands between z = 5 and 5.02.
    expect(r.bounds.min).toEqual([1, 0, 2]);
    expect(r.bounds.max).toEqual([4.02, 0.08, 5.02]);
    expectSolid(t.object(r.id).mesh);
    expect(t.object(r.id)).toMatchObject({ smooth: true, autoSmooth: 30 });
    expect(t.state.selection).toEqual([r.id]);
    await t.run('history.undo');
    expect(t.state.order).toEqual([]);
  });

  it('twists, tapers and takes SVG and open profiles', async () => {
    const base = { points: [[0, 0, 0], [0, 0, -1], [0, 0, -2]] };
    const a = await t.run('scene.add_sweep', { ...base, profile: { type: 'rect', width: 0.2, height: 0.1 }, twist: 90, endScale: 0.5 });
    const end = t.object(a.id).mesh.positions.slice(-12);
    const xs = end.filter((_, i) => i % 3 === 0);
    expect(Math.max(...xs) - Math.min(...xs)).toBeCloseTo(0.05, 6);
    const ring = await t.run('scene.add_sweep', { points: [[0, 0, 0], [3, 0, 0], [3, 0, 3], [0, 0, 3]], closed: true, twist: 360, cornerRadius: 0.5, profile: { type: 'circle', width: 0.1 } });
    expectSolid(t.object(ring.id).mesh);
    const svg = await t.run('scene.add_sweep', { ...base, profile: { type: 'svg', path: 'M0 0H10V10H0ZM20 0H30V10H20Z' } });
    expect(svg.volume).toBeCloseTo(2 * 0.01 * 2, 6);
    const wall = await t.run('scene.add_sweep', { ...base, profile: { type: 'line', points: [[0, 0], [0, 1], [1, 1]], thickness: 0.1 } });
    expect(wall.volume).toBeCloseTo((1 + 1) * 0.1 * 2, 6);
    const sheet = await t.run('scene.add_sweep', { ...base, profile: { type: 'line', points: [[0, 0], [0, 1]] } });
    expect(sheet).toMatchObject({ closed: false, area: 2 });
  });

  it('changes nothing in a dry run and explains mistakes', async () => {
    const before = t.app;
    const r = await t.run('scene.add_sweep', { points: [[0, 0, 0], [1, 0, 0]], profile: {  type: 'rect' }, dryRun: true });
    expect(r).toMatchObject({ dryRun: true, volume: 0.01 });
    expect(r.id).toBeUndefined();
    expect(t.app).toBe(before);
    await expect(t.run('scene.add_sweep', { profile: { type: 'rect' } })).rejects.toThrow(/either points or curveId/);
    await expect(t.run('scene.add_sweep', { points: [[0, 0, 0], [1, 0, 0]], profile: {} })).rejects.toThrow(/needs points/);
    await expect(t.run('scene.add_sweep', { points: [[0, 0, 0], [1, 0, 0]], profile: { type: 'rect', holes: [[[0, 0], [1, 0], [1, 1]]] } })).rejects.toThrow(/does not belong/);
    await expect(t.run('scene.add_sweep', { points: [[0, 0, 0], [1, 0, 0], [1, 0, 1]], closed: true, endScale: 2, profile: { type: 'rect' } })).rejects.toThrow(/closed path/);
    expect(t.app).toBe(before);
  });
});

describe('scene.add_lathe and scene.add_loft', () => {
  it('turns a vase with a smooth profile', async () => {
    const r = await t.run('scene.add_lathe', { profile: [[0, 0], [0.1, 0], [0.15, 0.2], [0.06, 0.35], [0.08, 0.4]], smoothProfile: 6, position: [1, 0, 0], materialId: null });
    expectSolid(t.object(r.id).mesh);
    expect(r.bounds.max[1]).toBeCloseTo(0.4, 6);
    expect(r.closed).toBe(true);
  });

  it('builds a hull from placed profiles and a tip', async () => {
    const r = await t.run('scene.add_loft', {
      sections: [
        { points: [[0, 0, -2]] },
        { profile: { type: 'rect', width: 1, height: 1 }, position: [0, 0, 0] },
        { profile: { type: 'circle', width: 1, segments: 24 }, position: [0, 0, 2], scale: 0.5 },
      ],
      steps: 4,
    });
    expectSolid(t.object(r.id).mesh);
    expect(r.bounds.size[2]).toBeCloseTo(4, 6);
    await expect(t.run('scene.add_loft', { sections: [{}, {}] })).rejects.toThrow(/Section 0/);
  });
});

describe('scene.add_extrusion', () => {
  it('cuts holes and lies on the floor', async () => {
    const r = await t.run('scene.add_extrusion', { points: [[0, 0], [2, 0], [2, 1], [0, 1]], holes: [[[0.5, 0.25], [1, 0.25], [1, 0.75], [0.5, 0.75]]], depth: 0.2, plane: 'floor' });
    expect(r).toMatchObject({ shapes: 1, holes: 1, volume: 0.35 });
    expect(r.bounds).toMatchObject({ min: [0, 0, -1], max: [2, 0.2, 0] });
    expectSolid(t.object(r.id).mesh, 0.35);
    const side = await t.run('scene.add_extrusion', { points: [[0, 0], [2, 0], [2, 1], [0, 1]], plane: 'side', depth: 0.5 });
    expect(side.bounds).toMatchObject({ min: [0, 0, -2], max: [0.5, 1, 0] });
    expectSolid(t.object(side.id).mesh, 1);
  });

  it('reads an SVG file in its physical size', async () => {
    const r = await t.run('scene.add_extrusion', { file: 'C:/a/logo.svg', depth: 0.01, anchor: 'center' });
    expect(r.metersPerSvgUnit).toBe(0.001);
    expect(r.bounds.size[0]).toBeCloseTo(0.1, 9);
    expect(r.volume).toBeCloseTo((0.1 * 0.05 - 0.06 * 0.03) * 0.01, 9);
    expect(r.warnings[0]).toMatch(/line/);
    expectSolid(t.object(r.id).mesh);
    await expect(t.run('scene.add_extrusion', { file: 'C:/a/logo.png' })).rejects.toThrow(/not an .svg/);
    await expect(t.run('scene.add_extrusion', {})).rejects.toThrow(/either path/);
  });
});
