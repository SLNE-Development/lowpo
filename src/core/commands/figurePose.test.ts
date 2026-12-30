import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { memoryBatch } from '../batch/testing';
import { initModifiers } from '../modifiers/evaluate';
import { serializeProject, parseProject } from '../project';
import { influencesOf } from '../rig/weights';
import { readyPoses } from '../rig/poseLibrary';
import type { Vec3 } from '../types';
import { figureApp, type FigureApp } from './figureTesting';

let app: FigureApp;
let batch: ReturnType<typeof memoryBatch>;
beforeAll(() => initModifiers());
beforeEach(() => {
  batch = memoryBatch();
  app = figureApp({ batch });
});

const minus = (a: Vec3, b: Vec3): Vec3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const size = (a: Vec3) => Math.hypot(...a);
const near = (a: Vec3, b: Vec3, tolerance = 1e-4) => expect(size(minus(a, b)), `${a} is not ${b}`).toBeLessThan(tolerance);
const flip = (p: Vec3): Vec3 => [-p[0], p[1], p[2]];
/** Direction of a limb in the world. */
const along = (armature: string, from: string, to: string, frame?: number): Vec3 => {
  const d = minus(app.joint(armature, to, 'head', frame), app.joint(armature, from, 'head', frame));
  return d.map((v) => v / size(d)) as Vec3;
};
const human = async (extra: Record<string, unknown> = {}) => (await app.run('armature.create_skeleton', { fingers: false, ...extra })).id as string;

/** A skeleton with Mixamo names, an A-pose and bones rolled any way, 1 m tall. */
async function mixamo(turned = false): Promise<string> {
  const put = (p: number[]) => (turned ? [-p[0], p[1], -p[2]] : p);
  const a = Math.SQRT1_2;
  const side = (s: 1 | -1, name: string) => [
    { name: `mixamorig:${name}Shoulder`, parent: 'mixamorig:Spine2', head: [s * 0.03, 0.8, 0], tail: [s * 0.1, 0.8, 0], roll: 33 },
    { name: `mixamorig:${name}Arm`, parent: `mixamorig:${name}Shoulder`, head: [s * 0.1, 0.8, 0], tail: [s * (0.1 + 0.2 * a), 0.8 - 0.2 * a, 0], roll: 70 * s },
    { name: `mixamorig:${name}ForeArm`, parent: `mixamorig:${name}Arm`, head: [s * (0.1 + 0.2 * a), 0.8 - 0.2 * a, 0], tail: [s * (0.1 + 0.4 * a), 0.8 - 0.4 * a, 0], roll: -25 },
    { name: `mixamorig:${name}Hand`, parent: `mixamorig:${name}ForeArm`, head: [s * (0.1 + 0.4 * a), 0.8 - 0.4 * a, 0], tail: [s * (0.1 + 0.5 * a), 0.8 - 0.5 * a, 0], roll: 12 },
    { name: `mixamorig:${name}UpLeg`, parent: 'mixamorig:Hips', head: [s * 0.06, 0.5, 0], tail: [s * 0.06, 0.27, 0], roll: 90 },
    { name: `mixamorig:${name}Leg`, parent: `mixamorig:${name}UpLeg`, head: [s * 0.06, 0.27, 0], tail: [s * 0.06, 0.04, 0], roll: 180 },
    { name: `mixamorig:${name}Foot`, parent: `mixamorig:${name}Leg`, head: [s * 0.06, 0.04, 0], tail: [s * 0.06, 0.01, 0.08], roll: 5 },
  ];
  const { id } = await app.run('armature.create', {
    name: 'Mixamo',
    bones: [
      { name: 'mixamorig:Hips', head: [0, 0.52, 0], tail: [0, 0.6, 0], roll: 40 },
      { name: 'mixamorig:Spine', parent: 'mixamorig:Hips', head: [0, 0.6, 0], tail: [0, 0.68, 0] },
      { name: 'mixamorig:Spine1', parent: 'mixamorig:Spine', head: [0, 0.68, 0], tail: [0, 0.75, 0] },
      { name: 'mixamorig:Spine2', parent: 'mixamorig:Spine1', head: [0, 0.75, 0], tail: [0, 0.84, 0], roll: 100 },
      { name: 'mixamorig:Neck', parent: 'mixamorig:Spine2', head: [0, 0.84, 0], tail: [0, 0.88, 0] },
      { name: 'mixamorig:Head', parent: 'mixamorig:Neck', head: [0, 0.88, 0], tail: [0, 1, 0] },
      ...side(1, 'Left'),
      ...side(-1, 'Right'),
    ].map((b) => ({ ...b, head: put(b.head), tail: put(b.tail) })),
  });
  return id;
}

