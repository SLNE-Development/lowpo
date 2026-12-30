// Several agents at once: file locks, no overwriting of newer files, undo of one's own steps only.
import { describe, expect, it } from 'vitest';
import { headlessDocument } from '../batch/headless';
import type { DocState } from '../types';
import { fileJobsSetup, testBox, testModel, testState } from './fileJobsTesting';
import { commandsById } from './index';
import { runCommand } from './registry';

function twoAgents(state: DocState = testState([testBox('Wall'), testBox('Roof')])) {
  const doc = headlessDocument('x', state, { viewport: null, exporter: null });
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const as = (agent: string | null) => (id: string, params: object = {}): Promise<any> => runCommand(commandsById.get(id)!, agent === null ? doc.ctx : { ...doc.ctx, agent }, params);
  const object = (name: string) => Object.values(doc.state.objects).find((o) => o.name === name);
  return { doc, a: as('a'), b: as('b'), user: as(null), object, names: () => doc.state.order.map((id) => doc.state.objects[id].name) };
}
const move = (id: string, x: number) => ({ items: [{ id, position: [x, 0, 0] }] });

describe('history.undo_agent', () => {
  it('takes back only the own steps, newest first, and can itself be undone', async () => {
    const { a, b, user, object, doc } = twoAgents();
    await a('scene.set_transform', move('Wall', 1));
    await b('scene.set_transform', move('Roof', 5));
    await a('scene.set_transform', move('Wall', 2));
    await user('scene.rename_object', { id: 'Roof', name: 'Top' });
    expect(await a('history.undo_agent')).toMatchObject({ undone: [expect.stringContaining('Wall')], left: 1 });
    expect(object('Wall')!.transform.position[0]).toBe(1);
    expect(object('Top')!.transform.position[0]).toBe(5);
    expect(await a('history.undo_agent', { steps: 5 })).toMatchObject({ left: 0 });
    expect(object('Wall')!.transform.position[0]).toBe(0);
    expect(object('Top')!.transform.position[0]).toBe(5);
    expect(await a('history.undo_agent')).toEqual({ undone: [], left: 0 });
    await user('history.undo');
    expect(object('Wall')!.transform.position[0]).toBe(1);
    // The step is there again, so it can be taken back again.
    expect((await a('history.undo_agent')).undone).toHaveLength(1);
    expect((await b('history.list')).entries.at(-1)).toMatchObject({ command: 'history.undo_agent', agent: 'a' });
    expect(doc.doc.past.length).toBeGreaterThan(3);
  });

  it('merges by property but refuses when the same one was changed since, naming who did it', async () => {
    const { a, b, object, doc } = twoAgents();
    await a('scene.set_transform', move('Wall', 1));
    await b('scene.rename_object', { id: 'Wall', name: 'Mauer' });
    await a('history.undo_agent');
    expect(object('Mauer')!.transform.position[0]).toBe(0);
    await a('scene.set_transform', move('Mauer', 3));
    await b('scene.set_transform', move('Mauer', 4));
    const before = doc.state;
    await expect(a('history.undo_agent')).rejects.toThrow(/"transform" of object "Mauer" was changed since.*agent b.*Nothing was undone/);
    expect(doc.state).toBe(before);
    await expect(runCommand(commandsById.get('history.undo_agent')!, doc.ctx, {})).rejects.toThrow('Pass "agent"');
  });

  it('brings deleted objects back to their place and keeps what others use', async () => {
    const { a, b, names } = twoAgents(testState([testBox('One'), testBox('Two'), testBox('Three')]));
    await a('scene.delete_objects', { ids: ['Two'] });
    await b('scene.add_primitive', { type: 'cube', name: 'New' });
    await a('history.undo_agent');
    expect(names()).toEqual(['One', 'Two', 'Three', 'New']);

    const { id } = await a('scene.add_primitive', { type: 'cube', name: 'Parent' });
    await b('scene.set_parent', { ids: ['New'], parentObjectId: id });
    await expect(a('history.undo_agent')).rejects.toThrow('object "Parent" is used by object "New"');
  });
});

describe('file locks', () => {
  const setup = () => fileJobsSetup({ 'a.lowpo': testModel(testBox('Box')), 'b.lowpo': testModel(testBox('Box')) });
  const rename = { files: ['/art'], commands: [{ tool: 'scene_rename_object', params: { id: 'Box', name: 'Crate' } }] };

  it('keeps files for the agent that locked them', async () => {
    const t = setup();
    await expect(t.run('file.lock', { files: ['/art'] })).rejects.toThrow('Pass "agent"');
    const { locked } = await t.run('file.lock', { files: ['/art/*.lowpo'], note: 'roof', minutes: 5 }, 'a');
    expect(locked.map((l: { path: string }) => l.path)).toEqual(['/art/a.lowpo', '/art/b.lowpo']);
    await expect(t.run('file.lock', { files: ['/art/a.lowpo'] }, 'b')).rejects.toThrow('locked by "a"');
    expect((await t.run('file.locks', {})).locks).toHaveLength(2);
    expect(await t.run('file.unlock', { files: ['/art/b.lowpo'] }, 'b')).toEqual({ unlocked: [] });
    await expect(t.run('file.unlock', { force: true }, 'b')).rejects.toThrow('force needs files');
    expect(await t.run('file.unlock', { files: ['/art/b.lowpo'], force: true }, 'b')).toEqual({ unlocked: ['/art/b.lowpo'] });
    expect(await t.run('file.unlock', {}, 'a')).toEqual({ unlocked: ['/art/a.lowpo'] });
  });

  it('runs over many files report locked ones and change the rest', async () => {
    const t = setup();
    await t.run('file.lock', { files: ['/art/a.lowpo'] }, 'a');
    const result = await t.run('files.run', rename, 'b');
    expect(result).toMatchObject({ done: 1, failed: [{ file: '/art/a.lowpo', error: expect.stringContaining('locked by "a"') }] });
    expect(t.namesIn('/art/a.lowpo')).toEqual(['Box']);
    expect(await t.run('files.run', { ...rename, files: ['/art/a.lowpo'] }, 'a')).toMatchObject({ ok: true });
  });
});
