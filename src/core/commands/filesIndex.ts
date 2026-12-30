// The index of all models: files.index, files.search, files.similar.
import { z } from 'zod';
import { requireBatch } from '../batch/load';
import { runFileTask } from '../batch/run';
import '../batch/tasks';
import type { IndexResult } from '../fileJobs/indexTask';
import { isModel, matchWords, ModelIndex, wordsOf, type IndexEntry, type ModelEntry } from '../fileJobs/index';
import { asJob } from '../fileJobs/job';
import { shapeDistance } from '../fileJobs/measure';
import { isAbsolutePath, pathBelow, pathKey, patternRoot, slashes } from '../fileJobs/paths';
import { planFiles } from '../fileJobs/plan';
import { requireFileJobs } from '../fileJobs/service';
import { asyncParam, filesParam } from './filesRun';
import { defineCommand, type CommandContext } from './registry';

const indexParam = z
  .string()
  .refine((path) => isAbsolutePath(path) && /\.json$/i.test(path), 'index must be the absolute path of a .json file')
  .optional()
  .describe('The index file. Default: one for all models in the data folder of the app.');

async function openIndex(ctx: CommandContext, path: string | undefined): Promise<ModelIndex> {
  return ModelIndex.open(requireBatch(ctx.services).files, path === undefined ? await requireFileJobs(ctx.services).dataPath('model-index.json') : slashes(path));
}

interface Refreshed {
  files: number;
  read: number;
  unchanged: number;
  removed: string[];
  failed: { file: string; error: string }[];
  cancelled: boolean;
}

interface RefreshOptions {
  files: readonly string[];
  thumbnails: boolean;
  tags?: readonly string[];
}

/** Reads what is new or changed below `files` into the index, forgets what is gone, and saves it. */
async function refresh(ctx: CommandContext, index: ModelIndex, options: RefreshOptions, signal: AbortSignal, step: (done: number, current?: string) => void): Promise<Refreshed> {
  const { services } = ctx;
  const planned = await planFiles(services, options.files);
  const now = new Set(planned.map((file) => pathKey(file.path)));
  const removed: string[] = [];
  for (const pattern of options.files) {
    if (/[*?]/.test(pattern)) continue;
    const root = patternRoot(pattern);
    for (const entry of index.list()) if (pathBelow(root, entry.path) !== null && !now.has(pathKey(entry.path))) removed.push(entry.path);
  }
  for (const path of removed) index.entries.delete(pathKey(path));

  const todo = planned.filter((file) => {
    const known = index.get(file.path);
    return !known || known.bytes !== file.size || known.modified !== file.modified || (options.thumbnails && isModel(known) && known.triangles > 0 && !known.thumbnail);
  });
  const failed: Refreshed['failed'] = [];
  let done = planned.length - todo.length;
  step(done);
  // The pictures lie next to the index: "model-index.json" has "model-index-pictures".
  const thumbnails = options.thumbnails ? `${index.path.slice(0, -'.json'.length)}-pictures` : null;
  const { files } = requireBatch(services);
  /** Pictures on their way to the disk. Models of the same form share one. */
  const pictures = new Map<string, Promise<void>>();
  try {
    await runFileTask<IndexResult>(services, 'files.index', todo, { pictures: thumbnails !== null }, {
      signal,
      onDone(i, outcome) {
        const { path, size, modified } = todo[i];
        const tags = index.get(path)?.tags;
        const base = { path, bytes: size, modified, ...(tags ? { tags } : {}) };
        if (outcome.ok) {
          const { facts, picture } = outcome.value;
          const file = `${thumbnails}/${facts.hash}.png`;
          if (picture && !pictures.has(file)) {
            const written = files.writeBytes(file, picture);
            // Looked at below; until then a failure must not count as unhandled.
            written.catch(() => undefined);
            pictures.set(file, written);
          }
          index.set({ ...base, ...facts, ...(picture ? { thumbnail: file } : {}) });
        } else {
          index.set({ ...base, error: outcome.error });
          failed.push({ file: path, error: outcome.error });
        }
        step(++done, path);
      },
    });
    await Promise.all(pictures.values());
  } catch (error) {
    // What was read before a cancellation is kept.
    if (!signal.aborted) throw error;
    await Promise.allSettled(pictures.values());
  } finally {
    let tagged = false;
    if (options.tags) {
      for (const file of planned) {
        const entry = index.get(file.path);
        if (entry) index.set({ ...entry, tags: options.tags.length > 0 ? [...new Set(options.tags)] : undefined });
      }
      tagged = true;
    }
    if (tagged || todo.length > 0 || removed.length > 0) await index.save();
  }
  return { files: planned.length, read: todo.length, unchanged: planned.length - todo.length, removed, failed, cancelled: signal.aborted };
}

