// FBX files: written ones are loaded with three's FBXLoader, as another application would, and compared with the document
// in world space; then they are imported again. The preset for Unity and the anchors in OBJ files are tested here as well.
import { AnimationMixer, Matrix4, Vector3, type Mesh, type Object3D, type SkinnedMesh } from 'three';
import { FBXLoader } from 'three/addons/loaders/FBXLoader.js';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { anchorsOf } from '../core/anchors';
import { animatedState } from '../core/animation';
import { commandsById } from '../core/commands';
import { runCommand, type CommandContext } from '../core/commands/registry';
import { evaluateObject, initModifiers } from '../core/modifiers/evaluate';
import { posedMesh } from '../core/rig/skinning';
import { activeDoc, createAppState } from '../core/state';
import type { AppState, DocState, SceneObject } from '../core/types';
import { encodePng } from '../imaging/png';
import { fromBase64, toBase64 } from './bytes';
import { childOf, decodeFbx, encodeFbx } from './fbxBinary';
import { createExporter, createImporter } from './index';
import { transformMatrix } from './scene';

/* eslint-disable @typescript-eslint/no-explicit-any */
let app: AppState;
const ctx: CommandContext = {
  get: () => app,
  set: (update) => {
    app = update(app);
  },
  services: { viewport: null, exporter: createExporter(), importer: createImporter() },
};
const run = async (id: string, params?: unknown): Promise<any> => runCommand(commandsById.get(id)!, ctx, params);
const state = (): DocState => activeDoc(app).state;
const byName = (name: string, s = state()): SceneObject => {
  const found = Object.values(s.objects).find((o) => o.name === name);
  if (!found) throw new Error(`No object "${name}" in ${Object.values(s.objects).map((o) => o.name).join(', ')}`);
  return found;
};

beforeAll(() => initModifiers());
beforeEach(() => {
  app = createAppState();
});

/** Puts a changed object into the active document. */
function patch(id: string, change: Partial<SceneObject>): void {
  const doc = activeDoc(app);
  app = { ...app, docs: { ...app.docs, [doc.id]: { ...doc, state: { ...doc.state, objects: { ...doc.state.objects, [id]: { ...doc.state.objects[id], ...change } } } } } };
}

const write = async (params: Record<string, unknown> = {}) => (await run('export.file', { format: 'fbx', ...params })) as { base64: string; warnings?: string[]; files?: { name: string; base64: string }[]; renamed?: unknown[]; shown?: string[] };

function parse(base64: string): Object3D & { animations: any[] } {
  // Embedded images need a DOM; what the loader says about them is not the subject here.
  const quiet = vi.spyOn(console, 'warn').mockImplementation(() => {});
  try {
    const root = new FBXLoader().parse(fromBase64(base64).buffer as ArrayBuffer, '');
    root.updateMatrixWorld(true);
    return root as never;
  } finally {
    quiet.mockRestore();
  }
}

const meshes = (root: Object3D): Mesh[] => {
  const found: Mesh[] = [];
  root.traverse((node) => (node as Mesh).isMesh && found.push(node as Mesh));
  return found;
};

function worldPoints(mesh: Mesh): Vector3[] {
  if ((mesh as SkinnedMesh).isSkinnedMesh) (mesh as SkinnedMesh).skeleton.update();
  return Array.from({ length: mesh.geometry.attributes.position.count }, (_, i) => mesh.getVertexPosition(i, new Vector3()).applyMatrix4(mesh.matrixWorld));
}

/** The corners of an object as the document shows them. */
function expectedPoints(s: DocState, id: string): Vector3[] {
  const object = s.objects[id];
  const p = object.skin ? posedMesh(s, id).positions : evaluateObject(s, id).mesh.positions;
  const matrix = new Matrix4().fromArray(transformMatrix(object.transform).elements);
  return Array.from({ length: p.length / 3 }, (_, v) => new Vector3(p[v * 3], p[v * 3 + 1], p[v * 3 + 2]).applyMatrix4(matrix));
}

