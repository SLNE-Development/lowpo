// The image.* commands with a renderer that only notes what it was asked for: which models, views, marks and files.
import { beforeEach, describe, expect, it } from 'vitest';
import { boxObject, quadObject, stateOf } from '../agent/testing';
import type { ComposeRequest } from '../agent/service';
import { memoryBatch } from '../batch/testing';
import { resolveViews } from '../capture/cameras';
import type { SnapshotOptions, SnapshotService, SnapshotView } from '../capture/service';
import { modelSoup } from '../capture/soup';
import type { JobInit, JobService } from '../jobs';
import { serializeProject } from '../project';
import { activeDoc, createAppState, createDoc } from '../state';
import type { AppState, DocState, ScreenshotOptions } from '../types';
import { commands } from './index';
import { type AnyCommand, type CommandContext } from './registry';
import { runCommandOn } from './targeting';

const byId = new Map<string, AnyCommand>(commands.map((c) => [c.id, c]));
const PNG = btoa('png');

const project = (state: DocState) => serializeProject(createDoc('m', state));
const small = stateOf([boxObject('Small', [1, 2, 3], [0, 0, 0])]);
const large = stateOf([boxObject('Large', [10, 4, 6], [0, 0, 0]), boxObject('Top', [1, 1, 1], [0, 4, 0])]);

let app: AppState;
let batch: ReturnType<typeof memoryBatch>;
let drawn: { state: DocState; views: readonly SnapshotView[]; options: SnapshotOptions }[];
let sheets: ComposeRequest[];
let shots: ScreenshotOptions[];
let jobs: { init: JobInit; steps: number[]; result?: unknown; error?: unknown; cancelled?: boolean }[];

const snapshots: SnapshotService = {
  async render(state, views, options) {
    drawn.push({ state, views, options });
    const soup = modelSoup(state);
    const bounds = soup.bounds ?? { min: [0, 0, 0] as [number, number, number], max: [1, 1, 1] as [number, number, number] };
    const { cameras, warnings } = resolveViews(views, soup, { bounds, aspect: options.width / options.height });
    const pictures = cameras.map(({ name, camera }) => ({ name, camera, base64: options.output === 'pixels' ? '' : PNG, ...(options.output === 'pixels' ? { pixels: new Uint8ClampedArray(options.width * options.height * 4) } : {}) }));
    return { pictures, width: options.width, height: options.height, bounds: soup.bounds, triangles: soup.count, objects: soup.objects.length, warnings };
  },
  async pick(_state, cameras, { width, height }) {
    return cameras.map(() => ({ ids: new Uint32Array(width * height), colors: new Uint8ClampedArray(width * height * 4) }));
  },
};

const jobService = {
  start(init: JobInit) {
    const job: (typeof jobs)[number] = { init, steps: [] };
    jobs.push(job);
    return {
      id: `job-${jobs.length}`,
      update() {},
      progress: (done: number) => void job.steps.push(done),
      finish: (result: unknown) => void (job.result = result),
      fail: (error: unknown) => void (job.error = error),
      cancelled: () => void (job.cancelled = true),
    };
  },
} as unknown as JobService;

