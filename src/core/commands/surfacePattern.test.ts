import { writeFileSync } from 'node:fs';
import { beforeEach, describe, expect, it } from 'vitest';
import { patternKinds } from '../surface/patterns';
import { testEditor } from '../surface/testing';

let editor: ReturnType<typeof testEditor>;
beforeEach(() => {
  editor = testEditor();
});

describe('texture.generate_pattern', () => {
  it.each(patternKinds)('%s tiles without a seam, with matching maps', async (kind) => {
    const result = await editor.run('texture.generate_pattern', { kind, size: 256 });
    const check = await editor.run('texture.check_tiling', { materialId: result.materialId, preview: process.env.PATTERN_DIR !== undefined });
    // To look at them: PATTERN_DIR=<folder>.
    if (process.env.PATTERN_DIR) writeFileSync(`${process.env.PATTERN_DIR}/${kind}.png`, Buffer.from(check.image.base64, 'base64'));
    expect(check.tiles).toBe(true);
    const normal = await editor.pixels(result.textureIds.normal);
    const sum = [0, 0, 0];
    let varied = 0;
    for (let i = 0; i < normal.pixels.length; i += 4) {
      const n = [0, 1, 2].map((k) => (normal.pixels[i + k] / 255) * 2 - 1);
      expect(Math.abs(Math.hypot(...n) - 1)).toBeLessThan(0.02);
      n.forEach((x, k) => (sum[k] += x));
      if (Math.hypot(n[0], n[1]) > 0.03) varied++;
    }
    // Slopes of a surface that repeats cancel out; there is some relief.
    const count = normal.pixels.length / 4;
    expect(Math.abs(sum[0] / count)).toBeLessThan(0.03);
    expect(Math.abs(sum[1] / count)).toBeLessThan(0.03);
    expect(varied / count).toBeGreaterThan(0.005);
    const other = await editor.pixels(result.textureIds.roughness);
    expect(new Set(other.pixels).size).toBeGreaterThan(4);
  });

  it('is the same for the same seed and different for another, and is assigned in one step', async () => {
    const { id } = await editor.run('scene.add_primitive', { type: 'cube' });
    const steps = editor.undoSteps();
    const dry = await editor.run('texture.generate_pattern', { kind: 'brick', size: 64, dryRun: true });
    expect(dry).toMatchObject({ metersPerTile: 1, pixelsPerMeter: 64 });
    expect(editor.undoSteps()).toBe(steps);
    const a = await editor.run('texture.generate_pattern', { kind: 'brick', size: 64, ids: [id] });
    expect(editor.undoSteps()).toBe(steps + 1);
    expect(editor.state().objects[id].materialId).toBe(a.materialId);
    const b = await editor.run('texture.generate_pattern', { kind: 'brick', size: 64 });
    const c = await editor.run('texture.generate_pattern', { kind: 'brick', size: 64, seed: 2 });
    const data = (r: { textureIds: { baseColor: string } }) => editor.state().textures[r.textureIds.baseColor].data;
    expect(data(b)).toBe(data(a));
    expect(data(c)).not.toBe(data(a));
  });

  it('takes colours: joints and bricks', async () => {
    const result = await editor.run('texture.generate_pattern', { kind: 'brick', size: 256, colors: ['#ff0000', '#0000ff'], variation: 0 });
    const { pixels } = await editor.pixels(result.textureIds.baseColor);
    const at = (x: number, y: number) => [...pixels.slice((y * 256 + x) * 4, (y * 256 + x) * 4 + 3)];
    // Rows of 32 pixels, bricks of 64: the middle of a brick, and the joint between two rows.
    expect(at(32, 16)[0]).toBeGreaterThan(230);
    expect(at(32, 16)[2]).toBeLessThan(20);
    expect(at(32, 0)[2]).toBeGreaterThan(200);
    await expect(editor.run('texture.generate_pattern', { kind: 'brick', colors: ['#ff0000', '#ff0000', '#ff0000'] })).rejects.toThrow('2 colours');
  });
});

describe('texture.check_tiling', () => {
  it('finds seams, spots, drift and copies', async () => {
    const wave = (x: number) => 128 + 60 * Math.sin((x / 64) * 2 * Math.PI);
    await editor.texture('good', 64, 64, (x, y) => [wave(x), wave(y), 100]);
    expect(await editor.run('texture.check_tiling', { textureId: 'good' })).toMatchObject({ tiles: true });
    await editor.texture('ramp', 64, 64, (x) => [x * 3, x * 3, x * 3]);
    const ramp = await editor.run('texture.check_tiling', { textureId: 'ramp' });
    expect(ramp.tiles).toBe(false);
    expect(ramp.seams.map((s: { visible: boolean }) => s.visible)).toEqual([true, false]);
    expect(ramp.drift.across).toBeGreaterThan(0.4);
    expect(ramp.drift.down).toBe(0);
    await editor.texture('spot', 64, 64, (x, y) => (Math.hypot(x - 20, y - 44) < 4 ? [250, 250, 250] : [90, 90, 90]));
    expect((await editor.run('texture.check_tiling', { textureId: 'spot' })).spots[0]).toMatchObject({ x: 20, y: 44 });
    await editor.texture('copies', 64, 64, (x, y) => [((x % 32) * 7) ^ (y * 3), 50, 50]);
    expect((await editor.run('texture.check_tiling', { textureId: 'copies' })).copies).toEqual([2, 1]);
    const preview = await editor.run('texture.check_tiling', { textureId: 'good', preview: true });
    expect(preview.image.mimeType).toBe('image/png');
  });
});
