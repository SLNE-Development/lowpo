import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { animatedState } from '../animation';
import { looseParts } from '../mesh/decimate';
import { pickFaces } from '../mesh/faceMaterials';
import { boundingBox } from '../mesh/polymesh';
import { createPrimitive } from '../mesh/primitives';
import { remesh } from '../mesh/remesh';
import { evaluateObject, evaluateWithShapes, initModifiers } from '../modifiers/evaluate';
import { isClosedManifold, volume } from '../modifiers/testing';
import { parseProject, serializeProject } from '../project';
import { activeDoc, createAppState, withDoc } from '../state';
import type { AppState, PolyMesh, SceneObject, Services, Vec3 } from '../types';
import { commandsById } from '.';
import { runCommand, type CommandContext } from './registry';

let app: AppState;
const services: Services = { viewport: null, exporter: null };
const ctx: CommandContext = {
  get: () => app,
  set: (update) => {
    app = update(app);
  },
  services,
};
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const run = async (id: string, params?: unknown): Promise<any> => runCommand(commandsById.get(id)!, ctx, params);
const state = () => activeDoc(app).state;
const meshOf = (id: string) => state().objects[id].mesh;
const box = (mesh: PolyMesh) => boundingBox(mesh)!;
const at = (mesh: PolyMesh, v: number): Vec3 => [mesh.positions[v * 3], mesh.positions[v * 3 + 1], mesh.positions[v * 3 + 2]];

beforeAll(() => initModifiers());
beforeEach(() => {
  app = createAppState();
});

async function add(mesh: PolyMesh, more: Partial<SceneObject> = {}, name = 'Form'): Promise<string> {
  const { id } = await run('scene.add_primitive', { type: 'cube', name });
  const doc = activeDoc(app);
  app = withDoc(app, { ...doc, state: { ...doc.state, objects: { ...doc.state.objects, [id]: { ...doc.state.objects[id], ...more, mesh } } } });
  return id;
}

/** A plate of n x n quads, 1 m wide, facing up. */
function plate(n = 20): PolyMesh {
  const positions: number[] = [];
  const faces: number[][] = [];
  for (let j = 0; j <= n; j++) for (let i = 0; i <= n; i++) positions.push(i / n - 0.5, 0, 0.5 - j / n);
  for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) faces.push([0, 1, n + 2, n + 1].map((d) => j * (n + 1) + i + d));
  return { positions, faces };
}

const heights = (mesh: PolyMesh) => mesh.positions.filter((_, i) => i % 3 === 1);

describe('mesh.remesh', () => {
  it('makes a closed skin of even squares and keeps the volume, UVs and weights', async () => {
    const cube = createPrimitive('cube');
    const mesh: PolyMesh = { ...cube, uvs: cube.uvs ?? cube.faces.map(() => [0, 0, 1, 0, 1, 1, 0, 1]), sharp: [[0, 1]], weights: { bones: ['a', 'b'], vertices: Array.from({ length: 8 }, (_, v) => [v < 4 ? 0 : 1, 1]) } };
    const id = await add(mesh, { transform: { position: [1, 2, 3], rotation: [0, 0, 0], scale: [2, 1, 1] } });
    const before = state();
    const dry = await run('mesh.remesh', { ids: [id], size: 0.1, dryRun: true });
    expect(state()).toBe(before);
    const out = await run('mesh.remesh', { ids: [id], size: 0.1 });
    expect(out.objects).toEqual(dry.objects);
    const next = meshOf(id);
    expect(next.faces.every((face) => face.length === 4)).toBe(true);
    expect(isClosedManifold(next)).toBe(true);
    expect(volume(next)).toBeCloseTo(volume(cube), 2);
    // Measured in meters although the object is stretched.
    expect(out.objects[0].edgeLength).toBeGreaterThan(0.085);
    expect(out.objects[0].edgeLength).toBeLessThan(0.115);
    expect(out.objects[0].maxDeviation).toBeLessThan(0.01);
    expect(next.uvs).toHaveLength(next.faces.length);
    // Without a skin the document drops weights, so the data itself is looked at.
    const { weights, positions } = remesh(mesh, { faces: 'quads', size: 0.2, sharpAngle: 40, smooth: 5 }).mesh;
    expect(weights!.vertices).toHaveLength(positions.length / 3);
    for (const list of weights!.vertices) expect(list.filter((_, i) => i % 2 === 1).reduce((a, b) => a + b, 0)).toBeCloseTo(1, 9);
    expect(out.warnings[0]).toMatch(/1 sharp edges were lost/);
    await run('history.undo');
    expect(meshOf(id)).toBe(before.objects[id].mesh);
  });

  it('reaches a number of faces, leaves open edges open with triangles, and explains what it needs', async () => {
    const id = await add(plate(4));
    const { objects } = await run('mesh.remesh', { ids: [id], faces: 'triangles', count: 800 });
    expect(objects[0].faces).toBeGreaterThan(600);
    expect(objects[0].faces).toBeLessThan(1050);
    expect(box(meshOf(id)).min[0]).toBeCloseTo(-0.5, 6);
    expect(heights(meshOf(id)).every((y) => Math.abs(y) < 1e-9)).toBe(true);
    await expect(run('mesh.remesh', { ids: [id], size: 0.1, count: 5 })).rejects.toThrow();
    await expect(run('mesh.remesh', { ids: [id] })).rejects.toThrow(/either size/);
  });
});

