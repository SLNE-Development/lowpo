import { beforeEach, describe, expect, it } from 'vitest';
import { boxObject, stateOf } from '../agent/testing';
import type { ComposeRequest } from '../agent/service';
import { memoryBatch } from '../batch/testing';
import type { SnapshotOptions, SnapshotView } from '../capture/service';
import { serializeProject } from '../project';
import { createAppState, createDoc } from '../state';
import type { AppState, DocState, Services } from '../types';
import { skyColor, toSun } from '../../snapshots/unityLook';
import { commandsById } from './index';
import { runCommand, type CommandContext } from './registry';

const PNG = btoa('png');
let app: AppState;
let disk: ReturnType<typeof memoryBatch>;
let drawn: { state: DocState; views: readonly SnapshotView[]; options: SnapshotOptions }[];
let sheets: ComposeRequest[];

const services = {
  viewport: null,
  exporter: null,
  snapshots: {
    async render(state: DocState, views: readonly SnapshotView[], options: SnapshotOptions) {
      drawn.push({ state, views, options });
      const camera = { position: [0, 0, 5], target: [0, 0, 0], fov: 40 };
      return { pictures: views.map((view) => ({ name: String(view), camera, base64: PNG })), width: options.width, height: options.height, bounds: { min: [0, 0, 0], max: [1, 2, 3] }, triangles: 12, objects: 1, warnings: [] };
    },
  },
  agent: {
    async composeSheet(request: ComposeRequest) {
      sheets.push(request);
      return PNG;
    },
  },
} as unknown as Services;
const ctx: CommandContext = {
  get: () => app,
  set: (update) => {
    app = update(app);
  },
  services,
};
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const run = async (params: unknown = {}): Promise<any> => runCommand(commandsById.get('render.unity_preview')!, ctx, params);

beforeEach(async () => {
  app = createAppState();
  disk = memoryBatch({ 'C:/m/box.lowpo': serializeProject(createDoc('m', stateOf([boxObject('Box', [1, 2, 3], [0, 0, 0]), boxObject('Box_COL', [1, 2, 3], [0, 0, 0])]))) });
  services.batch = disk;
  drawn = [];
  sheets = [];
  await runCommand(commandsById.get('scene.add_primitive')!, ctx, { type: 'cube', name: 'Crate' });
});

describe('render.unity_preview', () => {
  it('draws the document in the light of a URP scene and changes nothing', async () => {
    const before = app;
    expect(await run()).toMatchObject({ image: { base64: PNG }, size: [1, 2, 3], triangles: 12, pictures: [{ name: 'iso', rect: { x: 0, y: 0, width: 960, height: 720 } }], warnings: [] });
    expect(drawn[0].options.unity).toEqual({ sun: [50, 150], intensity: 2, ground: true });
    expect(app).toBe(before);
  });

  it('takes files, leaves out objects and writes a sheet of several views', async () => {
    const result = await run({ file: 'C:/m/box.lowpo', views: ['front', 'left'], hideIds: ['Box_COL'], sun: [30, 0], intensity: 1, ground: false, output: 'C:/out' });
    expect(result).toMatchObject({ files: ['C:/out/box-urp.png'], file: 'C:/m/box.lowpo', pictures: [{ name: 'front' }, { name: 'left' }] });
    expect(result.image).toBeUndefined();
    expect(disk.disk.has('C:/out/box-urp.png')).toBe(true);
    expect(sheets[0].tiles).toHaveLength(2);
    const { state, options } = drawn[0];
    expect(options.unity).toEqual({ sun: [30, 0], intensity: 1, ground: false });
    expect(options.hideIds!.map((id) => state.objects[id].name)).toEqual(['Box_COL']);
  });

  it('says what is wrong with its input', async () => {
    await expect(run({ sun: [120, 0] })).rejects.toThrow();
    await expect(run({ output: 'preview.png' })).rejects.toThrow('absolute path');
  });
});

describe('the light of Unity', () => {
  it('comes from where the rotation of the light says, with x mirrored', () => {
    // A light of a new scene shines along (-0.3214, -0.766, 0.5567) in Unity.
    toSun([50, -30]).forEach((v, i) => expect(v).toBeCloseTo([-0.3214, 0.766, -0.5567][i], 3));
    toSun([90, 0]).forEach((v, i) => expect(v).toBeCloseTo([0, 1, 0][i], 6));
  });

  it('gives the ambient light that Unity computes from its default sky', () => {
    // Cosine weighted mean of the sky around a direction, against Unity's ambient probe for the same light.
    const sun = toSun([50, -30]);
    const ambient = (n: readonly number[]) => {
      const sum = [0, 0, 0];
      let weights = 0;
      const count = 20000;
      for (let i = 0; i < count; i++) {
        const y = 1 - (2 * i + 1) / count;
        const r = Math.sqrt(1 - y * y);
        const turn = i * Math.PI * (3 - Math.sqrt(5));
        const d: [number, number, number] = [Math.cos(turn) * r, y, Math.sin(turn) * r];
        const weight = Math.max(0, d[0] * n[0] + d[1] * n[1] + d[2] * n[2]);
        const color = skyColor(d, sun);
        weights += weight;
        color.forEach((c, k) => (sum[k] += c * weight));
      }
      return sum.map((c) => c / weights);
    };
    // The probe is a smooth fit of the sky (three bands), so it is not met exactly.
    ambient([0, 1, 0]).forEach((v, i) => expect(Math.abs(v - [0.1392, 0.2182, 0.3762][i])).toBeLessThan(0.06));
    ambient([0, -1, 0]).forEach((v, i) => expect(Math.abs(v - [0.1506, 0.1356, 0.1213][i])).toBeLessThan(0.06));
    ambient([0, 0, 1]).forEach((v, i) => expect(Math.abs(v - [0.1884, 0.2347, 0.3083][i])).toBeLessThan(0.06));
  });
});
