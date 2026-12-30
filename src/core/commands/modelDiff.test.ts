import { beforeEach, describe, expect, it } from 'vitest';
import { diffImages, diffPixels } from '../../agentTools/diffImage';
import { decodePng, encodePng } from '../../imaging/png';
import { createExporter, createImporter } from '../../io';
import { memoryBatch } from '../batch/testing';
import { serializeProject } from '../project';
import { activeDoc, createAppState } from '../state';
import type { SnapshotOptions, SnapshotView } from '../capture/service';
import type { AppState, DocState, Services } from '../types';
import { commandsById } from './index';
import { runCommand, type CommandContext } from './registry';

let app: AppState;
let disk: ReturnType<typeof memoryBatch>;
const services = {} as Services;
const ctx: CommandContext = {
  get: () => app,
  set: (update) => {
    app = update(app);
  },
  services,
};
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const run = (id: string, params?: unknown): Promise<any> => runCommand(commandsById.get(id)!, ctx, params) as Promise<any>;
const base64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes));

beforeEach(async () => {
  app = createAppState();
  disk = memoryBatch();
  Object.assign(services, { viewport: null, exporter: createExporter(), importer: createImporter(), batch: disk, agent: undefined });
  await run('scene.add_primitive', { type: 'cube', name: 'Body', dimensions: [2, 1, 4] });
  await run('scene.add_primitive', { type: 'cube', name: 'Wheel', dimensions: [0.2, 0.6, 0.6], position: [1, 0, 1] });
  await run('material.create', { name: 'Red', baseColor: '#ff0000' });
});

describe('model.diff', () => {
  it('compares a document with an earlier state of itself', async () => {
    await run('scene.set_transform', { items: [{ id: 'Wheel', position: [1, 0, 1.5] }] });
    await run('scene.duplicate_objects', { ids: ['Wheel'], offset: [0, 0, -3] });
    await run('material.update', { id: 'Red', roughness: 0.2 });
    const r = await run('model.diff', { before: { stepsBack: 3 } });
    expect(r).toMatchObject({ identical: false, triangleChange: 12, added: [{ name: 'Wheel.001', triangles: 12 }] });
    expect(r.changed).toEqual([{ name: 'Wheel', changes: ['moved'], moved: [0, 0, 0.5] }]);
    expect(r.materialsChanged[0]).toMatchObject({ name: 'Red', changes: { roughness: [expect.any(Number), 0.2] } });
    expect(await run('model.diff', { before: {} })).toMatchObject({ identical: true });
    await expect(run('model.diff', { before: { stepsBack: 99 } })).rejects.toThrow('steps can be undone');
  });

  it('compares files of different formats with each other and with the open document', async () => {
    await run('material.assign', { materialId: 'Red', objectIds: ['Body'] });
    const doc = activeDoc(app);
    disk.disk.set('C:/a.lowpo', { data: serializeProject(doc), modified: 1 });
    const obj = await run('export.file', { format: 'obj' });
    disk.disk.set('C:/a.obj', { data: obj.text, modified: 1 });
    expect(await run('model.diff', { before: 'C:/a.lowpo' })).toMatchObject({ identical: true });
    const r = await run('model.diff', { before: 'C:/a.lowpo', after: 'C:/a.obj' });
    expect(r.added).toBeUndefined();
    expect(r.before.size).toEqual(r.after.size);
    await run('scene.rename_object', { id: 'Wheel', name: 'Wheel FL' });
    const renamed = await run('model.diff', { before: 'C:/a.obj' });
    expect(renamed.removed).toBeUndefined();
    expect(renamed.changed.find((c: { name: string }) => c.name === 'Wheel FL')).toMatchObject({ was: 'Wheel' });
    await expect(run('model.diff', { before: 'C:/a.txt' })).rejects.toThrow('not a model file');
  });

  it('draws before, after and difference with one camera', async () => {
    const shots: { state: DocState; views: readonly SnapshotView[] }[] = [];
    let tiles = 0;
    Object.assign(services, {
      snapshots: {
        async render(state: DocState, views: readonly SnapshotView[], { width, height }: SnapshotOptions) {
          shots.push({ state, views });
          const pixels = new Uint8ClampedArray(width * height * 4).fill(100);
          if (shots.length % 2 === 0) pixels[0] = 200;
          const picture = base64(await encodePng(pixels, width, height));
          return { pictures: views.map((camera, i) => ({ name: `${i}`, camera, base64: picture })), width, height, bounds: null, triangles: 0, objects: 0, warnings: [] };
        },
      },
      agent: { composeSheet: async (r: { tiles: unknown[] }) => ((tiles = r.tiles.length), 'SHEET'), diffImages, writePng: async () => {} },
    });
    await run('scene.set_transform', { items: [{ id: 'Wheel', position: [1, 0, 1.5] }] });
    const r = await run('model.diff', { before: { stepsBack: 1 }, image: true, views: ['front', 'iso'], focus: 'changes' });
    expect(r.image.base64).toBe('SHEET');
    expect(tiles).toBe(6);
    expect(shots).toHaveLength(2);
    expect(shots[0].views).toHaveLength(2);
    expect(shots[0].views).toEqual(shots[1].views);
    expect(shots[0].state.objects).not.toBe(shots[1].state.objects);
    expect(r.views[0].changedPixels).toBeGreaterThanOrEqual(0);
    expect(r.views[0].camera.target[2]).toBeCloseTo(1.25, 5);
    await run('model.diff', { before: { stepsBack: 1 }, saveTo: 'C:/out.png' });
  });
});

it('marks changed pixels in magenta', async () => {
  const a = new Uint8ClampedArray([10, 10, 10, 255, 10, 10, 10, 255]);
  const b = new Uint8ClampedArray([10, 10, 10, 255, 250, 10, 10, 255]);
  const { pixels, changed } = diffPixels(a, b);
  expect(changed).toBe(0.5);
  expect(pixels[0]).toBe(pixels[1]);
  expect(pixels[4]).toBeGreaterThan(200);
  expect(pixels[5]).toBeLessThan(10);
  const out = await diffImages(base64(await encodePng(a, 2, 1)), base64(await encodePng(b, 2, 1)));
  const png = await decodePng(Uint8Array.from(atob(out.base64), (c) => c.charCodeAt(0)));
  expect([...png!.pixels]).toEqual([...pixels]);
});