describe('sculpt.stroke', () => {
  it('draws and dents by the given height, only within the radius', async () => {
    const id = await add(plate(), { transform: { position: [10, 0, 0], rotation: [0, 0, 0], scale: [1, 1, 1] } });
    const before = state();
    const p = { id, brush: 'draw', points: [[10, 0.02, 0]], radius: 0.2, strength: 0.05 };
    const dry = await run('sculpt.stroke', { ...p, dryRun: true });
    expect(state()).toBe(before);
    const out = await run('sculpt.stroke', p);
    expect(out.moved).toBe(dry.moved);
    expect(out.largestMove).toBeCloseTo(0.05, 6);
    const mesh = meshOf(id);
    expect(Math.max(...heights(mesh))).toBeCloseTo(0.05, 6);
    for (let v = 0; v < mesh.positions.length / 3; v++) {
      const [x, y, z] = at(mesh, v);
      if (Math.hypot(x, z) >= 0.2) expect(y).toBe(0);
    }
    expect(mesh.faces).toBe(before.objects[id].mesh.faces);
    await run('sculpt.stroke', { ...p, brush: 'dent' });
    expect(Math.max(...heights(meshOf(id)).map(Math.abs))).toBeLessThan(0.012);
    await run('history.undo');
    await run('history.undo');
    expect(meshOf(id)).toBe(before.objects[id].mesh);
  });

  it('grabs, mirrored, and leaves the other side of a gap alone', async () => {
    const top = plate();
    const both: PolyMesh = { positions: [...top.positions, ...top.positions.map((v, i) => (i % 3 === 1 ? 0.02 : v))], faces: [...top.faces, ...top.faces.map((f) => f.map((v) => v + 441))] };
    const id = await add(both);
    await run('sculpt.stroke', { id, brush: 'grab', points: [[0.3, 0.02, 0], [0.3, 0.12, 0]], radius: 0.15, mirror: 'x' });
    const y = heights(meshOf(id));
    expect(y.slice(0, 441).every((v) => v === 0)).toBe(true);
    expect(Math.max(...y)).toBeCloseTo(0.12, 6);
    for (let j = 0; j <= 20; j++) for (let i = 0; i <= 20; i++) expect(y[441 + j * 21 + i]).toBeCloseTo(y[441 + j * 21 + 20 - i], 9);
  });

  it('inflates a ball outwards, also in a mirrored object, and never opens double vertices', async () => {
    const ball = createPrimitive('uv_sphere', { segments: 24 });
    let n = 0;
    const split: PolyMesh = { positions: ball.faces.flatMap((face) => face.flatMap((v) => at(ball, v))), faces: ball.faces.map((face) => face.map(() => n++)) };
    for (const scale of [[1, 1, 1], [-1, 1, 1]] as Vec3[]) {
      const id = await add(split, { transform: { position: [0, 0, 0], rotation: [0, 0, 0], scale } });
      await run('sculpt.stroke', { id, brush: 'inflate', points: [[scale[0], 0, 0]], radius: 0.5, strength: 0.1 });
      const { min, max } = box(meshOf(id));
      expect(max[0]).toBeGreaterThan(1.09);
      expect(min[0]).toBeCloseTo(-1, 2);
      const places = new Set(Array.from({ length: n }, (_, v) => at(meshOf(id), v).map((x) => x.toFixed(9)).join()));
      expect(places.size).toBe(ball.positions.length / 3);
    }
  });

  it('smooths and flattens bumps', async () => {
    const bumpy = plate();
    const rough: PolyMesh = { ...bumpy, positions: bumpy.positions.map((v, i) => (i % 3 === 1 ? Math.sin(i * 1.3) * 0.02 : v)) };
    const spread = (mesh: PolyMesh) => {
      let sum = 0;
      for (let v = 0; v < 441; v++) if (Math.hypot(at(mesh, v)[0], at(mesh, v)[2]) < 0.2) sum += at(mesh, v)[1] ** 2;
      return sum;
    };
    for (const brush of ['smooth', 'flatten']) {
      const id = await add(rough);
      await run('sculpt.stroke', { id, brush, points: [[-0.1, 0, 0], [0.1, 0, 0]], radius: 0.4, strength: 1 });
      expect(spread(meshOf(id))).toBeLessThan(spread(rough) * 0.25);
    }
  });

  it('says what is wrong', async () => {
    const id = await add(createPrimitive('cube'));
    await expect(run('sculpt.stroke', { id, brush: 'draw', points: [[0, 1, 0]], radius: 0.1 })).rejects.toThrow(/No vertex.*mesh\.remesh/);
    await expect(run('sculpt.stroke', { id, brush: 'grab', points: [[0, 1, 0]], radius: 3 })).rejects.toThrow(/2 points/);
    await expect(run('sculpt.stroke', { id, brush: 'smooth', points: [[0, 1, 0]], radius: 3, strength: 2 })).rejects.toThrow(/0 to 1/);
  });
});

