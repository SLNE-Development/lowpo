import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { memoryBatch } from '../batch/testing';
import { triangleCount } from '../mesh/decimate';
import { boxMesh } from '../mesh/colliders';
import { deviation } from '../mesh/nearest';
import { createPrimitive } from '../mesh/primitives';
import { boolean, transformMatrix } from '../modifiers/boolean';
import { initModifiers } from '../modifiers/evaluate';
import { isClosedManifold, volume } from '../modifiers/testing';
import { bakeMatrix } from '../placement';
import { parseProject, serializeProject } from '../project';
import { activeDoc, createAppState, createDoc, emptyDocState } from '../state';
import type { AppState, DocState, PolyMesh, SceneObject, ScreenshotCamera, Services, Vec3 } from '../types';
import type { SnapshotOptions } from '../capture/service';
import { commandsById } from '.';
import { runCommand, type CommandContext } from './registry';

let app: AppState;
let services: Services;
const ctx: CommandContext = {
  get: () => app,
  set: (update) => {
    app = update(app);
  },
  get services() {
    return services;
  },
};
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const run = async (id: string, params?: unknown): Promise<any> => runCommand(commandsById.get(id)!, ctx, params);
const state = () => activeDoc(app).state;
const named = (name: string) => Object.values(state().objects).find((o) => o.name === name)!;

beforeAll(() => initModifiers());
beforeEach(() => {
  app = createAppState();
  services = { viewport: null, exporter: null };
});

const at = (m: PolyMesh, position: Vec3): PolyMesh => ({ ...m, positions: m.positions.map((v, i) => v + position[i % 3]) });
const still = [transformMatrix({ position: [0, 0, 0], rotation: [0, 0, 0], scale: [1, 1, 1] })];
const cut = (a: PolyMesh, b: PolyMesh) => boolean(a, b, still, 'difference');
/** 6 x 3 x 5 m, walls 0.2 m thick, a door of 1 x 1.9 m on the inside floor at the front (+Z), around x = 0.7. */
const house = () => cut(cut(at(boxMesh([6, 3, 5]), [0, 1.5, 0]), at(boxMesh([5.6, 2.6, 4.6]), [0, 1.5, 0])), at(boxMesh([1, 1.9, 1]), [0.7, 1.15, 2.4]));

async function addMesh(name: string, mesh: PolyMesh, more: Partial<SceneObject> = {}): Promise<string> {
  const { id } = await run('scene.add_primitive', { type: 'cube', name });
  const doc = activeDoc(app);
  app = { ...app, docs: { ...app.docs, [doc.id]: { ...doc, state: { ...doc.state, objects: { ...doc.state.objects, [id]: { ...doc.state.objects[id], ...more, mesh } } } } } };
  return id;
}

/** Stand-ins that note what would have been drawn. */
function pictures() {
  const shots: { state: DocState; camera: ScreenshotCamera; opts: SnapshotOptions }[] = [];
  const written: string[] = [];
  const labels: string[] = [];
  services = {
    ...services,
    snapshots: {
      render: async (drawn: DocState, views: ScreenshotCamera[], opts: SnapshotOptions) => {
        shots.push({ state: drawn, camera: views[0], opts });
        return { pictures: [{ name: '', camera: views[0], base64: 'AAAA' }] };
      },
    } as never,
    agent: {
      composeSheet: async (request: { tiles: { label: string }[] }) => {
        labels.push(...request.tiles.map((t) => t.label));
        return 'SHEET';
      },
      writePng: async (path: string) => void written.push(path),
    } as never,
  };
  return { shots, written, labels };
}

const sphere = () => createPrimitive('uv_sphere', { segments: 48, rings: 32 } as never);