/** Both sets of points cover each other. */
function expectSamePoints(actual: Vector3[], expected: Vector3[], tolerance = 1e-4) {
  const far = (from: Vector3[], to: Vector3[]) => Math.max(...from.map((p) => Math.min(...to.map((q) => p.distanceTo(q)))));
  expect(actual.length).toBeGreaterThan(0);
  expect(far(actual, expected)).toBeLessThan(tolerance);
  expect(far(expected, actual)).toBeLessThan(tolerance);
}

const png = async (color: number) => toBase64(await encodePng(new Uint8ClampedArray(4 * 4 * 4).fill(color), 4, 4));

describe('the binary form', () => {
  it('gives back the records it wrote, byte for byte', async () => {
    await run('scene.add_primitive', { type: 'cube', name: 'A' });
    const bytes = fromBase64((await write()).base64);
    const records = decodeFbx(bytes);
    expect(records.map((r) => r.name)).toEqual(expect.arrayContaining(['FBXHeaderExtension', 'GlobalSettings', 'Objects', 'Connections']));
    expect(Buffer.from(encodeFbx(records)).equals(Buffer.from(bytes))).toBe(true);
    expect((await write()).base64).toBe(toBase64(bytes));
  });

  it('keeps polygons, one unit per meter and Y up', async () => {
    await run('scene.add_primitive', { type: 'cube', name: 'A' });
    const records = decodeFbx(fromBase64((await write()).base64));
    const geometry = records.find((r) => r.name === 'Objects')!.children.find((r) => r.name === 'Geometry');
    const index = childOf(geometry, 'PolygonVertexIndex')!.props[0].value as Int32Array;
    expect(index).toHaveLength(24);
    expect([...index].filter((i) => i < 0)).toHaveLength(6);
    const settings = Object.fromEntries(childOf(records.find((r) => r.name === 'GlobalSettings'), 'Properties70')!.children.map((p) => [p.props[0].value, p.props[4]?.value]));
    expect(settings).toMatchObject({ UpAxis: 1, UpAxisSign: 1, UnitScaleFactor: 100 });
  });
});

