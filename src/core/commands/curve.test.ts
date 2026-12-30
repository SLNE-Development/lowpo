import { beforeEach, describe, expect, it } from 'vitest';
import { curveMarker } from '../../viewport/empties';
import { objectHash } from '../agent/hash';
import { sampleCurve } from '../curve';
import { expectSolid } from '../mesh/solidTesting';
import { parseProject, serializeProject } from '../project';
import { isMarker } from '../rig/model';
import { activeDoc } from '../state';
import type { Curve, Vec3 } from '../types';
import { addImported, projectToScene } from './importScene';
import { testContext } from './testContext';

let t: ReturnType<typeof testContext>;
beforeEach(() => {
  t = testContext();
});

const rounded = (list: readonly number[]) => list.map((v) => +v.toFixed(6) + 0);
const bend: Vec3[] = [[1, 0, 0], [2, 0, 0], [3, 1, 0], [4, 1, 2]];

describe('curve geometry', () => {
  it('passes smoothly through all points', () => {
    const curve: Curve = { kind: 'spline', closed: false, resolution: 8, points: bend.map((position) => ({ position })) };
    const { points, controls } = sampleCurve(curve);
    expect(points).toHaveLength(25);
    controls.forEach((c, i) => expect(points[c]).toEqual(bend[i]));
    // No kink: directions before and after a control point agree better than those of the polyline.
    const dir = (a: Vec3, b: Vec3) => b.map((v, i) => (v - a[i]) / Math.hypot(...b.map((w, k) => w - a[k])));
    for (const c of controls.slice(1, -1)) {
      const [d, e] = [dir(points[c - 1], points[c]), dir(points[c], points[c + 1])];
      expect(d.reduce((s, v, i) => s + v * e[i], 0)).toBeGreaterThan(0.95);
    }
  });

  it('follows Bézier handles and saves points on straight pieces', () => {
    const curve: Curve = { kind: 'bezier', closed: false, resolution: 4, points: [{ position: [0, 0, 0], out: [0, 1, 0] }, { position: [1, 0, 0], in: [0, 1, 0], out: [1, 0, 0] }, { position: [4, 0, 0], in: [-1, 0, 0] }] };
    const { points } = sampleCurve(curve);
    expect(points[2]).toEqual([0.5, 0.75, 0]);
    expect(points).toHaveLength(6);
  });
});

