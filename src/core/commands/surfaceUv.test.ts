import { beforeEach, describe, expect, it } from 'vitest';
import { createDoc } from '../state';
import { parseProject, serializeProject } from '../project';
import { applyMat } from '../transformMath';
import { transformMatrix } from '../modifiers/boolean';
import { worldMeshOf } from '../surface/common';
import { faceDensity, readingOf } from '../surface/mapping';
import { testEditor } from '../surface/testing';
import type { Vec3 } from '../types';

let editor: ReturnType<typeof testEditor>;
beforeEach(() => {
  editor = testEditor();
});

const box = async (dimensions: Vec3, position: Vec3 = [0, 0, 0], extra = {}) => (await editor.run('scene.add_primitive', { type: 'cube', dimensions, position, ...extra })).id as string;
const object = (id: string) => editor.state().objects[id];
/** World position and UV of every corner. */
const corners = (id: string) => {
  const { mesh, transform } = object(id);
  const m = transformMatrix(transform);
  return mesh.faces.flatMap((face, f) => face.map((v, c) => ({ f, p: applyMat(m, mesh.positions[v * 3], mesh.positions[v * 3 + 1], mesh.positions[v * 3 + 2]), u: mesh.uvs![f][c * 2], v: mesh.uvs![f][c * 2 + 1] })));
};
const densities = (id: string) => {
  const w = worldMeshOf(object(id), object(id).mesh);
  return w.mesh.faces.map((_, f) => faceDensity(w, w.mesh.uvs!, f)!);
};
const material = async (width: number, height: number, ids: string[], name = 'Sign') => {
  const texture = await editor.texture(name, width, height, (x, y) => [x % 256, y % 256, 0]);
  const id = (await editor.run('material.create', { name, assignTo: ids })).id;
  await editor.run('material.update', { id, maps: { baseColor: texture.id } });
  return { id, texture };
};
/** Face of a box whose outward normal is `n`. */
const faceTowards = (id: string, n: Vec3) => {
  const w = worldMeshOf(object(id), object(id).mesh);
  return w.normals.findIndex((m) => m[0] * n[0] + m[1] * n[1] + m[2] * n[2] > 0.99);
};

