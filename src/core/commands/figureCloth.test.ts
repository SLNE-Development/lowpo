import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createImagingService } from '../../imaging/service';
import { decodePng } from '../../imaging/png';
import { memoryBatch } from '../batch/testing';
import { surfaceOf } from '../cloth/surface';
import { meshStats } from '../mesh/polymesh';
import { initModifiers } from '../modifiers/evaluate';
import { posedMesh } from '../rig/skinning';
import { influencesOf } from '../rig/weights';
import type { PolyMesh, SceneObject } from '../types';
import { figureApp, type FigureApp } from './figureTesting';

let app: FigureApp;
let batch: ReturnType<typeof memoryBatch>;
beforeAll(() => initModifiers());
beforeEach(() => {
  batch = memoryBatch();
  app = figureApp({ batch, synchronousJobs: true, imaging: createImagingService() });
});

/** A tube along X from x0 to x1 around the arm, with UVs; closed ones have end faces. */
function sleeve(x0: number, x1: number, radius: (x: number) => number, rings: number, segments: number, closed: boolean): PolyMesh {
  const positions: number[] = [];
  const faces: number[][] = [];
  const uvs: number[][] = [];
  for (let r = 0; r < rings; r++) {
    const x = x0 + ((x1 - x0) * r) / (rings - 1);
    for (let s = 0; s < segments; s++) {
      const a = (s / segments) * 2 * Math.PI;
      positions.push(x, 1.42 + radius(x) * Math.cos(a), radius(x) * Math.sin(a));
    }
  }
  for (let r = 0; r + 1 < rings; r++) for (let s = 0; s < segments; s++) {
    const n = (s + 1) % segments;
    faces.push([r * segments + s, (r + 1) * segments + s, (r + 1) * segments + n, r * segments + n].reverse());
    const [u0, u1, v0, v1] = [r / (rings - 1), (r + 1) / (rings - 1), s / segments, (s + 1) / segments];
    uvs.push([u0, v1, u1, v1, u1, v0, u0, v0]);
  }
  if (closed) {
    const ends = [Array.from({ length: segments }, (_, s) => s), Array.from({ length: segments }, (_, s) => (rings - 1) * segments + s).reverse()];
    for (const end of ends) {
      faces.push(end);
      uvs.push(end.flatMap(() => [0, 0]));
    }
  }
  return { positions, faces, uvs };
}

const object = (name: string, mesh: PolyMesh): SceneObject => ({ id: name, name, visible: true, transform: { position: [0, 0, 0], rotation: [0, 0, 0], scale: [1, 1, 1] }, mesh, modifiers: [], smooth: false, groupId: null, materialId: null });
const add = (name: string, mesh: PolyMesh) => app.put((s) => ({ ...s, objects: { ...s.objects, [name]: object(name, mesh) }, order: [...s.order, name] }));

/** A figure whose body is its left arm: a tube of 4 cm radius from the shoulder to the hand. */
async function arm(): Promise<string> {
  const { id } = await app.run('armature.create_skeleton', { fingers: false });
  add('Body', sleeve(0.2, 0.75, () => 0.04, 56, 24, true));
  await app.run('skin.bind', { ids: ['Body'], armatureId: id, weights: 'automatic' });
  return id;
}
/** Smallest signed distance of the garment to the body, posed. */
const gap = (cloth: string) => {
  const body = surfaceOf(app.state(), ['Body']).surface;
  const s = surfaceOf(app.state(), [cloth]).surface;
  let least = Infinity;
  for (let v = 0; v < s.points.length; v += 3) least = Math.min(least, body.nearest([s.points[v], s.points[v + 1], s.points[v + 2]])!.signed);
  return least;
};

describe('the test arm', () => {
  it('is closed and looks outwards', async () => {
    await arm();
    const stats = meshStats(app.state().objects.Body.mesh);
    expect(stats.faces).toBe(55 * 24 + 2);
    const { surface } = surfaceOf(app.state(), ['Body']);
    expect(surface.nearest([0.4, 1.42, 0])!.signed).toBeLessThan(0);
    expect(surface.winding([0.4, 1.42, 0.001], [0, 1, 0])).toBe(1);
    expect(surface.nearest([0.4, 1.52, 0])!.signed).toBeCloseTo(0.06, 3);
  });
});

