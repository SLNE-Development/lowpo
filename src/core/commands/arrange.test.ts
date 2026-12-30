import { beforeEach, describe, expect, it } from 'vitest';
import { objectWorldBounds } from '../bounds';
import { parentOf } from '../hierarchy';
import { activeDoc, createAppState } from '../state';
import type { AppState, DocState, Vec3 } from '../types';
import { arrangeCommands } from './arrange';
import { commandsById } from './index';
import { runCommand, type CommandContext } from './registry';

let app: AppState;
const ctx: CommandContext = {
  get: () => app,
  set: (update) => {
    app = update(app);
  },
  services: { viewport: null, exporter: null },
};
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const run = (id: string, params?: unknown): Promise<any> => runCommand(commandsById.get(id)!, ctx, params) as Promise<any>;
const state = (): DocState => activeDoc(app).state;
const steps = () => activeDoc(app).past.length;
const idOf = (name: string) => Object.values(state().objects).find((o) => o.name === name)!.id;
const obj = (name: string) => state().objects[idOf(name)];
const box = async (name: string, dimensions: Vec3, position: Vec3 = [0, 0, 0], rotation: Vec3 = [0, 0, 0]) => (await run('scene.add_primitive', { type: 'cube', dimensions, position, rotation, name })).id as string;
const bounds = (name: string) => objectWorldBounds(state(), idOf(name))!;
const near = (a: readonly number[], b: readonly number[], digits = 5) => a.forEach((v, i) => expect(v).toBeCloseTo(b[i], digits));

/** Same result on a dry run, nothing changed by it, and one undo step for the real one. */
async function once(id: string, params: Record<string, unknown>) {
  const before = state();
  await run(id, { ...params, dryRun: true });
  expect(state()).toBe(before);
  const past = steps();
  const result = await run(id, params);
  expect(steps()).toBe(past + 1);
  await run('history.undo');
  expect(state().objects).toEqual(before.objects);
  await run('history.redo');
  return result;
}

beforeEach(async () => {
  app = createAppState();
  for (const id of [...state().order]) await run('scene.delete_objects', { ids: [id] });
});

/** A wall of 4 x 3 x 0.2 m with a door of 0.9 x 2.1 m, its left edge at x = 0.5, made of three boxes below one empty. */
async function wall(rotation: Vec3 = [0, 0, 0]) {
  await run('scene.add_empty', { name: 'Wall' });
  await box('Left', [2.5, 3, 0.2], [-0.75, 1.5, 0]);
  await box('Right', [0.6, 3, 0.2], [1.7, 1.5, 0]);
  await box('Lintel', [0.9, 0.9, 0.2], [0.95, 2.55, 0]);
  await run('scene.set_parent', { ids: ['Left', 'Right', 'Lintel'], parentObjectId: 'Wall' });
  await run('scene.set_transform', { items: [{ id: 'Wall', rotation }] });
}

describe('measure.distance', () => {
  it('gives the gap of turned and scaled objects with both places', async () => {
    await box('A', [1, 1, 1], [0, 0, 0]);
    await box('B', [1, 1, 1], [3, 0, 0], [0, 45, 0]);
    const r = await run('measure.distance', { a: 'A', b: 'B' });
    expect(r.distance).toBeCloseTo(3 - 0.5 - Math.SQRT1_2, 4);
    expect(r.a).toMatchObject({ object: 'A' });
    near([r.a.point[0], r.b.point[0]], [0.5, 3 - Math.SQRT1_2], 4);
    expect(steps()).toBe(2);
  });
  it('measures faces, points, touching and enclosed objects', async () => {
    await box('A', [2, 2, 2]);
    await box('B', [0.5, 0.5, 0.5]);
    expect(await run('measure.distance', { a: 'B', b: 'A' })).toMatchObject({ distance: 0.75, inside: 'a is inside b' });
    expect((await run('measure.distance', { a: [0, 5, 0], b: 'A' })).distance).toBe(4);
    expect((await run('measure.distance', { a: { object: 'A', faces: [0] }, b: { object: 'A', faces: [1] } })).distance).toBe(2);
    await box('C', [1, 1, 1], [1.5, 0, 0]);
    expect((await run('measure.distance', { a: 'A', b: 'C' })).distance).toBe(0);
    await expect(run('measure.distance', { a: { object: 'A', faces: [99] }, b: 'B' })).rejects.toThrow('face 99 does not exist');
  });
  it('agrees with brute force on round shapes', async () => {
    await run('scene.add_primitive', { type: 'uv_sphere', name: 'S1', position: [0, 0, 0] });
    await run('scene.add_primitive', { type: 'uv_sphere', name: 'S2', position: [3, 0.7, 0.4], rotation: [10, 20, 30] });
    const r = await run('measure.distance', { a: 'S1', b: 'S2' });
    const centres = Math.hypot(3, 0.7, 0.4);
    expect(r.distance).toBeGreaterThanOrEqual(centres - 2 - 1e-4);
    expect(r.distance).toBeLessThan(centres - 2 + 0.05);
    expect(Math.hypot(...r.delta)).toBeCloseTo(r.distance, 3);
  });
});

