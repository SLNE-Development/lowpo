// The modifiers beyond mirror, subdivision, array and boolean: shapes with known numbers, their data, commands and files.
import { zlibSync } from 'three/examples/jsm/libs/fflate.module.js';
import { beforeAll, describe, expect, it } from 'vitest';
import { boxObject, stateOf } from '../agent/testing';
import { worldBounds } from '../bounds';
import { cornerNormals } from '../mesh/normals';
import { subdivideFaces } from '../mesh/ops/subdivide';
import { carried } from '../mesh/ops/types';
import { faceArea } from '../mesh/ops/util';
import { boundingBox } from '../mesh/polymesh';
import { createPrimitive } from '../mesh/primitives';
import { testApp } from '../minecraft/testing';
import { parseProject, serializeProject } from '../project';
import { posedMesh } from '../rig/skinning';
import { activeDoc } from '../state';
import type { DocState, Modifier, PolyMesh, SceneObject, Vec3 } from '../types';
import { transformMatrix } from './boolean';
import { evaluateObject, initModifiers } from './evaluate';
import { modifierParams } from './schema';
import { isClosedManifold, volume } from './testing';

beforeAll(() => initModifiers());

const make = (type: Modifier['type'], params: Record<string, unknown> = {}): Modifier => ({ id: type, enabled: true, type, ...modifierParams[type].parse(params) }) as Modifier;
const object = (mesh: PolyMesh, modifiers: Modifier[], extra: Partial<SceneObject> = {}): SceneObject => ({ ...boxObject('a', [1, 1, 1], [0, 0, 0]), mesh, modifiers, ...extra });

function evaluate(mesh: PolyMesh, modifiers: Modifier[], extra: Partial<SceneObject> = {}, ...others: SceneObject[]): PolyMesh {
  const result = evaluateObject(stateOf([object(mesh, modifiers, extra), ...others]), 'a');
  expect(result.errors).toEqual({});
  return result.mesh;
}
const failure = (mesh: PolyMesh, modifier: Modifier, ...others: SceneObject[]) => evaluateObject(stateOf([object(mesh, [modifier]), ...others]), 'a').errors[modifier.id];

/** A cube of size 2 around the origin, with one UV square and one material per face and a saved selection of its top. */
const cube: PolyMesh = (() => {
  const mesh = createPrimitive('cube');
  const top = mesh.faces.findIndex((face) => face.every((v) => mesh.positions[v * 3 + 1] === 1));
  return { ...mesh, uvs: mesh.faces.map(() => [0, 0, 1, 0, 1, 1, 0, 1]), faceMaterials: mesh.faces.map((_, f) => (f === top ? 'gold' : null)), selections: { top: [top] } };
})();
/** The same cube with a grid of 8 x 8 faces on every side. */
const fine = carried(cube, subdivideFaces(cube, cube.faces.map((_, f) => f), 7));
/** One upward face of 2 x 2 in the plane y = 0. */
const sheet: PolyMesh = { positions: [-1, 0, -1, -1, 0, 1, 1, 0, 1, 1, 0, -1], faces: [[0, 1, 2, 3]], uvs: [[0, 1, 0, 0, 1, 0, 1, 1]] };

const goldArea = (mesh: PolyMesh) => mesh.faces.reduce((sum, face, f) => sum + (mesh.faceMaterials![f] === 'gold' ? faceArea(mesh, face) : 0), 0);

describe('bevel', () => {
  it('cuts every edge of a cube and keeps it closed', () => {
    const mesh = evaluate(cube, [make('bevel', { width: 0.1 })]);
    expect(isClosedManifold(mesh)).toBe(true);
    expect(mesh.faces.length).toBe(6 + 12 + 8);
    expect(volume(mesh)).toBeGreaterThan(7.8);
    expect(volume(mesh)).toBeLessThan(8);
    expect(mesh.uvs).toHaveLength(mesh.faces.length);
    expect(goldArea(mesh)).toBeGreaterThan(1.8 * 1.8 - 1e-9);
  });

  it('leaves edges below the angle alone', () => {
    expect(evaluate(cube, [make('bevel', { width: 0.1, angle: 91 })])).toBe(cube);
    // The rings of a cylinder have 90 degrees, the edges along it only 360 / 16.
    const cylinder = createPrimitive('cylinder', { segments: 16 });
    const mesh = evaluate(cylinder, [make('bevel', { width: 0.05, angle: 30 })]);
    expect(isClosedManifold(mesh)).toBe(true);
    expect(mesh.faces.length).toBe(cylinder.faces.length + 2 * 16);
  });
});