describe('cloth.fit', () => {
  it('keeps the minimum distance, only moves vertices, and leaves loose parts loose', async () => {
    await arm();
    // Too tight in the first half, 3 cm loose in the second.
    add('Sleeve', sleeve(0.25, 0.6, (x) => (x < 0.4 ? 0.03 : 0.07), 15, 16, false));
    const before = app.state().objects.Sleeve.mesh;
    expect(gap('Sleeve')).toBeLessThan(-0.009);
    const start = app.state();
    const plan = await app.run('cloth.fit', { ids: ['Sleeve'], body: ['Body'], minDistance: 0.005, dryRun: true });
    expect(app.state()).toBe(start);
    const { clothes } = await app.run('cloth.fit', { ids: ['Sleeve'], body: ['Body'], minDistance: 0.005 });
    expect(clothes).toEqual(plan.clothes);
    expect(clothes[0]).toMatchObject({ tooCloseAfter: 0 });
    expect(clothes[0].tooCloseBefore).toBeGreaterThan(50);
    expect(gap('Sleeve')).toBeGreaterThanOrEqual(0.0049);
    const mesh = app.state().objects.Sleeve.mesh;
    expect(mesh.faces).toBe(before.faces);
    expect(mesh.uvs).toBe(before.uvs);
    // The far end did not move.
    expect(Math.hypot(mesh.positions[(14 * 16) * 3 + 1] - 1.42, mesh.positions[(14 * 16) * 3 + 2])).toBeCloseTo(0.07, 3);
    // No skin comes through the faces either: every body vertex under the sleeve is below it.
    const check = await app.run('skin.transfer_weights', { ids: ['Sleeve'], from: ['Body'] }).then(() => app.run('cloth.check', { ids: ['Sleeve'], body: ['Body'], poses: ['t_pose'] }));
    expect(check.ok).toBe(true);
    await app.run('history.undo');
    await app.run('history.undo');
    expect(app.state().objects.Sleeve.mesh).toBe(before);
  });

  it('pushes a coarse garment out where the body reaches through its faces, and pulls loose parts in', async () => {
    await arm();
    // Four sides: its corners are outside, the middle of its faces is inside the arm.
    add('Box', sleeve(0.3, 0.5, () => 0.05, 2, 4, false));
    await app.run('cloth.fit', { ids: ['Box'], body: ['Body'], minDistance: 0.004, smoothing: 0 });
    const s = surfaceOf(app.state(), ['Box']).surface;
    const body = app.state().objects.Body.mesh.positions;
    for (let v = 0; v < body.length; v += 3) if (body[v] > 0.32 && body[v] < 0.48) expect(s.nearest([body[v], body[v + 1], body[v + 2]])!.signed).toBeLessThan(-0.0035);
    add('Wide', sleeve(0.3, 0.5, () => 0.1, 8, 16, false));
    await app.run('cloth.fit', { ids: ['Wide'], body: ['Body'], minDistance: 0.004, maxDistance: 0.01 });
    const p = app.state().objects.Wide.mesh.positions;
    for (let v = 0; v < p.length; v += 3) expect(Math.hypot(p[v + 1] - 1.42, p[v + 2])).toBeLessThan(0.0525);
  });

  it('refuses a body without faces', async () => {
    const id = await arm();
    await expect(app.run('cloth.fit', { ids: ['Body'], body: [id] })).rejects.toThrow(/no faces/);
  });
});