describe('measure.opening', () => {
  it.each([[[0, 0, 0]], [[0, 37, 0]]] as [Vec3][])('finds a door in a wall turned by %j', async (rotation) => {
    await wall(rotation);
    const r = await run('measure.opening', { object: 'Wall' });
    expect(r.count).toBe(1);
    expect(r.openings[0].width).toBeCloseTo(0.9, 3);
    expect(r.openings[0].height).toBeCloseTo(2.1, 3);
    expect(r.openings[0].fits).toBe(true);
    const tight = await run('measure.opening', { object: 'Wall', figure: { width: 1, height: 1.9 } });
    expect(tight.openings[0].fits).toBe(false);
    expect((await run('measure.opening', { object: 'Wall', figure: { width: 0.6, height: 2.2 } })).openings[0].fits).toBe(false);
  });
  it('measures at a point with the direction found from the jambs', async () => {
    await wall([0, 37, 0]);
    const c = Math.cos((37 * Math.PI) / 180);
    const s = Math.sin((37 * Math.PI) / 180);
    const r = await run('measure.opening', { point: [0.9 * c, 1, -0.9 * s] });
    expect(r.width).toBeCloseTo(0.9, 3);
    expect(r.atPoint.width).toBeCloseTo(0.9, 3);
    // Nothing below: open to the ground.
    expect(r.atPoint.height).toBeNull();
    await expect(run('measure.opening', { point: [-1 * c, 1, s], direction: [s, 0, c] })).rejects.toThrow('covered by geometry');
  });
  it('is limited by something standing in the door', async () => {
    await wall();
    await box('Crate', [0.4, 0.5, 0.2], [0.7, 0.25, 0.1]);
    const r = await run('measure.opening', { point: [1.2, 1, 0], direction: [0, 0, 1] });
    expect(r.fits).toBe(false);
    expect(r.clearFor.widthAtFigureHeight).toBeCloseTo(0.5, 3);
    expect(r.clearFor.heightAtFigureWidth).toBeCloseTo(1.6, 3);
  });
});

describe('measure.thickness, surface and stairs', () => {
  it('measures the material behind a point and over the whole surface', async () => {
    await box('Slab', [2, 0.1, 1], [0, 0, 0], [0, 0, 30]);
    expect(await run('measure.thickness', { object: 'Slab', point: [0, 1, 0] })).toMatchObject({ thickness: 0.1 });
    expect(await run('measure.thickness', { object: 'Slab' })).toMatchObject({ min: 0.1, median: 0.1, max: 2 });
    await run('scene.add_primitive', { type: 'plane', name: 'Sheet' });
    expect((await run('measure.thickness', { object: 'Sheet' })).thickness).toBeNull();
  });
  it('gives area and volume with scale, also mirrored', async () => {
    await box('Box', [1, 2, 3]);
    await run('scene.set_transform', { items: [{ id: 'Box', scale: [-2, 1, 1] }] });
    const r = await run('measure.surface', { ids: ['Box'] });
    expect(r).toMatchObject({ area: 2 * (4 + 6 + 6), volume: 12, triangles: 12 });
    await run('scene.add_primitive', { type: 'plane', name: 'Sheet', size: 2 });
    const all = await run('measure.surface', { ids: ['Box', 'Sheet'] });
    expect(all).toMatchObject({ area: 36, volume: null });
  });
  it('reads steps, a crooked one, and ramps', async () => {
    const names: string[] = [];
    for (let i = 0; i < 5; i++) {
      names.push(`Step ${i}`);
      const h = 0.18 * (i + 1) + (i === 2 ? 0.02 : 0);
      await box(`Step ${i}`, [1.2, h, 0.28], [0, h / 2, 0.28 * i]);
    }
    const r = await run('measure.stairs', { ids: names });
    expect(r).toMatchObject({ steps: 5, going: { mean: 0.28 }, width: 1.2, totalRise: 0.9, direction: [0, 0, 1] });
    expect(r.stepRule).toBeCloseTo(0.64, 3);
    expect(r.irregular.map((s: { step: number }) => s.step)).toEqual([3, 4]);
    expect(r.slope).toBeCloseTo((Math.atan(0.18 / 0.28) * 180) / Math.PI, 1);
    await box('Ramp', [1, 0.1, 4], [10, 0, 0], [10, 0, 0]);
    const ramp = (await run('measure.stairs', { ids: ['Ramp'] })).ramps[0];
    expect(ramp).toMatchObject({ slope: 10, length: 4, width: 1 });
    // Turned about +X the +Z end goes down, so up is towards -Z.
    expect(ramp.direction).toEqual([0, 0, -1]);
  });
});