describe('solidify', () => {
  it('makes a closed plate from a face', () => {
    for (const [side, min, max] of [['in', -0.1, 0], ['out', 0, 0.1], ['both', -0.05, 0.05]] as const) {
      const mesh = evaluate(sheet, [make('solidify', { thickness: 0.1, side })]);
      expect(isClosedManifold(mesh)).toBe(true);
      expect(volume(mesh)).toBeCloseTo(0.4, 9);
      expect(boundingBox(mesh)!.min[1]).toBeCloseTo(min, 9);
      expect(boundingBox(mesh)!.max[1]).toBeCloseTo(max, 9);
      expect(mesh.uvs).toHaveLength(6);
    }
  });

  it('hollows a cube with walls of an even thickness', () => {
    const mesh = evaluate(cube, [make('solidify', { thickness: 0.25 })]);
    expect(volume(mesh)).toBeCloseTo(8 - 1.5 ** 3, 9);
    expect(isClosedManifold(mesh)).toBe(true);
    // An open box gets a rim, and the rim takes the material of the wall.
    const open: PolyMesh = { ...cube, faces: cube.faces.filter((_, f) => f !== cube.selections!.top[0]), uvs: cube.uvs!.slice(1), faceMaterials: ['gold', 'gold', 'gold', 'gold', 'gold'], selections: undefined };
    const box = evaluate(open, [make('solidify', { thickness: 0.25 })]);
    expect(isClosedManifold(box)).toBe(true);
    expect(volume(box)).toBeCloseTo(8 - 1.5 * 1.5 * 1.75, 9);
    expect(box.faceMaterials!.every((id) => id === 'gold')).toBe(true);
  });
});

describe('deform', () => {
  it('bends a bar into a quarter ring', () => {
    const mesh = evaluate(fine, [make('deform', { angle: 90 })]);
    expect(isClosedManifold(mesh)).toBe(true);
    // The middle line is an arc of length 2: radius 4 / pi, and it ends at that radius along both axes.
    const r = 4 / Math.PI;
    expect(boundingBox(mesh)!.max[0]).toBeCloseTo(r, 6);
    expect(boundingBox(mesh)!.max[1]).toBeCloseTo(-1 + r + 1, 6);
    // Pappus: area of the section times the way of its centre; eight chords per arc are a little shorter.
    expect(volume(mesh)).toBeGreaterThan(7.9);
    expect(volume(mesh)).toBeLessThan(8);
  });

  it('twists the top against the bottom', () => {
    const mesh = evaluate(cube, [make('deform', { deformation: 'twist', angle: 45 })]);
    const box = boundingBox(mesh)!;
    expect(box.max[0]).toBeCloseTo(Math.SQRT2, 9);
    expect(mesh.positions.filter((_, i) => i % 3 === 1).every((y) => Math.abs(y) === 1)).toBe(true);
  });

  it('tapers to a pyramid frustum', () => {
    const mesh = evaluate(fine, [make('deform', { deformation: 'taper', factor: 0.5 })]);
    // Frustum: h / 3 * (A + B + sqrt(A B)) with 4 and 1.
    expect(volume(mesh)).toBeCloseTo((2 / 3) * (4 + 1 + 2), 2);
    expect(goldArea(mesh)).toBeCloseTo(1, 9);
  });
});

