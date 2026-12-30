// model.check, model.fix, model.check_assembly and the check at export: files, reports, jobs, undo and what stays as it is.
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createExporter, createImporter } from '../../io';
import type { ComposeRequest } from '../agent/service';
import { boxObject, quadObject, stateOf } from '../agent/testing';
import type { BatchService } from '../batch/service';
import { memoryBatch } from '../batch/testing';
import type { SnapshotService } from '../capture/service';
import { parseReport } from '../capture/findings';
import type { JobInit, JobService } from '../jobs';
import { defaultMaterial } from '../materials';
import { initModifiers } from '../modifiers/evaluate';
import { parseProject, serializeProject } from '../project';
import { activeDoc, createAppState, createDoc } from '../state';
import type { AppState, DocState } from '../types';
import { commandsById } from './index';
import type { CommandContext } from './registry';
import { runCommandOn } from './targeting';

const materials = { red: { ...defaultMaterial, id: 'red', name: 'Red', baseColor: '#ff0000' }, blue: { ...defaultMaterial, id: 'blue', name: 'Blue', baseColor: '#0000ff' } };
const carpet = (above: number, width = 2): DocState => ({
  ...stateOf([quadObject('Floor', -2, 2, -2, 2, 0, { materialId: 'red' }), quadObject('Carpet', -width / 2, width / 2, -1.5, 1.5, above, { materialId: 'blue' })]),
  materials,
});
const project = (state: DocState) => serializeProject(createDoc('m', state));
const OBJ = 'mtllib shared.mtl\no Floor\nv -2 0 -2\nv -2 0 2\nv 2 0 2\nv 2 0 -2\nusemtl Red\nf 1 2 3 4\no Carpet\nv -1 0 -1\nv -1 0 1\nv 1 0 1\nv 1 0 -1\nusemtl Blue\nf 5 6 7 8\n';

let app: AppState;
let batch: ReturnType<typeof memoryBatch>;
let jobs: { init: JobInit; steps: number[]; result?: unknown; error?: unknown; cancelled?: boolean; ended: Promise<void> }[];
let cancelAt: number;
let sheets: ComposeRequest[];
let drawing: boolean;

const jobService = {
  start(init: JobInit) {
    let end = () => {};
    const job: (typeof jobs)[number] = { init, steps: [], ended: new Promise((resolve) => (end = resolve)) };
    jobs.push(job);
    return {
      id: `job-${jobs.length}`,
      update() {},
      progress(done: number) {
        job.steps.push(done);
        if (done === cancelAt) init.cancel!();
      },
      finish: (result: unknown) => void ((job.result = result), end()),
      fail: (error: unknown) => void ((job.error = error), end()),
      cancelled: () => void ((job.cancelled = true), end()),
    };
  },
} as unknown as JobService;

const snapshots = {
  async render(_state, views, options) {
    const camera = { position: [1, 1, 1] as [number, number, number], target: [0, 0, 0] as [number, number, number], fov: 40 };
    return { pictures: views.map(() => ({ name: 'v', camera, base64: btoa('png') })), width: options.width, height: options.height, bounds: null, triangles: 0, objects: 0, warnings: [] };
  },
} as Partial<SnapshotService> as SnapshotService;

const importer = createImporter();
const exporter = createExporter();
function context(): CommandContext {
  return {
    get: () => app,
    set: (update) => {
      app = update(app);
    },
    services: {
      viewport: null,
      importer,
      exporter,
      batch: batch as BatchService,
      jobs: jobService,
      ...(drawing
        ? {
            snapshots,
            agent: {
              async composeSheet(request: ComposeRequest) {
                sheets.push(request);
                return btoa('sheet');
              },
              async writePng() {},
            },
          }
        : {}),
    },
  };
}
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const run = (id: string, params: unknown = {}, documentId?: string): Promise<any> => runCommandOn(commandsById.get(id)!, context(), params, documentId);
const show = (state: DocState) => {
  const doc = createDoc('Room', state);
  app = { ...app, docs: { ...app.docs, [doc.id]: doc }, docOrder: [...app.docOrder, doc.id], activeDocId: doc.id };
  return doc.id;
};
const text = (path: string) => batch.disk.get(path)!.data as string;