const LIMBS = [['UpperArm', 'LowerArm', 'Arm', 'ForeArm'], ['LowerArm', 'Hand', 'ForeArm', 'Hand'], ['UpperLeg', 'LowerLeg', 'UpLeg', 'Leg'], ['LowerLeg', 'Foot', 'Leg', 'Foot']] as const;

describe('pose.retarget', () => {
  it('makes limbs point the same way on a skeleton with other names, axes, rest pose and size', async () => {
    const source = await human();
    const target = await mixamo();
    const restHips = app.joint(source, 'Hips');
    await app.run('pose.apply', { armatureId: source, name: 'run_left' });
    await app.run('pose.set', { armatureId: source, items: [{ bone: 'Hips', position: [0, -0.1, 0.3] }] });
    const report = await app.run('pose.retarget', { armatureId: target, source });
    expect(report.mapped).toBeGreaterThanOrEqual(20);
    for (const side of ['Left', 'Right']) for (const [a, b, c, d] of LIMBS) near(along(target, `mixamorig:${side}${c}`, `mixamorig:${side}${d}`), along(source, `${side}${a}`, `${side}${b}`), 0.01);
    // The hips move in proportion to the legs.
    const moved = minus(app.joint(target, 'mixamorig:Hips'), [0, 0.52, 0]);
    const wanted = minus(app.joint(source, 'Hips'), restHips);
    near(moved, wanted.map((v) => v * report.scale) as Vec3, 0.002);
    expect(report.scale).toBeLessThan(0.65);
  });

  it('works for figures that look different ways', async () => {
    const source = await human();
    // Looks along -Z in its own armature.
    const target = await mixamo(true);
    expect(app.joint(target, 'mixamorig:LeftFoot', 'tail')[2]).toBeLessThan(-0.05);
    await app.run('pose.apply', { armatureId: source, name: 'run_left' });
    await app.run('pose.retarget', { armatureId: target, source });
    for (const [a, b, c, d] of LIMBS) {
      const want = along(source, `Left${a}`, `Left${b}`);
      near(along(target, `mixamorig:Left${c}`, `mixamorig:Left${d}`), [-want[0], want[1], -want[2]], 0.01);
    }
  });

  it('refuses skeletons that have nothing in common', async () => {
    const source = await human();
    const { id } = await app.run('armature.create', { name: 'Rope', bones: [{ name: 'Seg1', head: [0, 0, 0], tail: [0, 1, 0] }] });
    await expect(app.run('pose.retarget', { armatureId: id, source })).rejects.toThrow(/counterpart/);
  });
});

describe('clip.retarget', () => {
  it('bakes the motion for the other skeleton into a new clip, with planted feet, from a file too', async () => {
    const source = await human();
    await app.run('anim.set_range', { fps: 30, frameCount: 21 });
    await app.run('pose.apply', { armatureId: source, name: 'walk_left', frame: 0 });
    await app.run('pose.apply', { armatureId: source, name: 'walk_right', frame: 10 });
    await app.run('pose.apply', { armatureId: source, name: 'walk_left', frame: 20 });
    const target = await mixamo();
    const before = app.state();
    await app.run('clip.retarget', { armatureId: target, source, name: 'Walk', dryRun: true });
    expect(app.state()).toBe(before);
    const { clips } = await app.run('clip.retarget', { armatureId: target, source, name: 'Walk', activate: true });
    expect(clips[0]).toMatchObject({ name: 'Walk', frames: 21 });
    // All frames, not only the keys.
    const at = (frame: number) => LIMBS.map(([, , c, d]) => along(target, `mixamorig:Left${c}`, `mixamorig:Left${d}`, frame));
    const got = [0, 5, 13].map(at);
    await app.run('clip.activate', { clip: 'Animation' });
    [0, 5, 13].forEach((frame, k) => LIMBS.forEach(([a, b], l) => near(got[k][l], along(source, `Left${a}`, `Left${b}`, frame), 0.02)));

    batch.disk.set('walk.lowpo', { data: serializeProject(app.doc()), modified: 1 });
    const other = figureApp({ batch });
    const { id } = await other.run('armature.create_skeleton', { height: 1.2, fingers: false });
    const report = await other.run('clip.retarget', { armatureId: id, sourceFile: 'walk.lowpo', source: 'Human', clips: ['Animation'], plantFeet: true, activate: true });
    expect(report.clips[0].name).not.toBe('');
    const height = (b: string, f: number) => other.joint(id, b, 'head', f)[1];
    expect(Math.abs(height('LeftFoot', 0) - app.joint(source, 'LeftFoot', 'head', 0)[1] * (1.2 / 1.75))).toBeLessThan(0.02);
  });
});

