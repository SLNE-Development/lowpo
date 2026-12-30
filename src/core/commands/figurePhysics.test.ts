import { describe, expect, it } from 'vitest';
import { animatedState } from '../animation';
import { surfaceOf } from '../cloth/surface';
import type { Vec3 } from '../types';
import { figureApp, type FigureApp } from './figureTesting';

const at = (app: FigureApp, id: string, frame: number) => animatedState(app.state(), frame).objects[id].transform;
const points = (app: FigureApp, id: string, frame: number): Vec3[] => {
  const p = surfaceOf(animatedState(app.state(), frame), [id]).surface.points;
  return Array.from({ length: p.length / 3 }, (_, v) => [p[v * 3], p[v * 3 + 1], p[v * 3 + 2]]);
};
const apart = (a: readonly number[], b: readonly number[]) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);

async function cube(app: FigureApp, name: string, position: Vec3, dimensions: Vec3 = [1, 1, 1], rotation: Vec3 = [0, 0, 0]): Promise<string> {
  return (await app.run('scene.add_primitive', { type: 'cube', name, dimensions, position, rotation })).id;
}

/** A sheet of n x n squares; `flat` lies, else it stands in the XY plane. */
async function sheet(app: FigureApp, name: string, size: number, n: number, flat: boolean, position: Vec3): Promise<string> {
  const id = await cube(app, name, position);
  const positions: number[] = [];
  const faces: number[][] = [];
  for (let j = 0; j <= n; j++) for (let i = 0; i <= n; i++) {
    const [u, v] = [(i / n - 0.5) * size, (j / n - 0.5) * size];
    positions.push(...(flat ? [u, 0, -v] : [u, v, 0]));
    if (i < n && j < n) faces.push([j * (n + 1) + i, j * (n + 1) + i + 1, (j + 1) * (n + 1) + i + 1, (j + 1) * (n + 1) + i]);
  }
  app.put((s) => ({ ...s, objects: { ...s.objects, [id]: { ...s.objects[id], mesh: { positions, faces } } } }));
  return id;
}

describe('physics.drop', () => {
  it('falls as fast as things fall and comes to rest on the floor', async () => {
    const app = figureApp();
    const id = await cube(app, 'Crate', [0, 2, 0]);
    const plan = await app.run('physics.drop', { ids: [id], toFrame: 60, bounce: 0, dryRun: true });
    expect(app.state().animation).toBeUndefined();
    const done = await app.run('physics.drop', { ids: [id], toFrame: 60, bounce: 0 });
    expect(plan.objects).toEqual(done.objects);
    expect(at(app, id, 10).position[1]).toBeCloseTo(2 - 0.5 * 9.81 * (10 / 24) ** 2, 1);
    expect(done.objects[0].position[1]).toBeCloseTo(0.5, 2);
    expect(done.objects[0].restFrame).toBeGreaterThan(12);
    expect(done.objects[0].restFrame).toBeLessThan(30);
    expect(done.warnings).toBeUndefined();
    // One undo step.
    await app.run('history.undo');
    expect(app.state().animation?.tracks[id]).toBeUndefined();
  });

  it('bounces about as high as it should', async () => {
    const app = figureApp();
    const id = await cube(app, 'Ball', [0, 3, 0]);
    await app.run('physics.drop', { ids: [id], toFrame: 40, bounce: 0.6, tolerance: 0 });
    // Lands after 0.71 s = frame 17; the rebound reaches 0.6² of the height.
    const top = Math.max(...Array.from({ length: 20 }, (_, i) => at(app, id, 20 + i).position[1]));
    expect(top - 0.5).toBeGreaterThan(2.5 * 0.36 * 0.85);
    expect(top - 0.5).toBeLessThan(2.5 * 0.36 * 1.1);
  });

  it('stacks, lands on colliders and gives the same result every time', async () => {
    const once = async () => {
      const app = figureApp();
      const table = await cube(app, 'Table', [0, 0.5, 0], [3, 1, 3]);
      const low = await cube(app, 'Low', [0, 1.8, 0], [0.6, 0.6, 0.6]);
      const high = await cube(app, 'High', [0.05, 2.8, 0], [0.4, 0.4, 0.4]);
      const done = await app.run('physics.drop', { ids: [low, high], colliders: [table], toFrame: 90, bounce: 0.1 });
      return done.objects;
    };
    const objects = await once();
    expect(objects[0].position[1]).toBeCloseTo(1.3, 1);
    expect(objects[1].position[1]).toBeCloseTo(1.8, 1);
    expect(objects.every((o: { restFrame: number | null }) => o.restFrame !== null)).toBe(true);
    expect((await once()).map((o: { position: Vec3 }) => o.position)).toEqual(objects.map((o: { position: Vec3 }) => o.position));
  });

  it('tips over from an edge onto a face', async () => {
    const app = figureApp();
    const id = await cube(app, 'Crate', [0, 1.5, 0], [1, 1, 1], [0, 0, 35]);
    const done = await app.run('physics.drop', { ids: [id], toFrame: 96, bounce: 0.2 });
    expect(done.objects[0].position[1]).toBeCloseTo(0.5, 1);
    expect(Math.min(...points(app, id, 96).map((q) => q[1]))).toBeGreaterThan(-0.01);
    expect(done.objects[0].restFrame).not.toBeNull();
  });
});

