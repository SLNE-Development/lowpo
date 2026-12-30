// files.run over an in-memory disk, in this process and with (simulated) worker processes.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { jobService, useJobs } from '../../app/jobs';
import { parseProject } from '../project';
import { fileJobsSetup, testBox, testModel } from './fileJobsTesting';
import { commandsById } from './index';
import { defineCommand } from './registry';

const box = testModel(testBox('Box'));
function setup(names: string[]) {
  const all = fileJobsSetup(Object.fromEntries(names.map((name) => [name, box])));
  return { ...all, run: (params: object) => all.run('files.run', params) };
}
const rename = [{ tool: 'scene_rename_object', params: { id: 'Box', name: 'Crate' } }];
afterEach(() => useJobs.setState({ jobs: [] }));

describe('files.run', () => {
  it('changes every file, one failure does not stop the others, and says what it did', async () => {
    const t = setup(['a.lowpo', 'sub/b.lowpo', 'c.lowpo']);
    t.disk.set('/art/bad.lowpo', { data: 'not a model', modified: 99 });
    const result = await t.run({ files: ['/art'], commands: rename, backup: '/backup' });
    expect(result).toMatchObject({ ok: false, files: 4, done: 3, changed: 3, changedFiles: ['/art/a.lowpo', '/art/c.lowpo', '/art/sub/b.lowpo'] });
    expect(result.failed).toEqual([{ file: '/art/bad.lowpo', error: expect.any(String) }]);
    expect(t.namesIn('/art/sub/b.lowpo')).toEqual(['Crate']);
    // The backup is the file as it was.
    expect(t.namesIn('/backup/art/sub/b.lowpo')).toEqual(['Box']);
    expect(t.disk.get('/art/bad.lowpo')!.data).toBe('not a model');
  });

  it('uses results of earlier commands and hands the results of a script out', async () => {
    const t = setup(['a.lowpo']);
    const commands = [
      { tool: 'scene_add_primitive', params: { type: 'cube', name: 'Lid' }, as: 'lid' },
      { tool: 'scene_rename_object', params: { id: '$lid.id', name: '$$5 lid' } },
    ];
    const result = await t.run({ files: ['/art/a.lowpo'], commands, script: { code: 'console.log("hi"); return (await lowpo.state()).objects.map((o) => o.name).concat(args)' }, args: ['x'] });
    expect(result.results).toEqual([{ file: '/art/a.lowpo', result: ['Box', '$5 lid', 'x'], logs: ['hi'], warnings: undefined }]);
    await expect(t.run({ files: ['/art'], commands: [{ tool: 'scene_rename_object', params: { id: '$nope' } }] })).rejects.toThrow('"$nope" does not name an earlier command');
    await expect(t.run({ files: ['/art'], commands: [{ tool: 'document_close' }] })).rejects.toThrow('cannot run on a file that is not open');
  });

  it('writes nothing in a dry run and leaves unchanged files alone', async () => {
    const t = setup(['a.lowpo', 'b.lowpo']);
    const before = new Map(t.disk);
    const result = await t.run({ files: ['/art'], commands: rename, dryRun: true, export: { format: 'glb' } });
    expect(result).toMatchObject({ ok: true, dryRun: true, wouldChange: ['/art/a.lowpo', '/art/b.lowpo'], exported: 2 });
    for (const [path, file] of before) expect(t.disk.get(path)).toBe(file);
    expect([...t.disk.keys()].filter((path) => path.startsWith('/art'))).toHaveLength(2);
    const reading = await t.run({ files: ['/art'], script: { code: 'return 1' } });
    expect(reading).toMatchObject({ changed: 0, changedFiles: [] });
    expect(t.disk.get('/art/a.lowpo')).toBe(before.get('/art/a.lowpo'));
  });

  it('goes on with an interrupted run without doing a file twice', async () => {
    const t = setup(['a.lowpo', 'b.lowpo', 'c.lowpo']);
    const add = [{ tool: 'scene_add_primitive', params: { type: 'cube', name: 'New' } }];
    const work = { files: ['/art'], commands: add, report: '/log/run.jsonl' };
    // Cancelled while the first file is worked on.
    const { jobId } = await t.run({ ...work, async: true });
    jobService.cancel(jobId);
    await vi.waitFor(() => expect(jobService.get(jobId)!.status).toBe('cancelled'));
    expect(jobService.get(jobId)!.result).toMatchObject({ cancelled: true });
    const done = [...t.disk.keys()].filter((path) => path.startsWith('/art') && t.namesIn(path).length === 2);
    expect(done.length).toBeLessThan(3);

    await expect(t.run(work)).rejects.toThrow('exists already');
    await expect(t.run({ ...work, commands: rename, resume: true })).rejects.toThrow('other commands');
    const rest = await t.run({ ...work, resume: true });
    expect(rest).toMatchObject({ ok: true, done: 3, skipped: done.length });
    for (const name of ['a', 'b', 'c']) expect(t.namesIn(`/art/${name}.lowpo`)).toEqual(['Box', 'New']);

    // Killed after a file was saved and before that was noted: it counts as done.
    const log = String(t.disk.get('/log/run.jsonl')!.data);
    const lines = log.split('\n').filter((line) => !(line.includes('"type":"file"') && line.includes('c.lowpo')));
    t.disk.set('/log/run.jsonl', { data: `${lines.join('\n')}{"type":"fi`, modified: 1 });
    expect(await t.run({ ...work, resume: true })).toMatchObject({ ok: true, skipped: 3 });
    expect(t.namesIn('/art/c.lowpo')).toEqual(['Box', 'New']);
  });

  it('does not write over a file that changed meanwhile', async () => {
    const t = setup(['a.lowpo']);
    const code = 'await lowpo.execute("scene_rename_object", { id: "Box", name: "Mine" }); await new Promise((done) => setTimeout(done, 100));';
    const running = t.run({ files: ['/art/a.lowpo'], script: { code } });
    await vi.waitFor(() => expect(String(t.disk.get([...t.disk.keys()].find((path) => path.endsWith('.jsonl')) ?? '')?.data)).toContain('begin'));
    await new Promise((done) => setTimeout(done, 20));
    t.disk.set('/art/a.lowpo', { data: testModel(testBox('Theirs')), modified: 12345 });
    expect((await running).failed).toEqual([{ file: '/art/a.lowpo', error: expect.stringContaining('changed on disk') }]);
    expect(t.namesIn('/art/a.lowpo')).toEqual(['Theirs']);
  });

  it('shares the files between processes with the same result, and survives one that dies', async () => {
    const t = setup(Array.from({ length: 9 }, (_, i) => `m${i}.lowpo`));
    t.jobs.crashOn = 'm4.lowpo';
    const work = { files: ['/art'], commands: rename, concurrency: 3, memoryLimit: 500 };
    const result = await t.run(work);
    expect(result).toMatchObject({ files: 9, done: 8, processes: 3 });
    expect(result.failed).toEqual([{ file: '/art/m4.lowpo', error: expect.stringMatching(/ended while it worked on this file.*500 MB/) }]);
    expect(t.jobs.started).toBeGreaterThan(3);
    expect(t.namesIn('/art/m8.lowpo')).toEqual(['Crate']);
    // Again with the crash gone: only the missing one.
    t.jobs.crashOn = null;
    expect(await t.run({ ...work, resume: true, report: result.report })).toMatchObject({ ok: true, done: 9, skipped: 8 });
  });

  it('checks the result and keeps a model with serious findings from being written', async () => {
    const check = defineCommand({
      id: 'model.check',
      title: 'x',
      description: 'x',
      params: z.object({ files: z.array(z.string()) }),
      history: false,
      async run(ctx, p) {
        const { state } = parseProject(await ctx.services.batch!.files.readText(p.files[0]));
        const worst = Object.values(state.objects).map((o) => ({ rule: 'naming', severity: o.name === 'Crate' ? 'high' : 'low', message: `name ${o.name}` }));
        const high = worst.filter((f) => f.severity === 'high').length;
        return { models: 1, findings: worst.length, high, medium: 0, low: worst.length - high, worst };
      },
    });
    const known = commandsById as Map<string, unknown>;
    const real = known.get('model.check');
    known.set('model.check', check);
    try {
      const t = setup(['a.lowpo']);
      const bad = await t.run({ files: ['/art'], commands: rename, check: true });
      expect(bad.failed).toEqual([{ file: '/art/a.lowpo', error: expect.stringContaining('1 serious problem') }]);
      expect(t.namesIn('/art/a.lowpo')).toEqual(['Box']);
      const anyway = await t.run({ files: ['/art'], commands: rename, check: { stopAt: 'never' } });
      expect(anyway).toMatchObject({ ok: true, findings: 1, filesWithFindings: [{ file: '/art/a.lowpo', high: 1 }] });
      expect(t.namesIn('/art/a.lowpo')).toEqual(['Crate']);
      expect([...t.disk.keys()].filter((path) => path.startsWith('/temp'))).toEqual([]);
    } finally {
      if (real) known.set('model.check', real);
      else known.delete('model.check');
    }
  });
});
