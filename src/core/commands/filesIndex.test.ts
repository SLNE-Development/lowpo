// The index of models: measuring, searching, finding similar ones.
import { afterEach, describe, expect, it } from 'vitest';
import { useJobs } from '../../app/jobs';
import { decodePng } from '../../imaging/png';
import { matchWords, wordsOf } from '../fileJobs/index';
import { measureShape, shapeDistance } from '../fileJobs/measure';
import { createPrimitive } from '../mesh/primitives';
import type { SceneObject, Vec3 } from '../types';
import { fileJobsSetup, testBox, testModel, testState } from './fileJobsTesting';

afterEach(() => useJobs.setState({ jobs: [] }));

/** A seat, four legs and a back; `scale` makes it larger, `turn` turns it about Y in steps of 90 degrees. */
function chair(prefix: string, scale = 1, turned = false, move: Vec3 = [0, 0, 0]): SceneObject[] {
  const part = (name: string, size: Vec3, at: Vec3) => {
    const swap = ([x, y, z]: Vec3): Vec3 => (turned ? [z, y, x] : [x, y, z]);
    return testBox(`${prefix}${name}`, swap(size).map((v) => v * scale) as Vec3, swap(at).map((v, i) => v * scale + move[i]) as Vec3);
  };
  return [
    part('Seat', [0.5, 0.05, 0.5], [0, 0.45, 0]),
    part('Back', [0.5, 0.5, 0.05], [0, 0.7, -0.22]),
    ...[-0.2, 0.2].flatMap((x) => [-0.2, 0.2].map((z) => part(`Leg ${x} ${z}`, [0.05, 0.45, 0.05], [x, 0.22, z]))),
  ];
}
const ball = (name: string): SceneObject => ({ ...testBox(name), mesh: createPrimitive('uv_sphere') });

describe('measuring', () => {
  it('gives size, triangles and area', () => {
    const m = measureShape(testState([testBox('a', [2, 1, 3]), testBox('hidden', [9, 9, 9], [0, 0, 0], { visible: false })]));
    expect(m).toMatchObject({ size: [2, 1, 3], triangles: 12, objects: 1, area: 22 });
  });

  it('recognises the same model moved and divided differently, and similar ones turned and scaled', () => {
    const one = measureShape(testState(chair('a')));
    const moved = measureShape(testState([...chair('b', 1, false, [3, 1, -2])].reverse()));
    expect(moved.hash).toBe(one.hash);
    const large = measureShape(testState(chair('c', 2.5, true)));
    expect(large.hash).not.toBe(one.hash);
    expect(large.radius / one.radius).toBeCloseTo(2.5, 1);
    expect(shapeDistance(one.shape, large.shape)).toBeLessThan(0.06);
    const round = measureShape(testState([ball('ball')]));
    expect(shapeDistance(one.shape, round.shape)).toBeGreaterThan(0.2);
    expect(shapeDistance(one.shape, measureShape(testState([testBox('x')])).shape)).toBeGreaterThan(0.15);
  });
});

describe('words', () => {
  it('ignores case, accents and plural endings', () => {
    expect(wordsOf('OakChair_v2-Größe')).toEqual(['oak', 'chair', 'v2', 'grosse']);
    const entry = { path: '/a/moebel/Holzstuhl_01.lowpo', bytes: 1, modified: 1, materials: ['Dark Wood'], words: ['Lehne'], tags: ['Küche'] };
    expect(matchWords(entry, 'Stühle')).toMatchObject({ where: ['name'] });
    expect(matchWords(entry, 'kuche stuhl')?.where.sort()).toEqual(['name', 'tags']);
    expect(matchWords(entry, 'dark wood')).not.toBeNull();
    expect(matchWords(entry, 'stuhl tisch')).toBeNull();
  });
});

describe('files.index, files.search, files.similar', () => {
  const setup = () =>
    fileJobsSetup({
      'furniture/chair_a.lowpo': testModel(...chair('a')),
      'furniture/chair_copy.lowpo': testModel(...chair('b', 1, false, [5, 0, 0])),
      'furniture/throne.lowpo': testModel(...chair('c', 3, true)),
      'props/ball.lowpo': testModel(ball('Ball')),
      'props/chair_heavy.lowpo': testModel(...Array.from({ length: 200 }, (_, i) => testBox(`p${i}`, [1, 1, 1], [i, 0, 0]))),
    });

  it('reads only what changed and keeps tags', async () => {
    const t = setup();
    expect(await t.run('files.index', { files: ['/art'], tags: ['demo'] })).toMatchObject({ files: 5, read: 5, unchanged: 0, models: 5 });
    expect(await t.run('files.index', { files: ['/art'] })).toMatchObject({ read: 0, unchanged: 5 });
    t.disk.set('/art/props/ball.lowpo', { data: testModel(testBox('Cube')), modified: 7777 });
    t.disk.set('/art/props/broken.lowpo', { data: '{}', modified: 1 });
    t.disk.delete('/art/furniture/throne.lowpo');
    expect(await t.run('files.index', { files: ['/art'], concurrency: 2 })).toMatchObject({ files: 5, read: 2, removed: 1, failed: [{ file: '/art/props/broken.lowpo' }] });
    const { models } = await t.run('files.search', { tag: 'demo', maxTriangles: 12 });
    expect(models).toMatchObject([{ file: '/art/props/ball.lowpo', triangles: 12, size: [1, 1, 1] }]);
    const picture = await decodePng(t.disk.get(models[0].thumbnail)!.data as Uint8Array<ArrayBuffer>);
    expect([picture!.width, picture!.height]).toEqual([160, 160]);
    const alpha = picture!.pixels.filter((_, i) => i % 4 === 3);
    // The cube fills the middle, the corners stay empty.
    expect([alpha[0], alpha[80 * 160 + 80]]).toEqual([0, 255]);
  });

  it('finds chairs under 2,000 triangles', async () => {
    const t = setup();
    await expect(t.run('files.search', { query: 'chair' })).rejects.toThrow('The index is empty');
    const result = await t.run('files.search', { files: ['/art'], query: 'chairs', maxTriangles: 2000 });
    expect(result.models.map((m: { file: string }) => m.file)).toEqual(['/art/furniture/chair_a.lowpo', '/art/furniture/chair_copy.lowpo']);
    expect(await t.run('files.search', { query: ['throne', 'ball'], sort: 'triangles', limit: 1 })).toMatchObject({ found: 2, more: 1, models: [{ file: '/art/props/ball.lowpo' }] });
    expect((await t.run('files.search', { minHeight: 2.5 })).models).toMatchObject([{ file: '/art/furniture/throne.lowpo' }]);
  });

  it('finds duplicates and similar models', async () => {
    const t = setup();
    const to = await t.run('files.similar', { file: '/art/furniture/chair_a.lowpo', files: ['/art'] });
    expect(to.similar).toMatchObject([
      { file: '/art/furniture/chair_copy.lowpo', distance: 0, duplicate: true, scale: 1 },
      { file: '/art/furniture/throne.lowpo', scale: expect.closeTo(3, 1) },
    ]);
    expect((await t.run('files.similar', { file: '/art/furniture/chair_a.lowpo', sameSize: true })).similar).toHaveLength(1);
    const all = await t.run('files.similar', {});
    expect(all.duplicates).toEqual([['/art/furniture/chair_a.lowpo', '/art/furniture/chair_copy.lowpo']]);
    expect(all.similar).toMatchObject([{ files: ['/art/furniture/chair_a.lowpo', '/art/furniture/throne.lowpo'] }]);
  });
});
