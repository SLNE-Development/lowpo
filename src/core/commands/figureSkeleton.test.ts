import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { initModifiers } from '../modifiers/evaluate';
import { parseProject, serializeProject } from '../project';
import { requiredHumanBones, humanoidMap } from '../rig/boneNames';
import type { Vec3 } from '../types';
import { addBoxPerson, figureApp, type FigureApp } from './figureTesting';

let app: FigureApp;
beforeAll(() => initModifiers());
beforeEach(() => {
  app = figureApp();
});

const gap = (a: Vec3, b: Vec3) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
const armature = (id: string) => app.state().objects[id].armature!;

describe('armature.create_skeleton', () => {
  it('makes a human with every bone Unity needs, as one undo step', async () => {
    const { id, bones } = await app.run('armature.create_skeleton', { height: 1.8 });
    expect(bones).toBe(armature(id).bones.length);
    const map = humanoidMap(armature(id));
    expect(requiredHumanBones.filter((n) => !map.has(n))).toEqual([]);
    expect(app.joint(id, 'Head', 'tail')[1]).toBeCloseTo(1.8, 4);
    // Left is +X, the toes point to +Z.
    expect(app.joint(id, 'LeftHand')[0]).toBeGreaterThan(0.5);
    expect(app.joint(id, 'LeftToes', 'tail')[2]).toBeGreaterThan(0.1);
    // T-pose: the arm is level.
    expect(app.joint(id, 'LeftHand')[1]).toBeCloseTo(app.joint(id, 'LeftUpperArm')[1], 5);
    await app.run('history.undo');
    expect(app.state().order).toHaveLength(0);
  });

  it('bends elbows, knees and spine the way the description says', async () => {
    const { id } = await app.run('armature.create_skeleton', {});
    const rest = { hand: app.joint(id, 'RightHand'), foot: app.joint(id, 'RightFoot'), head: app.joint(id, 'Head') };
    await app.run('pose.set', { armatureId: id, items: [{ bone: 'RightLowerArm', rotation: [90, 0, 0] }, { bone: 'RightLowerLeg', rotation: [90, 0, 0] }, { bone: 'Spine', rotation: [20, 0, 0] }] });
    expect(app.joint(id, 'RightHand')[2]).toBeGreaterThan(rest.hand[2] + 0.2);
    expect(app.joint(id, 'RightFoot')[2]).toBeLessThan(rest.foot[2] - 0.2);
    expect(app.joint(id, 'Head')[2]).toBeGreaterThan(rest.head[2] + 0.1);
  });

  it('makes a quadruped, turned to the side it should face', async () => {
    const { id } = await app.run('armature.create_skeleton', { kind: 'quadruped', animal: 'horse', height: 1.6, facing: '+x', tailBones: 3 });
    expect(armature(id).bones.filter((b) => b.name.startsWith('Tail'))).toHaveLength(3);
    expect(app.joint(id, 'Head', 'tail')[0]).toBeGreaterThan(1);
    // Facing +X, the left side is -Z.
    expect(app.joint(id, 'LeftHand')[2]).toBeLessThan(-0.1);
    for (const toe of ['LeftFingers', 'RightToes']) expect(app.joint(id, toe, 'tail')[1]).toBeLessThan(0.05);
  });

  it('fits into a body: joints lie inside the limbs, wherever it stands and looks', async () => {
    const ids = await addBoxPerson(app);
    const { id, fitted, transform } = await app.run('armature.create_skeleton', { fitTo: ids });
    expect(fitted).toEqual(['legs', 'arms', 'neck']);
    expect(transform.position[1]).toBeCloseTo(0, 6);
    for (const [bone, s] of [['Left', 1], ['Right', -1]] as const) {
      const knee = app.joint(id, `${bone}LowerLeg`);
      expect(Math.abs(knee[0] - s * 0.1)).toBeLessThan(0.02);
      const wrist = app.joint(id, `${bone}Hand`);
      expect(Math.abs(wrist[1] - 1.42)).toBeLessThan(0.02);
      expect(s * wrist[0]).toBeGreaterThan(0.5);
      expect(s * app.joint(id, `${bone}MiddleDistal`, 'tail')[0]).toBeLessThan(0.8);
      const shoulder = app.joint(id, `${bone}UpperArm`);
      expect(s * shoulder[0]).toBeGreaterThan(0.1);
      expect(s * shoulder[0]).toBeLessThan(0.25);
    }
    expect(app.joint(id, 'Head', 'tail')[1]).toBeCloseTo(1.75, 2);
    expect(app.joint(id, 'Neck')[1]).toBeGreaterThan(1.4);
    expect(app.joint(id, 'Head')[1]).toBeLessThan(1.62);
  });

  it('fits an animal into boxes on four legs', async () => {
    const box = async (name: string, dimensions: Vec3, position: Vec3) => (await app.run('scene.add_primitive', { type: 'cube', name, dimensions, position })).id as string;
    const ids = [await box('Trunk', [0.25, 0.3, 0.9], [2, 0.6, 0]), await box('Head', [0.15, 0.15, 0.5], [2, 0.85, 0.6])];
    for (const x of [1.92, 2.08]) for (const z of [-0.38, 0.38]) ids.push(await box('Leg', [0.08, 0.5, 0.08], [x, 0.25, z]));
    const { id, fitted } = await app.run('armature.create_skeleton', { kind: 'quadruped', fitTo: ids });
    expect(fitted).toContain('legs');
    expect(fitted).toContain('head');
    expect(app.joint(id, 'LeftHand')[2]).toBeCloseTo(0.38, 1);
    expect(app.joint(id, 'LeftHand')[0]).toBeGreaterThan(2.03);
    expect(app.joint(id, 'RightToes')[2]).toBeCloseTo(-0.38, 1);
    expect(app.joint(id, 'Head', 'tail')[2]).toBeCloseTo(0.85, 2);
  });

  it('dryRun changes nothing and says what would come', async () => {
    const before = app.state();
    const report = await app.run('armature.create_skeleton', { dryRun: true });
    expect(app.state()).toBe(before);
    expect(report.joints.Hips[1]).toBeGreaterThan(0.8);
  });
});