describe('mesh.soft_transform', () => {
  it('moves the centre in full and fades out, in world space', async () => {
    const id = await add(plate(), { transform: { position: [0, 0, 0], rotation: [0, 90, 0], scale: [2, 2, 2] } });
    const out = await run('mesh.soft_transform', { id, center: [0, 0, 0], radius: 0.5, translate: [0, 0.4, 0], falloff: 'linear' });
    expect(out.largestMove).toBeCloseTo(0.4, 6);
    const mesh = meshOf(id);
    for (let v = 0; v < 441; v++) {
      const [x, y, z] = at(mesh, v);
      expect(y).toBeCloseTo(0.2 * Math.max(0, 1 - (Math.hypot(x, z) * 2) / 0.5), 9);
    }
  });

  it('turns with a falloff without shrinking, and mirrors the turn', async () => {
    const id = await add(plate());
    await run('mesh.soft_transform', { id, center: [0.25, 0, 0], radius: 0.2, rotate: [0, 90, 0], mirror: 'x' });
    const mesh = meshOf(id);
    const flat = plate();
    for (let v = 0; v < 441; v++) {
      const r = (m: PolyMesh) => Math.hypot(at(m, v)[0] - Math.sign(at(flat, v)[0]) * 0.25, at(m, v)[2]);
      if (r(flat) < 0.2) expect(r(mesh)).toBeCloseTo(r(flat), 9);
      const [j, i] = [Math.floor(v / 21), v % 21];
      const other = at(mesh, j * 21 + 20 - i);
      expect(at(mesh, v)[0]).toBeCloseTo(-other[0], 9);
      expect(at(mesh, v)[2]).toBeCloseTo(other[2], 9);
    }
  });

  it('takes vertices, and refuses incomplete calls', async () => {
    const id = await add(plate());
    const out = await run('mesh.soft_transform', { id, vertices: [0], radius: 0.01, scale: [1, 1, 1], translate: [0, 1, 0] });
    expect(out.moved).toBe(1);
    expect(at(meshOf(id), 0)[1]).toBe(1);
    await expect(run('mesh.soft_transform', { id, radius: 1, translate: [0, 1, 0] })).rejects.toThrow(/either center/);
    await expect(run('mesh.soft_transform', { id, vertices: [9999], radius: 1, translate: [0, 1, 0] })).rejects.toThrow(/does not exist/);
  });
});