describe('skin.transfer_weights and cloth.check', () => {
  it('takes over the weights, so the garment moves with the arm; finds rigid clothes that do not', async () => {
    const id = await arm();
    add('Sleeve', sleeve(0.25, 0.65, () => 0.046, 41, 24, false));
    const report = await app.run('skin.transfer_weights', { ids: ['Sleeve'], from: ['Body'] });
    expect(report.meshes[0]).toMatchObject({ weighted: 41 * 24, withoutSkin: 0 });
    const sleeveObject = app.state().objects.Sleeve;
    expect(sleeveObject.skin?.armatureId).toBe(id);
    expect(sleeveObject.parentId).toBe(id);
    for (const v of [0, 500, 900]) expect(influencesOf(sleeveObject.mesh.weights!, v).reduce((a, [, w]) => a + w, 0)).toBeCloseTo(1, 6);
    const elbow = app.joint(id, 'LeftLowerArm');
    expect(elbow[0]).toBeGreaterThan(0.4);

    const good = await app.run('cloth.check', { ids: ['Sleeve'], body: ['Body'], poses: ['arms_down', 'arms_up', 'arms_forward', 'twist_left'], tolerance: 0.003 });
    expect(good).toMatchObject({ ok: true, posesChecked: 4 });
    expect(good.coveredVertices).toBeGreaterThan(600);

    // The same garment on the upper arm only: bending the elbow drives the skin through it.
    await app.run('skin.transfer_weights', { ids: ['Sleeve'], from: ['Body'], rigidBone: 'LeftUpperArm' });
    await app.run('pose.set', { armatureId: id, items: [{ bone: 'LeftLowerArm', rotation: [70, 0, 0] }] });
    await app.run('pose.save', { armatureId: id, name: 'Bent' });
    await app.run('pose.reset', { armatureId: id });
    const before = app.state();
    const bad = await app.run('cloth.check', { ids: ['Sleeve'], body: ['Body'], poses: ['t_pose', 'Bent'] });
    expect(app.state()).toBe(before);
    expect(bad.ok).toBe(false);
    expect(bad.poses).toHaveLength(1);
    expect(bad.poses[0].pose).toBe('Bent');
    expect(bad.maxDepth).toBeGreaterThan(0.02);
    const spot = bad.poses[0].spots[0];
    expect(spot).toMatchObject({ garment: 'Sleeve', bone: 'LeftLowerArm' });
    // The place is beyond the elbow, in front of the sleeve.
    expect(spot.position[0]).toBeGreaterThan(elbow[0] - 0.05);
  });

  it('checks the frames of a clip', async () => {
    const id = await arm();
    add('Sleeve', sleeve(0.25, 0.65, () => 0.046, 41, 24, false));
    await app.run('skin.transfer_weights', { ids: ['Sleeve'], from: ['Body'], rigidBone: 'LeftUpperArm' });
    await app.run('anim.set_range', { frameCount: 21 });
    await app.run('pose.set', { armatureId: id, frame: 0, items: [{ bone: 'LeftLowerArm', rotation: [0, 0, 0] }] });
    await app.run('pose.set', { armatureId: id, frame: 20, items: [{ bone: 'LeftLowerArm', rotation: [80, 0, 0] }] });
    const { poses, posesChecked } = await app.run('cloth.check', { ids: ['Sleeve'], body: ['Body'], poses: [], clips: ['Animation'], step: 5 });
    expect(posesChecked).toBe(5);
    expect(poses.map((p: { frame: number }) => p.frame).sort((a: number, b: number) => a - b)).toEqual([5, 10, 15, 20]);
    expect(poses[0].maxDepth).toBeGreaterThan(0.03);
  });
});