describe('lattice', () => {
  it('moves one corner and nothing else', () => {
    const mesh = evaluate(cube, [make('lattice', { handles: [{ at: [1, 1, 1], offset: [0.5, 0.5, 0.5] }] })]);
    const moved = mesh.positions.filter((v, i) => v !== cube.positions[i]);
    expect(moved).toEqual([1.5, 1.5, 1.5]);
  });

  it('names a control point that does not exist', () => {
    expect(failure(cube, make('lattice', { handles: [{ at: [2, 0, 0], offset: [1, 0, 0] }] }))).toMatch(/no control point \[2, 0, 0\]/);
  });
});

/** A grey PNG, 8 bits per pixel, unfiltered. */
function greyPng(width: number, height: number, values: number[]): string {
  const raw = new Uint8Array((width + 1) * height);
  values.forEach((v, i) => (raw[Math.floor(i / width) * (width + 1) + 1 + (i % width)] = v));
  const chunk = (name: string, data: Uint8Array) => {
    const out = new Uint8Array(12 + data.length);
    new DataView(out.buffer).setUint32(0, data.length);
    out.set([...name].map((c) => c.charCodeAt(0)), 4);
    out.set(data, 8);
    return [...out];
  };
  const header = new Uint8Array(13);
  new DataView(header.buffer).setUint32(0, width);
  new DataView(header.buffer).setUint32(4, height);
  header.set([8, 0, 0, 0, 0], 8);
  return btoa(String.fromCharCode(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, ...chunk('IHDR', header), ...chunk('IDAT', zlibSync(raw)), ...chunk('IEND', new Uint8Array(0))));
}

describe('displace', () => {
  it('gives the same bumps for the same seed, other ones for another', () => {
    const noise = (seed: number) => evaluate(fine, [make('displace', { seed, strength: 0.4 })]);
    expect(noise(3).positions).toEqual(evaluate({ ...fine }, [make('displace', { seed: 3, strength: 0.4 })]).positions);
    expect(noise(3).positions).not.toEqual(noise(4).positions);
    expect(isClosedManifold(noise(3))).toBe(true);
    const far = noise(3).positions.map((v, i) => Math.abs(v - fine.positions[i]));
    expect(Math.max(...far)).toBeGreaterThan(0.02);
    expect(Math.max(...far)).toBeLessThanOrEqual(0.2 + 1e-9);
  });

  it('reads the brightness of a texture under the UVs', () => {
    // Left half black, right half white.
    const data = greyPng(8, 8, Array.from({ length: 64 }, (_, i) => (i % 8 < 4 ? 0 : 255)));
    const grid = carried(sheet, subdivideFaces(sheet, [0], 7));
    const state: DocState = { ...stateOf([object(grid, [make('displace', { pattern: 'texture', textureId: 't', strength: 0.5, midlevel: 0, along: 'y' })])]), textures: { t: { id: 't', name: 't', mimeType: 'image/png', data, width: 8, height: 8 } } };
    const { mesh, errors } = evaluateObject(state, 'a');
    expect(errors).toEqual({});
    for (let i = 0; i < mesh.positions.length; i += 3) {
      const x = mesh.positions[i];
      if (Math.abs(x) > 0.3 && Math.abs(x) < 0.8) expect(mesh.positions[i + 1]).toBeCloseTo(x < 0 ? 0 : 0.5, 6);
    }
  });

  it('works on a saved selection only', () => {
    const mesh = evaluate(fine, [make('displace', { selection: 'top', along: 'y', strength: 1, midlevel: 1 })]);
    mesh.positions.forEach((v, i) => {
      if (fine.positions[i - (i % 3) + 1] < 0.999) expect(v).toBe(fine.positions[i]);
    });
    expect(failure(fine, make('displace', { selection: 'nose' }))).toMatch(/no saved selection "nose".*top/);
  });
});