const brief = (entry: ModelEntry) => ({
  file: entry.path,
  size: entry.size,
  triangles: entry.triangles,
  objects: entry.objects,
  materials: entry.materials.slice(0, 12),
  ...(entry.tags ? { tags: entry.tags } : {}),
  ...(entry.animated ? { animated: true } : {}),
  ...(entry.thumbnail ? { thumbnail: entry.thumbnail } : {}),
});

const freshFiles = filesParam.optional().describe('Bring the index up to date for these files, folders or patterns first, and look only there. Default: everything in the index as it is.');

/** The entries to look in: refreshed ones below `files`, or all whose file still exists. */
async function entriesFor(ctx: CommandContext, index: ModelIndex, files: readonly string[] | undefined): Promise<IndexEntry[]> {
  if (!files) {
    const list = index.list();
    if (list.length === 0) throw new Error('The index is empty: give files, or run files_index on your model folders first');
    return list;
  }
  await refresh(ctx, index, { files, thumbnails: true }, new AbortController().signal, () => undefined);
  const now = new Set((await planFiles(ctx.services, files)).map((file) => pathKey(file.path)));
  return index.list().filter((entry) => now.has(pathKey(entry.path)));
}

export const filesIndexCommands = [
  defineCommand({
    id: 'files.index',
    title: 'Modellverzeichnis erstellen',
    description:
      'Make or refresh the index of model files that files_search and files_similar look in: size (width, height, depth in m), triangles, objects, area, materials, words (names of objects and groups, metadata), form features and a small picture of every model. Only new and changed files are read, so refreshing hundreds of models takes seconds; models that are gone are dropped. ' +
      'tags puts words of your own on all given files (replacing earlier ones; [] removes them). Shows up in the activity list and can be cancelled; what was read is kept. ' +
      'Returns { index, files, read, unchanged, removed, failed, models, triangles }. Example: { "files": ["C:/game/ArtSource/models"] }.',
    params: z.object({
      files: filesParam,
      tags: z.array(z.string().min(1).max(60)).max(50).optional(),
      thumbnails: z.boolean().default(true).describe('Pictures (160 x 160 PNG) in a folder next to the index; files_search returns their paths.'),
      index: indexParam,
      async: asyncParam,
    }),
    history: false,
    concurrent: true,
    async run(ctx, p) {
      const index = await openIndex(ctx, p.index);
      const total = (await planFiles(ctx.services, p.files)).length;
      if (total === 0) throw new Error('No model files found');
      return asJob(ctx, { kind: 'batch', title: 'files_index', detail: index.path, total, background: p.async }, async ({ signal, step }) => {
        const result = await refresh(ctx, index, p, signal, step);
        const models = index.list().filter(isModel);
        const { removed, failed, cancelled, ...counts } = result;
        return {
          index: index.path,
          ...counts,
          removed: removed.length,
          failed: failed.slice(0, 100),
          models: models.length,
          triangles: models.reduce((sum, entry) => sum + entry.triangles, 0),
          ...(cancelled ? { cancelled: true } : {}),
        };
      });
    },
  }),

  defineCommand({
    id: 'files.search',
    title: 'Modelle suchen',
    description:
      'Find models in the index by words and numbers: "all chairs under 2,000 triangles" is { "query": "chair", "maxTriangles": 2000 }. All words of query must be found in the file name, tags, folder, object and group names, metadata or materials (upper case, accents and plural endings do not matter); a list of queries gives models that fit any of them, e.g. ["chair", "Stuhl", "stool"]. Words are not translated. ' +
      'Returns { found, models: [{ file, size, triangles, objects, materials, tags?, thumbnail? }], more? }, best fit first, or by sort. thumbnail is the path of a small picture.',
    params: z.object({
      query: z.union([z.string(), z.array(z.string().min(1)).min(1).max(20)]).optional(),
      files: freshFiles,
      minTriangles: z.number().int().min(0).optional(),
      maxTriangles: z.number().int().min(0).optional(),
      minSize: z.number().min(0).optional().describe('Longest side in metres.'),
      maxSize: z.number().min(0).optional(),
      minHeight: z.number().min(0).optional(),
      maxHeight: z.number().min(0).optional(),
      material: z.string().optional().describe('A material with these words in its name.'),
      tag: z.string().optional().describe('A tag given with files_index.'),
      animated: z.boolean().optional(),
      sort: z.enum(['match', 'triangles', 'size', 'name', 'modified']).optional().describe('Default: match with a query, else name. triangles, size and modified: largest or newest first.'),
      limit: z.number().int().min(1).max(500).default(50),
      index: indexParam,
    }),
    history: false,
    concurrent: true,
    async run(ctx, p) {
      const index = await openIndex(ctx, p.index);
      const { files } = requireBatch(ctx.services);
      const longest = (entry: ModelEntry) => Math.max(...entry.size);
      const queries = p.query === undefined ? [] : [p.query].flat().filter((query) => wordsOf(query).length > 0);
      const within = (value: number, min = -Infinity, max = Infinity) => value >= min && value <= max;
      const found = (await entriesFor(ctx, index, p.files))
        .filter(isModel)
        .filter(
          (entry) =>
            within(entry.triangles, p.minTriangles, p.maxTriangles) &&
            within(longest(entry), p.minSize, p.maxSize) &&
            within(entry.size[1], p.minHeight, p.maxHeight) &&
            (p.animated === undefined || p.animated === (entry.animated === true)) &&
            (p.tag === undefined || (entry.tags ?? []).some((tag) => tag.toLowerCase() === p.tag!.toLowerCase())) &&
            (p.material === undefined || entry.materials.some((name) => wordsOf(p.material!).every((word) => wordsOf(name).some((w) => w.includes(word))))),
        )
        .map((entry) => ({ entry, score: queries.length === 0 ? 0 : Math.max(...queries.map((query) => matchWords(entry, query)?.score ?? -1)) }))
        .filter(({ score }) => score >= 0);
      const sort = p.sort ?? (queries.length > 0 ? 'match' : 'name');
      const order = { match: (m: (typeof found)[number]) => m.score, triangles: (m: (typeof found)[number]) => m.entry.triangles, size: (m: (typeof found)[number]) => longest(m.entry), modified: (m: (typeof found)[number]) => m.entry.modified, name: () => 0 }[sort];
      found.sort((a, b) => order(b) - order(a) || (a.entry.path < b.entry.path ? -1 : 1));
      const models = [];
      let gone = 0;
      for (const { entry } of found) {
        if (models.length >= p.limit) break;
        if (p.files || (await files.stat(entry.path))) models.push(brief(entry));
        else gone++;
      }
      const count = found.length - gone;
      return { found: count, models, ...(count > models.length ? { more: count - models.length } : {}) };
    },
  }),

  defineCommand({
    id: 'files.similar',
    title: 'Ähnliche Modelle finden',
    description:
      'Find models of the same or a similar form in the index, whatever they are called. With file: the models most like it. Without: groups of duplicates (same faces to 1 mm) and pairs of similar models in the whole index or in files. ' +
      'The form is compared by its proportions, how far points of the surface are apart, and where and how steep the surface is at each height; size, position, turning about Y, colours and how the mesh is divided do not count. It knows forms, not meanings: two chairs of different build can be far apart (files_search finds them by name). distance 0 is the same form, below 0.05 nearly the same, up to 0.12 the same kind of thing; from 0.17 on it is mostly chance. sameSize only gives models of about the same size (within 10 %). ' +
      'Returns { file, similar: [{ file, distance, duplicate?, scale, triangles, size, thumbnail? }] } or { duplicates: [[files]], similar: [{ files: [a, b], distance, scale }] }. Example: { "file": "C:/game/models/chair_03.lowpo", "files": ["C:/game/models"] }.',
    params: z.object({
      file: z.string().min(1).refine(isAbsolutePath, 'file must be an absolute path').optional(),
      files: freshFiles,
      maxDistance: z.number().min(0).max(1).default(0.12),
      sameSize: z.boolean().default(false),
      limit: z.number().int().min(1).max(500).default(30),
      index: indexParam,
    }),
    history: false,
    concurrent: true,
    async run(ctx, p) {
      const index = await openIndex(ctx, p.index);
      const { files } = requireBatch(ctx.services);
      let entries = await entriesFor(ctx, index, p.files);
      if (p.file !== undefined) await refresh(ctx, index, { files: [p.file], thumbnails: true }, new AbortController().signal, () => undefined);
      if (!p.files) {
        const there = await Promise.all(entries.map(async (entry) => (await files.stat(entry.path)) !== null));
        entries = entries.filter((_, i) => there[i]);
      }
      const models = entries.filter(isModel).filter((entry) => entry.shape.length > 0);
      const compare = (a: ModelEntry, b: ModelEntry) => {
        const duplicate = a.hash === b.hash && a.triangles === b.triangles;
        const scale = Math.round((b.radius / a.radius) * 1000) / 1000;
        if (p.sameSize && !duplicate && Math.abs(Math.log(scale)) > Math.log(1.1)) return null;
        const distance = duplicate ? 0 : Math.round(shapeDistance(a.shape, b.shape) * 1000) / 1000;
        return distance <= p.maxDistance ? { distance, scale, duplicate } : null;
      };
      if (p.file !== undefined) {
        const self = index.get(p.file);
        if (!self || !isModel(self)) throw new Error(`"${p.file}" could not be read${self?.error ? `: ${self.error}` : ''}`);
        if (self.shape.length === 0) throw new Error(`"${p.file}" has no visible surface to compare`);
        const similar = models
          .filter((entry) => pathKey(entry.path) !== pathKey(self.path))
          .flatMap((entry) => {
            const match = compare(self, entry);
            return match ? [{ file: entry.path, distance: match.distance, ...(match.duplicate ? { duplicate: true } : {}), scale: match.scale, triangles: entry.triangles, size: entry.size, ...(entry.thumbnail ? { thumbnail: entry.thumbnail } : {}) }] : [];
          })
          .sort((a, b) => a.distance - b.distance || (a.file < b.file ? -1 : 1));
        return { file: self.path, similar: similar.slice(0, p.limit), found: similar.length };
      }
      const groups = new Map<string, ModelEntry[]>();
      for (const entry of models) groups.set(`${entry.hash}/${entry.triangles}`, [...(groups.get(`${entry.hash}/${entry.triangles}`) ?? []), entry]);
      const duplicates = [...groups.values()].filter((group) => group.length > 1).map((group) => group.map((entry) => entry.path));
      // One of each group stands for all its copies.
      const single = [...groups.values()].map((group) => group[0]);
      const pairs = [];
      for (let i = 0; i < single.length; i++) {
        for (let k = i + 1; k < single.length; k++) {
          const match = compare(single[i], single[k]);
          if (match) pairs.push({ files: [single[i].path, single[k].path], distance: match.distance, scale: match.scale });
        }
      }
      pairs.sort((a, b) => a.distance - b.distance || (a.files.join() < b.files.join() ? -1 : 1));
      return { models: models.length, duplicates: duplicates.slice(0, p.limit), duplicateGroups: duplicates.length, similar: pairs.slice(0, p.limit), similarPairs: pairs.length };
    },
  }),
];