describe('shape keys', () => {
  it('sculpts into a key, shows it by its value, and leaves the basic shape', async () => {
    const id = await add(plate());
    const before = meshOf(id);
    await run('sculpt.stroke', { id, brush: 'draw', points: [[0, 0, 0]], radius: 0.3, strength: 0.1, shape: 'Beule' });
    expect(meshOf(id).positions).toEqual(before.positions);
    const top = () => Math.max(...heights(evaluateObject(state(), id).mesh));
    expect(top()).toBeCloseTo(0.1, 6);
    await run('shape_key.set_values', { id, values: { Beule: 0.5 } });
    expect(top()).toBeCloseTo(0.05, 6);
    // More goes into the same key, measured on its full shape.
    await run('mesh.soft_transform', { id, center: [0, 0.1, 0], radius: 0.05, translate: [0, 0.1, 0], shape: 'Beule' });
    const { shapeKeys } = await run('shape_key.list', { id });
    expect(shapeKeys).toMatchObject([{ name: 'Beule', value: 0.5, largestOffset: 0.2 }]);
    await run('shape_key.set_values', { id, reset: true });
    expect(top()).toBe(0);
    await expect(run('shape_key.set_values', { id, values: { Delle: 1 } })).rejects.toThrow(/it has "Beule"/);
  });

  it('takes keys from another object, offsets and the mix, renames, applies and deletes them', async () => {
    const id = await add(plate(2));
    const copy = await add({ ...plate(2), positions: plate(2).positions.map((v, i) => (i % 3 === 1 ? 1 : v)) }, {}, 'Kopie');
    await run('shape_key.add', { id, name: 'Hoch', from: 'Kopie', value: 0.5 });
    await run('shape_key.add', { id, name: 'Ecke', offsets: [{ vertex: 0, offset: [0, 0, 2] }], value: 1 });
    await run('shape_key.add', { id, name: 'Beides', mix: true });
    expect(meshOf(id).shapes!.map((s) => s.name)).toEqual(['Hoch', 'Ecke', 'Beides']);
    expect(meshOf(id).shapes![2].offsets.slice(0, 6)).toEqual([0, 0.5, 2, 0, 0.5, 0]);
    await run('shape_key.rename', { id, name: 'Ecke', newName: 'Zipfel' });
    const shown = evaluateObject(state(), id).mesh.positions;
    await run('shape_key.delete', { id, names: ['Hoch', 'Zipfel'], apply: true });
    expect(evaluateObject(state(), id).mesh.positions).toEqual(shown);
    expect(meshOf(id).shapes!.map((s) => s.name)).toEqual(['Beides']);
    await run('shape_key.delete', { id });
    expect(meshOf(id).shapes).toBeUndefined();
    await expect(run('shape_key.add', { id: copy, name: 'x', offsets: [{ vertex: 99, offset: [0, 0, 0] }] })).rejects.toThrow(/does not exist/);
    const cube = await add(createPrimitive('cube'), {}, 'Kasten');
    await expect(run('shape_key.add', { id: cube, name: 'x', from: copy })).rejects.toThrow(/same vertices and faces/);
  });

  it('survives saving, modifiers and modeling', async () => {
    const id = await add(createPrimitive('cube'));
    await run('shape_key.add', { id, name: 'Zug', offsets: [{ vertex: 0, offset: [0.5, 0, 0] }], value: 0.25 });
    const doc = activeDoc(app);
    expect(parseProject(serializeProject(doc)).state.objects[id].mesh.shapes).toEqual(meshOf(id).shapes);

    await run('modifier.add', { objectId: id, type: 'subdivision', levels: 1 });
    const { mesh, dropped } = evaluateWithShapes(state(), id);
    expect(dropped).toEqual([]);
    expect(mesh.shapes).toHaveLength(1);
    expect(mesh.shapes![0].offsets).toHaveLength(mesh.positions.length);
    expect(Math.max(...mesh.shapes![0].offsets.map(Math.abs))).toBeGreaterThan(0.1);

    await run('mesh.remesh', { ids: [id], size: 0.25 });
    const key = meshOf(id).shapes![0];
    expect(key.offsets).toHaveLength(meshOf(id).positions.length);
    expect(Math.max(...key.offsets)).toBeCloseTo(0.5, 1);
  });
});

