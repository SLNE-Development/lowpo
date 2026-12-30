import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { AgentToolsService, ComposeRequest } from '../agent/service';
import { initModifiers } from '../modifiers/evaluate';
import type { SnapshotOptions, SnapshotService } from '../capture/service';
import type { DocState, ScreenshotCamera, Vec3 } from '../types';
import { addBoxPerson, figureApp, type FigureApp } from './figureTesting';

let app: FigureApp;
type Camera = Required<ScreenshotCamera>;
let shots: { state: DocState; views: Camera[]; options: SnapshotOptions }[];
let sheets: ComposeRequest[];
const snapshots: SnapshotService = {
  render: async (state, views, options) => {
    shots.push({ state, views: views as Camera[], options });
    return { pictures: views.map((camera, i) => ({ name: `${i}`, camera: camera as Camera, base64: `P${shots.length}.${i}` })), width: options.width, height: options.height, bounds: null, triangles: 0, objects: 0, warnings: [] };
  },
  pick: async () => [],
};
const written: string[] = [];
const agent: AgentToolsService = {
  composeSheet: async (request) => {
    sheets.push(request);
    return 'SHEET';
  },
  writePng: async (path) => void written.push(path),
};
beforeAll(() => initModifiers());
beforeEach(() => {
  shots = [];
  sheets = [];
  app = figureApp({ snapshots, agent, synchronousJobs: true });
});

const FRAMES = 24;
/** Where the ankle is in a walk on the spot at 1 m/s: half the cycle on the ground going back, half in the air. */
function ankle(phase: number, x: number, y: number, slip = 0): Vec3 {
  const t = ((phase % 1) + 1) % 1;
  const length = 0.5;
  if (t < 0.5) return [x, y, length / 2 - t * 2 * length + (t > 0.25 ? slip * (t - 0.25) * 4 : 0)];
  const s = (t - 0.5) * 2;
  return [x, y + 0.12 * Math.sin(Math.PI * s), -length / 2 + slip * (1 - s) + length * (0.5 - 0.5 * Math.cos(Math.PI * s))];
}

/** A figure that walks on the spot, keyed with inverse kinematics on every frame. */
async function walker(slip = 0, frames = FRAMES): Promise<string> {
  // The feet stay level in the air too, which is beyond the limits of an ankle.
  const { id } = await app.run('armature.create_skeleton', { fingers: false, limits: false });
  await app.run('anim.set_range', { fps: 24, frameCount: frames });
  await app.run('pose.set', { armatureId: id, frame: 0, items: [{ bone: 'Hips', position: [0, -0.08, 0] }] });
  const [lx, ly] = app.joint(id, 'LeftFoot');
  const path = (shift: number, x: number) => Array.from({ length: frames + 1 }, (_, frame) => ({ frame, position: ankle(frame / FRAMES + shift, x, ly, slip) }));
  await app.run('pose.ik', {
    armatureId: id, space: 'world', range: [0, frames], limits: false,
    items: [{ bone: 'LeftFoot', target: path(0, lx), rotation: 'keep' }, { bone: 'RightFoot', target: path(0.5, -lx), rotation: 'keep' }],
  });
  return id;
}