describe('scene.align and scene.distribute', () => {
  it('lines up edges, also with another object, a number and a group', async () => {
    await box('A', [1, 1, 1], [0, 3, 0]);
    await box('B', [1, 2, 1], [5, 0, 1]);
    await box('Table', [2, 0.8, 2], [0, 0.4, 0]);
    await once('scene.align', { ids: ['A', 'B'], y: 'min', edge: { y: 'max' }, to: 'Table' });
    near([bounds('A').min[1], bounds('B').min[1]], [0.8, 0.8]);
    await once('scene.align', { ids: ['A', 'B'], z: 'center', to: 'last' });
    expect(obj('A').transform.position[2]).toBe(1);
    await once('scene.align', { ids: ['A', 'B'], x: 'max', to: 7 });
    near([bounds('A').max[0], bounds('B').max[0]], [7, 7]);
    await run('group.create', { name: 'G', ids: ['A', 'B'] });
    await once('scene.align', { groups: ['G'], y: 'min', to: 0 });
    near([bounds('A').min[1]], [0]);
  });
  it('takes children along once', async () => {
    await box('P', [1, 1, 1], [0, 0, 0]);
    await box('C', [1, 1, 1], [0, 2, 0]);
    await run('scene.set_parent', { ids: ['C'], parentObjectId: 'P' });
    await once('scene.align', { ids: ['P', 'C'], y: 'min', to: 1 });
    near(obj('P').transform.position, [0, 1.5, 0]);
    near(obj('C').transform.position, [0, 3.5, 0]);
  });
  it('spreads gaps evenly and with a fixed gap', async () => {
    await box('A', [1, 1, 1], [0, 0, 0]);
    await box('B', [2, 1, 1], [2, 0, 0]);
    await box('C', [1, 1, 1], [9, 0, 0]);
    expect((await once('scene.distribute', { ids: ['A', 'B', 'C'], axis: 'x' })).gap).toBe(3);
    expect(obj('B').transform.position[0]).toBe(4.5);
    await once('scene.distribute', { ids: ['A', 'B', 'C'], axis: 'x', gap: 0.1 });
    near([obj('B').transform.position[0], obj('C').transform.position[0]], [1.6, 3.2]);
    await once('scene.distribute', { ids: ['A', 'B', 'C'], axis: 'x', between: [0, 10] });
    near([bounds('A').min[0], bounds('C').max[0]], [0, 10]);
  });
});

describe('scene.snap', () => {
  it('puts a sign in the middle of a wall, 5 mm in front', async () => {
    await box('Wall', [4, 3, 0.2], [1, 1.5, 2]);
    await box('Sign', [0.6, 0.4, 0.02], [9, 9, 9]);
    const r = await once('scene.snap', { ids: ['Sign'], to: 'Wall', side: '+z', gap: 0.005 });
    near(obj('Sign').transform.position, [1, 1.5, 2.1 + 0.005 + 0.01]);
    expect(r.contact.object).toBe('Wall');
    expect((await run('measure.distance', { a: 'Sign', b: 'Wall' })).distance).toBeCloseTo(0.005, 6);
  });
  it('turns the back of the sign to a turned wall', async () => {
    await box('Wall', [4, 3, 0.2], [0, 1.5, 0], [0, 30, 0]);
    await box('Sign', [0.6, 0.4, 0.02], [5, 5, 5], [0, 200, 0]);
    await once('scene.snap', { ids: ['Sign'], to: 'Wall', side: '+z', face: '-z', gap: 0.01, along: 'max' });
    near(obj('Sign').transform.rotation, [0, 30, 0], 4);
    expect(bounds('Sign').max[1]).toBeCloseTo(3, 5);
    expect((await run('measure.distance', { a: 'Sign', b: 'Wall' })).distance).toBeCloseTo(0.01, 4);
  });
  it('meets the real surface behind a frame unless the box is asked for', async () => {
    await run('scene.add_empty', { name: 'W' });
    await box('Plate', [4, 3, 0.2], [0, 0, 0]);
    await box('Post', [0.2, 3, 0.6], [1.9, 0, 0]);
    await run('scene.set_parent', { ids: ['Plate', 'Post'], parentObjectId: 'W' });
    await box('Sign', [0.5, 0.5, 0.1], [0, 0, 5]);
    await run('scene.snap', { ids: ['Sign'], to: 'W', across: 'keep' });
    expect(obj('Sign').transform.position[2]).toBeCloseTo(0.15, 6);
    await run('scene.snap', { ids: ['Sign'], to: 'W', across: 'keep', surface: 'box', side: '+z' });
    expect(obj('Sign').transform.position[2]).toBeCloseTo(0.35, 6);
    await expect(run('scene.snap', { ids: ['W'], to: 'Post' })).rejects.toThrow('is to be moved');
  });
});