describe('curve commands', () => {
  it('adds a path that is drawn but has no faces, and gives it a tube and back', async () => {
    const r = await t.run('curve.add', { points: bend, name: 'Weg' });
    expect(r).toMatchObject({ kind: 'spline', surface: null, faces: 0, pointCount: 4 });
    expect(rounded(r.bounds.min)[0]).toBe(1);
    const obj = t.object('Weg');
    expect(obj.transform.position).toEqual([1, 0, 0]);
    expect(isMarker(obj)).toBe(true);
    expect(curveMarker(obj.curve!).faces.length).toBeGreaterThan(100);
    const tube = await t.run('curve.convert', { id: 'Weg', to: 'tube', radius: 0.1 });
    expectSolid(t.object('Weg').mesh);
    expect(tube.surface).toEqual({ type: 'tube', radius: 0.1, segments: 12 });
    expect(isMarker(t.object('Weg'))).toBe(false);
    await t.run('curve.convert', { id: 'Weg', to: 'path' });
    expect(t.object('Weg').mesh.faces).toEqual([]);
    await expect(t.run('curve.convert', { id: 'Weg', to: 'mesh' })).rejects.toThrow(/only a path/);
    const mesh = await t.run('curve.convert', { id: 'Weg', to: 'mesh', radius: 0.05, keepOriginal: true });
    expect(mesh.name).toBe('Weg.001');
    expect(t.object('Weg.001').curve).toBeUndefined();
    expect(t.object('Weg').curve).toBeDefined();
  });

  it('makes the mesh anew when points change, in world space, and undoes it', async () => {
    await t.run('material.create', { name: 'Stahl' });
    const { id } = await t.run('curve.add', { points: [[0, 0, 0], [2, 0, 0]], kind: 'poly', surface: { type: 'tube', radius: 0.1, segments: 8 }, materialId: 'Stahl' });
    await t.run('scene.set_transform', { items: [{ id, position: [0, 5, 0], rotation: [0, 90, 0] }] });
    const before = t.object(id);
    const r = await t.run('curve.update', { id, set: [{ index: 1, position: [0, 5, -4] }], insert: [{ index: 2, point: [0, 8, -4] }] });
    expect(r).toMatchObject({ pointCount: 3, length: 7 });
    const after = t.object(id);
    expect(after.curve!.points.map((p) => rounded(p.position))).toEqual([[0, 0, 0], [4, 0, 0], [4, 3, 0]]);
    expect(after.materialId).toBe(before.materialId);
    expectSolid(after.mesh);
    await t.run('history.undo');
    expect(t.object(id)).toEqual(before);
    const untouched = t.app;
    expect(await t.run('curve.update', { id, closed: true, points: [[0, 0, 0], [1, 0, 0], [0, 0, 1]], dryRun: true })).toMatchObject({ dryRun: true, closed: true });
    expect(t.app).toBe(untouched);
    await expect(t.run('curve.update', { id, remove: [0] })).rejects.toThrow(/at least 2/);
    await expect(t.run('curve.update', { id, remove: [7] })).rejects.toThrow(/does not exist/);
    expect(t.app).toBe(untouched);
  });

  it('takes profiles, handles, sizes and null to reset', async () => {
    const { id } = await t.run('curve.add', {
      kind: 'bezier',
      points: [{ position: [0, 0, 0], out: [1, 0, 0] }, { position: [2, 0, 2], in: [0, 0, -1], scale: 0.5, tilt: 10 }],
      surface: { type: 'profile', profile: { type: 'rect', width: 0.2, height: 0.1 } },
    });
    expectSolid(t.object(id).mesh);
    const got = await t.run('curve.get', { id });
    expect(got.points[1]).toEqual({ index: 1, position: [2, 0, 2], in: [0, 0, -1], out: [0, 0, 0], auto: ['out'], scale: 0.5, tilt: 10 });
    await t.run('curve.update', { id, set: [{ index: 1, scale: null, tilt: null, in: null }] });
    expect(t.object(id).curve!.points[1]).toEqual({ position: [2, 0, 2] });
  });

  it('gives points for an animation path and a sweep', async () => {
    const { id } = await t.run('curve.add', { points: [[0, 1, 0], [10, 1, 0]], kind: 'poly' });
    const r = await t.run('curve.points', { id, spacing: 2.4, directions: true });
    expect(r).toMatchObject({ count: 5, length: 10, points: [[0, 1, 0], [2.5, 1, 0], [5, 1, 0], [7.5, 1, 0], [10, 1, 0]] });
    expect(r.directions[2]).toEqual([1, 0, 0]);
    const cube = await t.run('scene.add_primitive', { type: 'cube' });
    await t.run('anim.follow_path', { id: cube.id, points: r.points, fromFrame: 0, toFrame: 40 });
    const sweep = await t.run('scene.add_sweep', { curveId: id, profile: { type: 'rect', width: 0.1 } });
    expect(sweep.volume).toBeCloseTo(0.1, 6);
    const ring = await t.run('curve.add', { points: [[1, 0, 0], [0, 0, -1], [-1, 0, 0], [0, 0, 1]], closed: true });
    expect((await t.run('curve.points', { id: ring.id, count: 8 })).points).toHaveLength(8);
    expect(ring.length).toBeCloseTo(2 * Math.PI, 1);
  });

  it('is saved and loaded, hashed, copied and imported', async () => {
    const path = await t.run('curve.add', { points: bend, name: 'Weg' });
    const { id } = await t.run('curve.add', { points: bend, name: 'Rohr', surface: { type: 'tube' } });
    const text = serializeProject(activeDoc(t.app));
    const loaded = parseProject(text).state;
    expect(loaded.objects[id].curve).toEqual(t.object(id).curve);
    expect(loaded.objects[path.id].curve).toEqual(t.object(path.id).curve);
    // A file may leave the mesh of a curve out.
    const raw = JSON.parse(text);
    const stripped = { ...raw, objects: raw.objects.map((o: { mesh?: unknown }) => ({ ...o, mesh: { positions: [], faces: [] } })) };
    expect(parseProject(JSON.stringify(stripped)).state.objects[id].mesh.faces).toHaveLength(t.object(id).mesh.faces.length);
    const broken = { ...raw, objects: raw.objects.map((o: object) => ({ ...o, curve: { kind: 'x' } })) };
    expect(parseProject(JSON.stringify(broken)).state.objects[id].curve).toBeUndefined();

    const hash = objectHash(t.object('Weg'));
    await t.run('curve.update', { id: 'Weg', set: [{ index: 1, tilt: 5 }] });
    expect(objectHash(t.object('Weg'))).not.toBe(hash);

    const copy = await t.run('scene.duplicate_objects', { ids: ['Rohr'] });
    expect(t.object(copy.objects[0].id).curve).toEqual(t.object('Rohr').curve);
    const { state } = addImported(testContext().state, projectToScene(t.state), 'x', { position: [0, 1, 0] });
    expect(Object.values(state.objects).filter((o) => o.curve)).toHaveLength(3);
  });

  it('drops the curve when the mesh is changed otherwise, but moves a path along', async () => {
    const { id } = await t.run('curve.add', { points: bend, surface: { type: 'tube' } });
    await t.run('scene.set_transform', { items: [{ id, scale: [2, 1, 1] }] });
    expect(t.object(id).curve).toBeDefined();
    await t.run('uv.unwrap', { id, all: true }).catch(() => undefined);
    await t.run('scene.apply_transform', { ids: [id] });
    expect(t.object(id).curve).toBeUndefined();
    const path = await t.run('curve.add', { points: bend });
    await t.run('scene.set_transform', { items: [{ id: path.id, scale: [2, 1, 1] }] });
    const before = await t.run('curve.points', { id: path.id });
    await t.run('scene.apply_transform', { ids: [path.id], position: true });
    const after = await t.run('curve.points', { id: path.id });
    expect(t.object(path.id).transform).toEqual({ position: [0, 0, 0], rotation: [0, 0, 0], scale: [1, 1, 1] });
    before.points.forEach((p: Vec3, i: number) => p.forEach((v, k) => expect(after.points[i][k]).toBeCloseTo(v, 5)));
    await t.run('scene.mirror_objects', { ids: [path.id], axis: 'x' });
    const mirrored = await t.run('curve.points', { id: t.state.activeId });
    expect(mirrored.points[0][0]).toBeCloseTo(-1, 6);
  });
});