describe('physics.pendulum', () => {
  it('swings with the period of its length and closes a loop', async () => {
    const app = figureApp();
    const id = await cube(app, 'Lamp', [0, 1, 0], [0.2, 0.2, 0.2]);
    await app.run('anim.set_range', { fps: 24, frameCount: 96 });
    const free = await app.run('physics.pendulum', { ids: [id], pivot: [0, 2, 0], angle: 5, dryRun: true });
    expect(free.period).toBeCloseTo(2 * Math.PI * Math.sqrt(1 / 9.81), 2);
    const done = await app.run('physics.pendulum', { ids: [id], pivot: [0, 2, 0], angle: 30, loop: true });
    expect(done).toMatchObject({ swings: 2, period: 2, toFrame: 96 });
    // Always as far from the pivot; out to 30 degrees on one side, then on the other.
    for (const f of [0, 7, 12, 24, 40]) expect(apart(at(app, id, f).position, [0, 2, 0])).toBeCloseTo(1, 2);
    expect(at(app, id, 0).position[0]).toBeCloseTo(0.5, 3);
    expect(at(app, id, 12).position[0]).toBeCloseTo(0, 2);
    expect(at(app, id, 24).position[0]).toBeCloseTo(-0.5, 2);
    expect(at(app, id, 96).position[0]).toBeCloseTo(0.5, 3);
  });

  it('swings a bone about its head and calms down', async () => {
    const app = figureApp();
    const { id } = await app.run('armature.create_skeleton', { armAngle: 80, fingers: false });
    await app.run('anim.set_range', { fps: 24, frameCount: 120 });
    const head = app.joint(id, 'LeftLowerArm');
    const rest = app.joint(id, 'LeftLowerArm', 'tail');
    const done = await app.run('physics.pendulum', { armatureId: id, bone: 'LeftLowerArm', axis: [1, 0, 0], angle: 30, damping: 1.5 });
    expect(done.bone).toBe('LeftLowerArm');
    expect(apart(app.joint(id, 'LeftLowerArm', 'head', 0), head)).toBeLessThan(1e-4);
    // About +X, so what hangs down goes to -Z.
    expect(app.joint(id, 'LeftLowerArm', 'tail', 0)[2] - rest[2]).toBeLessThan(-0.08);
    expect(apart(app.joint(id, 'LeftLowerArm', 'tail', 119), rest)).toBeLessThan(0.003);
  });
});

describe('physics.rope', () => {
  it('makes a rope that hangs through between two held ends', async () => {
    const app = figureApp();
    await app.run('anim.set_range', { fps: 24, frameCount: 48 });
    const done = await app.run('physics.rope', { points: [[0, 3, 0], [2, 3, 0]], length: 2.6, hold: 'both', name: 'Line', wind: [0, 0, 3] });
    expect(done.bones).toBe(16);
    expect(done.length).toBeCloseTo(2.6, 1);
    // A catenary of 2.6 m over 2 m hangs through by about 0.74 m.
    expect(3 - done.lowest[1]).toBeGreaterThan(0.68);
    expect(3 - done.lowest[1]).toBeLessThan(0.82);
    expect(done.maxDeviation).toBeLessThan(0.02);
    expect(app.state().objects[done.id].skin?.armatureId).toBe(done.armatureId);
    // The skin follows: the middle blows away, both ends are where they were.
    expect(Math.max(...points(app, done.id, 20).map((q) => q[2]))).toBeGreaterThan(0.1);
    for (const f of [0, 20, 47]) {
      const ring = points(app, done.id, f);
      expect(Math.min(...ring.map((q) => apart(q, [0, 3, 0])))).toBeLessThan(0.03);
      expect(Math.min(...ring.map((q) => apart(q, [2, 3, 0])))).toBeLessThan(0.04);
    }
  });

  it('lets a tail drag behind a moving skeleton and leaves the rest of the animation alone', async () => {
    const app = figureApp();
    const { id } = await app.run('armature.create_skeleton', { kind: 'quadruped' });
    await app.run('anim.set_range', { fps: 24, frameCount: 48 });
    await app.run('anim.set_key', { ids: [id], frame: 0, position: [0, 0, 0], interpolation: 'linear' });
    await app.run('anim.set_key', { ids: [id], frame: 24, position: [2, 0, 0], interpolation: 'linear' });
    const done = await app.run('physics.rope', { armatureId: id, bones: ['Tail1'], stiffness: 2 });
    expect(done).toMatchObject({ strands: 1, bones: 5 });
    const lead = (frame: number) => app.joint(id, 'Tail5', 'tail', frame)[0] - app.joint(id, 'Tail1', 'head', frame)[0];
    // Left behind by the start, carried on by the stop, then calm; the root of the tail stays in its joint.
    expect(lead(2)).toBeLessThan(-0.06);
    expect(lead(26)).toBeGreaterThan(0.05);
    expect(Math.abs(lead(47))).toBeLessThan(0.02);
    expect(app.joint(id, 'Tail1', 'head', 6)[0]).toBeCloseTo(0.5, 3);
    expect(app.joint(id, 'Head', 'head', 24)[0]).toBeCloseTo(2, 2);
  });

  it('rests on a collider and refuses a rope that is too short', async () => {
    const app = figureApp();
    const box = await cube(app, 'Box', [1, 1.5, 0], [0.6, 1, 0.6]);
    await app.run('anim.set_range', { fps: 24, frameCount: 60 });
    const done = await app.run('physics.rope', { points: [[-0.5, 2.3, 0], [2.5, 2.3, 0]], hold: 'none', ground: 0, colliders: [box], radius: 0.02 });
    const middle = points(app, done.id, 59).filter((q) => Math.abs(q[0] - 1) < 0.2 && Math.abs(q[2]) < 0.25);
    expect(middle.length).toBeGreaterThan(0);
    expect(Math.min(...middle.map((q) => q[1]))).toBeGreaterThan(1.97);
    await expect(app.run('physics.rope', { points: [[0, 1, 0], [2, 1, 0]], length: 1 })).rejects.toThrow('shorter');
  });
});

