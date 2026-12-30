// files.export and files.stale_exports with the real exporter over an in-memory disk.
import { afterEach, describe, expect, it } from 'vitest';
import { useJobs } from '../../app/jobs';
import { MANIFEST } from './filesExport';
import { fileJobsSetup, testBox, testModel } from './fileJobsTesting';

afterEach(() => useJobs.setState({ jobs: [] }));
const setup = () => fileJobsSetup({ 'chair.lowpo': testModel(testBox('Chair')), 'props/lamp.lowpo': testModel(testBox('Lamp', [1, 2, 1])) });
const work = { files: ['/art'], format: 'obj', output: '/game/Models' };

describe('files.export', () => {
  it('mirrors the folders, writes obj with mtl, and exports only what changed', async () => {
    const t = setup();
    const first = await t.run('files.export', work);
    expect(first).toMatchObject({ ok: true, files: 2, exportedCount: 4, upToDate: 0 });
    expect(first.exported).toEqual(['/game/Models/chair.mtl', '/game/Models/chair.obj', '/game/Models/props/lamp.mtl', '/game/Models/props/lamp.obj']);
    const text = t.disk.get('/game/Models/props/lamp.obj')!.data as string;
    expect(text).toContain('mtllib lamp.mtl');
    expect(text.match(/^f /gm)).toHaveLength(6);

    expect(await t.run('files.export', work)).toMatchObject({ exportedCount: 0, upToDate: 2 });
    // Only touched (a fresh checkout): the content decides.
    const chair = t.disk.get('/art/chair.lowpo')!;
    t.disk.set('/art/chair.lowpo', { ...chair, modified: 5000 });
    expect(await t.run('files.export', work)).toMatchObject({ exportedCount: 0, upToDate: 2 });
    t.disk.set('/art/chair.lowpo', { data: testModel(testBox('Stool')), modified: 6000 });
    expect(await t.run('files.export', { ...work, dryRun: true })).toMatchObject({ exportedCount: 2, dryRun: true });
    expect((await t.run('files.export', work)).exported).toEqual(['/game/Models/chair.mtl', '/game/Models/chair.obj']);
    // Other options are another export.
    expect(await t.run('files.export', { ...work, animations: false })).toMatchObject({ exportedCount: 4 });
    expect(await t.run('files.export', { ...work, onlyChanged: false })).toMatchObject({ exportedCount: 4 });
  });

  it('gives the same files with worker processes', async () => {
    const [one, two] = [setup(), setup()];
    await one.run('files.export', { ...work, format: ['glb', 'obj'] });
    await two.run('files.export', { ...work, format: ['glb', 'obj'], concurrency: 2 });
    expect(two.jobs.started).toBe(2);
    for (const [path, file] of one.disk) {
      if (path.startsWith('/game') && !path.endsWith(MANIFEST)) expect(two.disk.get(path)!.data, path).toEqual(file.data);
    }
    const outputs = JSON.parse(two.disk.get(`/game/Models/${MANIFEST}`)!.data as string).exports;
    expect(outputs['/art/chair.lowpo|obj'].outputs).toEqual(['chair.obj', 'chair.mtl']);
    expect(outputs['/art/chair.lowpo|glb'].outputs).toEqual(['chair.glb']);
  });

  it('refuses two models for one file', async () => {
    const t = setup();
    t.disk.set('/other/chair.lowpo', { data: testModel(testBox('Other')), modified: 1 });
    await expect(t.run('files.export', { ...work, files: ['/art', '/other'] })).rejects.toThrow('would both be written to');
  });
});

describe('files.stale_exports', () => {
  it('reports outdated, missing and orphaned exports', async () => {
    const t = setup();
    expect(await t.run('files.stale_exports', work)).toMatchObject({ staleCount: 2, stale: [{ state: 'missing' }, { state: 'missing' }] });
    await t.run('files.export', work);
    expect(await t.run('files.stale_exports', work)).toMatchObject({ staleCount: 0, current: 2, orphans: [] });
    t.disk.set('/art/chair.lowpo', { data: testModel(testBox('Stool')), modified: 9000 });
    t.disk.delete('/art/props/lamp.lowpo');
    expect(await t.run('files.stale_exports', { files: ['/art'], output: '/game/Models' })).toEqual({
      stale: [{ file: '/art/chair.lowpo', export: '/game/Models/chair.obj', state: 'outdated', reason: 'the model has changed since' }],
      staleCount: 1,
      current: 0,
      orphans: ['/game/Models/props/lamp.obj'],
    });
  });

  it('compares times next to the models', async () => {
    const t = setup();
    await t.run('files.export', { files: ['/art'], format: 'glb' });
    expect(await t.run('files.stale_exports', { files: ['/art'] })).toMatchObject({ staleCount: 0, current: 2 });
    t.disk.set('/art/chair.lowpo', { ...t.disk.get('/art/chair.lowpo')!, modified: 9000 });
    expect((await t.run('files.stale_exports', { files: ['/art'] })).stale).toEqual([{ file: '/art/chair.lowpo', export: '/art/chair.glb', state: 'outdated', reason: 'older than the model' }]);
    expect(await t.run('files.export', { files: ['/art'], format: 'glb' })).toMatchObject({ exportedCount: 1, upToDate: 1 });
  });
});
