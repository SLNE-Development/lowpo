import { beforeEach, describe, expect, it } from 'vitest';
import { objectHash } from '../agent/hash';
import { linearColor, srgbToLinear } from '../mesh/cornerColors';
import { evaluateObject, initModifiers } from '../modifiers/evaluate';
import { parseProject, serializeProject } from '../project';
import { createDoc } from '../state';
import { testEditor } from '../surface/testing';
import type { Vec3 } from '../types';

let editor: ReturnType<typeof testEditor>;
let cube: string;

beforeEach(async () => {
  editor = testEditor();
  // 2 m, centred on the origin.
  cube = (await editor.run('scene.add_primitive', { type: 'cube' })).id;
});

const RED = linearColor('#ff0000');

describe('colors.fill', () => {
  it('colours every corner in one undo step and leaves the geometry', async () => {
    const before = editor.mesh(cube);
    const steps = editor.undoSteps();
    const result = await editor.run('colors.fill', { ids: [cube], color: '#ff0000' });
    expect(result).toMatchObject({ changedObjects: 1, changedCorners: 24 });
    const mesh = editor.mesh(cube);
    expect(mesh.colors).toHaveLength(6);
    expect(mesh.colors![0]).toEqual([...RED, ...RED, ...RED, ...RED]);
    expect(mesh.positions).toBe(before.positions);
    expect(mesh.faces).toBe(before.faces);
    expect(editor.undoSteps()).toBe(steps + 1);
    await editor.run('history.undo');
    expect(editor.mesh(cube).colors).toBeUndefined();
  });

  it('changes nothing on a dry run, and limits itself to faces', async () => {
    const state = editor.state();
    expect((await editor.run('colors.fill', { ids: [cube], color: '#808080', dryRun: true })).changedCorners).toBe(24);
    expect(editor.state()).toBe(state);
    await editor.run('colors.fill', { ids: [cube], color: '#808080', faces: [2] });
    const { colors } = editor.mesh(cube);
    expect(colors![2][0]).toBeCloseTo(srgbToLinear(128 / 255), 4);
    expect(colors![0]).toEqual(new Array(16).fill(1));
    expect(await editor.run('colors.get', { ids: [cube] })).toMatchObject({ objects: { items: [{ hasColors: true, distinct: 2, colors: [{ color: '#ffffff', corners: 20 }, { color: '#808080', corners: 4 }] }] } });
    await editor.run('colors.clear', { ids: [cube] });
    expect(editor.mesh(cube).colors).toBeUndefined();
    await expect(editor.run('colors.fill', { ids: [cube], color: '#808080', faces: [6] })).rejects.toThrow('Face 6 does not exist');
  });
});

describe('carrying colours', () => {
  it('through modifiers, mesh edits, duplicates and files; the hash sees them', async () => {
    await initModifiers();
    const hash = () => objectHash(editor.state().objects[cube]);
    const plain = hash();
    await editor.run('colors.fill', { ids: [cube], color: '#ff0000', faces: [4] });
    expect(hash()).not.toBe(plain);
    await editor.run('modifier.add', { objectId: cube, type: 'subdivision' });
    const divided = evaluateObject(editor.state(), cube).mesh;
    expect(divided.colors).toHaveLength(divided.faces.length);
    // The quads that come from the red face are all red.
    const red = divided.colors!.filter((face) => face.every((x, i) => x === RED[i % 4]));
    expect(red.length).toBe(divided.faces.length / 6);

    for (const options of [{ compact: true }, {}]) {
      const back = parseProject(serializeProject(createDoc('x', editor.state()), options)).state;
      expect(back.objects[cube].mesh.colors).toEqual(editor.mesh(cube).colors);
    }
  });

  it('through a boolean and an extrusion', async () => {
    await initModifiers();
    await editor.run('colors.fill', { ids: [cube], color: '#ff0000' });
    const cutter = (await editor.run('scene.add_primitive', { type: 'cube', position: [0.5, 0.5, 0.5] })).id;
    await editor.run('modifier.add', { objectId: cube, type: 'boolean', operation: 'difference', targetId: cutter });
    const cut = evaluateObject(editor.state(), cube).mesh;
    expect(cut.faces.length).toBeGreaterThan(12);
    expect(cut.colors).toHaveLength(cut.faces.length);
    const kinds = new Set(cut.colors!.flatMap((face) => (face.every((x, i) => x === RED[i % 4]) ? ['red'] : face.every((x) => x === 1) ? ['white'] : ['mixed'])));
    // The cut faces come from the cutter, which has no colours.
    expect([...kinds].sort()).toEqual(['red', 'white']);
  });
});

