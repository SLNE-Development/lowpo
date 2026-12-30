import { beforeEach, describe, expect, it, vi } from 'vitest';
import { runSandboxed } from '../../agentTools/scriptSandbox';
import type { AgentToolsService } from '../agent/service';
import { memoryBatch } from '../batch/testing';
import { defaultPreferences, parsePreferences } from '../preferences';
import { clearSessionGenerators } from './generatorFiles';
import { testContext } from './testContext';

const TOWER = `
const generator = {
  name: 'tower', title: 'Turm', description: 'A tower of blocks.',
  params: {
    floors: { type: 'integer', default: 3, min: 1, max: 10 },
    size: { default: 2, min: 1, max: 5, step: 0.5 },
    roof: { default: true },
    style: { options: ['plain', 'crooked'], default: 'plain' },
    wall: { default: '#aa8866' },
  },
};
async function build(p, lowpo) {
  const m = await lowpo.execute('material.create', { name: 'Turmwand', baseColor: p.wall });
  for (let i = 0; i < p.floors; i++) {
    await lowpo.execute('scene_add_primitive', { type: 'cube', size: p.size, position: [p.style === 'crooked' ? Math.random() : 0, p.size * (i + 0.5), 0], materialId: m.id, name: 'Stock' });
  }
  if (p.roof) await lowpo.execute('build.roof', { type: 'hip', width: p.size, depth: p.size, position: [0, p.size * p.floors, 0] });
  console.log('built', p.floors);
  return { height: p.size * p.floors };
}
// The end`;

let t: ReturnType<typeof testContext>;
let disk: ReturnType<typeof memoryBatch>;
const shots = vi.fn(async (opts: { width: number; height: number }, doc: { state: { order: readonly string[] } }) => ({ base64: `png${doc.state.order.length}`, width: opts.width, height: opts.height }));

beforeEach(() => {
  clearSessionGenerators();
  shots.mockClear();
  disk = memoryBatch({
    'C:/gen/tower.js': TOWER,
    'C:/gen/broken.js': 'const generator = {',
    'C:/gen/bad.js': "const generator = { name: 'bad', params: { a: { default: 5, max: 2 } } };\nfunction build() {}",
    'C:/gen/notes.txt': 'no',
  });
  const agent: Partial<AgentToolsService> = {
    runJs: (code, args, handler, timeoutMs) =>
      Promise.race([
        runSandboxed(code, args, handler, (level, text) => void handler({ op: 'log', level, text })),
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error(`The script did not finish within ${timeoutMs} ms and was stopped`)), timeoutMs)),
      ]),
    readScriptFile: (path) => disk.files.readText(path),
  };
  t = testContext({ batch: disk, agent: agent as AgentToolsService, viewport: { screenshot: shots } as never });
});
const own = async () => (await t.run('generator.list')).generators.filter((g: { builtIn: boolean }) => !g.builtIn);

describe('generator.register, list, unregister', () => {
  it('registers a file, lists it next to the built-in ones and forgets it again', async () => {
    const before = t.state;
    const r = await t.run('generator.register', { file: 'C:\\gen\\tower.js' });
    expect(r.registered).toMatchObject([{ name: 'tower', title: 'Turm', file: 'C:/gen/tower.js', params: { floors: { type: 'integer', max: 10 }, size: { type: 'number' }, roof: { type: 'boolean' }, style: { type: 'choice' }, wall: { type: 'color' } } }]);
    expect(t.state).toBe(before);
    expect(t.app.preferences.generatorFiles).toEqual(['C:/gen/tower.js']);
    // Kept between launches.
    expect(parsePreferences(JSON.parse(JSON.stringify(t.app.preferences))).generatorFiles).toEqual(['C:/gen/tower.js']);
    await t.run('generator.register', { file: 'c:/gen/TOWER.js' }).catch(() => {});
    expect(t.app.preferences.generatorFiles).toHaveLength(1);
    const list = await t.run('generator.list');
    expect(list.generators.map((g: { name: string }) => g.name)).toEqual(['einfamilienhaus', 'mehrfamilienhaus', 'kirche', 'auto', 'tower']);
    expect(list.generators[0]).toMatchObject({ builtIn: true, params: { width: { type: 'number', min: 4 }, wall: { type: 'color' } } });
    expect(await t.run('generator.unregister', { name: 'tower' })).toEqual({ removed: 'tower', file: 'C:/gen/tower.js' });
    expect(t.app.preferences.generatorFiles).toEqual(defaultPreferences.generatorFiles);
    await expect(t.run('generator.unregister', { name: 'tower' })).rejects.toThrow('no own generator');
    await expect(t.run('generator.unregister', { name: 'kirche' })).rejects.toThrow('built in');
  });

  it('takes folders and names what is wrong with a file', async () => {
    const r = await t.run('generator.register', { folder: 'C:/gen' });
    expect(r.registered.map((g: { name: string }) => g.name)).toEqual(['tower']);
    expect(r.failed.map((f: { file: string }) => f.file)).toEqual(['C:/gen/bad.js', 'C:/gen/broken.js']);
    expect(r.failed[0].error).toBe('The default of parameter "a" must be at most 2');
    const code = (text: string) => t.run('generator.register', { code: text });
    await expect(code('const x = 1;')).rejects.toThrow('no "const generator');
    await expect(code("const generator = { name: 'a' };")).rejects.toThrow('async function build');
    await expect(code("export const generator = { name: 'a' };")).rejects.toThrow('plain script');
    await expect(code("const generator = { name: 'kirche' }; function build() {}")).rejects.toThrow('built-in');
    await expect(code("const generator = { name: 'tower' }; function build() {}")).rejects.toThrow('taken by C:/gen/tower.js');
    await expect(t.run('generator.register', {})).rejects.toThrow('exactly one');
    await expect(t.run('generator.register', { file: 'tower.js' })).rejects.toThrow('absolute path');
  });

  it('lists a file that has gone or broken, and uses a changed one at once', async () => {
    await t.run('generator.register', { file: 'C:/gen/tower.js' });
    await disk.files.writeText('C:/gen/tower.js', TOWER.replace("title: 'Turm'", "title: 'Hochhaus'"));
    expect((await own())[0].title).toBe('Hochhaus');
    disk.disk.delete('C:/gen/tower.js');
    const list = await t.run('generator.list');
    expect(list.broken).toMatchObject([{ file: 'C:/gen/tower.js', error: expect.stringContaining('does not exist') }]);
    expect(await t.run('generator.unregister', { name: 'C:/gen/tower.js' })).toMatchObject({ file: 'C:/gen/tower.js' });
  });
});