describe('clip.check', () => {
  it('finds nothing wrong with a clean walk on the spot and tells how fast it goes', async () => {
    const id = await walker();
    const before = app.state();
    const report = await app.run('clip.check', { armatureId: id });
    expect(app.state()).toBe(before);
    expect(report.issues).toEqual([]);
    expect(report.clips[0]).toMatchObject({ onTheSpot: true });
    // Half a meter back in half a second.
    expect(report.clips[0].groundSpeed[1]).toBeCloseTo(-1, 1);
  });

  it('finds a foot that slides while it stands, with its distance', async () => {
    const id = await walker(-0.15);
    const { issues, ok } = await app.run('clip.check', { armatureId: id, speed: [0, -1] });
    expect(ok).toBe(false);
    const slides = issues.filter((i: { kind: string }) => i.kind === 'foot_slide');
    expect(new Set(slides.map((i: { bone: string }) => i.bone))).toEqual(new Set(['LeftFoot', 'RightFoot']));
    expect(slides[0].distance).toBeGreaterThan(0.08);
    expect(slides[0].distance).toBeLessThan(0.16);
  });

  it('finds the jump of a loop that does not close, and a doubled last frame', async () => {
    const id = await walker();
    // Cut in the middle of the step.
    await app.run('anim.set_range', { frameCount: 13 });
    const cut = await app.run('clip.check', { armatureId: id });
    expect(cut.counts.loop_jump).toBeGreaterThan(1);
    expect(cut.issues.find((i: { kind: string }) => i.kind === 'loop_jump').distance).toBeGreaterThan(0.2);
    expect((await app.run('clip.check', { armatureId: id, loop: false })).counts.loop_jump).toBeUndefined();
    await app.run('anim.set_range', { frameCount: FRAMES + 1 });
    expect((await app.run('clip.check', { armatureId: id })).counts).toEqual({ duplicate_end: 1 });
  });

  it('finds a body below the ground, in an obstacle and in itself', async () => {
    const ids = await addBoxPerson(app);
    const { id } = await app.run('armature.create_skeleton', { fitTo: ids, fingers: false, name: 'Human' });
    const bones: Record<string, string> = { LegL: 'LeftUpperLeg', LegR: 'RightUpperLeg', FootL: 'LeftFoot', FootR: 'RightFoot', Trunk: 'Chest', ArmL: 'LeftUpperArm', ArmR: 'RightUpperArm', Neck: 'Neck', Head: 'Head' };
    await app.run('skin.bind', { ids, armatureId: id });
    for (const mesh of ids) await app.run('skin.set_weights', { id: mesh, items: [{ vertices: [0, 1, 2, 3, 4, 5, 6, 7], influences: [{ bone: bones[app.state().objects[mesh].name], weight: 1 }] }] });
    await app.run('anim.set_range', { fps: 24, frameCount: 11 });
    await app.run('pose.set', { armatureId: id, frame: 0, items: [{ bone: 'LeftUpperArm', rotation: [0, 0, 0] }, { bone: 'Hips', position: [0, 0, 0] }] });
    await app.run('pose.set', { armatureId: id, frame: 10, items: [{ bone: 'LeftUpperArm', rotation: [0, 0, 0] }, { bone: 'Hips', position: [0, -0.1, 0] }] });
    const sunk = await app.run('clip.check', { armatureId: id, loop: false, step: 5 });
    const below = sunk.issues.find((i: { kind: string }) => i.kind === 'below_ground');
    expect(below.depth).toBeCloseTo(0.1, 2);
    expect(below.frame).toBe(10);

    const wall = await app.run('scene.add_primitive', { type: 'cube', name: 'Wall', dimensions: [0.3, 3, 1], position: [0.85, 1.5, 0] });
    const hit = await app.run('clip.check', { armatureId: id, loop: false, step: 5, obstacles: [wall.id] });
    expect(hit.issues.find((i: { kind: string }) => i.kind === 'penetration')).toMatchObject({ obstacle: 'Wall', bone: 'LeftUpperArm' });

    // The arm swings down into the trunk and the leg.
    await app.run('pose.set', { armatureId: id, frame: 10, items: [{ bone: 'LeftUpperArm', rotation: [0, 0, -100] }] });
    const self = await app.run('clip.check', { armatureId: id, loop: false, step: 5 });
    expect(self.counts.self_penetration).toBeGreaterThan(0);
    expect(self.issues.find((i: { kind: string }) => i.kind === 'self_penetration').frame).toBe(10);
    expect((await app.run('clip.check', { armatureId: id, loop: false, step: 5, self: false })).counts.self_penetration).toBeUndefined();
  });
});

describe('clip.sheet', () => {
  it('puts frames side by side with the paths of hands and feet, one camera per view', async () => {
    const id = await walker();
    const report = await app.run('clip.sheet', { armatureId: id, views: ['left', 'front'], count: 6 });
    expect(report.frames).toEqual([0, 5, 9, 14, 18, 23]);
    // Only bones: nothing to render, they are drawn as lines.
    expect(shots).toHaveLength(0);
    expect(sheets[0].tiles).toHaveLength(12);
    const box = (await app.run('scene.add_primitive', { type: 'cube', name: 'Door' })).id;
    await app.run('clip.sheet', { armatureId: id, views: ['left', 'front'], count: 6, ids: [box] });
    // One call per frame, the same two cameras in all of them.
    expect(shots).toHaveLength(6);
    expect(shots.every((s) => JSON.stringify(s.views) === JSON.stringify(shots[0].views))).toBe(true);
    expect(shots[0].options.onlyIds).toEqual([box]);
    // Seen from its left side: the camera stands at +X.
    expect(shots[0].views[0].position[0]).toBeGreaterThan(2);
    expect(shots[0].views[1].position[2]).toBeGreaterThan(2);
    // Rows are views, columns are frames.
    expect(sheets[1].tiles.map((t) => t.base64).slice(5, 8)).toEqual(['P6.0', 'P1.1', 'P2.1']);
    const [tile, second] = sheets[0].tiles;
    expect(tile.label).toBe('left | 0');
    // Four paths and the bones, all inside the picture.
    const paths = tile.lines!.filter((l) => l.dots);
    expect(paths).toHaveLength(4);
    for (const line of tile.lines!) for (const [x, y] of line.points) {
      expect(x).toBeGreaterThanOrEqual(tile.image.x);
      expect(x).toBeLessThanOrEqual(tile.image.x + tile.image.width);
      expect(y).toBeGreaterThanOrEqual(tile.image.y);
      expect(y).toBeLessThanOrEqual(tile.image.y + tile.image.height);
    }
    expect(paths[2].dots![0][0] - tile.image.x).not.toBeCloseTo(second.lines!.filter((l) => l.dots)[2].dots![0][0] - second.image.x, 0);
    const foot = report.paths.find((q: { bone: string }) => q.bone === 'LeftFoot');
    expect(foot.highest - foot.lowest).toBeCloseTo(0.12, 1);
    expect(foot.length).toBeGreaterThan(0.95);

    await app.run('clip.sheet', { armatureId: id, frames: [3], views: ['top'], track: ['Head'], saveTo: 'C:/walk.png' });
    expect(written).toContain('C:/walk.png');
    await expect(app.run('clip.sheet', { armatureId: id, saveTo: 'C:/walk.jpg' })).rejects.toThrow(/\.png/);
  });
});
