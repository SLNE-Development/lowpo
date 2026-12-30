import { beforeEach, describe, expect, it } from 'vitest';
import { memoryBatch } from '../batch/testing';
import { parseProject, serializeProject } from '../project';
import { createDoc } from '../state';
import { volume as signedVolume } from '../modifiers/testing';
import { sampleImage, worldMeshOf } from '../surface/common';
import { testEditor } from '../surface/testing';
import type { DocState, TextureSlot, Vec3 } from '../types';

let editor: ReturnType<typeof testEditor>;
beforeEach(() => {
  editor = testEditor();
});

const box = async (dimensions: Vec3 = [1, 1, 1], position: Vec3 = [0, 0, 0], name = 'Box') => (await editor.run('scene.add_primitive', { type: 'cube', dimensions, position, name })).id as string;
const object = (id: string) => editor.state().objects[id];
const material = async (ids: string[], values: Record<string, unknown>) => (await editor.run('material.create', { assignTo: ids, ...values })).id as string;
/** What the map of an object's material shows at the average of a face's UVs (weighted). */
async function at(id: string, f: number, weights: number[] = [1, 1, 1, 1], slot: TextureSlot = 'baseColor', state: DocState = editor.state()) {
  const o = state.objects[id];
  const image = await editor.imaging.pixels(state.textures[state.materials[o.mesh.faceMaterials?.[f] ?? o.materialId!].maps[slot]!]);
  const uv = o.mesh.uvs![f];
  const w = o.mesh.faces[f].map((_, c) => weights[c] ?? 0);
  const total = w.reduce((a, b) => a + b, 0);
  const out = [0, 0, 0, 0];
  sampleImage(image, w.reduce((n, x, c) => n + uv[c * 2] * x, 0) / total, w.reduce((n, x, c) => n + uv[c * 2 + 1] * x, 0) / total, out, true);
  return out;
}
const faceTowards = (id: string, n: Vec3) => worldMeshOf(object(id), object(id).mesh).normals.findIndex((m) => m[0] * n[0] + m[1] * n[1] + m[2] * n[2] > 0.99);

describe('bake.transfer', () => {
  it('bakes materials, vertex colours and differing roughness of several objects onto one', async () => {
    const left = await box([1, 1, 1], [-0.5, 0, 0]);
    const right = await box([1, 1, 1], [0.5, 0, 0]);
    await material([left], { name: 'Red', baseColor: '#cc2211', roughness: 0.2 });
    await material([right], { name: 'Blue', baseColor: '#1133dd', roughness: 0.8, metallic: 1 });
    await editor.run('colors.fill', { ids: [right], color: '#808080' });
    const target = await box([2, 1, 1], [0, 0, 0], 'Low');
    const before = editor.state();
    const dry = await editor.run('bake.transfer', { targetId: target, sourceIds: [left, right], dryRun: true });
    expect(dry).toMatchObject({ dryRun: true, coverage: 1, unwrapped: true });
    expect(editor.state()).toBe(before);
    const steps = editor.undoSteps();
    const result = await editor.run('bake.transfer', { targetId: target, sourceIds: [left, right], size: 128 });
    expect(editor.undoSteps()).toBe(steps + 1);
    expect(result).toMatchObject({ coverage: 1, unwrapped: true, maps: ['baseColor', 'roughness', 'metallic'], values: { emissive: '#000000' } });
    const front = faceTowards(target, [0, 0, 1]);
    const { faces, positions } = object(target).mesh;
    const side = (sign: number) => faces[front].map((v) => (Math.sign(positions[v * 3]) === sign ? 4 : 1));
    expect((await at(target, front, side(-1))).slice(0, 3)).toEqual([0xcc, 0x22, 0x11]);
    // Blue times the linear value of #808080.
    const blue = await at(target, front, side(1));
    expect(blue[2]).toBeGreaterThan(105);
    expect(blue[2]).toBeLessThan(118);
    expect((await at(target, front, side(-1), 'roughness'))[0]).toBe(51);
    expect((await at(target, front, side(1), 'metallic'))[0]).toBe(255);
    expect(editor.state().materials[result.materialId]).toMatchObject({ baseColor: '#ffffff', roughness: 1, metallic: 1 });
  });

  it('keeps a texture in place, sees through cutouts and reports what found no source', async () => {
    const source = await box();
    const texture = await editor.texture('half', 64, 64, (x) => (x < 32 ? [255, 0, 0, 255] : [0, 255, 0, 0]));
    const id = await material([source], { name: 'Leaf', baseColor: '#ffffff', alphaMode: 'mask' });
    await editor.run('material.update', { id, maps: { baseColor: texture.id } });
    await editor.run('uv.project_world', { ids: [source], metersPerTile: 1, offset: [0.5, 0.5] });
    const inner = await box([0.9, 0.9, 0.9]);
    await material([inner], { name: 'Core', baseColor: '#0000ff' });
    const target = await box([1, 1, 1], [0, 0, 0], 'Low');
    const result = await editor.run('bake.transfer', { targetId: target, sourceIds: [source, inner], size: 128, maxDistance: 0.2 });
    const front = faceTowards(target, [0, 0, 1]);
    const { faces, positions } = object(target).mesh;
    const seen = (sign: number) => at(target, front, faces[front].map((v) => (Math.sign(positions[v * 3]) === sign ? 4 : 1)));
    expect((await seen(-1)).slice(0, 3)).toEqual([255, 0, 0]);
    expect((await seen(1)).slice(0, 3)).toEqual([0, 0, 255]);
    expect(result.coverage).toBeGreaterThan(0.9);
    const far = await box([1, 1, 1], [9, 0, 0], 'Far');
    const missed = await editor.run('bake.transfer', { targetId: far, sourceIds: [source], dryRun: true });
    expect(missed.coverage).toBe(0);
    expect(missed.warnings[0]).toContain('Raise maxDistance');
    await expect(editor.run('bake.transfer', { targetId: far, sourceIds: [far] })).rejects.toThrow('own source');
  });

  it('bakes normals along', async () => {
    const source = (await editor.run('scene.add_primitive', { type: 'uv_sphere', position: [0, 0, 0] })).id;
    await material([source], { name: 'Grey', baseColor: '#888888' });
    const target = await box([1.8, 1.8, 1.8], [0, 0, 0], 'Low');
    const result = await editor.run('bake.transfer', { targetId: target, sourceIds: [source], channels: ['baseColor', 'normal'], size: 64, maxDistance: 1 });
    expect(Object.keys(result.textureIds).sort()).toEqual(['baseColor', 'normal']);
  });
});

