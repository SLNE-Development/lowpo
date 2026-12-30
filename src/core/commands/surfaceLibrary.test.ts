import { beforeEach, describe, expect, it } from 'vitest';
import { memoryBatch } from '../batch/testing';
import { parseProject, serializeProject } from '../project';
import { createDoc } from '../state';
import { testEditor } from '../surface/testing';
import type { DocState } from '../types';

let batch: ReturnType<typeof memoryBatch>;
let editor: ReturnType<typeof testEditor>;
beforeEach(() => {
  batch = memoryBatch();
  editor = testEditor({ batch });
});

const LIBRARY = 'C:/game/materials.lowpo';
const load = (path: string): DocState => parseProject(batch.disk.get(path)!.data as string).state;
const named = (state: DocState, name: string) => Object.values(state.materials).find((m) => m.name === name);
/** Writes a file with one box per material. */
async function model(path: string, materials: { name: string; [key: string]: unknown }[], texture?: string) {
  const other = testEditor({ batch });
  for (const [i, values] of materials.entries()) {
    const { id } = await other.run('scene.add_primitive', { type: 'cube', name: `Part ${i}` });
    const m = await other.run('material.create', { ...values, assignTo: [id] });
    if (texture) {
      const t = await other.texture(texture, 8, 8, (x) => [x * 20, 0, 0]);
      await other.run('material.update', { id: m.id, maps: { baseColor: t.id } });
    }
  }
  batch.disk.set(path, { data: serializeProject(createDoc('m', other.state())), modified: 1 });
}

describe('the material library', () => {
  it('is saved from a document, and its changes reach every linked model', async () => {
    const oak = (await editor.run('material.create', { name: 'Oak', baseColor: '#8a5a2b', roughness: 0.7 })).id;
    const image = await editor.texture('oak', 16, 16, () => [140, 90, 40]);
    await editor.run('material.update', { id: oak, maps: { baseColor: image.id } });
    await editor.run('material.create', { name: 'Steel', baseColor: '#888888', metallic: 1 });
    const before = editor.state();
    expect(await editor.run('materials.library_save', { path: LIBRARY })).toMatchObject({ added: { total: 2 }, total: 2 });
    expect(editor.state()).toBe(before);

    await model('C:/game/models/chair.lowpo', [{ name: 'Oak', baseColor: '#000000' }, { name: 'Oak.001', baseColor: '#ffffff' }, { name: 'Pink', baseColor: '#ff00ff' }], 'old');
    await model('C:/game/models/box.lowpo', [{ name: 'Steel', baseColor: '#888888', metallic: 1 }]);
    const text = batch.disk.get('C:/game/models/chair.lowpo')!.data;
    const dry = await editor.run('materials.library_apply', { library: LIBRARY, files: ['C:/game/**/*.lowpo'], dryRun: true });
    expect(dry).toMatchObject({ changedFiles: { items: [{ file: 'C:/game/models/chair.lowpo', updated: ['Oak'], merged: 1 }] }, unchanged: 1, notInLibrary: { items: [{ name: 'Pink', files: 1 }] } });
    expect(batch.disk.get('C:/game/models/chair.lowpo')!.data).toBe(text);

    await editor.run('materials.library_apply', { library: LIBRARY, files: ['C:/game/models'.concat('/*.lowpo')] });
    const chair = load('C:/game/models/chair.lowpo');
    const linked = named(chair, 'Oak')!;
    expect(linked).toMatchObject({ baseColor: '#8a5a2b', roughness: 0.7 });
    expect(chair.textures[linked.maps.baseColor!].data).toBe(image.data);
    expect(named(chair, 'Oak.001')).toBeUndefined();
    expect(Object.values(chair.objects).filter((o) => o.materialId === linked.id)).toHaveLength(2);
    // The replaced image is gone, the one of the unlinked material stays.
    expect(Object.keys(chair.textures)).toHaveLength(2);

    // A change in the library.
    await editor.run('material.update', { id: oak, baseColor: '#5a3a1b' });
    expect(await editor.run('materials.library_save', { path: LIBRARY, materials: ['Oak'] })).toMatchObject({ changed: { items: ['Oak'] }, total: 2 });
    await editor.run('materials.library_apply', { library: LIBRARY, files: ['C:/game/models/chair.lowpo'] });
    expect(named(load('C:/game/models/chair.lowpo'), 'Oak')!.baseColor).toBe('#5a3a1b');
    expect(await editor.run('materials.library_apply', { library: LIBRARY, files: ['C:/game/models/chair.lowpo'] })).toMatchObject({ changedFiles: { total: 0 }, unchanged: 1 });
  });

  it('is applied to the open document in one step', async () => {
    await model(LIBRARY, [{ name: 'Oak', baseColor: '#112233' }]);
    const { id } = await editor.run('material.create', { name: 'Oak' });
    const steps = editor.undoSteps();
    expect(await editor.run('materials.library_apply', { library: LIBRARY })).toMatchObject({ updated: { items: ['Oak'] } });
    expect(editor.undoSteps()).toBe(steps + 1);
    expect(editor.state().materials[id].baseColor).toBe('#112233');
  });
});