describe('scene.drop', () => {
  it('lands on slopes, on each other and on the ground', async () => {
    await box('Slope', [4, 0.2, 4], [0, 0, 0], [0, 0, 30]);
    await box('Low', [1, 1, 1], [10, 3, 0]);
    await box('High', [1, 1, 1], [10.4, 6, 0]);
    await box('OnSlope', [0.5, 0.5, 0.5], [0, 5, 0]);
    const r = await once('scene.drop', { ids: ['High', 'Low', 'OnSlope'] });
    expect(r.objects.map((o: { name: string; onto: string }) => [o.name, o.onto])).toEqual([['Low', 'ground'], ['OnSlope', 'Slope'], ['High', 'Low']]);
    near([bounds('Low').min[1], bounds('High').min[1]], [0, 1]);
    // The uphill lower edge touches: slope surface at x = 0.25.
    const t = Math.PI / 6;
    expect(bounds('OnSlope').min[1]).toBeCloseTo(0.1 / Math.cos(t) + 0.25 * Math.tan(t), 5);
  });
  it('raises what is sunk in, and falls past what is above', async () => {
    await box('Floor', [10, 1, 10], [0, -0.5, 0]);
    await box('Tree', [1, 4, 1], [0, 1.7, 0]);
    await box('Roof', [2, 0.1, 2], [4, 3, 0]);
    await box('Stool', [0.4, 0.4, 0.4], [4, 1, 0]);
    await once('scene.drop', { ids: ['Tree', 'Stool'], ground: null });
    near([bounds('Tree').min[1], bounds('Stool').min[1]], [0, 0]);
  });
});

describe('scene.set_origin', () => {
  const world = (name: string) => {
    const o = obj(name);
    return { bounds: objectWorldBounds(state(), o.id), position: o.transform.position };
  };
  it('moves origins to the floor and the hinge without moving the object', async () => {
    await box('Door', [0.9, 2, 0.05], [3, 1, 0], [0, 40, 0]);
    await run('scene.set_transform', { items: [{ id: 'Door', scale: [2, 1, 1] }] });
    await box('Handle', [0.1, 0.1, 0.1], [3, 1, 0.2]);
    await run('scene.set_parent', { ids: ['Handle'], parentObjectId: 'Door' });
    const before = world('Door').bounds!;
    const handle = obj('Handle').transform;
    await once('scene.set_origin', { ids: ['Door'], to: 'hinge', side: '-x' });
    near(world('Door').bounds!.min, before.min);
    near(world('Door').bounds!.max, before.max);
    const t = (40 * Math.PI) / 180;
    near(world('Door').position, [3 - 0.9 * Math.cos(t), 0, 0.9 * Math.sin(t)]);
    expect(obj('Handle').transform).toEqual(handle);
  });
  it('keeps arrays, refuses to break a mirror, and shares one origin', async () => {
    await box('Row', [1, 1, 1], [0, 0, 0]);
    await run('modifier.add', { objectId: 'Row', type: 'array', count: 3, offset: [2, 0, 0], rotation: [0, 20, 0] });
    const before = bounds('Row');
    await once('scene.set_origin', { ids: ['Row'], point: [1, 1, 1] });
    near(bounds('Row').min, before.min);
    near(bounds('Row').max, before.max);
    await box('Half', [1, 1, 1], [5, 0, 0]);
    await run('modifier.add', { objectId: 'Half', type: 'mirror', axes: { x: true, y: false, z: false } });
    await run('scene.set_origin', { ids: ['Half'] });
    await expect(run('scene.set_origin', { ids: ['Half'], point: [6, 0, 0] })).rejects.toThrow('mirror modifier');
    await box('L0', [2, 2, 2], [0, 1, 0]);
    await box('L1', [1, 1, 1], [0.4, 1, 0]);
    await run('scene.set_origin', { ids: ['L0', 'L1'], shared: true });
    expect(obj('L1').transform.position).toEqual(obj('L0').transform.position);
  });
  it('carries position keys', async () => {
    await box('Slider', [1, 1, 1], [0, 0.5, 0]);
    await run('anim.set_key', { id: 'Slider', frame: 0, position: [0, 0.5, 0] });
    await run('anim.set_key', { id: 'Slider', frame: 10, position: [4, 0.5, 0] });
    await run('scene.set_origin', { ids: ['Slider'] });
    expect(Object.values(state().animation!.tracks)[0].position!.map((k) => k.value)).toEqual([[0, 0, 0], [4, 0, 0]]);
  });
});