describe('joint limits', () => {
  it('are saved, found in poses and clips, and applied', async () => {
    const { id } = await app.run('armature.create_skeleton', { fingers: false });
    expect((await app.run('pose.check_limits', { armatureId: id })).ok).toBe(true);
    await app.run('pose.set', { armatureId: id, items: [{ bone: 'LeftLowerArm', rotation: [-30, 0, 0] }] });
    const { ok, violations } = await app.run('pose.check_limits', { armatureId: id });
    expect(ok).toBe(false);
    expect(violations[0]).toMatchObject({ in: 'static pose', bone: 'LeftLowerArm', axis: 'x', over: 30, limit: 0 });

    const back = parseProject(serializeProject(app.doc())).state;
    expect(back.objects[id].armature!.bones.find((b) => b.name === 'LeftLowerArm')!.limits!.x).toEqual([0, 150]);

    await app.run('pose.apply_limits', { armatureId: id });
    expect((await app.run('pose.check_limits', { armatureId: id })).ok).toBe(true);
    // In a clip: found with its worst frame, then the keys are corrected.
    await app.run('pose.set', { armatureId: id, frame: 0, items: [{ bone: 'LeftLowerLeg', rotation: [0, 0, 0] }] });
    await app.run('pose.set', { armatureId: id, frame: 10, items: [{ bone: 'LeftLowerLeg', rotation: [-40, 0, 0] }] });
    const clip = await app.run('pose.check_limits', { armatureId: id });
    expect(clip.violations[0]).toMatchObject({ in: 'clip', bone: 'LeftLowerLeg', frame: 10 });
    const active = clip.violations[0].clip;
    expect((await app.run('pose.apply_limits', { armatureId: id, clip: active })).keysChanged).toBe(1);
    expect((await app.run('pose.check_limits', { armatureId: id })).ok).toBe(true);
  });

  it('are set per bone, by preset, freed again; wrong ranges are refused', async () => {
    const { id } = await app.run('armature.create_skeleton', { limits: false, fingers: false });
    expect(armature(id).bones.some((b) => b.limits)).toBe(false);
    await app.run('armature.set_limits', { armatureId: id, preset: 'human', items: [{ bone: 'Head', y: [-10, 10] }] });
    expect(armature(id).bones.find((b) => b.name === 'Head')!.limits!.y).toEqual([-10, 10]);
    expect(armature(id).bones.find((b) => b.name === 'RightLowerLeg')!.limits!.x).toEqual([0, 150]);
    await app.run('armature.set_limits', { armatureId: id, items: [{ bone: 'Head', clear: true }] });
    expect(armature(id).bones.find((b) => b.name === 'Head')!.limits).toBeUndefined();
    await expect(app.run('armature.set_limits', { armatureId: id, items: [{ bone: 'Head', x: [10, -10] }] })).rejects.toThrow(/lower to the higher/);
  });
});

