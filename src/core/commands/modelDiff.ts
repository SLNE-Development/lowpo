// Comparing two states of a model, in words and as a picture before / after / difference (core/modelDiff.ts).
import { z } from 'zod';
import type { ComposeTile } from '../agent/service';
import { fitContactSheet } from '../agent/sheet';
import { loadModel, MODEL_EXTENSIONS, fileExtension } from '../batch/load';
import { unionBounds, worldBounds, type Bounds } from '../bounds';
import { historyEntries } from '../history';
import { diffStates, type ModelDiff } from '../modelDiff';
import { initModifiers } from '../modifiers/evaluate';
import { fitDistance, presetDirections } from '../screenshotViews';
import { activeDoc, own } from '../state';
import { shadings, viewPresets, type DocState, type ScreenshotCamera, type Vec3 } from '../types';
import { point3, shortList } from './arrangeTargets';
import { defineCommand, type AnyCommand, type CommandContext } from './registry';

const side = z.union([
  z.string().min(1),
  z.object({ document: z.string().optional(), step: z.number().int().min(0).optional(), stepsBack: z.number().int().min(0).optional() }),
]);

async function resolveSide(ctx: CommandContext, given: z.infer<typeof side>): Promise<{ label: string; state: DocState; warnings: string[] }> {
  if (typeof given === 'string') {
    if (!(MODEL_EXTENSIONS as readonly string[]).includes(fileExtension(given))) throw new Error(`"${given}" is not a model file (${MODEL_EXTENSIONS.join(', ')}); open documents are given as { document } and undo states as { stepsBack }`);
    const { state, warnings } = await loadModel(ctx.services, given.replace(/\\/g, '/'));
    return { label: given.replace(/^.*[\\/]/, ''), state, warnings };
  }
  if (given.step !== undefined && given.stepsBack !== undefined) throw new Error('Give either step or stepsBack, not both');
  const app = ctx.get();
  const doc = given.document === undefined ? activeDoc(app) : own(app.docs, given.document);
  if (!doc) throw new Error(`Document "${given.document}" is not open`);
  const states = [...doc.past, doc.state, ...doc.future];
  const index = given.step ?? doc.past.length - (given.stepsBack ?? 0);
  if (index < 0 || index >= states.length) {
    throw new Error(given.step !== undefined ? `The document has history steps 0 to ${states.length - 1}, not ${index}` : `Only ${doc.past.length} steps can be undone, not ${given.stepsBack}`);
  }
  const entry = historyEntries(doc)[index];
  return { label: index === doc.past.length ? doc.name : `${doc.name}, step ${index}${entry?.step.command ? ` (${entry.step.command})` : ''}`, state: states[index], warnings: [] };
}

const corners = (b: Bounds): Vec3[] => [0, 1, 2, 3, 4, 5, 6, 7].map((n) => [n & 1 ? b.max[0] : b.min[0], n & 2 ? b.max[1] : b.min[1], n & 4 ? b.max[2] : b.min[2]]);

async function pictures(ctx: CommandContext, a: DocState, b: DocState, diff: ModelDiff, p: { views: (string | ScreenshotCamera)[]; focus: 'all' | 'changes'; width: number; height: number; shading?: (typeof shadings)[number]; saveTo?: string }) {
  const { viewport, agent } = ctx.services;
  if (!viewport || !agent?.diffImages) throw new Error('Pictures need the desktop editor; call it without "image" for the comparison in numbers');
  const sheet = fitContactSheet(p.views.length * 3, p.width, p.height, 3);
  const bare = (s: DocState): DocState => ({ ...s, selection: [], activeId: null, edit: null });
  const states = [bare(a), bare(b)];
  const part = p.focus === 'changes' ? unionBounds([worldBounds(a, diff.touched.before), worldBounds(b, diff.touched.after)]) : null;
  const box = part ?? unionBounds([diff.before.bounds, diff.after.bounds]);
  if (!box) throw new Error('Neither state has geometry to show');
  const centre = [0, 1, 2].map((i) => (box.min[i] + box.max[i]) / 2) as Vec3;
  const tiles: ComposeTile[] = [];
  const views: Record<string, unknown>[] = [];
  for (const [v, view] of p.views.entries()) {
    const { image } = sheet.tiles[v * 3];
    let camera: ScreenshotCamera;
    if (typeof view === 'string') {
      const d = presetDirections[view as keyof typeof presetDirections];
      const fov = 40;
      const distance = fitDistance(corners(box), centre, d, fov, image.width / image.height);
      const length = Math.hypot(...d);
      camera = { position: centre.map((c, i) => c + (d[i] / length) * distance) as Vec3, target: centre, fov };
    } else camera = view;
    const shots: string[] = [];
    for (const [n, state] of states.entries()) {
      const shot = await viewport.screenshot(
        { width: image.width, height: image.height, view: 'current', camera, fit: false, shading: p.shading, xray: false, offscreen: true },
        // Ids of their own, so that neither is taken for the document on screen.
        { id: `model-diff-${n}`, state },
      );
      shots.push(shot.base64);
    }
    const difference = await agent.diffImages(shots[0], shots[1]);
    const name = typeof view === 'string' ? view : `camera ${v + 1}`;
    [shots[0], shots[1], difference.base64].forEach((base64, n) => tiles.push({ base64, ...sheet.tiles[v * 3 + n], label: `${name} | ${['before', 'after', 'difference'][n]}` }));
    views.push({ view: name, camera, changedPixels: Math.round(difference.changed * 1e4) / 1e4 });
  }
  const png = await agent.composeSheet({ width: sheet.width, height: sheet.height, labelHeight: sheet.labelHeight, fontSize: sheet.fontSize, tiles });
  if (p.saveTo) {
    await agent.writePng(p.saveTo, png);
    return { path: p.saveTo, views };
  }
  return { image: { mimeType: 'image/png', base64: png }, views };
}

