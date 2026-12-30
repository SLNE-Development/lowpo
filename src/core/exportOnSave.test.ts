import { beforeEach, describe, expect, it } from 'vitest';
import { createExporter, createImporter } from '../io';
import { memoryBatch } from './batch/testing';
import { commandsById } from './commands';
import { runCommand, type CommandContext } from './commands/registry';
import { parseExportTargets, resolveTarget } from './exportOnSave';
import { parseProject } from './project';
import { activeDoc, createAppState } from './state';
import type { AppState, Services } from './types';

let app: AppState;
let disk: ReturnType<typeof memoryBatch>;
const services = {} as Services;
const ctx: CommandContext = { get: () => app, set: (update) => void (app = update(app)), services };
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const run = (id: string, params?: unknown): Promise<any> => runCommand(commandsById.get(id)!, ctx, params) as Promise<any>;

/** What file_save and Ctrl+S do. */
async function save(filePath: string) {
  const { json, revision } = await run('document.serialize', { compact: true });
  await disk.files.writeText(filePath, json);
  return run('document.mark_saved', { filePath, name: 'crate', revision });
}

beforeEach(async () => {
  app = createAppState();
  disk = memoryBatch({ 'S:/game/Assets/Models/other.fbx': 'x', 'S:/game/Source/other.lowpo': 'x' });
  Object.assign(services, { viewport: null, exporter: createExporter(), importer: createImporter(), batch: disk });
  await run('scene.add_primitive', { type: 'cube', name: 'Crate' });
});

describe('export.on_save', () => {
  it('writes the files with every save, is undoable and saved with the project', async () => {
    const targets = [{ path: '..\\Assets\\Models\\crate.fbx', preset: 'unity' }, { path: 'S:/game/Assets/Models/crate.obj' }];
    const dry = await run('export.on_save', { targets, dryRun: true });
    expect(dry.dryRun).toBe(true);
    expect(activeDoc(app).state.exportOnSave).toBeUndefined();
    const steps = activeDoc(app).past.length;
    await run('export.on_save', { targets });
    expect(activeDoc(app).past).toHaveLength(steps + 1);

    const saved = await save('S:/game/Source/crate.lowpo');
    expect(saved.exports.map((e: { path: string; error?: string }) => [e.path, e.error])).toEqual([['S:/game/Assets/Models/crate.fbx', undefined], ['S:/game/Assets/Models/crate.obj', undefined]]);
    expect(saved.exports[1].files).toEqual(['S:/game/Assets/Models/crate.mtl']);
    expect(disk.disk.get('S:/game/Assets/Models/crate.fbx')!.data.length).toBe(saved.exports[0].bytes);
    expect(activeDoc(app).dirty).toBe(false);
    // The targets are in the file.
    expect(parseProject(await disk.files.readText('S:/game/Source/crate.lowpo')).state.exportOnSave).toEqual([{ path: '../Assets/Models/crate.fbx', preset: 'unity' }, { path: 'S:/game/Assets/Models/crate.obj' }]);
    expect((await run('export.on_save')).targets[0].writes).toBe('S:/game/Assets/Models/crate.fbx');

    // The next save has the change, and an undone setting no longer exports.
    const first = disk.disk.get('S:/game/Assets/Models/crate.obj')!.data;
    await run('scene.set_transform', { items: [{ id: 'Crate', position: [3, 0, 0] }] });
    await save('S:/game/Source/crate.lowpo');
    expect(disk.disk.get('S:/game/Assets/Models/crate.obj')!.data).not.toBe(first);
    await run('export.on_save', { targets: [] });
    expect(activeDoc(app).state).not.toHaveProperty('exportOnSave');
    expect(await save('S:/game/Source/crate.lowpo')).not.toHaveProperty('exports');
    await run('history.undo');
    expect(activeDoc(app).state.exportOnSave).toHaveLength(2);
  });

  it('reports a failed export and still saves; folders are never created', async () => {
    await run('export.on_save', { targets: [{ path: 'S:/elsewhere/crate.fbx' }, { path: '../Assets/Models/crate.glb' }] });
    const saved = await save('S:/game/Source/crate.lowpo');
    expect(saved.exports[0]).toEqual({ path: 'S:/elsewhere/crate.fbx', error: 'The folder "S:/elsewhere/" does not exist' });
    expect(saved.exports[1].bytes).toBeGreaterThan(100);
    expect(activeDoc(app).dirty).toBe(false);
  });

  it('writes at once with now, and needs a file for relative paths', async () => {
    const now = await run('export.on_save', { targets: [{ path: 'S:/game/Assets/Models/crate.fbx' }, { path: 'crate.glb' }], now: true });
    expect(now.exports[0].bytes).toBeGreaterThan(100);
    expect(now.exports[1].error).toContain('has none yet');
    expect(disk.disk.has('S:/game/Assets/Models/crate.fbx')).toBe(true);
  });

  it('refuses other kinds of files and two targets for one file', async () => {
    for (const path of ['S:/game/run.exe', 'S:/game/model.json', 'S:/game/x']) await expect(run('export.on_save', { targets: [{ path }] })).rejects.toThrow('must end in');
    await expect(run('export.on_save', { targets: [{ path: 'S:/a/x.fbx' }, { path: 's:/A/b/../X.fbx' }] })).rejects.toThrow('same file');
    expect(parseExportTargets([{ path: 'a.exe' }, 5, { path: 'a.fbx', preset: 'nonsense' }, { path: 'b.fbx' }])).toEqual([{ path: 'b.fbx' }]);
    expect(resolveTarget('../../x.fbx', 'S:\\a\\b\\c.lowpo')).toBe('S:/x.fbx');
  });
});