describe('shrinkwrap', () => {
  const target = (mesh: PolyMesh, position: Vec3 = [0, 0, 0]): SceneObject => ({ ...boxObject('b', [1, 1, 1], position), mesh });

  it('lays a sign onto a round column with an even distance and keeps its thickness', () => {
    const column = createPrimitive('cylinder', { segments: 128, radius: 1, height: 4 });
    const sign = evaluate(fine, [make('lattice')]);
    const small: PolyMesh = { ...sign, positions: sign.positions.map((v, i) => v * [0.5, 0.3, 0.02][i % 3]) };
    const mesh = evaluate(small, [make('shrinkwrap', { targetId: 'b', projection: 'direction', direction: [0, 0, -1], distance: 0.01 })], { transform: { position: [0, 0, 3], rotation: [0, 0, 0], scale: [1, 1, 1] } }, target(column));
    // In world space the back of the sign follows the circle at 1.01, its front is 0.04 further out along z.
    let back = 0;
    for (let i = 0; i < mesh.positions.length; i += 3) {
      if (small.positions[i + 2] > -0.0199) continue;
      back++;
      const [x, z] = [mesh.positions[i], mesh.positions[i + 2] + 3];
      expect(z).toBeCloseTo(Math.sqrt(1 - x * x) + 0.01, 3);
    }
    expect(back).toBe(81);
    expect(volume(mesh)).toBeCloseTo(volume(small), 6);
    expect(isClosedManifold(mesh)).toBe(true);
  });

  it('moves every vertex to the nearest point plus the distance', () => {
    const mesh = evaluate(fine, [make('shrinkwrap', { targetId: 'b', distance: 0.1 })], {}, target({ ...cube, positions: cube.positions.map((v) => v * 0.5) }));
    expect(boundingBox(mesh)!.max.every((v) => Math.abs(v - 0.6) < 1e-6 || v < 0.6)).toBe(true);
    expect(Math.max(...mesh.positions)).toBeCloseTo(0.6, 6);
  });

  it('follows the target and needs one', () => {
    expect(failure(cube, make('shrinkwrap'))).toBe('No target object is set');
    const wrap = object(sheet, [make('shrinkwrap', { targetId: 'b', projection: 'direction' })], { transform: { position: [0, 5, 0], rotation: [0, 0, 0], scale: [1, 1, 1] } });
    const heights = [0, 1].map((y) => worldBounds(stateOf([wrap, target({ ...cube, positions: cube.positions.map((v) => v * 3) }, [0, y, 0])]), ['a'])!.max[1]);
    expect(heights[0]).toBeCloseTo(3, 6);
    expect(heights[1]).toBeCloseTo(4, 6);
  });
});

describe('curve', () => {
  it('sets fence posts at an even spacing around a corner', () => {
    const post: PolyMesh = { ...cube, positions: cube.positions.map((v) => v * 0.05) };
    const mesh = evaluate(post, [make('curve', { points: [[0, 0, 0], [3, 0, 0], [3, 0, 2]], spacing: 1 })]);
    expect(mesh.faces.length).toBe(6 * 6);
    const centres = [0, 1, 2, 3, 4, 5].map((c) => [0, 1, 2].map((a) => mesh.positions.slice(c * 24, c * 24 + 24).filter((_, i) => i % 3 === a).reduce((s, v) => s + v, 0) / 8));
    const places = [[0, 0, 0], [1, 0, 0], [2, 0, 0], [3, 0, 0], [3, 0, 1], [3, 0, 2]];
    centres.forEach((centre, c) => centre.forEach((v, a) => expect(v).toBeCloseTo(places[c][a], 9)));
    expect(volume(mesh)).toBeCloseTo(6 * 0.001, 9);
    expect(mesh.faceMaterials!.filter((id) => id === 'gold')).toHaveLength(6);
    expect(mesh.selections!.top).toHaveLength(6);
  });
});

describe('weld and weighted normals', () => {
  it('welds the copies of an array', () => {
    const mesh = evaluate(cube, [make('array', { count: 3, offset: [2, 0, 0] }), make('weld')]);
    expect(isClosedManifold(mesh)).toBe(true);
    expect(volume(mesh)).toBeCloseTo(24, 9);
    expect(mesh.faces.length).toBe(3 * 6 - 4);
  });

  it('turns the normals of a beveled cube to its large faces', () => {
    const mesh = evaluate(cube, [make('bevel', { width: 0.1 }), make('weighted_normals')], { smooth: true });
    const { normals, corner } = cornerNormals(mesh, { smooth: true });
    let at = 0;
    mesh.faces.forEach((face) => {
      const big = faceArea(mesh, face) > 3;
      const n = Math.max(...[0, 1, 2].map((a) => Math.abs(normals[corner[at] * 3 + a])));
      if (big) expect(n).toBeGreaterThan(0.99);
      at += face.length;
    });
    // A later modifier that moves vertices drops them.
    expect(evaluate(cube, [make('weighted_normals'), make('deform', { angle: 10 })]).normals).toBeUndefined();
  });
});