describe('bake.proxy', () => {
  it('makes a closed hull with one texture that shows the model', async () => {
    const trunk = await box([0.4, 2, 0.4], [0, 1, 0], 'Trunk');
    const top = (await editor.run('scene.add_primitive', { type: 'uv_sphere', position: [0, 3, 0], name: 'Top' })).id;
    await material([trunk], { name: 'Bark', baseColor: '#553311' });
    await material([top], { name: 'Leaves', baseColor: '#22aa22' });
    const steps = editor.undoSteps();
    const result = await editor.run('bake.proxy', { ids: [trunk, top], maxTriangles: 60, size: 128, sources: 'hide', name: 'Tree far' });
    expect(editor.undoSteps()).toBe(steps + 1);
    expect(result.triangles).toBeLessThanOrEqual(60);
    expect(result.position[1]).toBeCloseTo(0, 5);
    expect(result.coverage).toBeGreaterThan(0.8);
    const proxy = object(result.id);
    expect(proxy.name).toBe('Tree far');
    // Closed and outward: every edge twice, a positive volume between that of the parts and of their box.
    const edges = new Map<string, number>();
    for (const face of proxy.mesh.faces) face.forEach((v, i) => edges.set([v, face[(i + 1) % face.length]].join(), 1));
    for (const key of edges.keys()) expect(edges.has(key.split(',').reverse().join())).toBe(true);
    expect(signedVolume(proxy.mesh)).toBeGreaterThan(4);
    expect(object(trunk).visible).toBe(false);
    const w = worldMeshOf(proxy, proxy.mesh);
    const upper = w.normals.findIndex((n) => n[1] > 0.7);
    const color = await at(result.id, upper, [1, 1, 1]);
    expect(color[1]).toBeGreaterThan(color[0] * 2);
  });

  it('makes a box, and uses a given mesh', async () => {
    const id = await box([2, 1, 1], [5, 0.5, 0]);
    await material([id], { name: 'Red', baseColor: '#ff0000' });
    const result = await editor.run('bake.proxy', { ids: [id], shape: 'box', size: 64 });
    expect(result).toMatchObject({ triangles: 12, coverage: 1, position: [5, 0.5, 0] });
    expect(signedVolume(object(result.id).mesh)).toBeCloseTo(2, 5);
    expect((await at(result.id, 0)).slice(0, 3)).toEqual([255, 0, 0]);
    const given = await box([2.1, 1.1, 1.1], [5, 0.5, 0], 'Mine');
    expect((await editor.run('bake.proxy', { ids: [id], targetId: given, size: 64 })).id).toBe(given);
  });
});