describe('scenes in FBX files', () => {
  it('stand where the document has them, with parents, rotations and stretched parents', async () => {
    await run('scene.add_primitive', { type: 'cube', name: 'Base', dimensions: [2, 1, 3], position: [1, 2, 3], rotation: [20, 40, -70] });
    await run('scene.add_primitive', { type: 'cylinder', name: 'Arm', radius: 0.3, height: 2, segments: 7, position: [2, 4, 1], rotation: [0, 90, 33] });
    await run('scene.add_primitive', { type: 'cube', name: 'Hand', dimensions: [0.5, 0.2, 0.4], position: [3, 4, 1], rotation: [170, 5, 95] });
    await run('scene.set_parent', { ids: ['Arm'], parentObjectId: 'Base' });
    await run('scene.set_parent', { ids: ['Hand'], parentObjectId: 'Arm' });
    patch(byName('Arm').id, { transform: { ...byName('Arm').transform, scale: [1, 2, 0.5] } });
    const root = parse((await write()).base64);
    const found = meshes(root);
    expect(found).toHaveLength(3);
    for (const name of ['Base', 'Arm', 'Hand']) {
      const expected = expectedPoints(state(), byName(name).id);
      const centre = (points: Vector3[]) => points.reduce((sum, p) => sum.add(p), new Vector3()).divideScalar(points.length);
      const nearest = found.map((mesh) => worldPoints(mesh)).sort((a, b) => centre(a).distanceTo(centre(expected)) - centre(b).distanceTo(centre(expected)))[0];
      expectSamePoints(nearest, expected);
    }
  });

  it('come back with names, parents, empties, anchors, UVs and exact materials', async () => {
    await run('scene.add_primitive', { type: 'cube', name: 'Tür außen', dimensions: [1, 2, 0.1], position: [0, 1, 0] });
    await run('scene.add_primitive', { type: 'cube', name: 'Griff', dimensions: [0.1, 0.1, 0.1], position: [0.4, 1, 0.1] });
    await run('uv.unwrap', { objectId: byName('Griff').id, method: 'box' });
    await run('scene.set_parent', { ids: ['Griff'], parentObjectId: 'Tür außen' });
    await run('anchor.add', { object: 'Tür außen', name: 'hinge', position: [-0.5, 0, 0] });
    await run('material.create', { name: 'Lack', baseColor: '#12ab34', roughness: 0.37, metallic: 0.81 });
    await run('material.create', { name: 'Glas', baseColor: '#aaccff', alphaMode: 'blend', opacity: 0.4 });
    await run('material.assign', { materialId: 'Lack', ids: ['Tür außen'] });
    const door = byName('Tür außen');
    const glass = Object.values(state().materials).find((m) => m.name === 'Glas')!;
    patch(door.id, { mesh: { ...door.mesh, faceMaterials: door.mesh.faces.map((_, f) => (f < 2 ? glass.id : null)) } });
    const before = state();
    const file = await write();
    // Another application sees both materials on one mesh.
    const loaded = meshes(parse(file.base64)).map((mesh) => mesh.material);
    expect(loaded.filter((m) => Array.isArray(m) && m.length === 2)).toHaveLength(1);
    // Colours are linear light in the file, as Unity and Blender read them: 0x12, 0xab, 0x34 in sRGB.
    const colorOf = (record: any) => childOf(record, 'Properties70')!.children.find((p) => p.props[0].value === 'DiffuseColor')!.props.slice(4).map((p) => Math.round(Number(p.value) * 1e4) / 1e4);
    const lack = decodeFbx(fromBase64(file.base64)).find((r) => r.name === 'Objects')!.children.find((r) => r.name === 'Material' && String(r.props[1].value).startsWith('Lack'));
    expect(colorOf(lack)).toEqual([0.006, 0.4072, 0.0343]);

    app = createAppState();
    const result = await run('import.file', { format: 'fbx', name: 'door.fbx', base64: file.base64 });
    expect(result.warnings ?? []).toEqual([]);
    const after = state();
    // One object per material, as for every format with several materials on a mesh.
    const doors = Object.values(after.objects).filter((o) => o.name.startsWith('Tür außen'));
    expect(doors).toHaveLength(2);
    expect(after.order).toHaveLength(before.order.length + 1);
    expect(byName('Griff').parentId).toBe(byName('Tür außen').id);
    expect(anchorsOf(after)).toHaveLength(1);
    expect(byName('hinge').transform.position.map((v) => Math.round(v * 1e5) / 1e5)).toEqual(byName('hinge', before).transform.position);
    expect(Object.values(after.materials).find((m) => m.name === 'Lack')).toMatchObject({ baseColor: '#12ab34', roughness: 0.37, metallic: 0.81 });
    expect(Object.values(after.materials).find((m) => m.name === 'Glas')).toMatchObject({ baseColor: '#aaccff', opacity: 0.4 });
    expectSamePoints(expectedPoints(after, byName('Griff').id), expectedPoints(before, byName('Griff', before).id));
    expectSamePoints(doors.flatMap((o) => expectedPoints(after, o.id)), expectedPoints(before, door.id));
    // Two of the six quads are glass: four of the twelve triangles.
    expect(doors.map((o) => [after.materials[o.materialId!]?.name,o.mesh.faces.length]).sort()).toEqual([['Glas', 4], ['Lack', 8]]);
    expect(byName('Griff').materialId).toBeNull();
    // The same corners in UV space.
    const uvs = (s: DocState) => {
      const mesh = byName('Griff', s).mesh;
      return new Set(mesh.uvs!.flatMap((list) => Array.from({ length: list.length / 2 }, (_, c) => `${list[c * 2].toFixed(3)} ${list[c * 2 + 1].toFixed(3)}`)));
    };
    expect(uvs(after)).toEqual(uvs(before));
  });

  it('come back as one object with materials per face where that is asked for', async () => {
    await run('scene.add_primitive', { type: 'cube', name: 'Box' });
    await run('material.create', { name: 'A', baseColor: '#ff0000' });
    await run('material.create', { name: 'B', baseColor: '#0000ff' });
    await run('material.assign', { materialId: 'A', ids: ['Box'] });
    const [, b] = Object.values(state().materials);
    const box = byName('Box');
    patch(box.id, { mesh: { ...box.mesh, faceMaterials: box.mesh.faces.map((_, f) => (f === 0 ? b.id : null)) } });
    const { base64 } = await write();
    app = createAppState();
    await run('import.file', { format: 'fbx', name: 'box.fbx', base64, materials: 'faces' });
    const { mesh, materialId } = byName('Box');
    expect(state().order).toHaveLength(1);
    expect(mesh.positions).toHaveLength(24);
    const names = mesh.faces.map((_, f) => state().materials[(mesh.faceMaterials?.[f] ?? materialId)!].name);
    expect(names.sort().join('')).toBe('AAAAAAAAAABB');
  });

  it.each([undefined, 'unity'])('keep vertex colours: sRGB, or linear for Unity (preset %s)', async (preset) => {
    await run('scene.add_primitive', { type: 'cube', name: 'Box' });
    const box = byName('Box');
    const color = (f: number, c: number) => [f / 8, c / 4, 0.25, 1];
    patch(box.id, { mesh: { ...box.mesh, colors: box.mesh.faces.map((face, f) => face.flatMap((_, c) => color(f, c))) } });
    const before = byName('Box').mesh;
    const { base64 } = await write({ preset });
    const geometry = decodeFbx(fromBase64(base64)).find((r) => r.name === 'Objects')!.children.find((r) => r.name === 'Geometry');
    const written = childOf(childOf(geometry, 'LayerElementColor'), 'Colors')!.props[0].value as Float64Array;
    // Blue is 0.25 in linear light, 0.5371 in sRGB.
    expect(written[2]).toBeCloseTo(preset ? 0.25 : 0.5371, 4);
    expect(written[3]).toBe(1);
    expect((await run('export.file', { format: 'obj' })).warnings).toEqual([expect.stringContaining('Vertex colours were not written')]);

    app = createAppState();
    const result = await run('import.file', { format: 'fbx', name: 'box.fbx', base64 });
    expect(result.warnings).toEqual([]);
    const at = (mesh: typeof before) => mesh.faces.flatMap((face, f) => face.map((v, c) => [...mesh.positions.slice(v * 3, v * 3 + 3), ...mesh.colors![f].slice(c * 4, c * 4 + 4)].map((x) => (Math.round(x * 1000) / 1000 || 0).toFixed(3)).join(' ')));
    expect(new Set(at(byName('Box').mesh))).toEqual(new Set(at(before)));
  });

  it('keep shape keys as blend shapes, animated, also with several materials', async () => {
    const { id } = await run('scene.add_primitive', { type: 'cube', name: 'Kopf' });
    await run('shape_key.add', { id, name: 'Smile', offsets: [{ vertex: 0, offset: [0, 0.5, 0] }], value: 0.4 });
    await run('shape_key.add', { id, name: 'Blink', offsets: [{ vertex: 6, offset: [0.25, 0, 1] }] });
    const { id: red } = await run('material.create', { name: 'Red', baseColor: '#ff0000' });
    patch(id, { mesh: { ...byName('Kopf').mesh, faceMaterials: [red, null, null, null, null, red] } });
    await run('anim.set_range', { fps: 10, frameCount: 20 });
    await run('shape_key.set_key', { id, frame: 0, values: { Blink: 0 }, interpolation: 'smooth' });
    await run('shape_key.set_key', { id, frame: 10, values: { Blink: 1 }, interpolation: 'step' });
    await run('shape_key.set_key', { id, frame: 15, values: { Blink: 0.5 } });
    const before = state();
    const { base64 } = await write();

    const root = parse(base64);
    const mesh = meshes(root)[0];
    expect(Object.keys(mesh.morphTargetDictionary!)).toEqual(['Smile', 'Blink']);
    const mixer = new AnimationMixer(root);
    mixer.clipAction(root.animations[0]).play();
    const distinct = (points: Vector3[]) => new Set(points.map((p) => p.toArray().map((v) => (Math.round(v * 1e4) / 1e4 || 0).toFixed(4)).join(' ')));
    for (const frame of [0, 3, 8, 10, 13, 15, 19]) {
      mixer.setTime(frame / 10);
      const at = animatedState(before, frame);
      at.objects[id].mesh.shapes!.forEach((s, i) => expect(mesh.morphTargetInfluences![i]).toBeCloseTo(s.value, 4));
      expect(distinct(worldPoints(mesh))).toEqual(distinct(expectedPoints(at, id)));
    }

    app = createAppState();
    await run('import.file', { format: 'fbx', name: 'kopf.fbx', base64, materials: 'faces' });
    const { shapes } = byName('Kopf').mesh;
    expect(shapes!.map(({ name, value }) => [name, value])).toEqual([['Smile', 0.4], ['Blink', 0]]);
    expect(distinct(expectedPoints(state(), byName('Kopf').id))).toEqual(distinct(expectedPoints(before, id)));
  });

  it('hold textures inside or name the files next to them', async () => {
    await run('scene.add_primitive', { type: 'cube', name: 'Kiste' });
    await run('material.create', { name: 'Holz' });
    await run('material.assign', { materialId: 'Holz', ids: ['Kiste'] });
    const data = await png(90);
    const { id } = await run('texture.add', { name: 'planks', mimeType: 'image/png', data, width: 4, height: 4 });
    await run('material.update', { id: 'Holz', maps: { baseColor: id } });
    const embedded = await write({ name: 'crate' });
    expect(embedded.files ?? []).toEqual([]);
    const beside = await write({ name: 'crate', textures: 'files' });
    expect(beside.files).toHaveLength(1);
    expect(beside.files![0].name).toMatch(/^crate_planks\.png$/);
    expect(beside.files![0].base64).toBe(data);

    app = createAppState();
    await run('import.file', { format: 'fbx', name: 'crate.fbx', base64: embedded.base64 });
    const textures = Object.values(state().textures);
    expect(textures.map((t) => [t.name, t.data, t.width])).toEqual([['planks', data, 4]]);
    expect(Object.values(state().materials).find((m) => m.name === 'Holz')!.maps.baseColor).toBe(textures[0].id);

    app = createAppState();
    const result = await run('import.file', { format: 'fbx', name: 'crate.fbx', base64: beside.base64 });
    expect(result.warnings.join(' ')).toContain('crate_planks.png');
  });
});