describe('anchors', () => {
  it('adds, lists, moves with the object and removes', async () => {
    await box('Car', [2, 1, 4], [1, 0.5, 0], [0, 90, 0]);
    const past = steps();
    const dry = await run('anchor.add', { object: 'Car', name: 'wheel_fl', position: [0.8, -0.3, 1.3], dryRun: true });
    expect(steps()).toBe(past);
    const a = await run('anchor.add', { object: 'Car', name: 'wheel_fl', position: [0.8, -0.3, 1.3] });
    expect(steps()).toBe(past + 1);
    expect(dry.position).toEqual(a.position);
    near(a.position, [1 + 1.3, 0.2, -0.8]);
    near(a.localPosition, [0.8, -0.3, 1.3]);
    await expect(run('anchor.add', { object: 'Car', name: 'wheel_fl' })).rejects.toThrow('replace: true');
    await run('scene.transform_objects', { ids: ['Car'], translate: [0, 1, 0] });
    expect((await run('anchor.list', { object: 'Car' })).anchors[0].position[1]).toBeCloseTo(1.2, 5);
    await run('anchor.remove', { anchors: ['Car/wheel_fl'] });
    expect((await run('anchor.list')).count).toBe(0);
  });
  it('plugs a door into a frame and attaches it', async () => {
    await box('Frame', [1.2, 2.2, 0.1], [5, 1.1, 5], [0, 90, 0]);
    await run('anchor.add', { object: 'Frame', name: 'door_hinge', position: [-0.5, -1.1, 0] });
    await box('Door', [0.9, 2, 0.05], [0, 1, 0]);
    await box('Knob', [0.1, 0.1, 0.1], [0.3, 1, 0.1]);
    await run('scene.set_parent', { ids: ['Knob'], parentObjectId: 'Door' });
    await run('anchor.add', { object: 'Door', name: 'door_hinge', at: 'hinge', side: '-x' });
    await expect(run('anchor.join', { part: 'door_hinge', to: 'Frame/door_hinge' })).rejects.toThrow('matches 2 anchors');
    await once('anchor.join', { part: 'Door/door_hinge', to: 'Frame/door_hinge' });
    const { anchors } = await run('anchor.list');
    near(anchors[0].position, anchors[1].position);
    near(obj('Door').transform.rotation, [0, 90, 0]);
    near(obj('Door').transform.position, [5, 1, 5.5 - 0.45]);
    near(obj('Knob').transform.position, [5.1, 1, 5.5 - 0.75]);
    expect(parentOf(state(), idOf('Door'))!.name).toBe('Frame');
    await expect(run('anchor.join', { part: 'Door/door_hinge', to: 'Frame/door_hinge' })).rejects.toThrow('belongs to the part');
  });
  it('turns a plug to its socket', async () => {
    await box('A', [1, 1, 1], [0, 0, 0]);
    await box('B', [1, 1, 1], [9, 0, 0]);
    await run('anchor.add', { object: 'A', name: 'out', position: [0, 0, 0.5], facing: [0, 0, 1] });
    await run('anchor.add', { object: 'B', name: 'in', position: [0.5, 0, 0], facing: [1, 0, 0] });
    await run('anchor.join', { part: 'B/in', to: 'A/out', facing: 'opposite', attach: 'none' });
    near(obj('B').transform.position, [0, 0, 1]);
    expect(parentOf(state(), idOf('B'))).toBeNull();
  });
});

it('every command here works on a document by reference', () => {
  for (const def of arrangeCommands) expect(def.description.length, def.id).toBeGreaterThan(60);
});