describe('mirroring', () => {
  it('mirrors a pose exactly: every joint lands on the mirror image of its counterpart', async () => {
    const id = await human();
    await app.run('pose.apply', { armatureId: id, name: 'run_left' });
    await app.run('pose.set', { armatureId: id, items: [{ bone: 'Hips', position: [0.1, 0, 0.2], rotation: [5, 20, 8] }] });
    const names = ['Hand', 'LowerArm', 'Foot', 'LowerLeg'].flatMap((b) => [`Left${b}`, `Right${b}`]);
    const before = new Map([...names, 'Head'].map((n) => [n, app.joint(id, n)]));
    await app.run('pose.mirror', { armatureId: id });
    near(app.joint(id, 'Head'), flip(before.get('Head')!));
    for (const n of names) near(app.joint(id, n), flip(before.get(n.startsWith('Left') ? n.replace('Left', 'Right') : n.replace('Right', 'Left'))!));
    await app.run('pose.mirror', { armatureId: id });
    for (const n of names) near(app.joint(id, n), before.get(n)!);
    // One side onto the other leaves that side alone.
    await app.run('pose.reset', { armatureId: id, bones: ['Hips'] });
    const left = app.joint(id, 'LeftHand');
    await app.run('pose.mirror', { armatureId: id, mode: 'left_to_right' });
    near(app.joint(id, 'LeftHand'), left);
    near(app.joint(id, 'RightLowerArm'), flip(app.joint(id, 'LeftLowerArm')), 0.02);
  });

  it('mirrors a clip between the keys too', async () => {
    const id = await human();
    await app.run('anim.set_range', { fps: 30, frameCount: 21 });
    await app.run('clip.rename', { clip: 'Animation', name: 'WaveLeft' });
    await app.run('pose.set', { armatureId: id, frame: 0, items: [{ bone: 'LeftUpperArm', rotation: [0, 0, 0] }, { bone: 'Spine', rotation: [0, 0, 0] }] });
    await app.run('pose.set', { armatureId: id, frame: 20, items: [{ bone: 'LeftUpperArm', rotation: [40, 30, 60] }, { bone: 'Spine', rotation: [0, 25, 0] }] });
    const want = [0, 7, 20].map((f) => flip(app.joint(id, 'LeftHand', 'head', f)));
    const { clip } = await app.run('clip.mirror', { armatureId: id, activate: true });
    expect(clip).toBe('WaveRight');
    [0, 7, 20].forEach((f, k) => near(app.joint(id, 'RightHand', 'head', f), want[k], 1e-3));
    expect(app.state().animation!.clip!.name).toBe('WaveRight');
  });

  it('mirrors weights to the other side with the bones exchanged', async () => {
    const id = await human();
    const mesh = (await app.run('scene.add_primitive', { type: 'cube', name: 'Shirt', dimensions: [1.2, 0.2, 0.2], position: [0, 1.42, 0] })).id;
    await app.run('skin.bind', { ids: [mesh], armatureId: id, weights: 'envelope' });
    const positions = app.state().objects[mesh].mesh.positions;
    const right = positions.flatMap((_, i) => (i % 3 === 0 && positions[i] < 0 ? [i / 3] : []));
    await app.run('skin.set_weights', { id: mesh, items: [{ vertices: right, influences: [{ bone: 'Hips', weight: 1 }] }] });
    const { changed, missing, approximate } = await app.run('skin.mirror_weights', { id: mesh });
    expect({ changed, missing, approximate }).toEqual({ changed: right.length, missing: 0, approximate: 0 });
    const w = app.state().objects[mesh].mesh.weights!;
    const names = (v: number) => influencesOf(w, v).map(([b]) => app.state().objects[id].armature!.bones.find((x) => x.id === b)!.name);
    for (const v of right) expect(names(v).some((n) => n.startsWith('Right'))).toBe(true);
    for (const v of right) expect(names(v).some((n) => n.startsWith('Left'))).toBe(false);
  });
});