describe('lod.generate', () => {
  it('makes hidden levels with the wanted triangles and leaves the original alone', async () => {
    const mesh = sphere();
    const id = await addMesh('Kugel', mesh, { meta: { art: 'ball' } });
    await run('scene.set_transform', { items: [{ id, position: [3, 0, 0], scale: [2, 2, 2] }] });
    const before = state();
    const dry = await run('lod.generate', { ids: ['Kugel'], dryRun: true });
    expect(state()).toBe(before);
    const result = await run('lod.generate', { ids: ['Kugel'] });
    expect(result.levels.map((l: { triangles: number }) => l.triangles)).toEqual(dry.levels.map((l: { triangles: number }) => l.triangles));
    const total = triangleCount(mesh);
    [0.5, 0.2, 0.05].forEach((ratio, i) => {
      const lod = named(`Kugel_LOD${i + 1}`);
      expect(lod).toMatchObject({ visible: false, transform: before.objects[id].transform, meta: { art: 'ball', lodOf: id, lod: i + 1 } });
      expect(triangleCount(lod.mesh)).toBe(result.levels[i].triangles);
      expect(result.levels[i].triangles).toBeLessThanOrEqual(total * ratio + 1);
      expect(result.levels[i].triangles).toBeGreaterThan(total * ratio * 0.9);
      expect(isClosedManifold(lod.mesh)).toBe(true);
      expect(volume(lod.mesh)).toBeGreaterThan(volume(mesh) * 0.85);
      // The deviation is given in meters of the world: the object is twice as large as its mesh.
      expect(result.levels[i].maxDeviation).toBeCloseTo(deviation(mesh, lod.mesh).max * 2, 2);
    });
    expect(state().objects[id]).toBe(before.objects[id]);
    // Again: the levels are replaced, not doubled.
    await run('lod.generate', { ids: ['Kugel'], levels: [{ ratio: 0.3 }] });
    expect(Object.values(state().objects).map((o) => o.name)).toEqual(['Kugel', 'Kugel_LOD1']);
    await run('history.undo');
    await run('history.undo');
    expect(state().objects).toEqual(before.objects);
  });

  it('keeps the deviation in pixels at a distance', async () => {
    await addMesh('Kugel', sphere());
    const { levels } = await run('lod.generate', { levels: [{ distance: 20, pixels: 2 }, { distance: 80, pixels: 2 }] });
    const pixel = (2 * Math.tan(Math.PI / 6)) / 1080;
    expect(levels[0].maxDeviation).toBeLessThanOrEqual(2 * 20 * pixel * 1.001);
    expect(levels[1].maxDeviation).toBeLessThanOrEqual(2 * 80 * pixel * 1.001);
    expect(levels[1].deviationPixels).toBeLessThanOrEqual(2.01);
    expect(levels[1].triangles).toBeLessThan(levels[0].triangles);
    await expect(run('lod.generate', { levels: [{ pixels: 2 }] })).rejects.toThrow('"distance"');
    await expect(run('lod.generate', { levels: [{}] })).rejects.toThrow('needs a goal');
  });

  it('drops small loose parts and small objects, and groups the levels of several objects', async () => {
    const small = (x: number): PolyMesh => at(createPrimitive('uv_sphere', {}), [x * 100, 105, 0]);
    const knobs = { ...small(0), positions: small(0).positions.map((v) => v * 0.01) };
    const body = sphere();
    const joined: PolyMesh = { positions: [...body.positions, ...knobs.positions], faces: [...body.faces, ...knobs.faces.map((f) => f.map((v) => v + body.positions.length / 3))] };
    const a = await addMesh('Rumpf', joined);
    const b = await addMesh('Knopf', { ...knobs });
    await addMesh('Kopf', at(sphere(), [0, 2, 0]));
    await run('group.create', { ids: ['Rumpf', 'Knopf', 'Kopf'], name: 'Figur' });
    const result = await run('lod.generate', { ids: ['Rumpf', 'Knopf', 'Kopf'], levels: [{ ratio: 0.02 }, { ratio: 0.1, minPart: 0 }] });
    expect(result.levels[0]).toMatchObject({ name: 'Figur_LOD1', droppedParts: 2, droppedObjects: ['Knopf'] });
    expect(result.levels[1].droppedParts).toBe(0);
    const group = Object.values(state().groups).find((g) => g.name === 'Figur_LOD1')!;
    expect(state().groups[group.parentId!].name).toBe('Figur');
    expect(Object.values(state().objects).filter((o) => o.groupId === group.id).map((o) => [o.name, o.meta!.lodOf])).toEqual([['Rumpf_LOD1', a], ['Kopf_LOD1', named('Kopf').id]]);
    expect(named('Knopf_LOD2').meta!.lodOf).toBe(b);
    // Everything that was generated is left out next time.
    const again = await run('lod.generate', { ids: ['*'], levels: [{ ratio: 0.1 }], dryRun: true });
    expect(again.objects).toBe(3);
  });

  it('keeps materials, UVs, weights and shape keys, and renames for Unity', async () => {
    const mesh = sphere();
    const n = mesh.positions.length / 3;
    const { id: red } = await run('material.create', { name: 'Rot' });
    const full: PolyMesh = {
      ...mesh,
      uvs: mesh.faces.map((f) => f.flatMap((v) => [mesh.positions[v * 3], mesh.positions[v * 3 + 1]])),
      faceMaterials: mesh.faces.map((f) => (mesh.positions[f[0] * 3 + 1] > 0 ? red : null)),
      shapes: [{ name: 'dick', value: 0, offsets: mesh.positions.map((v, i) => (i % 3 === 1 ? 0 : v * 0.5)) }],
    };
    expect(n).toBeGreaterThan(1000);
    await addMesh('Kopf', full);
    await run('lod.generate', { levels: [{ ratio: 0.2 }], renameOriginal: true });
    expect(named('Kopf_LOD0')).toBeDefined();
    const lod = named('Kopf_LOD1').mesh;
    expect(new Set(lod.faceMaterials)).toEqual(new Set([red, null]));
    lod.faces.forEach((face, f) => face.forEach((v, c) => {
      expect(lod.uvs![f][c * 2]).toBeCloseTo(lod.positions[v * 3], 0);
    }));
    lod.shapes![0].offsets.forEach((v, i) => expect(v).toBeCloseTo(i % 3 === 1 ? 0 : lod.positions[i] * 0.5, 1));
  });

  it('shows every level close up and at its distance', async () => {
    await addMesh('Kugel', sphere());
    const { shots, labels, written } = pictures();
    const result = await run('lod.generate', { levels: [{ ratio: 0.2, distance: 30 }] });
    expect(result.image).toEqual({ mimeType: 'image/png', base64: 'SHEET' });
    expect(labels).toEqual(['Original', expect.stringMatching(/^LOD1, \d+ tris$/), 'Original at 30 m', 'LOD1 at 30 m']);
    const far = shots[3];
    const { position, target, fov } = far.camera;
    expect(Math.hypot(...position.map((v, i) => v - target[i]))).toBeCloseTo(30, 5);
    // As many pixels as on the screen: 2 m at 30 m are 2 / (2 * 30 * tan 30) * 1080 = 62 pixels.
    expect((2 / (2 * 30 * Math.tan((fov! * Math.PI) / 360))) * far.opts.height).toBeCloseTo(62.4, 0);
    expect(far.state.objects[far.opts.onlyIds![0]].visible).toBe(true);
    expect((await run('lod.generate', { saveTo: 'C:/tmp/lod.png' })).picture).toBe('C:/tmp/lod.png');
    expect(written).toEqual(['C:/tmp/lod.png']);
  });

  it('works through files without opening them, as a job when there are several', async () => {
    const file = (name: string): string => {
      const object: SceneObject = { id: 'o1', name, visible: true, transform: { position: [0, 0, 0], rotation: [0, 0, 0], scale: [1, 1, 1] }, mesh: sphere(), modifiers: [], smooth: true, groupId: null, materialId: null };
      const doc: DocState = { ...emptyDocState, objects: { o1: object }, order: ['o1'] };
      return serializeProject(createDoc(name, doc));
    };
    const batch = memoryBatch({ 'D:/art/hut.lowpo': file('Hut'), 'D:/art/sub/kopf.lowpo': file('Kopf'), 'D:/art/kaputt.lowpo': '{' });
    services = { ...services, batch };
    const before = app;
    const dry = await run('lod.generate', { files: ['D:/art/hut.lowpo'], dryRun: true });
    expect(dry.files[0].levels).toHaveLength(3);
    expect(batch.disk.size).toBe(3);
    const one = await run('lod.generate', { files: ['D:/art/hut.lowpo'], levels: [{ ratio: 0.1 }] });
    expect(one.files[0].levels[0].file).toBe('D:/art/hut_LOD1.lowpo');
    const written = parseProject(batch.disk.get('D:/art/hut_LOD1.lowpo')!.data as string).state;
    expect(written.objects.o1).toMatchObject({ name: 'Hut', visible: true, smooth: true });
    expect(triangleCount(written.objects.o1.mesh)).toBe(one.files[0].levels[0].triangles);

    let finished: (value: unknown) => void;
    const done = new Promise((resolve) => (finished = resolve));
    const starts: unknown[] = [];
    services = {
      ...services,
      jobs: { start: (init: unknown) => (starts.push(init), { id: 'job1', update() {}, progress() {}, finish: (r: unknown) => finished(r), fail: (e: unknown) => finished(e), cancelled() {} }) } as never,
    };
    expect(await run('lod.generate', { files: ['D:/art'], levels: [{ ratio: 0.1 }] })).toMatchObject({ jobId: 'job1', files: 3 });
    expect(await done).toMatchObject({ count: 3, failed: 1 });
    expect(starts).toHaveLength(1);
    expect([...batch.disk.keys()].filter((p) => p.includes('_LOD')).sort()).toEqual(['D:/art/hut_LOD1.lowpo', 'D:/art/sub/kopf_LOD1.lowpo']);
    expect(app).toBe(before);
  });
});

