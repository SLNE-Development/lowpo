// files.export: exports of whole folders, only what is out of date; files.stale_exports says what that is.
import { z } from 'zod';
import { fileExtension, requireBatch } from '../batch/load';
import type { BatchFileService } from '../batch/service';
import { asJob } from '../fileJobs/job';
import { isAbsolutePath, pathKey, resolvePath, slashes } from '../fileJobs/paths';
import { checkTargets, planFiles, targetPath, workerCount, type PlannedFile } from '../fileJobs/plan';
import { runPool } from '../fileJobs/pool';
import { requireFileJobs } from '../fileJobs/service';
import { commandLookup, NO_CHECK, type ModelResult, type TaskItem } from '../fileJobs/task';
import { exportFormats, type ExportFormat, type Services } from '../types';
import { asyncParam, concurrencyParam, exportSchema, filesParam, formatsOf, memoryLimitParam } from './filesRun';
import { defineCommand } from './registry';

export const MANIFEST = '.lowpo-exports.json';

interface ManifestEntry {
  size: number;
  modified: number;
  hash: string;
  options: string;
  /** Relative to the folder of the manifest, the model first. */
  outputs: string[];
}

interface Manifest {
  format: 'lowpo-exports';
  version: 1;
  /** By source and format: "C:/art/chair.lowpo|glb". */
  exports: Record<string, ManifestEntry>;
}

const emptyManifest = (): Manifest => ({ format: 'lowpo-exports', version: 1, exports: {} });

async function readManifest(files: BatchFileService, folder: string): Promise<Manifest> {
  const path = `${folder}/${MANIFEST}`;
  if (!(await files.stat(path))) return emptyManifest();
  try {
    const manifest = JSON.parse(await files.readText(path)) as Manifest;
    // A damaged list only means that everything is exported again.
    return manifest.format === 'lowpo-exports' && typeof manifest.exports === 'object' ? manifest : emptyManifest();
  } catch {
    return emptyManifest();
  }
}

type State = 'current' | 'missing' | 'outdated';

/**
 * Whether an export is up to date. With an entry in the manifest the content of the source decides (a fresh checkout
 * changes the times of all files), otherwise the times of the two files do.
 */
async function stateOf(services: Services, source: PlannedFile, target: string, folder: string | null, entry: ManifestEntry | undefined, options: string | null): Promise<{ state: State; reason?: string }> {
  const { files } = requireBatch(services);
  const written = await files.stat(target);
  if (!written) return { state: 'missing' };
  if (!entry || folder === null) return written.modified < source.modified ? { state: 'outdated', reason: 'older than the model' } : { state: 'current' };
  if (options !== null && entry.options !== options) return { state: 'outdated', reason: 'exported with other options' };
  for (const output of entry.outputs.slice(1)) if (!(await files.stat(`${folder}/${output}`))) return { state: 'outdated', reason: `${output} is missing` };
  if (entry.size === source.size && entry.modified === source.modified) return { state: 'current' };
  if (entry.size === source.size && entry.hash === (await requireFileJobs(services).hash(source.path))) return { state: 'current' };
  return { state: 'outdated', reason: 'the model has changed since' };
}

const keyOf = (source: string, format: string) => `${source}|${format}`;
const LISTED = 100;