describe('materials.replace_in_files', () => {
  it('replaces a material everywhere and names the files', async () => {
    await model('C:/m/a.lowpo', [{ name: 'Old Red', baseColor: '#ff0000' }, { name: 'Blue', baseColor: '#0000ff' }], 'red');
    await model('C:/m/b.lowpo', [{ name: 'Red', baseColor: '#cc0000' }]);
    await model('C:/m/c.lowpo', [{ name: 'Old Red.001', baseColor: '#ee0000' }]);
    const a = batch.disk.get('C:/m/a.lowpo')!.data;
    const params = { files: ['C:/m/*.lowpo'], from: ['Old Red'], to: 'Red' };
    const dry = await editor.run('materials.replace_in_files', { ...params, dryRun: true });
    expect(dry.changedFiles.items).toEqual([{ file: 'C:/m/a.lowpo', replaced: ['Old Red'], objects: 1 }, { file: 'C:/m/c.lowpo', replaced: ['Old Red.001'], objects: 1 }]);
    expect(batch.disk.get('C:/m/a.lowpo')!.data).toBe(a);
    await editor.run('materials.replace_in_files', params);
    const state = load('C:/m/a.lowpo');
    expect(Object.values(state.materials).map((m) => m.name).sort()).toEqual(['Blue', 'Red']);
    expect(named(state, 'Red')!.baseColor).toBe('#cc0000');
    expect(state.objects[state.order[0]].materialId).toBe(named(state, 'Red')!.id);
    expect(state.objects[state.order[1]].materialId).toBe(named(state, 'Blue')!.id);
    await expect(editor.run('materials.replace_in_files', { ...params, to: 'Nope' })).rejects.toThrow('None of these files');
  });

  it('refuses files that are open', async () => {
    await model('C:/m/a.lowpo', [{ name: 'A' }, { name: 'B' }]);
    await editor.run('document.load', { json: batch.disk.get('C:/m/a.lowpo')!.data, filePath: 'C:\\m\\A.lowpo' });
    await expect(editor.run('materials.replace_in_files', { files: ['C:/m/a.lowpo'], from: ['A'], to: 'B' })).rejects.toThrow('open in the editor');
  });
});

describe('materials.overview', () => {
  it('finds who uses what, versions, near twins and what the library does not allow', async () => {
    await model('C:/m/a.lowpo', [{ name: 'Red', baseColor: '#cc0000' }, { name: 'Wood', baseColor: '#805030' }]);
    await model('C:/m/b.lowpo', [{ name: 'Red.001', baseColor: '#cc0000' }, { name: 'Rot', baseColor: '#cb0201' }]);
    await model('C:/m/c.lowpo', [{ name: 'Wood', baseColor: '#205030' }]);
    await model(LIBRARY, [{ name: 'Red', baseColor: '#cc0000' }, { name: 'Wood', baseColor: '#805030' }]);
    batch.disk.set('C:/m/broken.lowpo', { data: '{', modified: 1 });
    const result = await editor.run('materials.overview', { files: ['C:/m/*.lowpo'], library: LIBRARY, saveTo: 'C:/m/out.json' });
    expect(result.fileCount).toBe(3);
    expect(result.materials.items.find((m: { name: string }) => m.name === 'Red')).toMatchObject({ files: 2, objects: 2, baseColor: '#cc0000' });
    expect(result.files.items[1]).toEqual({ file: 'C:/m/b.lowpo', materials: ['Red', 'Rot'] });
    expect(result.sameName.items).toHaveLength(1);
    expect(result.sameName.items[0].name).toBe('Wood');
    expect(result.nearlyEqual.items).toMatchObject([{ a: 'Red', b: 'Rot' }]);
    expect(result.notInLibrary.items).toEqual([{ name: 'Rot', files: 1 }]);
    expect(result.differsFromLibrary.items).toEqual([{ name: 'Wood', files: ['C:/m/c.lowpo'], fileCount: 1 }]);
    expect(result.failed.items[0].file).toBe('C:/m/broken.lowpo');
    expect(JSON.parse(batch.disk.get('C:/m/out.json')!.data as string).materials).toHaveLength(3);
  });
});