describe('uv.project_world', () => {
  it('gives every face of any object the same size of tile, upright and not mirrored', async () => {
    const wall = await box([4, 3, 0.2]);
    const scaled = await box([1, 1, 1], [9, 1, 0], { scale: [2, 5, 0.5] });
    const mirrored = await box([1, 1, 1], [20, 1, 0], { scale: [-2, 1, 1] });
    await editor.run('uv.project_world', { ids: [wall, scaled, mirrored], metersPerTile: 0.5 });
    for (const id of [wall, scaled, mirrored]) {
      for (const d of densities(id)) {
        expect(d.tiles).toBeCloseTo(2, 5);
        expect(d.stretch).toBeCloseTo(1, 4);
        expect(d.mirrored).toBe(false);
      }
      const w = worldMeshOf(object(id), object(id).mesh);
      w.mesh.faces.forEach((_, f) => {
        const reading = readingOf(w, w.mesh.uvs!, [f])!;
        expect(reading.mirrored).toBe(false);
        expect(['up', 'flat']).toContain(reading.top);
      });
    }
  });

  it('continues from wall to wall and honours offset, two sizes and dryRun', async () => {
    const a = await box([2, 3, 0.2], [0, 0, 0]);
    const b = await box([2, 3, 0.2], [2, 0, 0]);
    const before = editor.state();
    await editor.run('uv.project_world', { ids: [a, b], metersPerTile: [0.8, 0.4], dryRun: true });
    expect(editor.state()).toBe(before);
    const steps = editor.undoSteps();
    await editor.run('uv.project_world', { ids: [a, b], metersPerTile: [0.8, 0.4] });
    expect(editor.undoSteps()).toBe(steps + 1);
    const front = (id: string) => corners(id).filter((c) => c.f === faceTowards(id, [0, 0, 1]));
    const at = (id: string, x: number, y: number) => front(id).find((c) => Math.abs(c.p[0] - x) < 1e-6 && Math.abs(c.p[1] - y) < 1e-6)!;
    const fraction = (x: number) => ((x % 1) + 1) % 1;
    const apart = (x: number, y: number) => Math.min(fraction(x - y), 1 - fraction(x - y));
    // The shared edge shows the same point of the texture on both.
    expect(apart(at(a, 1, 1.5).u, at(b, 1, 1.5).u)).toBeLessThan(1e-5);
    expect(apart(at(a, 1, 1.5).v, at(b, 1, 1.5).v)).toBeLessThan(1e-5);
    expect(at(a, 1, 1.5).u - at(a, -1, 1.5).u).toBeCloseTo(2 / 0.8, 5);
    expect(at(a, 1, 1.5).v - at(a, 1, -1.5).v).toBeCloseTo(3 / 0.4, 5);
  });

  it('reports slanted faces, which axis face maps exactly', async () => {
    const ramp = await box([2, 2, 2], [0, 0, 0], { rotation: [0, 0, 45] });
    const boxed = await editor.run('uv.project_world', { ids: [ramp], metersPerTile: 1 });
    expect(boxed.objects.items[0].slanted).toBe(4);
    expect(boxed.warnings[0]).toContain('axis "face"');
    const exact = await editor.run('uv.project_world', { ids: [ramp], metersPerTile: 1, axis: 'face' });
    expect(exact.objects.items[0].slanted).toBe(0);
    for (const d of densities(ramp)) {
      expect(d.tiles).toBeCloseTo(1, 5);
      expect(d.stretch).toBeCloseTo(1, 4);
    }
    // In the object's own space the turned box is an upright one.
    const own = await editor.run('uv.project_world', { ids: [ramp], metersPerTile: 1, space: 'object' });
    expect(own.objects.items[0].slanted).toBe(0);
  });

  it('keeps marks, colours and face materials', async () => {
    const id = await box([1, 1, 1]);
    const m = await editor.run('material.create', { name: 'Other' });
    await editor.run('colors.fill', { ids: [id], color: '#ff0000' });
    await editor.run('uv.project_world', { ids: [id], metersPerTile: 1 });
    await editor.run('uv.place_image', { ids: [id], faces: [0], assignMaterialId: m.id }).catch((error: Error) => expect(error.message).toContain('no texture'));
    await editor.run('uv.transform', { objectId: id, translate: [0.5, 0] });
    expect(object(id).mesh.colors).toHaveLength(6);
  });
});

describe('texel density', () => {
  it('is measured in pixels per meter and equalised', async () => {
    const a = await box([2, 2, 2]);
    const b = await box([1, 1, 1], [5, 0, 0]);
    await material(512, 512, [a, b]);
    await editor.run('uv.project_world', { ids: [a], metersPerTile: 1 });
    await editor.run('uv.project_world', { ids: [b], metersPerTile: 4 });
    const measured = await editor.run('uv.density', { ids: [a, b] });
    expect(measured.rows.items.map((r: { pixelsPerMeter: number }) => r.pixelsPerMeter)).toEqual([512, 128]);
    expect(measured.average).toBeCloseTo((512 * 24 + 128 * 6) / 30, 0);
    expect((await editor.run('uv.density', { ids: [a, b], target: 512 })).rows.total).toBe(1);

    await editor.run('uv.set_density', { ids: [a, b], pixelsPerMeter: 256 });
    const after = await editor.run('uv.density', { ids: [a, b] });
    expect(after.rows.items.map((r: { pixelsPerMeter: number }) => r.pixelsPerMeter)).toEqual([256, 256]);
    // Without a number: the average, the same for both.
    await editor.run('uv.project_world', { ids: [b], metersPerTile: 4 });
    await editor.run('uv.set_density', { ids: [a, b] });
    const even = await editor.run('uv.density', { ids: [a, b] });
    expect(even.rows.items[0].pixelsPerMeter).toBeCloseTo(even.rows.items[1].pixelsPerMeter, 0);
    await expect(editor.run('uv.set_density', { ids: [await box([1, 1, 1])] })).rejects.toThrow('has no UVs');
  });

  it('equalises single islands and warns when a packed layout leaves the square', async () => {
    const a = await box([4, 1, 1]);
    await editor.run('uv.unwrap', { objectId: a, method: 'box' });
    const result = await editor.run('uv.set_density', { ids: [a], metersPerTile: 0.5, per: 'island' });
    for (const d of densities(a)) expect(d.tiles).toBeCloseTo(2, 4);
    expect(result.warnings[0]).toContain('outside 0..1');
  });

  it('draws a colour map', async () => {
    const a = await box([2, 2, 2]);
    await editor.run('uv.project_world', { ids: [a], metersPerTile: 1 });
    const result = await editor.run('uv.density_map', { ids: [a], size: 64, target: 1 });
    expect(result).toMatchObject({ target: 1, unit: 'tiles per meter' });
    const pixels = (await editor.imaging.pixels({ id: 'x', name: 'x', mimeType: 'image/png', data: result.image.base64, width: 64, height: 64 })).pixels;
    const centre = (32 * 64 + 32) * 4;
    // On target: green leads.
    expect(pixels[centre + 1]).toBeGreaterThan(pixels[centre] * 1.5);
    expect([...pixels.slice(0, 4)]).toEqual([255, 255, 255, 255]);
  });
});

