// Materials on single faces of one object: kept by edits, files, exports and headless loading.
import { describe, expect, it } from 'vitest';
import { boxObject, stateOf } from '../core/agent/testing';
import { flattenAssets, materialsOf } from '../core/assets/model';
import { headlessDocument } from '../core/batch/headless';
import { loadModel } from '../core/batch/load';
import { memoryBatch } from '../core/batch/testing';
import { commandsById } from '../core/commands';
import { defaultMaterial } from '../core/materials';
import { extrudeFaces } from '../core/mesh/ops/extrude';
import { carried } from '../core/mesh/ops/types';
import { parseProject, serializeProject } from '../core/project';
import { createDoc } from '../core/state';
import type { DocState, Material, Services } from '../core/types';
import { createExporter, createImporter } from '.';
import { bakeMesh, collectItems, transformMatrix } from './scene';

const material = (id: string, baseColor: string): Material => ({ id, name: id, ...defaultMaterial, baseColor });
const services: Services = { viewport: null, exporter: createExporter(), importer: createImporter() };

function painted(extra: { smooth?: boolean } = {}): DocState {
  const box = boxObject('box', [2, 2, 2], [1, 0, 0], { materialId: 'red', ...extra });
  const mesh = { ...box.mesh, faceMaterials: box.mesh.faces.map((_, f) => (f < 2 ? 'blue' : null)) };
  return { ...stateOf([{ ...box, mesh }]), materials: { red: material('red', '#ff0000'), blue: material('blue', '#0000ff') } };
}
const text = (name: string, state: DocState) => serializeProject(createDoc(name, state));
const headless = (state: DocState) => headlessDocument('test', state, services);
const run = (doc: ReturnType<typeof headless>, id: string, params: unknown) => doc.run(commandsById.get(id)!, params);

describe('materials per face', () => {
  it('survives saving and loading', () => {
    const state = painted();
    const back = parseProject(text('x', state)).state;
    const box = Object.values(back.objects)[0];
    const names = box.mesh.faceMaterials!.map((id) => (id === null ? null : back.materials[id].name));
    expect(names).toEqual(['blue', 'blue', null, null, null, null]);
    expect([...materialsOf(back, box)]).toHaveLength(2);
  });

  it('follows the faces through a mesh operation', () => {
    const { mesh } = painted().objects.box;
    const after = carried(mesh, extrudeFaces(mesh, [0], 0.5));
    expect(after.faceMaterials).toHaveLength(after.faces.length);
    expect(after.faceMaterials!.filter((id) => id === 'blue').length).toBeGreaterThanOrEqual(2);
  });

  it('becomes one item per material, shaded like the whole', () => {
    const state = painted({ smooth: true });
    const items = collectItems(state);
    expect(items.map((i) => [i.id, i.material.name, i.mesh.faces.length])).toEqual([
      ['box', 'blue', 2],
      ['box', 'red', 4],
    ]);
    const plain = collectItems({ ...state, objects: { box: { ...state.objects.box, mesh: { ...state.objects.box.mesh, faceMaterials: undefined } } } })[0];
    expect(plain.mesh.normals).toBeUndefined();
    for (const item of items) for (const list of item.mesh.normals!) for (let c = 0; c < list.length; c += 3) expect(Math.hypot(list[c], list[c + 1], list[c + 2])).toBeCloseTo(1);
    // At a corner of the box a smooth normal points outwards along the diagonal, also in the cut out part.
    expect(Math.abs(items[0].mesh.normals![0][0])).toBeCloseTo(Math.sqrt(1 / 3), 1);
    const mirrored = bakeMesh(items[0].mesh, transformMatrix({ position: [0, 0, 0], rotation: [0, 0, 0], scale: [-1, 1, 1] }));
    const face = mirrored.faces[0];
    for (let c = 0; c < face.length; c++) {
      const at = (a: number) => mirrored.positions[face[c] * 3 + a];
      const x = at(0) * mirrored.normals![0][c * 3];
      expect(x).toBeGreaterThan(0);
    }
  });

  it.each(['obj', 'glb'] as const)('is written to %s with both materials', async (format) => {
    const doc = headless(painted());
    const file = (await run(doc, 'export.file', { format })) as { text?: string; base64?: string; data?: string };
    const scene = await services.importer!.import({ format, name: 'x', ...(format === 'obj' ? { text: file.text ?? file.data } : { base64: file.base64 ?? file.data }) });
    expect(scene.materials.map((m) => m.name).sort()).toEqual(['blue', 'red']);
    expect(scene.objects.reduce((n, o) => n + o.mesh.faces.length, 0)).toBe(6);
  });

  it('is handled by the material commands', async () => {
    const doc = headless(painted());
    await run(doc, 'material.replace', { from: 'blue', to: 'red' });
    expect(new Set(materialsOf(doc.state, doc.state.objects.box))).toEqual(new Set(['red']));
    const second = headless(painted());
    await run(second, 'material.delete', { id: 'blue' });
    expect(second.state.objects.box.mesh.faceMaterials).toBeUndefined();
    const third = headless(painted());
    await run(third, 'material.assign', { ids: ['box'], materialId: 'blue' });
    expect(third.state.objects.box.materialId).toBe('blue');
    expect(third.state.objects.box.mesh.faceMaterials).toBeUndefined();
  });

  it('goes along when another project is imported', async () => {
    const doc = headless(stateOf([]));
    await run(doc, 'import.file', { format: 'lowpo', name: 'a.lowpo', text: text('a', painted()) });
    const box = Object.values(doc.state.objects)[0];
    expect(new Set([...materialsOf(doc.state, box)].map((id) => doc.state.materials[id!].name))).toEqual(new Set(['red', 'blue']));
  });

  it('flattens into parts of one material each', () => {
    const state = painted();
    expect(Object.keys(flattenAssets(state).objects)).toEqual(['box']);
  });
});

describe('model files without a tab', () => {
  it('loads .lowpo and .obj into a state of their own', async () => {
    const batch = memoryBatch({
      'C:/m/a.lowpo': text('a', painted()),
      'C:/m/sub/b.obj': 'o Quad\nv 0 0 0\nv 1 0 0\nv 1 1 0\nv 0 1 0\nusemtl Steel\nf 1 2 3 4\n',
    });
    const all = { ...services, batch };
    expect((await batch.files.list(['C:/m'], ['lowpo', 'obj'])).map((f) => f.path)).toEqual(['C:/m/a.lowpo', 'C:/m/sub/b.obj']);
    expect((await batch.files.list(['C:/m/*.obj'], ['obj'])).length).toBe(0);
    expect((await batch.files.list(['C:/m/**/*.obj'], ['obj'])).length).toBe(1);
    expect(Object.keys((await loadModel(all, 'C:/m/a.lowpo')).state.objects)).toHaveLength(1);
    const obj = await loadModel(all, 'C:/m/sub/b.obj');
    expect(obj.name).toBe('b');
    expect(Object.values(obj.state.materials).map((m) => m.name)).toEqual(['Steel']);
  });
});