export const filesExportCommands = [
  defineCommand({
    id: 'files.export',
    title: 'Viele Dateien exportieren',
    description:
      'Export model files or whole folders without opening them: only what is missing or out of date, unless onlyChanged is false. output mirrors the folders of the sources (C:/art/props/chair.lowpo with files ["C:/art"] and output "C:/game/Models" gives C:/game/Models/props/chair.obj); without output the exports go next to the models. obj is written with its .mtl and textures. ' +
      `Below output a list (${MANIFEST}) notes what each export was made from, so that a fresh checkout or a touched file does not export everything again; next to the models the times of the files decide. ` +
      'check looks at every exported model with model_check first: "warn" exports all the same and reports, "fail" leaves models with serious findings out. dryRun only says what would be exported. Shows up in the activity list and can be cancelled. ' +
      'Returns { ok, files, exported: [paths], exportedCount, upToDate, failed: [{ file, error }], findings?, filesWithFindings?, warnings? }. Example: { "files": ["C:/game/ArtSource/models"], "format": "obj", "output": "C:/game/Assets/Models" }.',
    params: z.object({
      files: filesParam,
      ...exportSchema.shape,
      onlyChanged: z.boolean().default(true),
      check: z.enum(['off', 'warn', 'fail']).default('off'),
      checkParams: z.record(z.string(), z.unknown()).optional().describe('Parameters of model_check besides files.'),
      concurrency: concurrencyParam,
      memoryLimit: memoryLimitParam,
      dryRun: z.boolean().default(false),
      async: asyncParam,
    }),
    history: false,
    concurrent: true,
    async run(ctx, p) {
      const { services } = ctx;
      const { files } = requireBatch(services);
      const jobs = requireFileJobs(services);
      if (p.check !== 'off' && !(await commandLookup())('model.check')) throw new Error(NO_CHECK);
      const planned = await planFiles(services, p.files);
      if (planned.length === 0) throw new Error('No model files found');
      const formats = formatsOf(p.format);
      const folder = p.output === undefined ? null : slashes(p.output).replace(/\/+$/, '');
      const targets = planned.flatMap((file) => formats.map((format) => ({ source: file, file: file.path, format, path: targetPath(file, folder ?? undefined, format) })));
      const own = targets.find((target) => pathKey(target.path) === pathKey(target.file));
      if (own) throw new Error(`"${own.file}" would be exported over itself: give output or another format`);
      checkTargets(targets);
      const manifest = folder === null ? emptyManifest() : await readManifest(files, folder);
      const options = JSON.stringify({ animations: p.animations });

      return asJob(ctx, { kind: 'batch', title: 'files_export', detail: p.output, total: planned.length, background: p.async }, async (progress) => {
        const items: (TaskItem & { source: PlannedFile })[] = [];
        for (const source of planned) {
          const wanted = [];
          for (const target of targets.filter((t) => t.source === source)) {
            const { state } = p.onlyChanged ? await stateOf(services, source, target.path, folder, manifest.exports[keyOf(source.path, target.format)], options) : { state: 'outdated' };
            if (state !== 'current') wanted.push({ format: target.format, path: target.path });
          }
          if (wanted.length > 0) items.push({ file: source.path, exports: wanted, source });
        }
        const exported: string[] = [];
        const failed: { file: string; error?: string }[] = [];
        const warnings: string[] = [];
        const found: { file: string; high: number; medium: number; low: number; worst?: unknown }[] = [];
        let done = planned.length - items.length;
        progress.step(done);
        const temp = p.check === 'off' ? undefined : await jobs.tempFolder();
        try {
          await runPool(
            services,
            {
              op: 'model',
              animations: p.animations,
              dryRun: p.dryRun,
              ...(temp === undefined ? {} : { temp, check: { params: p.checkParams ?? {}, stopAt: p.check === 'fail' ? 'high' : null } }),
            },
            items.map(({ file, exports }) => ({ file, exports })),
            {
              workers: workerCount(services, items.length, p.concurrency, p.memoryLimit),
              memoryMb: p.memoryLimit,
              agent: ctx.agent,
              signal: progress.signal,
              async started(index) {
                progress.step(done, items[index].file);
              },
              async done(index, outcome) {
                const { source, exports } = items[index];
                const result = (outcome.result ?? {}) as Partial<ModelResult>;
                progress.step(++done, source.path);
                if (result.findings && result.findings.total > 0) {
                  const { high, medium, low } = result.findings;
                  found.push({ file: source.path, high, medium, low, worst: result.worst?.[0] });
                }
                if (!outcome.ok) {
                  failed.push({ file: source.path, error: outcome.error });
                  return;
                }
                warnings.push(...(result.warnings ?? []).map((text) => `${source.path}: ${text}`));
                exported.push(...(result.exported ?? []));
                if (folder === null || p.dryRun) return;
                const hash = await jobs.hash(source.path);
                // Each format starts with its model; what follows belongs to it.
                for (const { format, path } of exports!) {
                  const from = result.exported!.indexOf(path);
                  const next = result.exported!.findIndex((file, i) => i > from && exports!.some((other) => other.path === file));
                  manifest.exports[keyOf(source.path, format)] = {
                    size: source.size,
                    modified: source.modified,
                    hash,
                    options,
                    outputs: result.exported!.slice(from, next < 0 ? undefined : next).map((file) => file.slice(folder.length + 1)),
                  };
                }
              },
            },
          );
        } finally {
          if (temp !== undefined) await jobs.removeTemp(temp).catch(() => undefined);
          // Also after a cancellation: what was written is not written again.
          if (folder !== null && !p.dryRun && exported.length > 0) {
            // Sorted, so that the same exports give the same file.
            manifest.exports = Object.fromEntries(Object.entries(manifest.exports).sort(([a], [b]) => (a < b ? -1 : 1)));
            await files.writeText(`${folder}/${MANIFEST}`, `${JSON.stringify(manifest, null, 1)}\n`, { overwrite: true });
          }
        }
        exported.sort();
        failed.sort((a, b) => (a.file < b.file ? -1 : 1));
        return {
          ok: failed.length === 0 && !progress.signal.aborted,
          files: planned.length,
          ...(p.dryRun ? { dryRun: true } : {}),
          exported: exported.slice(0, LISTED),
          exportedCount: exported.length,
          upToDate: planned.length - items.length,
          failedCount: failed.length,
          failed: failed.slice(0, LISTED),
          ...(p.check === 'off' ? {} : { findings: found.reduce((sum, f) => sum + f.high + f.medium + f.low, 0), filesWithFindings: found.slice(0, LISTED) }),
          ...(warnings.length > 0 ? { warnings: warnings.sort().slice(0, 30) } : {}),
          ...(progress.signal.aborted ? { cancelled: true } : {}),
        };
      });
    },
  }),

  defineCommand({
    id: 'files.stale_exports',
    title: 'Veraltete Exporte finden',
    description:
      'Which exports are older than their .lowpo file, or missing. Looks where files_export writes: below output (with the folders mirrored) or next to the models. With format only these formats count, and a missing export is reported; without it every export that is there is compared. Exports that files_export noted are judged by content, others by the times of the files. ' +
      'orphans are noted exports whose model is gone. Changes nothing; files_export with the same files, format and output brings everything up to date. ' +
      'Returns { stale: [{ file, export, state: "outdated" | "missing", reason? }], staleCount, current, orphans }. Example: { "files": ["C:/game/ArtSource/models"], "output": "C:/game/Assets/Models", "format": "obj" }.',
    params: z.object({
      files: filesParam,
      format: exportSchema.shape.format.optional(),
      output: z.string().min(1).refine(isAbsolutePath, 'output must be an absolute path').optional(),
    }),
    history: false,
    concurrent: true,
    async run(ctx, p) {
      const { services } = ctx;
      const { files } = requireBatch(services);
      const planned = await planFiles(services, p.files);
      const folder = p.output === undefined ? null : slashes(p.output).replace(/\/+$/, '');
      const manifest = folder === null ? emptyManifest() : await readManifest(files, folder);
      const formats: readonly ExportFormat[] = p.format === undefined ? exportFormats.filter((format) => format !== 'json') : formatsOf(p.format);
      const stale: { file: string; export: string; state: State; reason?: string }[] = [];
      let current = 0;
      for (const source of planned) {
        for (const format of formats) {
          const path = targetPath(source, folder ?? undefined, format);
          if (pathKey(path) === pathKey(source.path) || fileExtension(source.path) !== 'lowpo') continue;
          const { state, reason } = await stateOf(services, source, path, folder, manifest.exports[keyOf(source.path, format)], null);
          if (state === 'current') current++;
          // Without a format nobody said that there should be one, unless it was made before.
          else if (state === 'outdated' || p.format !== undefined || manifest.exports[keyOf(source.path, format)]) stale.push({ file: source.path, export: path, state, ...(reason ? { reason } : {}) });
        }
      }
      const orphans: string[] = [];
      for (const [key, entry] of Object.entries(manifest.exports)) {
        const path = resolvePath(folder!, entry.outputs[0]);
        if (!(await files.stat(key.slice(0, key.lastIndexOf('|')))) && (await files.stat(path))) orphans.push(path);
      }
      return { stale: stale.slice(0, 500), staleCount: stale.length, current, orphans: orphans.slice(0, 200) };
    },
  }),
];