describe('cloth.hidden_skin', () => {
  const cover = async () => {
    const id = await arm();
    add('Sleeve', sleeve(0.3, 0.6, () => 0.045, 31, 24, false));
    await app.run('skin.transfer_weights', { ids: ['Sleeve'], from: ['Body'] });
    return id;
  };
  const xOf = (f: number) => {
    const { positions, faces } = app.state().objects.Body.mesh;
    return faces[f].map((v) => positions[v * 3]);
  };
  const numbers = (text: string) => text.split(',').flatMap((r) => { const [a, b = a] = r.split('-').map(Number); return Array.from({ length: b - a + 1 }, (_, i) => a + i); });

  it('finds the faces under the sleeve, away from its hems', async () => {
    await cover();
    const { hidden, faces, share } = await app.run('cloth.hidden_skin', { body: 'Body', ids: ['Sleeve'], margin: 0.02, saveTo: 'C:/skin.json' });
    expect(hidden).toBeGreaterThan(300);
    expect(share).toBeGreaterThan(0.25);
    expect(share).toBeLessThan(0.55);
    for (const f of numbers(faces)) for (const x of xOf(f)) {
      expect(x).toBeGreaterThan(0.319);
      expect(x).toBeLessThan(0.581);
    }
    expect(JSON.parse(batch.disk.get('C:/skin.json')!.data as string).faces).toHaveLength(hidden);
  });

  it('marks them with a material, selects them, and deletes them with everything else kept', async () => {
    const id = await cover();
    const { hidden, materialId } = await app.run('cloth.hidden_skin', { body: 'Body', ids: ['Sleeve'], output: 'material' });
    const count = () => app.state().objects.Body.mesh.faceMaterials!.filter((m) => m === materialId).length;
    expect(count()).toBe(hidden);
    // Again: the same material, not a second one.
    expect((await app.run('cloth.hidden_skin', { body: 'Body', ids: ['Sleeve'], output: 'material', margin: 0.05 })).materialId).toBe(materialId);
    expect(count()).toBeLessThan(hidden);

    await app.run('cloth.hidden_skin', { body: 'Body', ids: ['Sleeve'], output: 'select' });
    expect(app.state().edit).toMatchObject({ objectId: 'Body', elementMode: 'face' });
    expect(app.state().edit!.faces).toHaveLength(hidden);
    await app.run('edit.exit');

    const before = app.state().objects.Body.mesh;
    await app.run('cloth.hidden_skin', { body: 'Body', ids: ['Sleeve'], output: 'delete' });
    const mesh = app.state().objects.Body.mesh;
    expect(mesh.faces).toHaveLength(before.faces.length - hidden);
    expect(mesh.uvs).toHaveLength(mesh.faces.length);
    expect(mesh.weights!.vertices).toHaveLength(mesh.positions.length / 3);
    // It still moves with the skeleton.
    await app.run('pose.apply', { armatureId: id, name: 'arms_up' });
    const y = posedMesh(app.state(), 'Body').positions.filter((_, i) => i % 3 === 1);
    expect(Math.max(...y)).toBeGreaterThan(1.7);
  });

  it('writes a mask over the UVs', async () => {
    await cover();
    const { textureId, whitePixels, share } = await app.run('cloth.hidden_skin', { body: 'Body', ids: ['Sleeve'], output: 'mask', maskSize: 128 });
    const image = (await decodePng(new Uint8Array(Buffer.from(app.state().textures[textureId].data, 'base64'))))!;
    let white = 0;
    for (let i = 0; i < image.pixels.length; i += 4) if (image.pixels[i] === 255) white++;
    expect(white).toBe(whitePixels);
    // The side of the tube fills the whole square, its middle is under the sleeve.
    expect(white / (128 * 128)).toBeCloseTo(share, 1);
    expect(image.pixels[(64 * 128 + 58) * 4]).toBe(255);
    expect(image.pixels[(64 * 128 + 5) * 4]).toBe(0);
  });

  it('only counts what stays hidden in the poses too, and nothing under a wide open skirt', async () => {
    const id = await cover();
    const rest = await app.run('cloth.hidden_skin', { body: 'Body', ids: ['Sleeve'] });
    // A garment that stays on the upper arm uncovers the lower arm when the elbow bends.
    await app.run('skin.transfer_weights', { ids: ['Sleeve'], from: ['Body'], rigidBone: 'LeftUpperArm' });
    await app.run('pose.set', { armatureId: id, items: [{ bone: 'LeftLowerArm', rotation: [90, 0, 0] }] });
    await app.run('pose.save', { armatureId: id, name: 'Bent' });
    const bent = await app.run('cloth.hidden_skin', { body: 'Body', ids: ['Sleeve'], poses: ['Bent'] });
    expect(bent.hidden).toBeLessThan(rest.hidden * 0.85);
    expect(bent.shapesChecked).toBe(2);
    add('Skirt', sleeve(0.35, 0.5, () => 0.2, 4, 24, false));
    await app.run('pose.reset', { armatureId: id });
    expect((await app.run('cloth.hidden_skin', { body: 'Body', ids: ['Skirt'] })).hidden).toBe(0);
  });
});
