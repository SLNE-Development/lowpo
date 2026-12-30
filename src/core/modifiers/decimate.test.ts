import { beforeEach, describe, expect, it } from 'vitest';
import { commandsById } from '../commands';
import { runCommand, type CommandContext } from '../commands/registry';
import { triangleCount } from '../mesh/decimate';
import { deviation } from '../mesh/nearest';
import { parseProject, serializeProject } from '../project';
import { activeDoc, createAppState } from '../state';
import type { AppState } from '../types';
import { evaluateObject } from './evaluate';
import { isClosedManifold } from './testing';

let app: AppState;
const ctx: CommandContext = {
  get: () => app,
  set: (update) => {
    app = update(app);
  },
  services: { viewport: null, exporter: null },
};
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const run = async (id: string, params?: unknown): Promise<any> => runCommand(commandsById.get(id)!, ctx, params);
const state = () => activeDoc(app).state;

beforeEach(() => {
  app = createAppState();
});

describe('decimate modifier', () => {
  it('reaches a ratio or a count, is saved, can be updated and applied', async () => {
    const { id } = await run('scene.add_primitive', { type: 'uv_sphere' });
    const base = state().objects[id].mesh;
    const before = triangleCount(base);
    const added = await run('modifier.add', { objectId: id, type: 'decimate' });
    expect(added.error).toBeUndefined();
    const half = evaluateObject(state(), id).mesh;
    expect(triangleCount(half)).toBeLessThanOrEqual(before / 2);
    expect(state().objects[id].mesh).toBe(base);

    await run('modifier.update', { objectId: id, modifierId: added.id, triangles: 100 });
    expect(triangleCount(evaluateObject(state(), id).mesh)).toBeLessThanOrEqual(100);
    for (const compact of [false, true]) {
      expect(parseProject(serializeProject(activeDoc(app), { compact })).state.objects[id].modifiers).toEqual(state().objects[id].modifiers);
    }

    await run('modifier.update', { objectId: id, modifierId: added.id, triangles: 20, maxError: 0.02 });
    const close = evaluateObject(state(), id).mesh;
    expect(deviation(base, close).max).toBeLessThanOrEqual(0.02);
    expect(triangleCount(close)).toBeLessThan(before);

    await run('modifier.update', { objectId: id, modifierId: added.id, triangles: null, maxError: 0, ratio: 0.1 });
    const shown = evaluateObject(state(), id).mesh;
    await run('modifier.apply', { objectId: id, modifierId: added.id });
    expect(state().objects[id]).toMatchObject({ mesh: shown, modifiers: [] });
    expect(isClosedManifold(shown)).toBe(true);
    await run('history.undo');
    expect(state().objects[id].mesh).toBe(base);
  });

  it('refuses parameters of other types', async () => {
    const { id } = await run('scene.add_primitive', { type: 'cube' });
    await expect(run('modifier.add', { objectId: id, type: 'decimate', levels: 2 })).rejects.toThrow('not a parameter of a decimate modifier');
  });
});