beforeAll(() => initModifiers());
beforeEach(() => {
  app = createAppState();
  batch = memoryBatch({
    'C:/m/bad.lowpo': project(carpet(0)),
    'C:/m/good.lowpo': project(carpet(0.01)),
    'C:/m/sub/bad.obj': OBJ,
    'C:/m/sub/broken.lowpo': 'no json',
    'C:/m/readme.txt': 'x',
  });
  jobs = [];
  sheets = [];
  cancelAt = -1;
  drawing = false;
});

describe('model.check', () => {
  it('checks a folder without touching the documents and writes a report that image.findings reads', async () => {
    const before = app;
    const result = await run('model.check', { files: ['C:/m'], rules: ['coplanar'], report: 'C:/out/r.json', top: 1 });
    expect(result).toMatchObject({ models: 3, modelsWithFindings: 2, findings: 2, high: 2, medium: 0, low: 0, rules: { coplanar: { findings: 2, high: 2, area: 10 } } });
    expect(result.worst).toHaveLength(1);
    expect(result.worst[0]).toMatchObject({ file: 'C:/m/bad.lowpo', area: 6 });
    expect(result.worst[0].triangles).toBeUndefined();
    expect(result.failed).toEqual([{ file: 'C:/m/sub/broken.lowpo', error: expect.any(String) }]);
    expect(app).toBe(before);
    const { findings } = parseReport(text('C:/out/r.json'), 'C:/out/r.json');
    expect(findings.map((f) => f.file)).toEqual(['C:/m/bad.lowpo', 'C:/m/sub/bad.obj']);
    expect(findings[0].triangles!.length).toBeGreaterThan(0);
    expect(findings[0].camera).toBeDefined();
    expect(jobs[0]).toMatchObject({ init: { kind: 'check', total: 4 }, steps: [1, 2, 3, 4], result: { models: 3 } });
  });

  it('gives the same report every time', async () => {
    await run('model.check', { files: ['C:/m/*.lowpo'], report: 'C:/out/1.json' });
    await run('model.check', { files: ['C:/m/*.lowpo'], report: 'C:/out/2.json' });
    expect(text('C:/out/1.json')).toBe(text('C:/out/2.json'));
  });

  it('hides accepted findings and names exceptions nobody needs', async () => {
    const entry = { model: 'bad.lowpo', rule: 'coplanar', objects: ['Carpet', 'Floor'], reason: 'looks right' };
    batch.disk.set('C:/ex.json', { data: JSON.stringify({ exceptions: [entry, { ...entry, model: 'good' }] }), modified: 1 });
    const result = await run('model.check', { files: ['C:/m/*.lowpo'], rules: ['coplanar'], exceptions: 'C:/ex.json' });
    expect(result).toMatchObject({ models: 2, findings: 0, exceptions: { hidden: 1, unused: 1 }, unusedExceptions: [{ model: 'good' }] });
    await expect(run('model.check', { files: ['C:/m'], exceptions: 'ex.json' })).rejects.toThrow(/absolute path/);
  });

  it('checks a document in the background, whole or some objects', async () => {
    const id = show(carpet(0));
    show(carpet(0.01));
    const before = app;
    expect(await run('model.check', { rules: ['coplanar'] }, id)).toMatchObject({ models: 1, high: 1, triangles: 4 });
    expect(await run('model.check', { rules: ['coplanar'], ids: ['Floor'] }, id)).toMatchObject({ findings: 0 });
    expect(app).toBe(before);
    await expect(run('model.check', { files: ['C:/m'], ids: ['Floor'] })).rejects.toThrow(/cannot be used together/);
  });

  it('stops when the job is cancelled, and runs in the background when asked', async () => {
    cancelAt = 1;
    await expect(run('model.check', { files: ['C:/m'] })).rejects.toThrow(/Cancelled/);
    expect(jobs[0].cancelled).toBe(true);
    cancelAt = -1;
    expect(await run('model.check', { files: ['C:/m'], async: true })).toEqual({ jobId: 'job-2', total: 4 });
    await jobs[1].ended;
    expect(jobs[1].result).toMatchObject({ models: 3 });
  });

  it('says clearly what it cannot do', async () => {
    await expect(run('model.check', { files: ['m'] })).rejects.toThrow('"m" is not an absolute path');
    await expect(run('model.check', { files: ['C:/m/*.glb'] })).rejects.toThrow(/No model files/);
    await expect(run('model.check', { files: ['C:/m'], report: 'C:/r.txt' })).rejects.toThrow(/\.json/);
    await expect(run('model.check', { files: ['C:/m/sub/broken.lowpo'] })).rejects.toThrow(/None of the 1 files/);
  });
});