describe('uv.align_faces', () => {
  it('runs the grain along the longest side without changing its size', async () => {
    const post = await box([0.2, 3, 0.2]);
    const beam = await box([3, 0.2, 0.2], [5, 0, 0]);
    await editor.run('uv.project_world', { ids: [post, beam], metersPerTile: [2, 0.5] });
    const result = await editor.run('uv.align_faces', { ids: [post, beam], grain: 'u' });
    expect(result.pieces).toBe(12);
    for (const [id, axis] of [[post, 1], [beam, 0]] as const) {
      const w = worldMeshOf(object(id), object(id).mesh);
      w.mesh.faces.forEach((face, f) => {
        if (Math.abs(w.normals[f][axis]) > 0.5) return;
        const uv = w.mesh.uvs![f];
        const along = face.map((v) => w.positions[v * 3 + axis]);
        // 3 m lengthwise at 2 m per tile, and nothing across.
        const us = uv.filter((_, i) => i % 2 === 0);
        expect(Math.max(...us) - Math.min(...us)).toBeCloseTo(1.5, 5);
        const vs = uv.filter((_, i) => i % 2 === 1);
        expect(Math.max(...vs) - Math.min(...vs)).toBeCloseTo(0.4, 5);
        const low = us.filter((_, c) => along[c] === Math.min(...along));
        expect(low[0]).toBeCloseTo(low[1], 5);
        expect(readingOf(w, w.mesh.uvs!, [f])!.mirrored).toBe(false);
      });
    }
    // Already right: nothing to turn.
    expect((await editor.run('uv.align_faces', { ids: [post, beam] })).turned).toBe(0);
  });
});