describe('collider.generate', () => {
  const worldMesh = (o: SceneObject) => bakeMatrix(o.mesh, transformMatrix(o.transform));
  const contains = (o: SceneObject, [x, y, z]: Vec3) => {
    const m = worldMesh(o);
    return m.faces.every((f) => {
      const [a, b, c] = [0, 1, 2].map((k) => [0, 1, 2].map((i) => m.positions[f[k] * 3 + i]));
      const u = b.map((v, i) => v - a[i]);
      const w = c.map((v, i) => v - a[i]);
      const n = [u[1] * w[2] - u[2] * w[1], u[2] * w[0] - u[0] * w[2], u[0] * w[1] - u[1] * w[0]];
      return n[0] * (x - a[0]) + n[1] * (y - a[1]) + n[2] * (z - a[2]) <= 1e-9;
    });
  };

  it('builds a house of boxes and keeps the room and the door free', async () => {
    const id = await addMesh('Haus', house());
    await run('scene.set_transform', { items: [{ id, position: [10, 0, 0], rotation: [0, 90, 0] }] });
    const before = state();
    await run('collider.generate', { dryRun: true });
    expect(state()).toBe(before);
    const result = await run('collider.generate', { max: 12 });
    const [model] = result.models;
    const shapes = model.ids.map((i: string) => state().objects[i]) as SceneObject[];
    expect(shapes[0]).toMatchObject({ name: 'Haus_COL_1', visible: false, meta: { collider: 'box', colliderOf: id } });
    expect(model.shapes).toBeLessThanOrEqual(8);
    expect(model.box).toBe(model.shapes);
    expect(model.maxDeviation).toBeLessThan(1e-4);
    expect(model.coveredFloor).toBe(0);
    // The boxes are the walls, 6 * 3 * 5 - 5.6 * 2.6 * 4.6 - 1 * 1.9 * 0.2, and may only overlap a little in the corners.
    const filled = shapes.reduce((v, o) => v + volume(worldMesh(o)), 0) / (90 - 66.976 - 0.38);
    expect(filled).toBeGreaterThan(0.9999);
    expect(filled).toBeLessThan(1.02);
    for (const o of shapes) expect(isClosedManifold(o.mesh)).toBe(true);
    // Turned by 90 degrees about Y, +Z looks to +X and x = 0.7 becomes z = -0.7.
    for (const free of [[10, 1.5, 0], [12.4, 1.1, -0.7], [12.4, 2, -0.7]] as Vec3[]) expect(shapes.some((o) => contains(o, free))).toBe(false);
    for (const wall of [[12.4, 1.1, 1.5], [12.4, 2.5, -0.7], [10, 0.1, 0]] as Vec3[]) expect(shapes.some((o) => contains(o, wall))).toBe(true);
    await run('history.undo');
    expect(state().objects).toEqual(before.objects);
  });

  it('says when too few shapes cover an opening', async () => {
    await addMesh('Haus', house());
    const { models, warnings } = await run('collider.generate', { max: 5, dryRun: true });
    expect(models[0].shapes).toBeLessThanOrEqual(5);
    expect(models[0].coveredFloor).toBeGreaterThan(0.1);
    expect(warnings[0]).toContain('allow more shapes');
  });

  it('picks capsules and convex parts, and obeys a fixed kind', async () => {
    const ball = createPrimitive('uv_sphere', {});
    await addMesh('Arm', { ...ball, positions: ball.positions.map((v, i) => (i % 3 === 1 ? v * 4 : v)) });
    await addMesh('Rampe', { positions: [0, 0, 0, 4, 0, 0, 4, 2, 0, 0, 0, 2, 4, 0, 2, 4, 2, 2], faces: [[0, 2, 1], [3, 4, 5], [0, 1, 4, 3], [1, 2, 5, 4], [0, 3, 5, 2]] });
    const { models } = await run('collider.generate', { ids: ['Rampe'], max: 4 });
    expect(models[0]).toMatchObject({ shapes: 1, convex: 1 });
    expect(volume(named('Rampe_COL_1').mesh)).toBeCloseTo(8, 6);
    expect(models[0].maxDeviation).toBeLessThan(1e-6);
    await run('collider.generate', { ids: ['Arm'], shape: 'capsule', max: 1 });
    const capsule = named('Arm_COL_1');
    expect(capsule.meta).toMatchObject({ collider: 'capsule', radius: 1, height: 8 });
    const both = await run('collider.generate', { ids: ['Arm', 'Rampe'], perObject: true, shape: 'box', max: 1, dryRun: true });
    expect(both.models.map((m: { name: string; box: number }) => [m.name, m.box])).toEqual([['Arm', 1], ['Rampe', 1]]);
  });

  it('keeps every step of a staircase', async () => {
    const step = (i: number) => at(boxMesh([1.2, 0.2 * (i + 1), 0.3]), [0, 0.1 * (i + 1), 0.3 * i]);
    for (let i = 0; i < 6; i++) await addMesh(`Stufe ${i}`, step(i));
    const { models } = await run('collider.generate', { max: 10, name: 'Treppe' });
    expect(models[0].name).toBe('Treppe');
    expect(models[0].maxDeviation).toBeLessThan(0.01);
    expect(models[0].coveredFloor).toBe(0);
  });

  it('draws the shapes over the model and writes files with both', async () => {
    const { shots } = pictures();
    const id = await addMesh('Kiste', boxMesh([1, 1, 1]));
    const result = await run('collider.generate', {});
    expect(result.image.base64).toBe('SHEET');
    const { state: drawn, opts } = shots[0];
    expect(opts.onlyIds).toHaveLength(2);
    expect(opts.onlyIds).toContain(id);
    expect(drawn.materials['collider-box']).toMatchObject({ alphaMode: 'blend' });
    expect(state().materials['collider-box']).toBeUndefined();

    const batch = memoryBatch({ 'D:/kiste.lowpo': serializeProject(activeDoc(app)) });
    services = { ...services, batch };
    const { files } = await run('collider.generate', { files: ['D:/kiste.lowpo'] });
    expect(files[0].output).toBe('D:/kiste_COL.lowpo');
    const { objects } = parseProject(batch.disk.get('D:/kiste_COL.lowpo')!.data as string).state;
    expect(Object.values(objects).map((o) => [o.name, o.visible])).toEqual([['Kiste', true], ['Kiste_COL_1', true]]);
  });
});