describe('model.fix on files', () => {
  it('only says what it would do, until dryRun is false', async () => {
    const disk = [...batch.disk].map(([path, { data }]) => [path, data]);
    const result = await run('model.fix', { files: ['C:/m'] });
    expect(result).toMatchObject({ dryRun: true, models: 4, changed: 2, unchanged: 1, written: 0, highAfter: 0, next: expect.stringContaining('dryRun false') });
    expect(result.failed).toHaveLength(1);
    expect(result.files[0]).toMatchObject({ file: 'C:/m/bad.lowpo', lifted: 1, largestLift: 3, before: { high: 1, rules: { coplanar: { area: 6 } } }, after: { high: 0 } });
    expect([...batch.disk].map(([path, { data }]) => [path, data])).toEqual(disk);
  });

  it('writes both formats, keeps the old files and leaves nothing to find', async () => {
    const old = text('C:/m/bad.lowpo');
    const result = await run('model.fix', { files: ['C:/m/bad.lowpo', 'C:/m/sub/bad.obj'], dryRun: false, report: 'C:/out/f.json' });
    expect(result).toMatchObject({ written: 2, highAfter: 0 });
    expect(new TextDecoder().decode(batch.disk.get('C:/m/bad.lowpo.bak')!.data as Uint8Array)).toBe(old);
    const { state } = parseProject(text('C:/m/bad.lowpo'));
    expect(state.objects[state.order[1]]).toMatchObject({ name: 'Carpet', materialId: 'blue' });
    expect(state.materials.blue).toEqual(materials.blue);
    // The .mtl beside the file is still the one it names.
    expect(text('C:/m/sub/bad.obj')).toContain('mtllib shared.mtl\n');
    expect(text('C:/m/sub/bad.obj')).toMatch(/usemtl Red[\s\S]*usemtl Blue/);
    expect(await run('model.check', { files: ['C:/m/bad.lowpo', 'C:/m/sub/bad.obj'], rules: ['coplanar'] })).toMatchObject({ models: 2, findings: 0 });
    expect(JSON.parse(text('C:/out/f.json')).files).toHaveLength(2);
    // Another repair keeps the first copy.
    batch.disk.set('C:/m/bad.lowpo', { data: old, modified: 99 });
    await run('model.fix', { files: ['C:/m/bad.lowpo'], dryRun: false });
    expect(batch.disk.has('C:/m/bad.lowpo.1.bak')).toBe(true);
  });

  it('keeps what stands behind something the .mtl makes transparent', async () => {
    const box = (name: string, r: number, from: number) =>
      `o ${name}\n${[-r, r].flatMap((x) => [-r, r].flatMap((y) => [-r, r].map((z) => `v ${x} ${y} ${z}`))).join('\n')}\nusemtl ${name}\n${[[1, 2, 4, 3], [5, 7, 8, 6], [1, 5, 6, 2], [3, 4, 8, 7], [1, 3, 7, 5], [2, 6, 8, 4]].map((f) => `f ${f.map((v) => v + from).join(' ')}`).join('\n')}\n`;
    batch.disk.set('C:/lamp/lamp.obj', { data: `mtllib lamp.mtl\n${box('Shade', 1, 0)}${box('Bulb', 0.5, 8)}`, modified: 1 });
    const hidden = async () => (await run('model.check', { files: ['C:/lamp/lamp.obj'], rules: ['hidden'] })).findings;
    expect(await hidden()).toBe(1);
    batch.disk.set('C:/lamp/lamp.mtl', { data: 'newmtl Shade\nd 0.3\nnewmtl Bulb\nd 1\n', modified: 1 });
    expect(await hidden()).toBe(0);
    expect(await run('model.fix', { files: ['C:/lamp/lamp.obj'], rules: ['hidden'] })).toMatchObject({ changed: 0 });
  });

  it('refuses files that are open in a tab, changed meanwhile, or .glb', async () => {
    const id = show(carpet(0));
    app = { ...app, docs: { ...app.docs, [id]: { ...app.docs[id], filePath: 'C:\\m\\bad.lowpo' } } };
    const old = text('C:/m/bad.lowpo');
    await expect(run('model.fix', { files: ['C:/m/bad.lowpo'], dryRun: false })).rejects.toThrow(/open in the editor/);
    expect(text('C:/m/bad.lowpo')).toBe(old);
    const read = batch.files.readBytes;
    batch.files.readBytes = async (path) => {
      const bytes = await read(path);
      batch.disk.set(path, { data: 'someone else', modified: 1000 });
      return bytes;
    };
    await expect(run('model.fix', { files: ['C:/m/sub/bad.obj'], dryRun: false })).rejects.toThrow(/changed by someone else/);
    expect(text('C:/m/sub/bad.obj')).toBe('someone else');
    batch.files.readBytes = read;
    batch.disk.set('C:/m/x.glb', { data: 'x', modified: 1 });
    await expect(run('model.fix', { files: ['C:/m/x.glb'] })).rejects.toThrow(/cannot be repaired in place/);
  });

  it('does not keep other commands waiting for many files', async () => {
    for (let i = 0; i < 11; i++) batch.disk.set(`C:/many/${i}.lowpo`, { data: project(carpet(0)), modified: 1 });
    expect(await run('model.fix', { files: ['C:/many'], dryRun: false })).toEqual({ jobId: 'job-1', total: 11 });
    await jobs[0].ended;
    expect(jobs[0].result).toMatchObject({ written: 11, highAfter: 0 });
  });

  it('draws before and after with the same cameras', async () => {
    drawing = true;
    const result = await run('model.fix', { files: ['C:/m/bad.lowpo', 'C:/m/sub/bad.obj'], output: 'C:/out/pics' });
    expect(result.pictures).toEqual(['C:/out/pics/fix.png']);
    // Two models with the whole view and the place of the worst finding, each before and after.
    expect(sheets[0].tiles).toHaveLength(8);
    expect(sheets[0].tiles.slice(0, 2).map((t) => t.annotations![0].text)).toEqual(['before', 'after']);
    expect(sheets[0].tiles[0].label).toContain('1 high, coplanar 6 m² -> 0 high, coplanar 0 m²');
    expect((await run('model.fix', { files: ['C:/m/bad.lowpo'] })).image).toMatchObject({ mimeType: 'image/png' });
  });
});