describe('pose.ik', () => {
  it('brings a hand to a point with the elbow towards the pole, keeping the bones as long as they are', async () => {
    const { id } = await app.run('armature.create_skeleton', {});
    const target: Vec3 = [0.35, 1.3, 0.35];
    const upper = gap(app.joint(id, 'LeftUpperArm'), app.joint(id, 'LeftLowerArm'));
    const down = await app.run('pose.ik', { armatureId: id, space: 'world', items: [{ bone: 'LeftHand', target, pole: [0.5, 0.5, 0] }] });
    expect(down.items[0]).toMatchObject({ reached: true, solver: 'two_bone' });
    expect(gap(app.joint(id, 'LeftHand'), target)).toBeLessThan(0.001);
    const low = app.joint(id, 'LeftLowerArm');
    expect(gap(app.joint(id, 'LeftUpperArm'), low)).toBeCloseTo(upper, 5);
    await app.run('pose.ik', { armatureId: id, space: 'world', limits: false, items: [{ bone: 'LeftHand', target, pole: [0.8, 2.5, 0] }] });
    expect(app.joint(id, 'LeftLowerArm')[1]).toBeGreaterThan(low[1] + 0.05);
    expect(gap(app.joint(id, 'LeftHand'), target)).toBeLessThan(0.001);
  });

  it('keeps the knee within its limits and says when a target is too far', async () => {
    const { id } = await app.run('armature.create_skeleton', {});
    const hip = app.joint(id, 'LeftUpperLeg');
    await app.run('pose.ik', { armatureId: id, space: 'world', items: [{ bone: 'LeftFoot', target: [hip[0], 0.4, 0.2], rotation: 'keep' }] });
    expect((await app.run('pose.check_limits', { armatureId: id })).ok).toBe(true);
    expect(app.joint(id, 'LeftLowerLeg')[2]).toBeGreaterThan(0.1);
    expect(gap(app.joint(id, 'LeftFoot'), [hip[0], 0.4, 0.2])).toBeLessThan(0.002);
    const far = await app.run('pose.ik', { armatureId: id, space: 'world', items: [{ bone: 'LeftFoot', target: [hip[0], -2, 0] }] });
    expect(far.items[0]).toMatchObject({ reached: false, tooFar: true });
    expect(far.items[0].error).toBeGreaterThan(1.5);
  });

  it('solves a long chain with FABRIK and with CCD', async () => {
    const { id } = await app.run('armature.create', { name: 'Tail', bones: Array.from({ length: 8 }, (_, i) => ({ name: `T${i}`, ...(i ? { parent: `T${i - 1}`, connected: true } : { head: [0, 0, 0] }), tail: [0, (i + 1) * 0.2, 0.002 * i * i] })) });
    for (const solver of ['fabrik', 'ccd']) {
      const target: Vec3 = [0.6, 0.7, 0.3];
      const { items } = await app.run('pose.ik', { armatureId: id, items: [{ bone: 'T7', end: 'tail', chain: 8, target, solver }] });
      expect(items[0]).toMatchObject({ reached: true, solver });
      expect(gap(app.joint(id, 'T7', 'tail'), target)).toBeLessThan(0.001);
      await app.run('pose.reset', { armatureId: id });
    }
  });

  it('keys one frame, or holds a foot in the world over a range while the body moves', async () => {
    const { id } = await app.run('armature.create_skeleton', { fingers: false });
    await app.run('anim.set_range', { fps: 30, frameCount: 31 });
    await app.run('pose.set', { armatureId: id, frame: 0, items: [{ bone: 'Hips', position: [0, 0, 0] }] });
    await app.run('pose.set', { armatureId: id, frame: 30, items: [{ bone: 'Hips', position: [0, -0.25, 0.1] }] });
    const start = app.joint(id, 'LeftFoot', 'head', 0);
    expect(gap(app.joint(id, 'LeftFoot', 'head', 30), start)).toBeGreaterThan(0.2);
    const before = app.state();
    const params = { armatureId: id, range: [0, 30], items: [{ bone: 'LeftFoot', rotation: 'keep' }, { bone: 'RightFoot', rotation: 'keep' }] };
    await app.run('pose.ik', { ...params, dryRun: true });
    expect(app.state()).toBe(before);
    const report = await app.run('pose.ik', params);
    expect(report.items.map((i: { framesMissed: number }) => i.framesMissed)).toEqual([0, 0]);
    for (const frame of [0, 7, 15, 22, 30]) expect(gap(app.joint(id, 'LeftFoot', 'head', frame), start)).toBeLessThan(0.003);
    // Reduced: far fewer keys than one per frame, bone and side.
    expect(report.keys).toBeLessThan(31 * 6);
    await app.run('history.undo');
    expect(app.state().animation).toEqual(before.animation);
  });
});