describe('skins and clips in FBX files', () => {
  async function rigged(): Promise<{ armature: string; mesh: string }> {
    const { id: armature } = await run('armature.create', {
      name: 'Skelett',
      position: [1, 0, 0],
      rotation: [0, 30, 0],
      bones: [
        { name: 'Root', head: [0, 0, 0], tail: [0, 1, 0] },
        { name: 'Mid', parent: 'Root', connected: true, tail: [0, 2, 0] },
        { name: 'Tip', parent: 'Mid', connected: true, tail: [0.3, 3, 0] },
      ],
    });
    const { id: mesh } = await run('scene.add_primitive', { type: 'cylinder', name: 'Rohr', radius: 0.25, height: 3, segments: 8, position: [1, 1.5, 0] });
    await run('skin.bind', { ids: [mesh], armatureId: armature, weights: 'envelope' });
    return { armature, mesh };
  }

  it('pose the skinned mesh as the document does', async () => {
    const { armature, mesh } = await rigged();
    await run('pose.set', { armatureId: armature, items: [{ bone: 'Root', rotation: [0, 0, 20], position: [0.1, 0, 0] }, { bone: 'Mid', rotation: [30, 0, -40] }, { bone: 'Tip', rotation: [0, 50, 10] }] });
    const skinned = meshes(parse((await write()).base64)).filter((m) => (m as SkinnedMesh).isSkinnedMesh);
    expect(skinned).toHaveLength(1);
    expect((skinned[0] as SkinnedMesh).skeleton.bones.map((b) => b.name).sort()).toEqual(['Mid', 'Root', 'Tip']);
    expectSamePoints(worldPoints(skinned[0]), expectedPoints(state(), mesh), 1e-3);
  });

  it('play every clip like the timeline', async () => {
    const { armature, mesh } = await rigged();
    const { id: box } = await run('scene.add_primitive', { type: 'cube', name: 'Box', position: [5, 0, 0] });
    await run('anim.set_key', { ids: [box], frame: 0, interpolation: 'linear' });
    await run('anim.set_key', { ids: [box], frame: 24, position: [5, 3, 1], rotation: [0, 270, 0], interpolation: 'linear' });
    await run('pose.set', { armatureId: armature, frame: 0, items: [{ bone: 'Mid', rotation: [0, 0, 0] }] });
    await run('pose.set', { armatureId: armature, frame: 24, items: [{ bone: 'Mid', rotation: [0, 0, 80] }] });
    await run('clip.create', { name: 'Zweiter', activate: false });
    const root = parse((await write()).base64);
    expect(root.animations).toHaveLength(1);
    const mixer = new AnimationMixer(root);
    mixer.clipAction(root.animations[0]).play();
    const fps = state().animation!.fps;
    for (const frame of [0, 6, 12, 20]) {
      mixer.setTime(frame / fps);
      root.updateMatrixWorld(true);
      const at = animatedState(state(), frame);
      const found = meshes(root);
      expectSamePoints(worldPoints(found.find((m) => (m as SkinnedMesh).isSkinnedMesh)!), expectedPoints(at, mesh), 5e-3);
      expectSamePoints(worldPoints(found.find((m) => !(m as SkinnedMesh).isSkinnedMesh)!), expectedPoints(at, box), 5e-3);
    }
  });
});