describe('model.fix on a document', () => {
  it('is one undo step, and dryRun changes nothing', async () => {
    show(carpet(0));
    const before = app;
    expect(await run('model.fix', { dryRun: true })).toMatchObject({ dryRun: true, changed: true, lifted: 1 });
    expect(app).toBe(before);
    expect(await run('model.fix')).toMatchObject({ dryRun: false, changed: true, before: { high: 1 }, after: { high: 0 }, objects: ['Carpet'] });
    expect(activeDoc(app).state.objects.Carpet.mesh.positions[1]).toBeCloseTo(0.003, 9);
    await run('history.undo');
    expect(activeDoc(app).state.objects).toEqual(activeDoc(before).state.objects);
    await expect(run('model.fix', { lift: 1 })).rejects.toThrow(/must be more than/);
  });

  it('stays done when the pictures fail', async () => {
    drawing = true;
    const render = snapshots.render;
    snapshots.render = () => Promise.reject(new Error('no GPU'));
    show(carpet(0));
    const result = await run('model.fix');
    snapshots.render = render;
    expect(result.note).toContain('no GPU');
    expect(activeDoc(app).state.objects.Carpet.mesh.positions[1]).toBeCloseTo(0.003, 9);
  });
});

describe('model.check_assembly', () => {
  it('reads a JSON file with names relative to it', async () => {
    batch.disk.set('C:/m/set.json', { data: JSON.stringify({ models: [{ file: 'good.lowpo' }, { file: 'good.lowpo', position: [1, 0, 0] }] }), modified: 1 });
    const result = await run('model.check_assembly', { models: 'C:/m/set.json', rules: ['coplanar'] });
    // The floors share 3 x 4 m, the carpets 1 x 3 m.
    expect(result).toMatchObject({ models: 2, rules: { coplanar: { area: 15 } } });
    expect(result.worst[0]).toMatchObject({ a: { model: 'good' }, b: { model: 'good #2' } });
  });

  it('names the entry that is wrong', async () => {
    batch.disk.set('C:/m/set.json', { data: JSON.stringify([{ file: 'good.lowpo' }, { file: 'good.lowpo', pos: 1 }]), modified: 1 });
    await expect(run('model.check_assembly', { models: 'C:/m/set.json' })).rejects.toThrow(/model 2/);
    await expect(run('model.check_assembly', { models: [{ file: 'C:/m/none.lowpo' }] })).rejects.toThrow(/Model 1, "C:\/m\/none.lowpo"/);
  });
});