describe('uv.place_image and uv.check_text', () => {
  it('puts a picture upright, unmirrored and undistorted on any face', async () => {
    const id = await box([2, 1, 0.5], [0, 0, 0], { rotation: [0, 30, 0] });
    await material(400, 100, [id]);
    const result = await editor.run('uv.place_image', { ids: [id] });
    // Front 2 x 1 m, picture 4 : 1, filled: half of it is cut off.
    const front = result.pieces.items.find((x: { face: number[] }) => x.face[0] === 2 && x.face[1] === 1);
    expect(front).toMatchObject({ image: [4, 1], cropped: 0.5, outside: 0 });
    const w = worldMeshOf(object(id), object(id).mesh);
    w.mesh.faces.forEach((_, f) => {
      const reading = readingOf(w, w.mesh.uvs!, [f])!;
      expect(reading.mirrored).toBe(false);
      expect(['up', 'flat']).toContain(reading.top);
      // Undistorted in pixels: the image is four times as wide as high.
      expect(faceDensity(w, w.mesh.uvs!.map((uv) => uv.map((x, i) => (i % 2 ? x : x * 4))), f)!.stretch).toBeCloseTo(1, 4);
    });
    const contained = await editor.run('uv.place_image', { ids: [id], fit: 'contain' });
    expect(contained.warnings[0]).toContain('larger than the whole picture');
  });

  it('takes a named rectangle', async () => {
    const id = await box([1, 1, 1]);
    const { texture } = await material(256, 128, [id]);
    await editor.run('uv.trim_define', { textureId: texture.name, regions: [{ name: 'exit', rect: [64, 32, 64, 64] }] });
    await editor.run('uv.place_image', { ids: [id], faces: [faceTowards(id, [0, 0, 1])], region: 'exit' });
    const uv = object(id).mesh.uvs![faceTowards(id, [0, 0, 1])];
    expect([Math.min(...uv.filter((_, i) => i % 2 === 0)), Math.max(...uv.filter((_, i) => i % 2 === 0))]).toEqual([0.25, 0.5]);
    expect([Math.min(...uv.filter((_, i) => i % 2 === 1)), Math.max(...uv.filter((_, i) => i % 2 === 1))]).toEqual([0.25, 0.75]);
    await expect(editor.run('uv.place_image', { ids: [id], region: 'entry' })).rejects.toThrow('it has "exit"');
    // The names are saved with the document.
    const back = parseProject(serializeProject(createDoc('x', editor.state()))).state;
    expect(back.textures[texture.id].regions).toEqual([{ name: 'exit', rect: [64, 32, 64, 64] }]);
  });

  it('finds mirrored and turned pictures and rights them', async () => {
    const id = await box([1, 1, 1]);
    await material(128, 128, [id]);
    await editor.run('uv.place_image', { ids: [id] });
    expect((await editor.run('uv.check_text', { ids: [id] })).findings.total).toBe(0);
    const front = faceTowards(id, [0, 0, 1]);
    const back = faceTowards(id, [0, 0, -1]);
    const side = faceTowards(id, [1, 0, 0]);
    const { mesh } = object(id);
    const uvs = mesh.uvs!.map((uv, f) => uv.map((x, i) => (f === front && i % 2 === 0 ? 1 - x : f === back ? 1 - x : f === side ? (i % 2 === 0 ? uv[i + 1] : 1 - uv[i - 1]) : x)));
    editor.ctx.set((app) => {
      const doc = app.docs[app.activeDocId];
      return { ...app, docs: { ...app.docs, [doc.id]: { ...doc, state: { ...doc.state, objects: { ...doc.state.objects, [id]: { ...doc.state.objects[id], mesh: { ...mesh, uvs } } } } } } };
    });
    const state = editor.state();
    const found = await editor.run('uv.check_text', { ids: [id], materials: ['Si*'] });
    expect(found).toMatchObject({ checked: 6, mirrored: 1, upsideDown: 1, sideways: 1 });
    expect(editor.state()).toBe(state);
    await editor.run('uv.check_text', { ids: [id], fix: true });
    expect((await editor.run('uv.check_text', { ids: [id] })).findings.total).toBe(0);
    await expect(editor.run('uv.check_text', { ids: [id], materials: ['Nope*'] })).rejects.toThrow('No material matches');
  });
});