describe('generator.run and generator.preview', () => {
  beforeEach(() => t.run('generator.register', { code: TOWER }));

  it('adds the model as one group in one undo step', async () => {
    const empty = t.state;
    const r = await t.run('generator.run', { name: 'tower', params: { floors: 4 }, position: [10, 0, 0], rotation: 90 });
    expect(r).toMatchObject({ generator: 'tower', params: { floors: 4, size: 2, roof: true, style: 'plain', wall: '#aa8866' }, objects: 5, result: { height: 8 }, logs: [{ level: 'log', text: 'built 4' }] });
    expect(t.state.groups[r.groupId]).toMatchObject({ name: 'Turm', parentId: null });
    expect(r.bounds.min[1]).toBeCloseTo(0, 6);
    expect(r.bounds.max[1]).toBeGreaterThan(8);
    expect((r.bounds.min[0] + r.bounds.max[0]) / 2).toBeCloseTo(10, 6);
    // Again: its materials are not added twice.
    const materials = Object.keys(t.state.materials).length;
    await t.run('generator.run', { name: 'tower', groupName: 'Zweiter' });
    expect(Object.keys(t.state.materials)).toHaveLength(materials);
    await t.run('history.undo');
    await t.run('history.undo');
    expect(t.state.order).toEqual(empty.order);
    expect(t.state.groups).toEqual({});
  });

  it('is deterministic by seed', async () => {
    const build = async (seed: number) => {
      const r = await t.run('generator.run', { name: 'tower', params: { style: 'crooked', roof: false }, seed, dryRun: true });
      return JSON.stringify(r.bounds);
    };
    expect(await build(7)).toBe(await build(7));
    expect(await build(7)).not.toBe(await build(8));
  });

  it('changes nothing in a dry run, a preview or a failure', async () => {
    const before = t.app;
    expect(await t.run('generator.run', { name: 'tower', dryRun: true })).toMatchObject({ dryRun: true, objects: 4 });
    const shot = await t.run('generator.preview', { name: 'tower', width: 320, height: 240 });
    expect(shot).toMatchObject({ image: { mimeType: 'image/png', base64: 'png4' }, width: 320, objects: 4 });
    expect(shots.mock.calls[0][0]).toMatchObject({ offscreen: true, fit: true, view: 'iso' });
    await expect(t.run('generator.run', { name: 'tower', params: { floors: 11 } })).rejects.toThrow('"floors" must be at most 10, got 11');
    await expect(t.run('generator.run', { name: 'tower', params: { floor: 1, roof: 1 } })).rejects.toThrow('"floor" is not a parameter; "roof" must be true or false');
    await expect(t.run('generator.run', { name: 'nope' })).rejects.toThrow('Available: einfamilienhaus, mehrfamilienhaus, kirche, auto, tower');
    const code = (body: string) => t.run('generator.register', { code: `const generator = { name: 'x' }; async function build(p, lowpo) { ${body} }` });
    await code("await lowpo.execute('scene.add_primitive', { type: 'cube' }); console.log('here'); throw new Error('boom');");
    await expect(t.run('generator.run', { name: 'x' })).rejects.toThrow(/failed, nothing was added: boom \(script\.js, line 1\)\nConsole output:\n\[log\] here/);
    await code("await lowpo.execute('generator.run', { name: 'x' });");
    await expect(t.run('generator.run', { name: 'x' })).rejects.toThrow('cannot be run from a generator');
    await code('');
    await expect(t.run('generator.run', { name: 'x' })).rejects.toThrow('made no objects');
    expect(t.state).toBe(before.docs[before.activeDocId].state);
  });

  it('runs built-in generators with checked limits', async () => {
    const parent = await t.run('group.create', { name: 'Dorf', ids: [] });
    const r = await t.run('generator.run', { name: 'kirche', params: { towerHeight: 30 }, groupId: 'Dorf', groupName: 'Dom' });
    expect(t.state.groups[r.groupId]).toMatchObject({ name: 'Dom', parentId: parent.id });
    expect(r.objects).toBeGreaterThan(3);
    await expect(t.run('generator.run', { name: 'kirche', params: { towerHeight: 300 } })).rejects.toThrow('at most 60');
  });
});