describe('bake.wear', () => {
  it('wears convex edges, leaves the middle, and is the same for the same seed', async () => {
    const id = await box();
    await material([id], { name: 'Paint', baseColor: '#204080', roughness: 0.5 });
    await editor.run('uv.unwrap', { objectId: id, method: 'box' });
    const params = { targetId: id, edgeWidth: 0.08, edgeColor: '#ffffff', edgeMetallic: 1, dirt: 0, variation: 0, size: 256 };
    const before = editor.state();
    const result = await editor.run('bake.wear', params);
    expect(result).toMatchObject({ unwrapped: false, dirt: 0 });
    expect(object(id).mesh.uvs).toEqual(before.objects[id].mesh.uvs);
    expect((await at(id, 0)).slice(0, 3)).toEqual([0x20, 0x40, 0x80]);
    // Close to the middle of an edge.
    const edge = await at(id, 0, [50, 50, 1, 1]);
    expect(edge[0]).toBeGreaterThan(150);
    expect((await at(id, 0, [50, 50, 1, 1], 'metallic'))[0]).toBeGreaterThan(130);
    // The material others may use is untouched.
    expect(Object.values(editor.state().materials).find((m) => m.name === 'Paint')!.maps).toEqual({});
    const first = editor.state().textures[result.textureIds.baseColor].data;
    await editor.run('history.undo');
    const again = await editor.run('bake.wear', params);
    expect(editor.state().textures[again.textureIds.baseColor].data).toBe(first);
  });

  it('puts dirt where surfaces hide each other, and gives a mask', async () => {
    const floor = await box([4, 0.2, 4], [0, -0.1, 0], 'Floor');
    const block = await box([1, 1, 1], [0, 0.5, 0], 'Block');
    const plain = await editor.run('bake.wear', { targetId: block, edges: 0, variation: 0, dirtDistance: 0.5, size: 64, output: 'mask' });
    const dirty = await editor.run('bake.wear', { targetId: block, edges: 0, variation: 0, dirtDistance: 0.5, size: 64, output: 'mask', includeIds: [floor] });
    expect(plain.dirt).toBe(0);
    expect(dirty.dirt).toBeGreaterThan(0.05);
    expect(object(block).materialId).toBeNull();
    const image = await editor.pixels(dirty.textureIds.mask);
    let green = 0;
    for (let i = 0; i < image.pixels.length; i += 4) {
      expect(image.pixels[i]).toBe(0);
      green = Math.max(green, image.pixels[i + 1]);
    }
    expect(green).toBeGreaterThan(60);
  });

  it('carries a tiling look over into new UVs', async () => {
    const id = await box([2, 2, 2]);
    const texture = await editor.texture('stripes', 32, 32, (_x, y) => (y < 16 ? [250, 0, 0] : [0, 0, 250]));
    const m = await material([id], { name: 'Stripes', baseColor: '#ffffff' });
    await editor.run('material.update', { id: m, maps: { baseColor: texture.id } });
    await editor.run('uv.project_world', { ids: [id], metersPerTile: 1 });
    editor.editMesh(id, (mesh) => ({ ...mesh, seams: [[0, 1]], sharp: [[1, 2]] }));
    const front = faceTowards(id, [0, 0, 1]);
    const weights = [5, 3, 1, 2];
    const old = await at(id, front, weights);
    const result = await editor.run('bake.wear', { targetId: id, edges: 0, dirt: 0, size: 256 });
    expect(result.unwrapped).toBe(true);
    expect(object(id).mesh).toMatchObject({ seams: [[0, 1]], sharp: [[1, 2]] });
    expect(object(id).mesh.uvs!.flat().every((x) => x >= 0 && x <= 1)).toBe(true);
    expect((await at(id, front, weights)).slice(0, 3)).toEqual(old.slice(0, 3));
  });
});

describe('bake.batch', () => {
  it('bakes pairs in the document as one step', async () => {
    for (const [i, name] of ['Chair', 'Table'].entries()) {
      const high = await box([1, 1, 1], [i * 3, 0, 0], `${name}_high`);
      await material([high], { name, baseColor: i ? '#00ff00' : '#ff0000' });
      await box([1, 1, 1], [i * 3, 0, 0], name);
    }
    const all = editor.state().order;
    const dry = await editor.run('bake.batch', { ids: all, bake: 'transfer', sources: '{name}_high', dryRun: true });
    expect(dry.results.items).toEqual([{ object: 'Chair', sources: ['Chair_high'] }, { object: 'Table', sources: ['Table_high'] }]);
    const steps = editor.undoSteps();
    const result = await editor.run('bake.batch', { ids: all, bake: 'transfer', sources: '{name}_high', settings: { size: 32 } });
    expect(result).toMatchObject({ baked: 2, failed: { total: 0 } });
    expect(editor.undoSteps()).toBe(steps + 1);
    const table = Object.values(editor.state().objects).find((o) => o.name === 'Table')!;
    expect((await at(table.id, 0)).slice(0, 3)).toEqual([0, 255, 0]);
    await expect(editor.run('bake.batch', { ids: all, bake: 'transfer' })).rejects.toThrow('{name}');
    await expect(editor.run('bake.batch', { ids: all, bake: 'wear', settings: { colour: 1 } })).rejects.toThrow('Unknown setting(s) colour');
  });

  it('bakes the objects of files', async () => {
    const id = await box();
    const text = serializeProject(createDoc('a', editor.state()));
    const batch = memoryBatch({ 'C:/m/a.lowpo': text, 'C:/m/b.lowpo': text });
    editor = testEditor({ batch });
    const result = await editor.run('bake.batch', { files: ['C:/m/*.lowpo'], bake: 'ao', settings: { size: 32, samples: 8 } });
    expect(result).toMatchObject({ baked: 2, files: { total: 2 } });
    const state = parseProject(batch.disk.get('C:/m/b.lowpo')!.data as string).state;
    expect(state.materials[state.objects[id].materialId!].maps.occlusion).toBeDefined();
  });
});