describe('boolean on open meshes', () => {
  const cutter = (extra: Partial<SceneObject> = {}): SceneObject => ({ ...boxObject('b', [1, 1, 1], [0, 0, 0]), mesh: { positions: cube.positions.map((v) => v * 0.5), faces: cube.faces }, materialId: 'steel', ...extra });
  const top = cube.selections!.top[0];
  const open: PolyMesh = { positions: cube.positions, faces: cube.faces.filter((_, f) => f !== top) };

  it('names the open places', () => {
    const error = failure(open, make('boolean', { targetId: 'b' }), cutter());
    expect(error).toMatch(/The mesh is not a closed manifold mesh.*1 open edge loop \(around \[0, 1, 0\]\).*openMeshes "close"/);
  });

  it('cuts a box without a lid and leaves it open', () => {
    const transform = { position: [1, 0, 0] as Vec3, rotation: [0, 0, 0] as Vec3, scale: [1, 1, 1] as Vec3 };
    const mesh = evaluate(open, [make('boolean', { targetId: 'b', openMeshes: 'close' })], {}, cutter({ transform }));
    expect(mesh.faces.some((face) => face.every((v) => Math.abs(mesh.positions[v * 3 + 1] - 1) < 1e-6))).toBe(false);
    // Five walls, less the opening of 1 x 1, plus the notch: 1 bottom and 4 sides of 1 x 0.5.
    expect(mesh.faces.reduce((sum, face) => sum + faceArea(mesh, face), 0)).toBeCloseTo(20 - 1 + 1 + 4 * 0.5, 5);
    expect(mesh.selections).toBeUndefined();
  });

  it('cuts a hole into a sheet, or keeps just the piece', () => {
    const area = (operation: string) => {
      const mesh = evaluate(sheet, [make('boolean', { targetId: 'b', openMeshes: 'close', operation })], {}, cutter());
      expect(mesh.positions.every((v, i) => i % 3 !== 1 || Math.abs(v) < 1e-6)).toBe(true);
      expect(mesh.uvs).toHaveLength(mesh.faces.length);
      return mesh.faces.reduce((sum, face) => sum + faceArea(mesh, face), 0);
    };
    expect(area('difference')).toBeCloseTo(3, 5);
    expect(area('intersect')).toBeCloseTo(1, 5);
  });

  it('refuses a sheet as the target', () => {
    expect(failure(cube, make('boolean', { targetId: 'b', openMeshes: 'close' }), cutter({ mesh: sheet }))).toMatch(/open surface that encloses no volume/);
  });

  it('keeps materials and selections of both', () => {
    const gold = evaluate(cube, [make('boolean', { targetId: 'b' })], {}, cutter({ transform: { position: [0, 1, 0], rotation: [0, 0, 0], scale: [1, 1, 1] } }));
    expect(goldArea(gold)).toBeCloseTo(3, 5);
    expect(gold.selections!.top.reduce((sum, f) => sum + faceArea(gold, gold.faces[f]), 0)).toBeCloseTo(3, 5);
  });
});