describe('colors.paint', () => {
  it('reaches the vertices within the radius in world space', async () => {
    await editor.run('scene.set_transform', { items: [{ id: cube, position: [10, 0, 0], scale: [2, 2, 2] }] });
    const mesh = editor.mesh(cube);
    const corner = mesh.positions.slice(0, 3).map((x, i) => x * 2 + (i === 0 ? 10 : 0)) as unknown as Vec3;
    const result = await editor.run('colors.paint', { ids: [cube], strokes: [{ center: corner, radius: 0.1, color: '#000000', softness: 0 }] });
    // One vertex of a cube has three corners.
    expect(result.changedCorners).toBe(3);
    expect(result.warnings).toBeUndefined();
    const missed = await editor.run('colors.paint', { ids: [cube], strokes: [{ center: [0, 0, 0], radius: 0.1, color: '#000000' }] });
    expect(missed.changedCorners).toBe(0);
    expect(missed.warnings[0]).toContain('touched no vertex');
  });
});

describe('colors.gradient', () => {
  it('runs from the lowest to the highest point', async () => {
    const result = await editor.run('colors.gradient', { ids: [cube], colors: ['#000000', '#ffffff'] });
    expect(result.to - result.from).toBeCloseTo(2, 5);
    const mesh = editor.mesh(cube);
    mesh.faces.forEach((face, f) => face.forEach((v, c) => expect(mesh.colors![f][c * 4]).toBe(mesh.positions[v * 3 + 1] > 0 ? 1 : 0)));
  });
});

describe('colors.bake_ao', () => {
  it('leaves a lone cube white and darkens where a floor touches it', async () => {
    const alone = await editor.run('colors.bake_ao', { ids: [cube] });
    expect(alone).toMatchObject({ darkest: 1, average: 1, changedCorners: 0 });
    const floor = (await editor.run('scene.add_primitive', { type: 'plane', size: 20, position: [0, -1, 0] })).id;
    const params = { ids: [cube], includeIds: [floor], distance: 2, samples: 256 };
    const result = await editor.run('colors.bake_ao', params);
    expect(result.darkest).toBeLessThan(0.7);
    const mesh = editor.mesh(cube);
    const mean = (up: boolean) => {
      const values = mesh.faces.flatMap((face, f) => (Math.abs(mesh.positions[face[0] * 3 + 1] - mesh.positions[face[2] * 3 + 1]) < 1e-9 ? [] : face.flatMap((v, c) => (mesh.positions[v * 3 + 1] > 0 === up ? [mesh.colors![f][c * 4]] : []))));
      return values.reduce((a, b) => a + b, 0) / values.length;
    };
    // At the foot of a wall half the sky is the floor.
    expect(mean(false)).toBeGreaterThan(0.4);
    expect(mean(false)).toBeLessThan(0.62);
    expect(mean(true)).toBeGreaterThan(mean(false) + 0.1);
    // Same input, same result.
    const first = mesh.colors;
    await editor.run('colors.clear', { ids: [cube] });
    await editor.run('colors.bake_ao', params);
    expect(editor.mesh(cube).colors).toEqual(first);
  });
});

describe('files with vertex colours', () => {
  it('come back from glb and ply', async () => {
    await editor.run('colors.gradient', { ids: [cube], colors: ['#102030', '#f0c080'] });
    const mesh = editor.mesh(cube);
    /** Colour by position and corner: what the file has to keep. */
    const table = (m: typeof mesh) => {
      const out = new Map<string, number[]>();
      m.faces.forEach((face, f) => face.forEach((v, c) => out.set(m.positions.slice(v * 3, v * 3 + 3).map((x) => x.toFixed(3)).join(), m.colors![f].slice(c * 4, c * 4 + 4) as number[])));
      return out;
    };
    for (const [format, digits] of [['glb', 4], ['ply', 2]] as const) {
      const file = await editor.ctx.services.exporter!.export(editor.state(), { format });
      const scene = await editor.ctx.services.importer!.import({ format, name: `a.${format}`, base64: file.base64 });
      expect(scene.warnings).toEqual([]);
      const back = scene.objects[0].mesh;
      expect(back.colors).toHaveLength(back.faces.length);
      const want = table(mesh);
      for (const [key, color] of table(back)) color.forEach((x, k) => expect(x).toBeCloseTo(want.get(key)![k], digits));
    }
  });

  it('a mesh without colours writes none', async () => {
    const file = await editor.ctx.services.exporter!.export(editor.state(), { format: 'gltf' });
    expect(file.text).not.toContain('COLOR_0');
  });
});