describe('pose library', () => {
  it('saves, applies in part and mirrored, survives saving the document', async () => {
    const id = await human();
    await app.run('pose.set', { armatureId: id, items: [{ bone: 'LeftUpperArm', rotation: [0, 0, 60] }] });
    const up = app.joint(id, 'LeftHand');
    await app.run('pose.save', { armatureId: id, name: 'Hi', tags: ['greet'] });
    await expect(app.run('pose.save', { armatureId: id, name: 'Hi' })).rejects.toThrow(/already/);
    await app.run('pose.reset', { armatureId: id });
    expect(parseProject(serializeProject(app.doc())).state.objects[id].armature!.poses![0]).toMatchObject({ name: 'Hi', tags: ['greet'] });
    await app.run('pose.apply', { armatureId: id, name: 'Hi', blend: 0.5 });
    expect(app.state().objects[id].armature!.pose![app.state().objects[id].armature!.bones.find((b) => b.name === 'LeftUpperArm')!.id].rotation![2]).toBeCloseTo(30, 3);
    await app.run('pose.apply', { armatureId: id, name: 'Hi', mirror: true });
    near(app.joint(id, 'RightHand'), flip(up));
    expect((await app.run('pose.list_saved', { armatureId: id })).saved).toEqual([expect.objectContaining({ name: 'Hi', posed: 1 })]);
    await app.run('pose.delete_saved', { armatureId: id, names: ['Hi'] });
    expect(app.state().objects[id].armature!.poses).toBeUndefined();
  });

  it('goes through a file to a skeleton with other bones', async () => {
    const id = await human();
    await app.run('pose.apply', { armatureId: id, name: 'arms_up' });
    await app.run('pose.save', { armatureId: id, name: 'Up' });
    await app.run('pose.export_library', { armatureId: id, file: 'C:/lib/poses.json' });
    await expect(app.run('pose.export_library', { armatureId: id, file: 'C:/lib/poses.json' })).rejects.toThrow(/exists already/);
    const target = await mixamo();
    expect(await app.run('pose.import_library', { armatureId: target, file: 'C:/lib/poses.json' })).toMatchObject({ added: ['Up'], skipped: [] });
    await app.run('pose.apply', { armatureId: target, name: 'Up' });
    near(along(target, 'mixamorig:LeftArm', 'mixamorig:LeftForeArm'), along(id, 'LeftUpperArm', 'LeftLowerArm'), 0.01);
    batch.disk.set('bad.json', { data: '{"a":1}', modified: 1 });
    await expect(app.run('pose.import_library', { armatureId: target, file: 'bad.json' })).rejects.toThrow(/not a pose library/);
  });

  it('has ready-made poses that are what they are called and within the joint limits', async () => {
    const id = await human();
    for (const name of readyPoses.filter((n) => n !== 'fists')) {
      await app.run('pose.reset', { armatureId: id });
      await app.run('pose.apply', { armatureId: id, name });
      const { violations } = await app.run('pose.check_limits', { armatureId: id });
      expect(violations, name).toEqual([]);
    }
    await app.run('pose.apply', { armatureId: id, name: 'squat' });
    // Both feet stay flat where they stood.
    expect(app.joint(id, 'LeftFoot')[1]).toBeCloseTo(0.0787, 1);
    expect(Math.abs(app.joint(id, 'LeftToes', 'tail')[1] - 0.0175)).toBeLessThan(0.05);
    await app.run('pose.apply', { armatureId: id, name: 'arms_down' });
    expect(app.joint(id, 'LeftHand')[1]).toBeLessThan(app.joint(id, 'LeftUpperArm')[1] - 0.45);
    await app.run('pose.apply', { armatureId: id, name: 'walk_left' });
    expect(app.joint(id, 'LeftFoot')[2]).toBeGreaterThan(app.joint(id, 'RightFoot')[2] + 0.3);
    // Arms swing against the legs.
    expect(app.joint(id, 'LeftHand')[2]).toBeLessThan(app.joint(id, 'RightHand')[2] - 0.2);
  });
});