describe('keyframes of shape keys', () => {
  it('are evaluated, saved, shifted, renamed and removed', async () => {
    const id = await add(plate(2));
    for (const name of ['A', 'B']) await run('shape_key.add', { id, name, offsets: [{ vertex: 0, offset: [0, 1, 0] }] });
    await run('shape_key.set_key', { id, frame: 0, values: { A: 0 }, interpolation: 'linear' });
    await run('shape_key.set_key', { id, frame: 10, values: { A: 1 } });
    const y = (frame: number) => evaluateObject(animatedState(state(), frame), id).mesh.positions[1];
    // Also backwards, so that nothing of a frame shown before is left over.
    for (const [frame, expected] of [[0, 0], [5, 0.5], [10, 1], [50, 1], [2.5, 0.25], [0, 0]]) expect(y(frame)).toBeCloseTo(expected, 9);
    expect(animatedState(state(), 5).objects[id]).toBe(animatedState(state(), 5).objects[id]);
    expect(state().objects[id].mesh.shapes![0].value).toBe(0);
    for (const compact of [false, true]) expect(parseProject(serializeProject(activeDoc(app), { compact })).state.animation!.tracks).toEqual(state().animation!.tracks);

    await run('anim.shift_keys', { ids: [id], delta: 5 });
    expect(y(10)).toBeCloseTo(0.5, 9);
    expect(await run('anim.get', { ids: [id] })).toMatchObject({ keyCount: 2, lastKeyFrame: 15, objects: [{ channels: { shapes: { A: { count: 2 } } } }] });
    await run('shape_key.rename', { id, name: 'A', newName: 'C' });
    expect(y(10)).toBeCloseTo(0.5, 9);
    await run('shape_key.set_key', { id, frame: 3 });
    await run('shape_key.delete_keys', { id, frame: 3 });
    await expect(run('shape_key.delete_keys', { id, names: ['B'] })).rejects.toThrow(/no such keyframes/);
    await run('shape_key.delete', { id, names: ['C'] });
    expect(state().animation!.tracks[id]).toBeUndefined();
    await run('history.undo');
    expect(y(10)).toBeCloseTo(0.5, 9);
  });
});

/** Every connected part is closed and faces outwards. */
function expectSolid(mesh: PolyMesh): void {
  for (const faces of looseParts(mesh)) {
    const part = pickFaces(mesh, faces);
    expect(isClosedManifold(part)).toBe(true);
    expect(volume(part)).toBeGreaterThan(0);
  }
  expect(mesh.positions.every(Number.isFinite)).toBe(true);
  expect(mesh.uvs).toHaveLength(mesh.faces.length);
}

describe('nature', () => {
  it('makes rocks of the exact size that differ only by the seed', async () => {
    const make = async (seed: number) => {
      const out = await run('nature.rock', { seed, size: [2, 1, 1.5], position: [5, 1, 0] });
      return { out, mesh: meshOf(out.objects[0].id) };
    };
    const [a, b, c] = [await make(1), await make(1), await make(2)];
    expect(a.mesh.positions).toEqual(b.mesh.positions);
    expect(a.mesh.positions).not.toEqual(c.mesh.positions);
    expectSolid(a.mesh);
    expect(a.out.objects[0].triangles).toBe(1280);
    expect(a.out.groupId).toBeUndefined();
    [2, 1, 1.5].forEach((v, k) => expect(a.out.bounds.size[k]).toBeCloseTo(v, 6));
    expect(a.out.bounds.min[1]).toBeCloseTo(1, 6);
    // Between a cone and the whole box.
    expect(volume(a.mesh)).toBeGreaterThan(2 * 1.5 * 0.33);
    expect(volume(a.mesh)).toBeLessThan(2 * 1.5 * 0.85);
  });

  it.each(['broadleaf', 'conifer', 'bare'])('makes a %s tree', async (kind) => {
    for (const [seed, detail] of [[1, 0], [2, 1], ['Eiche', 2]]) {
      const out = await run('nature.tree', { kind, seed, detail, height: 8, crownWidth: 4 });
      expect(out.objects).toHaveLength(kind === 'bare' ? 1 : 2);
      expect(out.bounds.min[1]).toBeCloseTo(0, 6);
      expect(out.bounds.size[1]).toBeCloseTo(8, 6);
      expect(out.bounds.size[0]).toBeLessThanOrEqual(4.0001);
      for (const { id } of out.objects) expectSolid(meshOf(id));
    }
    const steps = Object.keys(state().objects).length;
    await run('history.undo');
    expect(Object.keys(state().objects)).toHaveLength(steps - (kind === 'bare' ? 1 : 2));
  });

  it.each(['grass', 'fern', 'bush', 'flower'])('makes a %s plant', async (kind) => {
    for (const seed of [1, 2, 3]) {
      const out = await run('nature.plant', { kind, seed, height: 0.8, width: 0.7 });
      expect(out.bounds.size[1]).toBeCloseTo(0.8, 6);
      expect(out.bounds.size[0]).toBeLessThanOrEqual(0.7001);
      for (const { id } of out.objects) expectSolid(meshOf(id));
    }
  });
});
