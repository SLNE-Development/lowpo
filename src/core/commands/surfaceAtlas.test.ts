import { beforeEach, describe, expect, it } from 'vitest';
import { memoryBatch } from '../batch/testing';
import { parseProject, serializeProject } from '../project';
import { createDoc } from '../state';
import { sampleImage } from '../surface/common';
import { testEditor } from '../surface/testing';
import type { DocState, Vec3 } from '../types';

let editor: ReturnType<typeof testEditor>;
beforeEach(() => {
  editor = testEditor();
});

const box = async (position: Vec3 = [0, 0, 0]) => (await editor.run('scene.add_primitive', { type: 'cube', dimensions: [1, 1, 1], position })).id as string;
const object = (id: string) => editor.state().objects[id];
const textured = async (name: string, color: (x: number, y: number) => number[], size = 32) => {
  const texture = await editor.texture(name, size, size, color);
  const { id } = await editor.run('material.create', { name });
  await editor.run('material.update', { id, baseColor: '#ffffff', maps: { baseColor: texture.id } });
  return id as string;
};
/** What a point of a face shows: base colour of the texture at the average UV weighted by `weights`. */
async function shown(state: DocState, id: string, f: number, weights: number[], slot: 'baseColor' | 'roughness' = 'baseColor') {
  const o = state.objects[id];
  const material = state.materials[o.mesh.faceMaterials?.[f] ?? o.materialId!];
  const image = await editor.imaging.pixels(state.textures[material.maps[slot]!]);
  const uv = o.mesh.uvs![f];
  const total = weights.reduce((a, b) => a + b, 0);
  const at = [0, 1].map((k) => weights.reduce((sum, w, c) => sum + uv[c * 2 + k] * w, 0) / total);
  const out = [0, 0, 0, 0];
  sampleImage(image, at[0], at[1], out, true);
  return out;
}