function context(): CommandContext {
  return {
    get: () => app,
    set: (update) => {
      app = update(app);
    },
    services: {
      viewport: {
        async screenshot(opts: ScreenshotOptions) {
          shots.push(opts);
          return { base64: PNG, width: opts.width, height: opts.height, backend: 'webgl2', views: [{ cameraPosition: [1, 1, 1], cameraTarget: [0, 0, 0], fov: 40 }] };
        },
      } as never,
      exporter: null,
      agent: {
        async composeSheet(request) {
          sheets.push(request);
          return PNG;
        },
        async writePng() {},
      },
      batch,
      snapshots,
      jobs: jobService,
    },
  };
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const run = (id: string, params: unknown = {}, documentId?: string): Promise<any> => runCommandOn(byId.get(id)!, context(), params, documentId);

beforeEach(() => {
  app = createAppState();
  batch = memoryBatch({ 'C:/m/large.lowpo': project(large), 'C:/m/small.lowpo': project(small), 'C:/m/sub/broken.lowpo': 'no json', 'C:/m/readme.txt': 'x' });
  drawn = [];
  sheets = [];
  shots = [];
  jobs = [];
});

describe('image.contact_sheet', () => {
  it('shows a folder with names, sizes and triangles, and says what it could not read', async () => {
    const before = app;
    const result = await run('image.contact_sheet', { files: ['C:/m'], views: ['front', 'iso'], culling: 'back', output: 'C:/out' });
    expect(result).toMatchObject({ models: 3, sheets: 1, files: ['C:/out/contact-sheet.png'], warnings: [] });
    expect(result.failed).toEqual([{ file: 'C:/m/sub/broken.lowpo', error: expect.any(String) }]);
    expect(result.image).toBeUndefined();
    expect(batch.disk.has('C:/out/contact-sheet.png')).toBe(true);
    expect(sheets[0].tiles.map((t) => t.label.split('\n')).slice(0, 4)).toEqual([
      ['large', '10.0 × 5.00 × 6.00 m | 24 tris'],
      ['large', '10.0 × 5.00 × 6.00 m | 24 tris'],
      ['small', '1.00 × 2.00 × 3.00 m | 12 tris'],
      ['small', '1.00 × 2.00 × 3.00 m | 12 tris'],
    ]);
    expect(sheets[0].tiles.at(-1)!.base64).toBeNull();
    expect(drawn.map((d) => d.options.culling)).toEqual(['back', 'back']);
    // No tab was opened or changed.
    expect(app).toBe(before);
    expect(jobs[0]).toMatchObject({ init: { total: 3 }, steps: [0, 1, 2, 3], result: { models: 3 } });
  });

  it('splits many models over sheets and returns the first without output', async () => {
    const result = await run('image.contact_sheet', { files: ['C:/m/*.lowpo'], columns: 1, rows: 1 });
    expect(result).toMatchObject({ sheets: 2, image: { base64: PNG }, note: expect.stringContaining('only the first') });
    await run('image.contact_sheet', { files: ['C:/m/*.lowpo'], columns: 1, rows: 1, output: 'C:/out/all.png' });
    expect([...batch.disk.keys()].filter((p) => p.startsWith('C:/out'))).toEqual(['C:/out/all-1.png', 'C:/out/all-2.png']);
  });

  it('shows open documents without switching tabs', async () => {
    const other = createDoc('Other', small);
    app = { ...app, docs: { ...app.docs, [other.id]: other }, docOrder: [...app.docOrder, other.id] };
    const active = app.activeDocId;
    await run('image.contact_sheet', { documents: [other.id] });
    expect(drawn[0].state).toBe(small);
    await run('image.contact_sheet', {}, other.id);
    expect(drawn[1].state).toBe(small);
    expect(app.activeDocId).toBe(active);
  });

  it('runs in the background and can be cancelled', async () => {
    const result = await run('image.contact_sheet', { files: ['C:/m/*.lowpo'], async: true });
    expect(result).toEqual({ jobId: 'job-1', total: 2 });
    jobs[0].init.cancel!();
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(jobs[0].cancelled).toBe(true);
    expect(sheets).toHaveLength(0);
  });

  it('explains wrong input', async () => {
    await expect(run('image.contact_sheet', { files: ['m'] })).rejects.toThrow('"m" is not an absolute path');
    await expect(run('image.contact_sheet', { files: ['C:/m/*.obj'] })).rejects.toThrow('No model files');
    await expect(run('image.contact_sheet', { files: ['C:/m/sub'] })).rejects.toThrow('None of the 1 models could be drawn');
    await expect(run('image.contact_sheet', { output: 'out' })).rejects.toThrow('output must be an absolute path');
    await expect(run('image.contact_sheet', { output: 'C:/out.jpg' })).rejects.toThrow('.png');
  });
});

describe('image.findings', () => {
  const triangles = [0, 0, 0, 0, 0, 1, 1, 0, 0];
  const finding = (over: object = {}) => ({ file: 'small.lowpo', rule: 'coplanar', severity: 'high', position: [0, 1, 0], ...over });

  it('draws the worst findings of a report, each file read once', async () => {
    const camera = { position: [5, 5, 5], target: [0, 0, 0], fov: 35 };
    batch.disk.set('C:/m/check.json', {
      data: JSON.stringify({ findings: [finding({ severity: 'low', area: 50 }), finding({ area: 2, triangles, camera }), finding({ file: 'large.lowpo', area: 9, triangles }), finding({ rule: 'uv', severity: 'medium' })] }),
      modified: 1,
    });
    const result = await run('image.findings', { report: 'C:/m/check.json', top: 3, output: 'C:/out' });
    expect(result).toMatchObject({ shown: 3, total: 4, sheets: 1, files: ['C:/out/findings.png'], failed: [] });
    expect(result.findings.map((f: { file: string; area?: number }) => [f.file, f.area])).toEqual([['large.lowpo', 9], ['small.lowpo', 2], ['small.lowpo', undefined]]);
    expect(sheets[0].tiles[0].label).toBe('1. large.lowpo | coplanar high 9 m²\nat 0, 1, 0');
    const withCamera = drawn.find((d) => d.views[0] === camera || (d.views[0] as { fov?: number }).fov === 35)!;
    expect(withCamera.options.marks).toEqual([{ triangles }]);
    // Without faces the place itself is marked.
    expect(sheets[0].tiles[2].annotations).toEqual([{ x: expect.any(Number), y: expect.any(Number), text: '3', color: '#ff8a80' }]);
    expect(await run('image.findings', { report: 'C:/m/check.json', rules: ['uv'] })).toMatchObject({ shown: 1, total: 1 });
  });

  it('takes findings directly, about files and open documents', async () => {
    const doc = createDoc('Open', large);
    app = { ...app, docs: { ...app.docs, [doc.id]: doc }, docOrder: [...app.docOrder, doc.id] };
    const result = await run('image.findings', { findings: [finding({ file: doc.id }), finding({ file: 'C:/m/small.lowpo' }), finding({ file: 'gone.lowpo' })], root: 'C:/m', overview: true });
    expect(result).toMatchObject({ shown: 3, image: { base64: PNG }, failed: [{ file: 'gone.lowpo' }] });
    expect(drawn.map((d) => d.views.length)).toEqual([2, 2]);
    expect(await run('image.findings', { findings: [] })).toMatchObject({ shown: 0 });
    await expect(run('image.findings', {})).rejects.toThrow('either report');
    await expect(run('image.findings', { findings: [finding()] })).rejects.toThrow('pass root');
  });
});

describe('image.capture', () => {
  it('cuts a document open in the middle by default', async () => {
    app = { ...app, docs: { ...app.docs, [app.activeDocId]: { ...activeDoc(app), state: large } } };
    const result = await run('image.capture', { views: ['front', 'top'], section: { normal: [0, 0, 1] }, hideIds: ['Top'], dimensions: true });
    expect(result).toMatchObject({ size: [10, 5, 6], triangles: 24, pictures: [{ name: 'front' }, { name: 'top' }], image: { base64: PNG } });
    expect(drawn[0].options).toMatchObject({ section: { point: [0, 2, 0], normal: [0, 0, 1] }, dimensions: true, hideIds: [large.order[1]] });
    expect(sheets[0].tiles.map((t) => t.label)).toEqual(['front', 'top']);
  });

  it('writes one picture of a file', async () => {
    expect(await run('image.capture', { file: 'C:/m/small.lowpo', output: 'C:/out/small.png' })).toMatchObject({ files: ['C:/out/small.png'], name: 'small' });
    expect(sheets).toHaveLength(0);
    await expect(run('image.capture', { file: 'C:/m/*.lowpo' })).rejects.toThrow('names 2 models');
  });
});

describe('image.turntable', () => {
  it('writes a GIF or a series of pictures', async () => {
    const result = await run('image.turntable', { file: 'C:/m/small.lowpo', output: 'C:/out/turn.gif', frames: 14, width: 64, height: 64 });
    expect(result).toMatchObject({ file: 'C:/out/turn.gif', frames: 14 });
    const gif = batch.disk.get('C:/out/turn.gif')!.data as Uint8Array;
    expect(String.fromCharCode(...gif.slice(0, 6))).toBe('GIF89a');
    expect(result.bytes).toBe(gif.length);
    expect(drawn.map((d) => d.views.length)).toEqual([12, 2]);
    const series = await run('image.turntable', { file: 'C:/m/small.lowpo', output: 'C:/out/turn', frames: 4 });
    expect(series.files).toEqual([1, 2, 3, 4].map((i) => `C:/out/turn/turntable-${i}.png`));
    await expect(run('image.turntable', { output: 'C:/out/turn.gif' })).rejects.toThrow('no visible faces');
    await expect(run('image.turntable', { output: 'C:/out/turn.gif', frames: 180, width: 1280, height: 1280 })).rejects.toThrow('too much for one GIF');
  });
});

describe('image.flicker_test', () => {
  it('says that a clean model is clean', async () => {
    app = { ...app, docs: { ...app.docs, [app.activeDocId]: { ...activeDoc(app), state: stateOf([quadObject('q', 0, 1, 0, 1, 0)]) } } };
    expect(await run('image.flicker_test', { views: ['top'], width: 64, height: 64 })).toMatchObject({ clean: true, count: 0, places: [], views: ['top'] });
    await expect(run('image.flicker_test', { near: 5, far: 1 })).rejects.toThrow('near must be smaller');
  });
});

describe('culling', () => {
  it('is a setting of the app and an option of a screenshot', async () => {
    expect(await run('view.set_culling', { culling: 'red' })).toEqual({ culling: 'red' });
    expect(app.culling).toBe('red');
    await run('view.screenshot', { culling: 'back' });
    expect(shots[0].culling).toBe('back');
    await run('view.screenshot', { culling: 'back', saveTo: 'C:/out/x.png' });
    expect(shots[1].culling).toBe('back');
    const other = createDoc('Other', small);
    app = { ...app, docs: { ...app.docs, [other.id]: other }, docOrder: [...app.docOrder, other.id] };
    await expect(run('view.set_culling', { culling: 'back' }, other.id)).rejects.toThrow('pass "culling" to view_screenshot');
  });
});
