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
import { isClosedManifold, volume } from '../core/modifiers/testing';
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

  it.each(['obj', 'glb'] as const)('comes back from %s as one object with materials: "faces"', async (format) => {
    for (const smooth of [false, true]) {
      const state = painted({ smooth });
      const doc = headless(state);
      const file = (await run(doc, 'export.file', { format })) as { text?: string; base64?: string };
      const target = headless(stateOf([]));
      await run(target, 'import.file', { format, name: `x.${format}`, materials: 'faces', ...(file.text ? { text: file.text } : { base64: file.base64 }) });
      const objects = Object.values(target.state.objects);
      expect(objects).toHaveLength(1);
      const [box] = objects;
      expect(box.name).toBe('box');
      expect(box.smooth).toBe(smooth);
      expect(box.empty).toBeUndefined();
      expect(target.state.groups).toEqual({});
      // Welded back to the closed box.
      expect(box.mesh.positions).toHaveLength(24);
      expect(isClosedManifold(box.mesh)).toBe(true);
      expect(volume(box.mesh)).toBeCloseTo(8, 5);
      const names = box.mesh.faces.map((_, f) => target.state.materials[(box.mesh.faceMaterials?.[f] ?? box.materialId)!].name);
      expect(names.filter((n) => n === 'blue')).toHaveLength(2);
      expect(names.filter((n) => n === 'red')).toHaveLength(4);
    }
  });

  it('joins the primitives of foreign glTF files, with nodes as objects or groups', async () => {
    const bin = new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0, 1, 0, 0, 1, 1, 0, 0, 1, 0]);
    const json = {
      asset: { version: '2.0' },
      buffers: [{ byteLength: bin.byteLength, uri: `data:application/octet-stream;base64,${Buffer.from(bin.buffer).toString('base64')}` }],
      bufferViews: [{ buffer: 0, byteOffset: 0, byteLength: 36 }, { buffer: 0, byteOffset: 36, byteLength: 36 }],
      accessors: [0, 1].map((bufferView) => ({ bufferView, componentType: 5126, count: 3, type: 'VEC3', min: [0, 0, 0], max: [1, 1, 0] })),
      materials: [{ name: 'A' }, { name: 'B' }],
      meshes: [{ primitives: [0, 1].map((i) => ({ attributes: { POSITION: i }, material: i })) }],
      nodes: [{ name: 'Table', translation: [5, 0, 0], mesh: 0, children: [1] }, { name: 'Cup', translation: [0, 1, 0], mesh: 0 }],
      scenes: [{ nodes: [0] }],
      scene: 0,
    };
    const read = (hierarchy: 'objects' | 'groups', materials?: 'faces') => services.importer!.import({ format: 'gltf', name: 'x', text: JSON.stringify(json), hierarchy, materials });
    const objects = (await read('objects', 'faces')).objects;
    expect(objects.map((o) => [o.name, o.mesh.faces.length, o.mesh.positions.length / 3, o.empty, o.transform.position])).toEqual([
      ['Table', 2, 4, undefined, [5, 0, 0]],
      ['Cup', 2, 4, undefined, [5, 1, 0]],
    ]);
    expect(objects[1].parentKey).toBe(objects[0].key);
    expect(objects[0].mesh.faceMaterials).toEqual([null, '1']);
    expect(objects.some((o) => 'part' in o || 'partGroup' in o)).toBe(false);
    const grouped = await read('groups', 'faces');
    expect(grouped.objects.map((o) => [o.name, o.mesh.faces.length])).toEqual([['Table', 2], ['Cup', 2]]);
    const split = await read('objects');
    expect(split.objects).toHaveLength(6);
    expect(split.objects.some((o) => 'part' in o)).toBe(false);
  });

  it('is read from one OBJ object with several usemtl, faces without a material included', async () => {
    const text = 'o Mix\nv 0 0 0\nv 1 0 0\nv 1 1 0\nv 0 1 0\nv 2 0 0\nv 2 1 0\nv 3 0 0\nv 3 1 0\nf 1 2 3 4\nusemtl Steel\nf 2 5 6 3\nusemtl Wood\nf 5 7 8 6\no Other\nf 1 2 3 4\n';
    const batch = memoryBatch({ 'C:/m/b.obj': text });
    const { state } = await loadModel({ ...services, batch }, 'C:/m/b.obj', 'faces');
    const mix = Object.values(state.objects).find((o) => o.name === 'Mix')!;
    expect(Object.keys(state.objects)).toHaveLength(2);
    expect(mix.materialId).toBeNull();
    expect(mix.mesh.positions).toHaveLength(24);
    expect(mix.mesh.faceMaterials!.map((id) => id && state.materials[id].name)).toEqual([null, 'Steel', 'Wood']);
    expect(Object.keys((await loadModel({ ...services, batch }, 'C:/m/b.obj')).state.objects)).toHaveLength(4);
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