describe('the check at export', () => {
  it('warns, refuses or stays quiet', async () => {
    show(carpet(0));
    const warned = await run('export.file', { format: 'glb' });
    expect(warned.base64.length).toBeGreaterThan(100);
    expect(warned.check).toMatchObject({ high: 1, findings: [{ rule: 'coplanar', area: 6 }] });
    expect(warned.check.findings[0].triangles).toBeUndefined();
    await expect(run('export.file', { format: 'obj', check: 'fail' })).rejects.toThrow(/Not exported, the check found 1 serious error: .*6 m²/);
    expect((await run('export.file', { format: 'glb', check: 'off' })).check).toBeUndefined();
    await run('scene.select', { ids: ['Floor'] });
    expect((await run('export.file', { format: 'glb', selectionOnly: true })).check).toBeUndefined();
  });

  it('says nothing about a sound model and does not hold up a huge one', async () => {
    show(stateOf([boxObject('Box', [1, 1, 1], [0, 0, 0])]));
    expect((await run('export.file', { format: 'glb', check: 'fail' })).check).toBeUndefined();
    const side = 180;
    const positions: number[] = [];
    const faces: number[][] = [];
    for (let i = 0; i <= side; i++) for (let j = 0; j <= side; j++) positions.push(i, 0, j);
    for (let i = 0; i < side; i++) for (let j = 0; j < side; j++) faces.push([i * (side + 1) + j, i * (side + 1) + j + 1, (i + 1) * (side + 1) + j + 1, (i + 1) * (side + 1) + j]);
    const box = boxObject('Field', [1, 1, 1], [0, 0, 0]);
    show(stateOf([{ ...box, mesh: { positions, faces } }]));
    expect((await run('export.file', { format: 'stl' })).check).toMatchObject({ high: 0, note: expect.stringContaining('Not checked') });
  });
});