export const modelDiffCommands: readonly AnyCommand[] = [
  defineCommand({
    id: 'model.diff',
    title: 'Modelle vergleichen',
    description:
      'Compare two versions of a model: which parts were added, removed, renamed, moved, turned, scaled or reshaped, with triangles, dimensions and materials before and after. ' +
      '`before` and `after` are each a model file (absolute path: .lowpo, .obj, .glb, .gltf), an open document { document: id }, or one of its undo states { stepsBack: n } (n undo steps ago) or { step: n } (index as in history_list). `after` defaults to the current state of the active document. ' +
      'Parts are matched by id, then by name, then by the same shape in the same place. `image: true` adds a picture with before, after and the difference (changed pixels in magenta over a faded picture) from the same camera; `views` presets (front, back, left, right, top, bottom, iso) or cameras, `focus: "changes"` frames only what differs, `saveTo` writes the PNG instead of returning it. ' +
      'Nothing is opened or changed. Example: { before: "C:/models/car_old.lowpo", image: true } or { before: { stepsBack: 5 } }.',
    params: z.object({
      before: side,
      after: side.default({}),
      image: z.boolean().default(false),
      views: z.array(z.union([z.enum(viewPresets), z.object({ position: point3, target: point3, fov: z.number().min(5).max(120).optional() })])).min(1).max(6).default(['iso']),
      focus: z.enum(['all', 'changes']).default('all'),
      width: z.number().int().min(300).max(4096).default(1500),
      height: z.number().int().min(150).max(4096).default(560),
      shading: z.enum(shadings).optional(),
      saveTo: z.string().regex(/\.png$/i, 'saveTo must end in .png').optional().describe('Absolute path of a .png file.'),
      maxItems: z.number().int().min(1).max(2000).default(40).describe('At most this many entries per list.'),
    }),
    history: false,
    concurrent: true,
    async run(ctx, p) {
      // Both at once: a document is taken as it is now, also while the other side is still being read.
      const [a, b] = await Promise.all([resolveSide(ctx, p.before), resolveSide(ctx, p.after)]);
      if ([a, b].some(({ state }) => state.order.some((id) => state.objects[id].modifiers.some((m) => m.type === 'boolean' && m.enabled)))) await initModifiers().catch(() => {});
      const diff = diffStates(a.state, b.state);
      const total = (t: ModelDiff['before']) => ({ objects: t.objects, triangles: t.triangles, materials: t.materials, size: t.size });
      const list = <T>(name: string, items: readonly T[]) => {
        if (items.length === 0) return {};
        const short = shortList(items, p.maxItems);
        return { [name]: short.items, ...(short.more ? { [`${name}Count`]: items.length } : {}) };
      };
      const picture = p.image || p.saveTo ? await pictures(ctx, a.state, b.state, diff, p) : {};
      const warnings = [...a.warnings, ...b.warnings];
      return {
        ...picture,
        identical: diff.identical,
        before: { source: a.label, ...total(diff.before) },
        after: { source: b.label, ...total(diff.after) },
        ...(diff.identical ? {} : { triangleChange: diff.after.triangles - diff.before.triangles }),
        ...list('added', diff.added),
        ...list('removed', diff.removed),
        ...list('changed', diff.changed),
        ...list('materialsAdded', diff.materialsAdded),
        ...list('materialsRemoved', diff.materialsRemoved),
        ...list('materialsChanged', diff.materialsChanged),
        ...(warnings.length > 0 ? { warnings: shortList(warnings, 10).items } : {}),
      };
    },
  }),
];
