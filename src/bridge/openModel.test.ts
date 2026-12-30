import { beforeEach, describe, expect, it, vi } from 'vitest';
import { memoryBatch } from '../core/batch/testing';
import { encodePng } from '../imaging/png';
import { createExporter, createImporter } from '../io';
import { fromBase64, toBase64 } from '../io/bytes';

// The UI modules read `window` while loading; tests run in node.
vi.stubGlobal('window', { innerWidth: 1000, innerHeight: 800, addEventListener: () => {} });
vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => {}, removeItem: () => {} });

const notes: string[] = [];
vi.mock('@tauri-apps/api/core', () => ({ isTauri: () => false, invoke: async () => ({}) }));
vi.mock('../ui/toast', () => ({ notifyError: () => {}, notifySuccess: () => {}, notifyInfo: (title: string, text: string) => notes.push(`${title}|${text}`) }));

const { execute, services, useApp, selectActiveDoc } = await import('../app/store');
const { isEditableModel, openModelForEditing, projectBesideModel } = await import('./openModel');

const active = () => selectActiveDoc(useApp.getState());
const FOLDER = 'S:/game/Assets/Models/';
let disk: ReturnType<typeof memoryBatch>;

/** Saves the active document like Ctrl+S. */
async function save(filePath: string) {
  const { id, json, revision } = (await execute('document.serialize', { id: active().id, compact: true })) as { id: string; json: string; revision: string };
  await disk.files.writeText(filePath, json);
  return (await execute('document.mark_saved', { id, filePath, name: 'crate', revision })) as { exports?: { path: string; error?: string }[] };
}

/** Puts a red, textured crate as crate.fbx and crate.obj into the folder and starts with an empty document. */
beforeEach(async () => {
  notes.length = 0;
  disk = memoryBatch();
  Object.assign(services, { exporter: createExporter(), importer: createImporter(), batch: disk });
  // Tabs of the test before would count as already open.
  for (const id of [...useApp.getState().docOrder]) await execute('document.close', { id });
  await execute('document.new', { name: 'source' });
  await execute('scene.add_primitive', { type: 'cube', name: 'Crate' });
  await execute('material.create', { name: 'Red paint', baseColor: '#cc2010', roughness: 0.25 });
  const data = toBase64(await encodePng(new Uint8ClampedArray(16).fill(200), 2, 2));
  const { id } = (await execute('texture.add', { name: 'planks', mimeType: 'image/png', data, width: 2, height: 2 })) as { id: string };
  await execute('material.update', { id: 'Red paint', maps: { baseColor: id } });
  await execute('material.assign', { materialId: 'Red paint', ids: ['Crate'] });
  const fbx = (await execute('export.file', { format: 'fbx', name: 'crate', preset: 'unity' })) as { base64: string; files: { name: string; base64: string }[] };
  const obj = (await execute('export.file', { format: 'obj', name: 'crate' })) as { text: string; mtl: string; files: { name: string; base64: string }[] };
  await disk.files.writeBytes(`${FOLDER}crate.fbx`, fromBase64(fbx.base64));
  await disk.files.writeText(`${FOLDER}crate.obj`, obj.text);
  await disk.files.writeText(`${FOLDER}crate.mtl`, obj.mtl);
  for (const file of [...fbx.files, ...obj.files]) await disk.files.writeBytes(FOLDER + file.name, fromBase64(file.base64));
  await execute('document.new', { name: 'empty' });
});

describe('opening a model of a game project', () => {
  it.each(['fbx', 'obj'])('reads the .%s with its materials and images and writes it back on save', async (format) => {
    const path = `${FOLDER}crate.${format}`;
    await openModelForEditing(path.replace(/\//g, '\\'));
    const { state } = active();
    expect(state.order).toHaveLength(1);
    const [material] = Object.values(state.materials);
    expect(material).toMatchObject({ name: 'Red paint', baseColor: '#cc2010', roughness: 0.25 });
    expect(Object.values(state.textures)).toHaveLength(1);
    expect(material.maps.baseColor).toBe(Object.keys(state.textures)[0]);
    expect(state.exportOnSave).toEqual([{ path, ...(format === 'fbx' ? { preset: 'unity' } : {}) }]);
    expect(notes[0]).toContain(`crate.${format}`);
    expect(projectBesideModel(active())).toBe(`${FOLDER}crate.lowpo`);

    // Opened again before it is saved: the same tab.
    const tabs = useApp.getState().docOrder.length;
    await openModelForEditing(path);
    expect(useApp.getState().docOrder).toHaveLength(tabs);

    const old = disk.disk.get(path)!.data;
    await execute('scene.set_transform', { items: [{ id: state.order[0], position: [0, 2, 0] }] });
    const saved = await save(`${FOLDER}crate.lowpo`);
    expect(saved.exports).toMatchObject([{ path }]);
    expect(saved.exports![0].error).toBeUndefined();
    expect(disk.disk.get(path)!.data).not.toEqual(old);
  });

  it('opens the project next to the model and makes it write the model', async () => {
    await execute('scene.add_primitive', { type: 'cylinder', name: 'From the project' });
    await save(`${FOLDER}crate.lowpo`);
    await execute('document.close', { id: active().id });
    await openModelForEditing(`${FOLDER}crate.fbx`);
    expect(active().filePath).toBe(`${FOLDER}crate.lowpo`);
    expect(Object.values(active().state.objects).map((o) => o.name)).toEqual(['From the project']);
    expect(active().state.exportOnSave).toEqual([{ path: 'crate.fbx', preset: 'unity' }]);
    expect((await save(`${FOLDER}crate.lowpo`)).exports).toMatchObject([{ path: `${FOLDER}crate.fbx` }]);
  });

  it('never replaces a file it could not read completely', async () => {
    disk.disk.delete(`${FOLDER}crate.mtl`);
    await openModelForEditing(`${FOLDER}crate.obj`);
    expect(active().state.order).toHaveLength(1);
    expect(active().state.exportOnSave).toBeUndefined();
    expect(notes[0]).toContain('crate.mtl');
    expect((await save('S:/game/x.lowpo')).exports).toBeUndefined();
  });

  it('never replaces the FBX of another program', async () => {
    // The same file with another creator (same length, so that all offsets stay right).
    await execute('scene.add_primitive', { type: 'cube', name: 'Plain' });
    const { base64 } = (await execute('export.file', { format: 'fbx', name: 'other' })) as { base64: string };
    const other = Uint8Array.from(Buffer.from(Buffer.from(base64, 'base64').toString('latin1').replaceAll('Lowpo', 'Other'), 'latin1'));
    await disk.files.writeBytes(`${FOLDER}other.fbx`, other);
    await openModelForEditing(`${FOLDER}other.fbx`);
    expect(active().state.order).toHaveLength(1);
    expect(active().state.exportOnSave).toBeUndefined();
    expect(notes.at(-1)).toContain('other.fbx');
  });

  it('knows the kinds of files', () => {
    expect(['a.FBX', 'a.obj', 'a.glb', 'a.gltf'].every(isEditableModel)).toBe(true);
    expect(isEditableModel('a.lowpo') || isEditableModel('a.stl')).toBe(false);
  });
});