describe('the preset for Unity', () => {
  beforeEach(async () => {
    await run('scene.add_primitive', { type: 'cube', name: 'Haus' });
    await run('scene.add_primitive', { type: 'cube', name: 'Haus LOD1' });
    await run('scene.add_primitive', { type: 'cube', name: 'Haus collision' });
    patch(byName('Haus LOD1').id, { visible: false });
    patch(byName('Haus collision').id, { visible: false });
  });

  it('names LODs and collision meshes, exports hidden ones and leaves the document alone', async () => {
    const before = state();
    const file = await write({ preset: 'unity' });
    expect(state()).toBe(before);
    expect(file.renamed).toEqual([
      { from: 'Haus', to: 'Haus_LOD0' },
      { from: 'Haus LOD1', to: 'Haus_LOD1' },
      { from: 'Haus collision', to: 'Haus_COL' },
    ]);
    expect(file.shown).toEqual(['Haus_LOD1', 'Haus_COL']);
    const names: string[] = [];
    parse(file.base64).traverse((node) => names.push(node.name));
    expect(names).toEqual(expect.arrayContaining(['Haus_LOD0', 'Haus_LOD1', 'Haus_COL']));
    expect((await write({ preset: 'unity', collision: 'UCX_' })).shown).toEqual(['Haus_LOD1', 'UCX_Haus']);
    expect(await write()).not.toHaveProperty('renamed');
  });

  it('warns about formats that Unity reads badly', async () => {
    const glb = await run('export.file', { format: 'glb', preset: 'unity' });
    expect(glb.warnings.join(' ')).toContain('glTFast');
  });
});

it('notes anchors in OBJ files and reads them back at their place and parent', async () => {
  await run('scene.add_primitive', { type: 'cube', name: 'Frame', position: [2, 0, 0] });
  await run('anchor.add', { object: 'Frame', name: 'door', position: [0.5, 0.25, 0], rotation: [0, 90, 0] });
  const before = byName('door');
  const { text } = await run('export.file', { format: 'obj' });
  expect(text).toContain('# lowpo:anchor {');
  app = createAppState();
  await run('import.file', { format: 'obj', name: 'frame.obj', text });
  const after = byName('door');
  expect(anchorsOf(state())).toHaveLength(1);
  after.transform.position.forEach((v, i) => expect(v).toBeCloseTo(before.transform.position[i], 5));
  after.transform.rotation.forEach((v, i) => expect(v).toBeCloseTo(before.transform.rotation[i], 4));
  expect(after.parentId).toBe(byName('Frame').id);
});
