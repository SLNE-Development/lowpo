import { beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { commandsById } from '.';
import { testApp, type TestApp } from '../minecraft/testing';
import { createPrimitive } from '../mesh/primitives';
import { cleanFaces } from '../mesh/cleanFaces';
import { concatMeshes } from '../mesh/attributes';
import { faceArea } from '../mesh/ops/util';
import { parseProject, serializeProject } from '../project';
import { activeDoc } from '../state';
import type { PolyMesh, SceneObject, Vec3 } from '../types';
import { evaluateObject } from '../modifiers/evaluate';
import { isClosedManifold, volume } from '../modifiers/testing';

let t: TestApp;
beforeEach(() => {
  t = testApp();
});

const box = (size: Vec3, at: Vec3 = [0, 0, 0]): PolyMesh => {
  const cube = createPrimitive('cube');
  return { ...cube, positions: cube.positions.map((v, i) => (v / 2) * size[i % 3] + at[i % 3]) };
};
const add = async (mesh: PolyMesh, params: Record<string, unknown> = {}): Promise<string> =>
  (await t.run('scene.add_mesh', { positions: mesh.positions, faces: mesh.faces, ...(mesh.uvs ? { uvs: mesh.uvs } : {}), ...params })).id;
const material = async (name: string): Promise<string> => (await t.run('material.create', { name })).id;
const object = (id: string): SceneObject => t.state().objects[id];
const mesh = (id: string): PolyMesh => object(id).mesh;
const area = (m: PolyMesh) => m.faces.reduce((sum, face) => sum + faceArea(m, face), 0);
const TOP = { direction: { toward: [0, 1, 0], angle: 10 } };

describe('schemas', () => {
  it('convert to JSON schema with the recursive selections as references', () => {
    for (const id of ['mesh.edit', 'mesh.assign_material', 'mesh.find_elements', 'scene.separate']) {
      const schema = z.toJSONSchema(commandsById.get(id)!.params, { io: 'input', unrepresentable: 'any' });
      expect(Object.keys(schema.$defs!)).toContain('FaceSelect');
      expect(JSON.stringify(schema).length).toBeLessThan(40_000);
    }
  });

  it('refuses an empty selection and unknown criteria', async () => {
    const id = await add(box([2, 2, 2]));
    await expect(t.run('mesh.find_elements', { objectId: id, select: {} })).rejects.toThrow(/at least one criterion/);
    await expect(t.run('mesh.find_elements', { objectId: id, select: { colour: 'red' } })).rejects.toThrow(/colour/);
  });
});

describe('mesh.find_elements', () => {
  it('finds by direction, area, box, distance, angle and boundary in world space', async () => {
    const id = await add(box([2, 2, 2]), { position: [10, 0, 0], scale: [2, 1, 1] });
    const find = async (params: Record<string, unknown>) => (await t.run('mesh.find_elements', { objectId: id, ...params })).count;
    const top = await t.run('mesh.find_elements', { objectId: id, select: TOP });
    expect(top).toMatchObject({ count: 1, of: 6, area: 8, bounds: { min: [8, 1, -1], max: [12, 1, 1] } });
    expect(top.first[0].center).toEqual([10, 1, 0]);
    expect(await find({ select: { area: { max: 5 } } })).toBe(2);
    expect(await find({ select: { box: { min: [11.5, -2, -2], max: [13, 2, 2] } } })).toBe(1);
    expect(await find({ select: { box: { min: [11.5, -2, -2], max: [13, 2, 2], mode: 'intersects' } } })).toBe(5);
    expect(await find({ select: { near: { point: [10, 1.5, 0], distance: 0.6 } } })).toBe(1);
    expect(await find({ select: { edgeAngle: { min: 80, max: 100 } } })).toBe(6);
    expect(await find({ select: { boundary: true } })).toBe(0);
    expect(await find({ select: { or: [TOP, { direction: { toward: [0, -1, 0], angle: 10 } }] } })).toBe(2);
    expect(await find({ select: { not: TOP } })).toBe(5);
    expect(await find({ select: { ...TOP, area: { max: 5 } } })).toBe(0);
    expect(await find({ select: { grow: { of: TOP } } })).toBe(5);
    expect(await find({ edges: { outline: TOP } })).toBe(4);
    expect(await find({ edges: { along: { axis: [0, 1, 0] } } })).toBe(4);
    expect(await find({ edges: { length: { min: 3.9 } } })).toBe(4);
    expect(await find({ edges: { angle: { min: 60 }, not: { of: TOP } } })).toBe(8);
    expect(await find({ vertices: { of: TOP } })).toBe(4);
    expect(await find({ select: TOP, space: 'local' })).toBe(1);
  });

  it('selects whole parts and does not write', async () => {
    const id = await add(concatMeshes([box([1, 1, 1]), box([1, 1, 1], [5, 0, 0])]));
    const before = t.state();
    expect((await t.run('mesh.find_elements', { objectId: id, select: { part: { near: { point: [5, 0.5, 0], distance: 0.1 } } } })).count).toBe(6);
    expect(t.state()).toBe(before);
  });
});

describe('mesh.assign_material', () => {
  it('gives one face a material, finds it by the material, and undoes', async () => {
    const id = await add(box([2, 2, 2]));
    const red = await material('Red');
    const dry = await t.run('mesh.assign_material', { ids: [id], select: TOP, materialId: 'Red', dryRun: true });
    expect(dry).toMatchObject({ dryRun: true, faces: 1, objects: [{ changed: 1, area: 4 }] });
    expect(mesh(id).faceMaterials).toBeUndefined();
    await t.run('mesh.assign_material', { ids: [id], select: TOP, materialId: 'Red' });
    expect(mesh(id).faceMaterials!.filter((m) => m === red)).toHaveLength(1);
    expect((await t.run('mesh.find_elements', { objectId: id, select: { material: 'Red' } })).count).toBe(1);
    expect((await t.run('mesh.find_elements', { objectId: id, select: { material: null } })).count).toBe(5);
    await t.run('history.undo');
    expect(mesh(id).faceMaterials).toBeUndefined();
  });

  it('makes a material shown by every face the one of the object, and null gives faces back', async () => {
    const id = await add(box([2, 2, 2]));
    const red = await material('Red');
    await material('Blue');
    await t.run('mesh.assign_material', { ids: [id], materialId: 'Red' });
    expect(object(id).materialId).toBe(red);
    expect(mesh(id).faceMaterials).toBeUndefined();
    await t.run('mesh.assign_material', { ids: [id], select: TOP, materialId: 'Blue' });
    await t.run('mesh.assign_material', { ids: [id], materialId: null });
    expect(mesh(id).faceMaterials).toBeUndefined();
    expect(object(id).materialId).toBe(red);
  });

  it('takes the faces selected in edit mode', async () => {
    const id = await add(box([2, 2, 2]));
    await material('Red');
    await t.run('edit.enter', { id });
    await t.run('edit.set_element_mode', { mode: 'face' });
    await t.run('mesh.select', { indices: [2, 3] });
    expect((await t.run('mesh.assign_material', { materialId: 'Red' })).faces).toBe(2);
    expect(mesh(id).faceMaterials!.flatMap((m, f) => (m ? [f] : []))).toEqual([2, 3]);
  });

  it('says so when nothing matches', async () => {
    const id = await add(box([2, 2, 2]));
    await expect(t.run('mesh.assign_material', { ids: [id], select: { area: { min: 100 } }, materialId: null })).rejects.toThrow(/No face/);
  });
});

describe('mesh.edit', () => {
  it('makes a window: inset, push in, material on the previous result', async () => {
    const id = await add(box([2, 2, 2]));
    const glass = await material('Glass');
    const params = {
      objectId: id,
      select: TOP,
      operations: [
        { op: 'inset', thickness: 0.5 },
        { op: 'extrude', distance: -0.5 },
        { op: 'assign_material', materialId: 'Glass' },
        { op: 'save_selection', name: 'pane' },
      ],
    };
    const before = mesh(id);
    const dry = await t.run('mesh.edit', { ...params, dryRun: true });
    expect(mesh(id)).toBe(before);
    const result = await t.run('mesh.edit', params);
    expect(result.steps).toEqual(dry.steps);
    expect(result.steps.map((s: { on: string }) => s.on)).toEqual(['1 face', '1 face', '1 face', '1 face']);
    const after = mesh(id);
    expect(isClosedManifold(after)).toBe(true);
    expect(volume(after)).toBeCloseTo(8 - 0.5, 9);
    const pane = after.faceMaterials!.indexOf(glass);
    expect(after.selections).toEqual({ pane: [pane] });
    expect(faceArea(after, after.faces[pane])).toBeCloseTo(1, 9);
    expect(after.faces).toHaveLength(6 + 4 + 4);
    expect(result.newFaces).toBe(8);
    await t.run('history.undo');
    expect(mesh(id)).toEqual(before);
  });

  it('works in world units on scaled, turned and mirrored objects', async () => {
    for (const scale of [[2, 3, 1], [-2, 3, 1]]) {
      const id = await add(box([1, 1, 1]), { position: [5, 1, 2], rotation: [0, 90, 0], scale });
      const before = [...mesh(id).positions];
      await t.run('mesh.edit', { objectId: id, select: TOP, operations: [{ op: 'extrude', distance: 0.6 }] });
      const bounds = await t.run('scene.get_bounds', { ids: [id] });
      expect(JSON.stringify(bounds)).toContain('3.1');
      expect(Math.abs(volume(mesh(id)))).toBeCloseTo(1 + 0.2, 6);
      expect(volume(mesh(id))).toBeGreaterThan(0);
      // Untouched corners keep the very same numbers.
      expect(mesh(id).positions.slice(0, 24)).toEqual(before);
    }
  });

  it('bevels, marks, subdivides, detaches, fills and bridges', async () => {
    const id = await add(box([2, 2, 2]));
    await t.run('mesh.edit', {
      objectId: id,
      operations: [
        { op: 'mark', edges: { outline: TOP }, mark: 'sharp' },
        { op: 'bevel', edges: { along: { axis: [0, 1, 0] } }, width: 0.2 },
      ],
    });
    expect(volume(mesh(id))).toBeCloseTo((4 - 4 * 0.02) * 2, 9);
    expect(isClosedManifold(mesh(id))).toBe(true);
    expect(mesh(id).sharp!.length).toBeGreaterThanOrEqual(4);

    const open = await add(box([2, 2, 2]));
    await t.run('mesh.edit', { objectId: open, select: TOP, operations: [{ op: 'delete' }, { op: 'fill', edges: { boundary: true } }, { op: 'subdivide', cuts: 1 }] });
    expect(isClosedManifold(mesh(open))).toBe(true);
    expect(mesh(open).faces).toHaveLength(5 + 4);
    expect(area(mesh(open))).toBeCloseTo(24, 9);

    const pair = await add(concatMeshes([box([1, 1, 1]), box([1, 1, 1], [0, 3, 0])]));
    await t.run('mesh.edit', {
      objectId: pair,
      operations: [
        { op: 'delete', select: { or: [{ ...TOP, box: { min: [-1, 0, -1], max: [1, 1, 1] } }, { direction: { toward: [0, -1, 0], angle: 5 }, box: { min: [-1, 2, -1], max: [1, 3, 1] } }] } },
        { op: 'bridge', edges: { boundary: true } },
      ],
    });
    expect(isClosedManifold(mesh(pair))).toBe(true);
    expect(volume(mesh(pair))).toBeCloseTo(4, 9);

    const loose = await add(box([2, 2, 2]));
    await t.run('mesh.edit', { objectId: loose, select: TOP, operations: [{ op: 'detach' }, { op: 'transform', translate: [0, 1, 0], scale: 0.5 }] });
    expect((await t.run('mesh.find_elements', { objectId: loose, select: TOP })).first[0]).toMatchObject({ center: [0, 2, 0], area: 1 });
    expect(mesh(loose).positions).toHaveLength(36);
  });

  it('dissolves, merges, flips, cuts loops, slides and connects', async () => {
    const id = await add(box([2, 2, 2]));
    await t.run('mesh.edit', {
      objectId: id,
      operations: [
        { op: 'loop_cut', edges: { along: { axis: [0, 1, 0] } }, cuts: 1 },
        { op: 'slide', factor: 0.5 },
      ],
    });
    expect(mesh(id).faces).toHaveLength(10);
    expect(volume(mesh(id))).toBeCloseTo(8, 9);
    await t.run('mesh.edit', { objectId: id, operations: [{ op: 'dissolve', edges: { angle: { max: 1 } } }] });
    expect(mesh(id).faces).toHaveLength(6);
    await t.run('mesh.edit', { objectId: id, select: { all: true }, operations: [{ op: 'flip' }] });
    expect(volume(mesh(id))).toBeCloseTo(-8, 9);
    await t.run('mesh.edit', { objectId: id, select: { all: true }, operations: [{ op: 'flip' }, { op: 'merge', vertices: { of: TOP } }] });
    expect(volume(mesh(id))).toBeCloseTo(8 / 3, 9);
    expect(isClosedManifold(mesh(id))).toBe(true);
  });

  it('names the step that fails and changes nothing', async () => {
    const id = await add(box([2, 2, 2]));
    const before = mesh(id);
    const failing = (operations: unknown[], select?: unknown) => t.run('mesh.edit', { objectId: id, operations, ...(select ? { select } : {}) });
    await expect(failing([{ op: 'extrude', distance: 1 }])).rejects.toThrow(/Step 1 \(extrude\): there is no previous selection/);
    await expect(failing([{ op: 'extrude', distance: 1 }, { op: 'inset', select: { area: { min: 99 } }, thickness: 1 }], TOP)).rejects.toThrow(/Step 2 \(inset\): its selection is empty/);
    await expect(failing([{ op: 'assign_material', materialId: 'Gold' }], TOP)).rejects.toThrow(/Step 1 \(assign_material\).*Gold/);
    await expect(failing([{ op: 'delete', select: { all: true } }])).rejects.toThrow(/nothing of the mesh is left/);
    expect(mesh(id)).toBe(before);
    const skipped = await failing([{ op: 'delete', select: { area: { min: 99 } }, optional: true }, { op: 'flip', select: TOP }]);
    expect(skipped.steps[0].skipped).toBeDefined();
  });

  it('keeps edit mode valid', async () => {
    const id = await add(box([2, 2, 2]));
    await t.run('edit.enter', { id });
    await t.run('edit.set_element_mode', { mode: 'face' });
    await t.run('mesh.select_all');
    await t.run('mesh.edit', { select: { not: TOP }, operations: [{ op: 'delete' }, { op: 'select', select: { all: true } }] });
    expect(t.state().edit).toMatchObject({ objectId: id, faces: [0] });
  });
});

describe('saved selections', () => {
  it('survive cutting, saving and joining', async () => {
    const id = await add(box([2, 2, 2]));
    await t.run('mesh.save_selection', { objectId: id, name: 'top', select: TOP });
    await t.run('mesh.edit', { objectId: id, select: { named: 'top' }, operations: [{ op: 'subdivide', cuts: 1 }] });
    expect(mesh(id).selections!.top).toHaveLength(4);
    const loaded = parseProject(serializeProject(activeDoc(t.app()), { compact: true })).state.objects[id].mesh;
    expect(loaded.selections).toEqual(mesh(id).selections);
    const other = await add(box([1, 1, 1], [5, 0, 0]));
    await t.run('scene.join', { ids: [other, id] });
    const found = await t.run('mesh.find_elements', { objectId: other, select: { named: 'top' } });
    expect(found).toMatchObject({ count: 4, area: 4 });
    expect((await t.run('mesh.list_selections', {})).objects).toEqual([{ objectId: other, name: object(other).name, selections: [{ name: 'top', faces: 4, area: 4 }] }]);
    await t.run('mesh.save_selection', { objectId: other, name: 'top', mode: 'remove', select: { all: true } });
    expect(mesh(other).selections).toEqual({ top: [] });
    await expect(t.run('mesh.delete_selection', { objectId: other, names: ['side'] })).rejects.toThrow(/it has: "top"/);
    await t.run('mesh.delete_selection', { objectId: other, names: ['top'] });
    expect(mesh(other).selections).toBeUndefined();
  });
});

describe('scene.join and scene.separate', () => {
  it('joins objects of different materials and places and takes them apart again', async () => {
    const [red, blue] = [await material('Red'), await material('Blue')];
    const a = await add(box([1, 1, 1]), { name: 'A', position: [1, 0, 0], rotation: [0, 0, 90], scale: [2, 1, 1], materialId: red });
    const b = await add(box([1, 1, 1]), { name: 'B', position: [5, 0, 0], scale: [-1, 1, 1], materialId: blue });
    const c = await add(box([1, 1, 1]), { name: 'C', position: [9, 0, 0] });
    await t.run('scene.set_parent', { ids: [c], parentObjectId: b });
    const worldBefore = await t.run('scene.get_bounds', { ids: [a, b] });
    const before = t.state();
    const dry = await t.run('scene.join', { ids: [a, b], dryRun: true });
    expect(dry).toMatchObject({ dryRun: true, faces: 12, materials: ['Red', 'Blue'] });
    expect(t.state()).toBe(before);
    const joined = await t.run('scene.join', { ids: [a, b] });
    expect(joined.removed).toEqual({ count: 1, first: [b] });
    expect(object(b)).toBeUndefined();
    expect(object(c)).toMatchObject({ parentId: a, transform: { position: [9, 0, 0] } });
    expect((await t.run('scene.get_bounds', { ids: [a] })).bounds).toEqual(worldBefore.bounds);
    expect(mesh(a).faceMaterials!.filter((m) => m === blue)).toHaveLength(6);
    expect(volume(mesh(a))).toBeCloseTo(1.5, 6);

    const apart = await t.run('scene.separate', { objectId: a, by: 'material' });
    expect(apart).toMatchObject({ count: 2, pieces: [{ material: 'Red', faces: 6 }, { material: 'Blue', faces: 6 }] });
    const piece = apart.pieces[1].id;
    expect(object(piece)).toMatchObject({ name: 'A Blue', materialId: blue, transform: object(a).transform });
    expect(mesh(piece).faceMaterials).toBeUndefined();
    await t.run('history.undo');
    await t.run('history.undo');
    expect(t.state().objects[b]).toEqual(before.objects[b]);
    expect(t.state().objects[a]).toEqual(before.objects[a]);
  });

  it('keeps faces without a material when objects with one are joined', async () => {
    const red = await material('Red');
    const a = await add(box([1, 1, 1]), { materialId: red });
    const b = await add(box([1, 1, 1], [3, 0, 0]));
    await t.run('scene.join', { ids: [a, b] });
    expect(object(a).materialId).toBeNull();
    expect(mesh(a).faceMaterials).toEqual([...new Array(6).fill(red), ...new Array(6).fill(null)]);
  });

  it('bakes modifiers when joining', async () => {
    const a = await add(box([1, 1, 1]));
    const b = await add(box([1, 1, 1], [0, 5, 0]));
    await t.run('modifier.add', { objectId: b, type: 'array', count: 3, offset: [2, 0, 0] });
    await t.run('scene.join', { ids: [a, b] });
    expect(mesh(a).faces).toHaveLength(24);
    expect(object(a).modifiers).toEqual([]);
  });

  it('separates loose parts with origins in their centres, and a selection', async () => {
    const id = await add(concatMeshes([box([1, 1, 1], [2, 0, 0]), box([1, 1, 1], [6, 0, 0]), box([1, 1, 1], [9, 0, 0])]), { position: [0, 1, 0], scale: [2, 2, 2] });
    const parts = await t.run('scene.separate', { objectId: id, by: 'parts', origin: 'center' });
    expect(parts.pieces.map((p: { id: string }) => object(p.id).transform.position)).toEqual([[4, 1, 0], [12, 1, 0], [18, 1, 0]]);
    for (const p of parts.pieces) expect(volume(mesh(p.id))).toBeCloseTo(1, 6);
    const piece = await t.run('scene.separate', { objectId: id, by: 'selection', select: TOP, name: 'Lid' });
    expect(piece.pieces.map((p: { faces: number }) => p.faces)).toEqual([5, 1]);
    expect(object(piece.pieces[1].id).name).toBe('Lid');
    await expect(t.run('scene.separate', { objectId: id, by: 'selection' })).rejects.toThrow(/needs select/);
    const single = await t.run('scene.separate', { objectId: parts.pieces[1].id, by: 'parts' });
    expect(single.changed).toBe(false);
  });

  it('refuses more pieces than max', async () => {
    const id = await add(concatMeshes([0, 2, 4, 6].map((x) => box([1, 1, 1], [x, 0, 0]))));
    await expect(t.run('scene.separate', { objectId: id, by: 'parts', max: 3 })).rejects.toThrow(/4 loose parts, more than max/);
  });
});

describe('scene.union_hull', () => {
  it('unites parts inside and across objects to one closed hull with their materials', async () => {
    const [red, blue] = [await material('Red'), await material('Blue')];
    const a = await add(concatMeshes([box([2, 2, 2]), box([2, 2, 2], [1, 0, 0])]), { materialId: red });
    const b = await add(box([1, 4, 1]), { materialId: blue, position: [0, 1, 0] });
    const inside = await add(box([0.2, 0.2, 0.2]));
    const before = t.state();
    const ids = [a, b, inside];
    const dry = await t.run('scene.union_hull', { ids, dryRun: true });
    expect(dry).toMatchObject({ dryRun: true, objects: 3, parts: 4, before: { faces: 24 } });
    expect(t.state()).toBe(before);
    const result = await t.run('scene.union_hull', { ids });
    // 3 x 2 x 2, and the post above it from y = 1 to 3; it ends at y = -1, level with the bottom.
    expect(result.volume).toBeCloseTo(12 + 2, 5);
    const hull = mesh(a);
    expect(isClosedManifold(hull)).toBe(true);
    expect(volume(hull)).toBeCloseTo(14, 5);
    expect(t.state().order).toEqual([a]);
    const shown = new Set(hull.faceMaterials!.map((m) => m ?? object(a).materialId));
    expect([...shown].sort()).toEqual([red, blue].sort());
    // Tidied: the front is one polygon again.
    expect((await t.run('mesh.find_elements', { objectId: a, select: { direction: { toward: [0, 0, 1], angle: 1 }, material: 'Red' } })).count).toBe(1);
    await t.run('history.undo');
    expect(t.state().objects).toEqual(before.objects);
  });

  it('fills cavities unless they are kept', async () => {
    // Six plates around a hollow.
    const plates = [box([4, 1, 4], [0, 1.5, 0]), box([4, 1, 4], [0, -1.5, 0]), box([1, 4, 4], [1.5, 0, 0]), box([1, 4, 4], [-1.5, 0, 0]), box([4, 4, 1], [0, 0, 1.5]), box([4, 4, 1], [0, 0, -1.5])];
    const id = await add(concatMeshes(plates));
    expect((await t.run('scene.union_hull', { ids: [id], dryRun: true })).volume).toBeCloseTo(64, 4);
    expect((await t.run('scene.union_hull', { ids: [id], dryRun: true, keepCavities: true })).volume).toBeCloseTo(56, 4);
  });

  it('stays closed where parts only touch along an edge, on a grid full of coinciding faces', async () => {
    const parts: PolyMesh[] = [];
    let filled = 0;
    for (let x = 0; x < 5; x++) {
      for (let y = 0; y < 5; y++) {
        for (let z = 0; z < 5; z++) {
          if ((x * 7 + y * 5 + z * 3 + x * y * z) % 3 !== 0) continue;
          filled++;
          parts.push(box([1, 1, 1], [x, y, z]));
        }
      }
    }
    const id = await add(concatMeshes(parts));
    const result = await t.run('scene.union_hull', { ids: [id], keepCavities: true });
    expect(result.volume).toBeCloseTo(filled, 4);
    expect(isClosedManifold(mesh(id))).toBe(true);
  });

  it('names open parts, closes them or leaves them out', async () => {
    const whole = box([2, 2, 2]);
    const open = { positions: whole.positions, faces: whole.faces.slice(1) };
    const a = await add(box([2, 2, 2], [1, 0, 0]));
    const b = await add(open, { name: 'Open box' });
    await expect(t.run('scene.union_hull', { ids: [a, b] })).rejects.toThrow(/1 part is not closed: "Open box" part 1: 1 open edge loop/);
    expect((await t.run('scene.union_hull', { ids: [a, b], openParts: 'close', dryRun: true }))).toMatchObject({ closed: { count: 1 } });
    expect((await t.run('scene.union_hull', { ids: [a, b], openParts: 'close', dryRun: true })).volume).toBeCloseTo(12, 5);
    const skipped = await t.run('scene.union_hull', { ids: [a, b], openParts: 'skip', keepSources: true });
    expect(skipped).toMatchObject({ parts: 1, skipped: { count: 1 } });
    expect(object(a)).toBeDefined();
    expect(object(b)).toBeDefined();
    expect(mesh(skipped.objectId).faces).toHaveLength(6 + 5);
    expect(mesh(skipped.objectId).selections).toBeUndefined();
  });
});

describe('tidying', () => {
  it('turns the triangles of a boolean back into polygons', async () => {
    const a = await add(box([4, 2, 2]));
    const b = await add(box([1, 1, 4]));
    await t.run('scene.boolean', { objectId: a, targetId: b, operation: 'difference', keepTarget: true });
    const raw = mesh(a);
    await t.run('history.undo');
    await t.run('scene.boolean', { objectId: a, targetId: b, operation: 'difference', cleanup: true });
    const tidy = mesh(a);
    expect(raw.faces.length).toBeGreaterThan(25);
    // Four sides, four faces of the tunnel, and two faces with a hole in two parts each.
    expect(tidy.faces).toHaveLength(12);
    expect(isClosedManifold(tidy)).toBe(true);
    expect(volume(tidy)).toBeCloseTo(16 - 2, 6);
    expect(area(tidy)).toBeCloseTo(area(raw), 5);
  });

  it('removes slivers and vertices on straight edges, and keeps UVs, seams and materials', () => {
    // A square of two triangles and a sliver between them, with a needless vertex on the bottom edge.
    const sliver: PolyMesh = {
      positions: [0, 0, 0, 1, 0, 0, 1, 1, 0, 0, 1, 0, 0.500001, 0.499999, 0, 0.5, 0, 0],
      faces: [[0, 5, 1, 2, 4], [0, 4, 2], [0, 2, 3]],
      uvs: [[0, 0, 0.5, 0, 1, 0, 1, 1, 0.500001, 0.499999], [0, 0, 0.500001, 0.499999, 1, 1], [0, 0, 1, 1, 0, 1]],
    };
    const { mesh: m, slivers, straightVertices } = cleanFaces(sliver);
    expect(slivers).toBe(1);
    expect(straightVertices).toBeGreaterThanOrEqual(1);
    expect(m.faces).toHaveLength(1);
    expect(m.faces[0]).toHaveLength(4);
    expect(area(m)).toBeCloseTo(1, 6);
    m.faces[0].forEach((v, i) => expect(m.uvs![0].slice(i * 2, i * 2 + 2)).toEqual([m.positions[v * 3], m.positions[v * 3 + 1]]));

    const two: PolyMesh = { positions: [0, 0, 0, 1, 0, 0, 1, 1, 0, 0, 1, 0], faces: [[0, 1, 2], [0, 2, 3]] };
    expect(cleanFaces(two).joinedFaces).toBe(1);
    expect(cleanFaces({ ...two, seams: [[0, 2]] }).joinedFaces).toBe(0);
    expect(cleanFaces({ ...two, faceMaterials: ['a', null] }).joinedFaces).toBe(0);
    expect(cleanFaces({ ...two, uvs: [[0, 0, 1, 0, 1, 1], [0, 0, 0.5, 1, 0, 1]] }).joinedFaces).toBe(0);
  });

  it('mesh.clean_faces reports and does not write with dryRun', async () => {
    const id = await add({ positions: [0, 0, 0, 1, 0, 0, 1, 1, 0, 0, 1, 0], faces: [[0, 1, 2], [0, 2, 3]] });
    const before = mesh(id);
    expect(await t.run('mesh.clean_faces', { ids: [id], dryRun: true })).toMatchObject({ dryRun: true, changed: 1, objects: [{ joinedFaces: 1, after: { faces: 1 } }] });
    expect(mesh(id)).toBe(before);
    await t.run('mesh.clean_faces', { ids: [id] });
    expect(mesh(id).faces).toHaveLength(1);
    await t.run('history.undo');
    expect(mesh(id)).toEqual(before);
  });

  it('works on open meshes with openMeshes "close"', async () => {
    const whole = box([2, 2, 2]);
    const a = await add({ positions: whole.positions, faces: whole.faces.slice(1) });
    const b = await add(box([1, 1, 4]));
    await expect(t.run('scene.boolean', { objectId: a, targetId: b, keepTarget: true })).rejects.toThrow(/open edge loop/);
    await t.run('scene.boolean', { objectId: a, targetId: b, openMeshes: 'close' });
    expect(evaluateObject(t.state(), a).mesh.faces.length).toBeGreaterThan(5);
  });
});