describe('material.bake_atlas', () => {
  it('makes one material of several, and every point shows what it showed', async () => {
    const [a, b, c] = [await box(), await box([3, 0, 0]), await box([6, 0, 0])];
    const picture = await textured('Picture', (x, y) => [x * 8, y * 8, 60]);
    const tiles = await textured('Tiles', (x, y) => ((x >> 3) + (y >> 3)) % 2 ? [250, 250, 250] : [20, 40, 90]);
    const plain = (await editor.run('material.create', { name: 'Red', baseColor: '#c02010', roughness: 0.25 })).id;
    await editor.run('material.assign', { ids: [a], materialId: picture });
    await editor.run('material.assign', { ids: [b], materialId: tiles });
    await editor.run('material.assign', { ids: [c], materialId: plain });
    await editor.run('uv.unwrap', { objectId: a, method: 'box' });
    await editor.run('uv.project_world', { ids: [b], metersPerTile: 0.5 });
    editor.editMesh(a, (mesh) => ({ ...mesh, seams: [[0, 1]], sharp: [[1, 2]], faceMaterials: mesh.faces.map((_, f) => (f === 2 ? plain : null)) }));

    const points = [[1, 1.13, 1, 1.21], [5, 1.1, 1.03, 1.37], [1, 6.1, 2.2, 1], [1, 2.3, 1.07, 8]]; // off the borders between texels
    const before = editor.state();
    const old: number[][] = [];
    for (const id of [a, b]) for (const f of [0, 1, 3, 4, 5]) for (const w of points) old.push(await shown(before, id, f, w));

    const plan = await editor.run('material.bake_atlas', { ids: [a, b, c], dryRun: true });
    expect(editor.state()).toBe(before);
    const steps = editor.undoSteps();
    const result = await editor.run('material.bake_atlas', { ids: [a, b, c] });
    expect(editor.undoSteps()).toBe(steps + 1);
    expect(result).toMatchObject({ size: plan.size, scale: 1, maps: ['baseColor', 'roughness'], unused: { total: 3 } });
    for (const id of [a, b, c]) {
      expect(object(id).materialId).toBe(result.materialId);
      expect(object(id).mesh.faceMaterials).toBeUndefined();
      expect(object(id).mesh.uvs!.flat().every((x) => x >= 0 && x <= 1)).toBe(true);
      expect(object(id).mesh.positions).toEqual(before.objects[id].mesh.positions);
    }
    expect(object(a).mesh).toMatchObject({ seams: [[0, 1]], sharp: [[1, 2]] });
    let i = 0;
    for (const id of [a, b]) {
      for (const f of [0, 1, 3, 4, 5]) {
        for (const w of points) {
          const now = await shown(editor.state(), id, f, w);
          for (let k = 0; k < 3; k++) expect(Math.abs(now[k] - old[i][k]), `${id === a ? 'a' : 'b'} face ${f} at ${w}`).toBeLessThanOrEqual(1);
          i++;
        }
      }
    }
    // The plain colour, on its own object and on the single face; its roughness is in the map.
    expect(await shown(editor.state(), c, 0, [1, 1, 1, 1])).toEqual([0xc0, 0x20, 0x10, 255]);
    expect(await shown(editor.state(), a, 2, [1, 1, 1, 1])).toEqual([0xc0, 0x20, 0x10, 255]);
    expect((await shown(editor.state(), c, 0, [1, 1, 1, 1], 'roughness'))[0]).toBe(Math.round(0.25 * 255));
    expect(editor.state().materials[result.materialId].roughness).toBe(1);
  });

  it('surrounds each cell with its own edge colour', async () => {
    const id = await box();
    await editor.run('material.assign', { ids: [id], materialId: await textured('Green', () => [0, 200, 0]) });
    await editor.run('uv.unwrap', { objectId: id, method: 'box' });
    const result = await editor.run('material.bake_atlas', { ids: [id], margin: 4 });
    const [x, y, w, h] = result.materials.items[0].cell;
    const image = await editor.pixels(result.textureIds.baseColor);
    for (const [px, py] of [[x - 4, y - 4], [x + w + 3, y + h + 3], [x - 4, y + 5]]) expect([...image.pixels.slice((py * image.width + px) * 4, (py * image.width + px) * 4 + 3)]).toEqual([0, 200, 0]);
  });

  it('scales down into a given size, leaves blend and heavy tiling alone, and removes what is unused', async () => {
    const [a, b, c] = [await box(), await box([2, 0, 0]), await box([4, 0, 0])];
    const picture = await textured('Picture', () => [10, 20, 30], 128);
    const wall = await textured('Wall', () => [200, 0, 0]);
    const glass = (await editor.run('material.create', { name: 'Glass', alphaMode: 'blend', opacity: 0.4 })).id;
    await editor.run('material.assign', { ids: [a], materialId: picture });
    await editor.run('material.assign', { ids: [b], materialId: wall });
    await editor.run('material.assign', { ids: [c], materialId: glass });
    await editor.run('uv.project_world', { ids: [a], metersPerTile: 1 });
    await editor.run('uv.project_world', { ids: [b], metersPerTile: 0.1 });
    const result = await editor.run('material.bake_atlas', { ids: [a, b, c], size: 64, margin: 2, removeUnused: true });
    expect(result.scale).toBeLessThan(0.5);
    expect(result.warnings[0]).toContain('did not fit');
    expect(result.skipped.items.map((s: { material: string }) => s.material).sort()).toEqual(['Glass', 'Wall']);
    expect(object(b).materialId).toBe(wall);
    expect(object(c).materialId).toBe(glass);
    expect(editor.state().materials[picture]).toBeUndefined();
    expect(Object.values(editor.state().textures).map((t) => t.name).sort()).toEqual(['Atlas Color', 'Wall']);
    await expect(editor.run('material.bake_atlas', { ids: [c] })).rejects.toThrow('Nothing to combine');
  });

  it('gives many files one and the same atlas', async () => {
    const id = await box();
    await editor.run('material.assign', { ids: [id], materialId: (await editor.run('material.create', { name: 'Red', baseColor: '#ff0000' })).id });
    const one = serializeProject(createDoc('one', editor.state()));
    await editor.run('material.assign', { ids: [id], materialId: (await editor.run('material.create', { name: 'Blue', baseColor: '#0000ff' })).id });
    const two = serializeProject(createDoc('two', editor.state()));
    const batch = memoryBatch({ 'C:/m/one.lowpo': one, 'C:/m/two.lowpo': two });
    editor = testEditor({ batch });
    const dry = await editor.run('material.make_palette', { files: ['C:/m/*.lowpo'], dryRun: true });
    expect(dry.files.items).toEqual(['C:/m/one.lowpo', 'C:/m/two.lowpo']);
    expect(batch.disk.get('C:/m/one.lowpo')!.data).toBe(one);
    const steps = editor.undoSteps();
    await editor.run('material.make_palette', { files: ['C:/m/*.lowpo'] });
    expect(editor.undoSteps()).toBe(steps);
    const [first, second] = ['one', 'two'].map((n) => parseProject(batch.disk.get(`C:/m/${n}.lowpo`)!.data as string).state);
    const image = (s: DocState) => s.textures[s.materials[s.objects[id].materialId!].maps.baseColor!].data;
    expect(image(first)).toBe(image(second));
    expect((await shown(first, id, 0, [1, 1, 1, 1])).slice(0, 3)).toEqual([255, 0, 0]);
    expect((await shown(second, id, 0, [1, 1, 1, 1])).slice(0, 3)).toEqual([0, 0, 255]);
  });
});

describe('material.make_palette', () => {
  it('points every face into the middle of its square', async () => {
    const [a, b] = [await box(), await box([2, 0, 0])];
    const colors = ['#102030', '#ffcc00'];
    for (const [i, id] of [a, b].entries()) await editor.run('material.create', { name: `C${i}`, baseColor: colors[i], assignTo: [id] });
    const result = await editor.run('material.make_palette', { ids: [a, b] });
    expect(result).toMatchObject({ size: 16, maps: ['baseColor'], materials: { total: 2 } });
    expect(await shown(editor.state(), a, 0, [1, 1, 1, 1])).toEqual([0x10, 0x20, 0x30, 255]);
    expect(await shown(editor.state(), b, 0, [1, 1, 1, 1])).toEqual([0xff, 0xcc, 0, 255]);
    expect((await editor.run('uv.trim_list')).textures[0].regions.map((r: { name: string }) => r.name)).toEqual(['C0', 'C1']);
  });
});