describe('commands and files', () => {
  const params: Partial<Record<Modifier['type'], Record<string, unknown>>> = {
    bevel: { width: 0.05, segments: 2, angle: 40 },
    solidify: { thickness: 0.1, side: 'both' },
    deform: { deformation: 'bend', axis: 'x', toward: 'z', angle: 50, range: [0.1, 0.7], fixed: 'end' },
    shrinkwrap: { targetId: 'Target', projection: 'direction', direction: [0.3, -1, 0.2], distance: 0.05 },
    lattice: { divisions: [3, 2, 2], handles: [{ at: [2, 1, 0], offset: [0.4, 0.1, -0.2] }] },
    displace: { strength: 0.3, seed: 5, noiseSize: [0.7, 0.4, 0.9] },
    curve: { points: [[0, 0, 0], [2, 1, 0], [3, 0, 3]], rounded: true, count: 4, forward: 'z' },
    weld: { mergeDistance: 0.01 },
    weighted_normals: { angle: 60 },
  };

  async function scene(type: Modifier['type']) {
    const t = testApp();
    const target = (await t.run('scene.add_primitive', { type: 'uv_sphere', name: 'Target', shape: { radius: 3 } })).id;
    await t.run('scene.set_transform', { items: [{ id: target, position: [0.5, -5, 0.2] }] });
    const id = (await t.run('scene.add_primitive', { type: 'cube', name: 'Part' })).id;
    await t.run('modifier.add', { objectId: id, type: 'subdivision' });
    await t.run('scene.set_transform', { items: [{ id, position: [1, 2, 0.5], rotation: [20, 35, 10], scale: [1, 1.5, 0.8] }] });
    const added = await t.run('modifier.add', { objectId: id, type, ...params[type] });
    expect(added.error).toBeUndefined();
    return { t, id, modifierId: added.id as string };
  }

  const world = (state: DocState, id: string) => {
    const mesh = posedMesh(state, id);
    const m = transformMatrix(state.objects[id].transform);
    const p = mesh.positions;
    return p.map((_, i) => {
      const [r, at] = [(i % 3) * 4, i - (i % 3)];
      return m[r] * p[at] + m[r + 1] * p[at + 1] + m[r + 2] * p[at + 2] + m[r + 3];
    });
  };

  it.each(Object.keys(params) as Modifier['type'][])('%s: saves, loads and applies', async (type) => {
    const { t, id, modifierId } = await scene(type);
    const before = evaluateObject(t.state(), id).mesh;
    const again = parseProject(serializeProject(activeDoc(t.app()), { compact: true })).state;
    expect(again.objects[id].modifiers).toEqual(t.state().objects[id].modifiers);

    await t.run('modifier.apply', { objectId: id, modifierId: t.state().objects[id].modifiers[0].id });
    const applied = await t.run('modifier.apply', { objectId: id, modifierId });
    expect(applied.faces).toBe(before.faces.length);
    const { mesh, modifiers, smooth } = t.state().objects[id];
    expect(modifiers).toEqual([]);
    expect(mesh.normals).toBeUndefined();
    mesh.positions.forEach((v, i) => expect(v).toBeCloseTo(before.positions[i], 9));
    if (type === 'weighted_normals') expect(smooth && t.state().objects[id].weightedNormals && t.state().objects[id].autoSmooth).toBe(60);
    await t.run('history.undo');
    expect(t.state().objects[id].modifiers.map((m) => m.type)).toEqual([type]);
  });

  // The noise of a mirrored object is mirrored with it.
  it.each(Object.keys(params) as Modifier['type'][])('%s: mirroring the object and its target gives the mirror image', async (type) => {
    const { t, id } = await scene(type);
    const before = world(t.state(), id);
    await t.run('scene.mirror_objects', { ids: ['Part', 'Target'], axis: 'x', pivot: [0, 0, 0], duplicate: false });
    const after = world(t.state(), id);
    const key = (p: number[], sign: number) => p.flatMap((_, i) => (i % 3 === 0 ? [[p[i] * sign, p[i + 1], p[i + 2]].map((v) => (Math.round(v * 1e4) / 1e4 + 0).toFixed(4)).join()] : [])).sort();
    const [expected, got] = [key(before, -1), key(after, 1)];
    expect(got.length).toBe(expected.length);
    const close = got.filter((k, i) => k !== expected[i]).length;
    // Rounding may put single coordinates on either side.
    expect(close).toBeLessThanOrEqual(got.length * 0.1);
  });
});