describe('physics.cloth', () => {
  it('blows a flag, holds its edge and closes the loop', async () => {
    const app = figureApp();
    const id = await sheet(app, 'Flag', 1, 12, false, [0.5, 2, 0]);
    await app.run('anim.set_range', { fps: 24, frameCount: 48 });
    const params = { id, pin: 'left', wind: [5, 0, 1.5], loop: true };
    const plan = await app.run('physics.cloth', { ...params, dryRun: true });
    expect(app.state().objects[id].skin).toBeUndefined();
    const done = await app.run('physics.cloth', params);
    expect(done.deviation).toEqual(plan.deviation);
    expect(done).toMatchObject({ pinned: 13, bones: 24, vertices: 169, toFrame: 48 });
    expect(done.deviation.mean).toBeLessThan(0.015);
    const [first, half, last] = [0, 24, 48].map((f) => points(app, id, f));
    for (const [v, q] of first.entries()) expect(apart(q, last[v])).toBeLessThan(0.002);
    // It moves, and out of its plane.
    expect(Math.max(...half.map((q, v) => apart(q, first[v])))).toBeGreaterThan(0.03);
    expect(Math.max(...half.map((q) => Math.abs(q[2])))).toBeGreaterThan(0.05);
    for (const q of half.filter((_, v) => v % 13 === 0)) expect(Math.hypot(q[0], q[2])).toBeLessThan(0.05);
  });

  it('lays a cloth over a box', async () => {
    const app = figureApp();
    const box = await cube(app, 'Table', [0, 0.5, 0], [0.8, 1, 0.8]);
    const id = await sheet(app, 'Cloth', 1.6, 16, true, [0, 1.1, 0]);
    await app.run('anim.set_range', { fps: 24, frameCount: 60 });
    const done = await app.run('physics.cloth', { id, pin: 'none', colliders: [box], ground: 0, thickness: 0.02, controlBones: 48 });
    const end = points(app, id, 59);
    const on = end.filter((q) => Math.abs(q[0]) < 0.3 && Math.abs(q[2]) < 0.3);
    expect(on.length).toBeGreaterThan(20);
    for (const q of on) expect(Math.abs(q[1] - 1.02)).toBeLessThan(0.03);
    // The rim hangs down.
    expect(done.lowest[1]).toBeLessThan(0.85);
    expect(done.lowest[1]).toBeGreaterThan(0.3);
  });

  it('follows a holder and says what it cannot simulate', async () => {
    const app = figureApp();
    const pole = await cube(app, 'Pole', [0, 1, 0], [0.05, 2, 0.05]);
    const id = await sheet(app, 'Banner', 1, 8, false, [0.5, 1.5, 0]);
    await app.run('anim.set_range', { fps: 24, frameCount: 25 });
    await app.run('anim.set_key', { ids: [pole], frame: 0, position: [0, 1, 0] });
    await app.run('anim.set_key', { ids: [pole], frame: 24, position: [0, 1, 2] });
    await app.run('physics.cloth', { id, pin: 'left', holder: { object: 'Pole' } });
    const end = points(app, id, 24);
    for (const q of end.filter((_, v) => v % 9 === 0)) expect(q[2]).toBeCloseTo(2, 1);
    expect(end[8][2]).toBeLessThan(2);
    await expect(app.run('physics.cloth', { id })).rejects.toThrow('already moved by an armature');
    await expect(app.run('physics.cloth', { id: pole })).rejects.toThrow('animated itself');
  });
});