describe('scene.add_decal', () => {
  it('lies in front of a wall, upright and undistorted, and moves with it', async () => {
    const wall = await box([4, 3, 0.2], [1, 1.5, 0], { rotation: [0, 90, 0] });
    const texture = await editor.texture('poster', 200, 100, () => [250, 0, 0]);
    const result = await editor.run('scene.add_decal', { targetId: wall, position: [1.5, 1.8, 0.3], width: 1, textureId: texture.id });
    expect(result).toMatchObject({ width: 1, height: 0.5, coverage: 1, normal: [1, 0, 0], faces: 1 });
    const w = worldMeshOf(object(result.id), object(result.id).mesh);
    // 2 mm in front of the surface at x = 1.1.
    for (let i = 0; i < w.positions.length; i += 3) expect(w.positions[i]).toBeCloseTo(1.102, 6);
    expect(w.normals[0][0]).toBeCloseTo(1, 6);
    expect(w.areas[0]).toBeCloseTo(0.5, 6);
    expect(readingOf(w, w.mesh.uvs!, [0])).toEqual({ mirrored: false, top: 'up' });
    expect([...w.mesh.uvs![0]].sort()).toEqual([0, 0, 0, 0, 1, 1, 1, 1]);
    expect(object(result.id).parentId).toBe(wall);
    // The picture has no transparency.
    expect(editor.state().materials[result.materialId].alphaMode).toBeUndefined();
  });

  it('is cut off at the edge and goes round a corner', async () => {
    const block = await box([2, 2, 2]);
    const { id: sign } = await material(64, 64, []);
    const edge = await editor.run('scene.add_decal', { targetId: block, position: [0, 1, 1], direction: [0, 0, -1], width: 1, materialId: sign, depth: 0.01 }).catch((e: Error) => e);
    expect(edge).toMatchObject({ coverage: 0.5 });
    expect(edge.warnings[0]).toContain('50 %');
    const w = worldMeshOf(object(edge.id), object(edge.id).mesh);
    for (let i = 1; i < w.positions.length; i += 3) expect(w.positions[i]).toBeLessThanOrEqual(1 + 1e-6);

    // Round a cylinder: several faces, all of them lifted by the distance.
    const pipe = (await editor.run('scene.add_primitive', { type: 'cylinder', position: [10, 0, 0] })).id;
    const label = await editor.run('scene.add_decal', { targetId: pipe, position: [10, 0, 5], width: 0.8, height: 0.4, materialId: sign, distance: 0.01 });
    expect(label.faces).toBeGreaterThan(2);
    expect(label.coverage).toBeCloseTo(1, 3);
    const l = worldMeshOf(object(label.id), object(label.id).mesh);
    const r = worldMeshOf(object(pipe), object(pipe).mesh);
    l.normals.forEach((n, f) => {
      // The face of the pipe with this normal is 1 cm behind.
      const g = r.normals.findIndex((m) => m[0] * n[0] + m[1] * n[1] + m[2] * n[2] > 0.9999);
      const depth = (w2: typeof l, v: number) => w2.positions[v * 3] * n[0] + w2.positions[v * 3 + 1] * n[1] + w2.positions[v * 3 + 2] * n[2];
      expect(depth(l, l.mesh.faces[f][0]) - depth(r, r.mesh.faces[g][0])).toBeCloseTo(0.01, 5);
    });
    const before = editor.state();
    await editor.run('scene.add_decal', { targetId: block, position: [0, 0, 1], width: 1, materialId: sign, dryRun: true });
    expect(editor.state()).toBe(before);
  });
});

describe('trim sheets', () => {
  it('fills a strip across and repeats it along', async () => {
    const template = await editor.run('uv.trim_template', { name: 'Trim', width: 256, height: 128, strips: [{ name: 'skirting', height: 32, color: '#ff0000' }, { name: 'pipe', height: 64, color: '#00ff00' }] });
    expect(template.regions).toEqual([{ name: 'skirting', rect: [0, 2, 256, 32] }, { name: 'pipe', rect: [0, 38, 256, 64] }]);
    const image = await editor.pixels(template.textureId);
    expect([...image.pixels.slice((10 * 256 + 5) * 4, (10 * 256 + 5) * 4 + 4)]).toEqual([255, 0, 0, 255]);
    const board = await box([4, 0.1, 0.02]);
    const front = faceTowards(board, [0, 0, 1]);
    await editor.run('uv.trim_apply', { ids: [board], faces: [front], region: 'skirting', assignMaterialId: template.materialId });
    const uv = object(board).mesh.uvs![front];
    const [us, vs] = [uv.filter((_, i) => i % 2 === 0), uv.filter((_, i) => i % 2 === 1)];
    expect(Math.min(...vs)).toBeCloseTo(1 - 34 / 128, 5);
    expect(Math.max(...vs)).toBeCloseTo(1 - 2 / 128, 5);
    // 32 px for 0.1 m: 4 m are 1280 px, five widths of the texture.
    expect(Math.max(...us) - Math.min(...us)).toBeCloseTo(5, 4);
    expect(object(board).mesh.faceMaterials![front]).toBe(template.materialId);
    expect((await editor.run('uv.trim_list')).textures).toHaveLength(1);
  });
});
