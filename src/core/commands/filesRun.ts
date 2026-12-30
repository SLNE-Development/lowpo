// files.run: commands or a script on every file of a folder, each in a document of its own.
import { z } from 'zod';
import { requireBatch } from '../batch/load';
import { asJob } from '../fileJobs/job';
import { Journal, type Entry } from '../fileJobs/journal';
import { isAbsolutePath, slashes } from '../fileJobs/paths';
import { checkTargets, planFiles, targetPath, workerCount } from '../fileJobs/plan';
import { runPool } from '../fileJobs/pool';
import { requireFileJobs } from '../fileJobs/service';
import { checkSteps, type Step } from '../fileJobs/steps';
import { commandLookup, NO_CHECK, type ModelResult, type ModelTask, type TaskItem } from '../fileJobs/task';
import { exportFormats } from '../types';
import { DEFAULT_SCRIPT_TIMEOUT, MAX_SCRIPT_TIMEOUT } from './agentScript';
import { defineCommand } from './registry';

const absolute = (what: string) => z.string().min(1).refine(isAbsolutePath, `${what} must be an absolute path`);

export const filesParam = z
  .array(absolute('each entry'))
  .min(1)
  .max(5000)
  .describe('Absolute paths of model files, folders (with their subfolders) or patterns with * ? **. Folders and patterns give .lowpo files; name another format in the pattern ("C:/art/**/*.obj").');
export const concurrencyParam = z.number().int().min(1).max(16).optional().describe('Files worked on at the same time, each in a process of its own. Default: 1 for a few files, up to 4 from 24 files on.');
export const memoryLimitParam = z.number().int().min(300).max(64_000).optional().describe('Most memory in MB per process (Windows). A file that needs more fails, the others go on.');
export const asyncParam = z.boolean().default(false).describe('true: returns { jobId } at once; poll job_status, stop with job_cancel.');

export const exportSchema = z.object({
  format: z.union([z.enum(exportFormats), z.array(z.enum(exportFormats)).min(1)]).describe('One format or a list.'),
  output: absolute('output').optional().describe('Folder; the folders of the sources are mirrored in it. Default: next to each file.'),
  animations: z.boolean().default(true).describe('glb and gltf: with the animation clips.'),
});
export const formatsOf = (format: z.infer<typeof exportSchema>['format']) => [...new Set([format].flat())];

const checkSchema = z.object({
  stopAt: z.enum(['high', 'any', 'never']).default('high').describe('Which findings keep a file from being written.'),
  params: z.record(z.string(), z.unknown()).default({}).describe('Parameters of model_check besides files.'),
});

const stamp = () => new Date().toISOString().replaceAll(/[-:]/g, '').replace('T', '-').slice(0, 15);
/** Lists in a result are cut here; the report has everything. */
const LISTED = 100;

export const filesRunCommands = [
  defineCommand({
    id: 'files.run',
    title: 'Über viele Dateien ausführen',
    description:
      'Run commands or a script on many model files without opening them: every file gets a document of its own, the tabs of the user are not touched. ' +
      'commands is a list of { tool, params, as? } as in batch (results with "$label.id", "$prev", "$0"); script is the path of a .js / .py file or { language, code | file, args, include, timeoutMs } as in script_run (args and lowpo work as there). Both may be given (commands first), or neither to only check or export. ' +
      'Per file in this order: load, commands, script, check (model_check on the result; stopAt says which findings keep it from being written), save, export. A file is only saved when something changed, and never over a version that changed on disk meanwhile (unless overwrite). A file that fails is left as it was and does not stop the others. ' +
      'save writes back to the file (.lowpo), or as .lowpo below output, where the folders are mirrored. backup copies every file before it is replaced. dryRun does everything except writing and says what would change. ' +
      'Every run writes a log (report, .jsonl, one line per file with everything found out); resume: true with that report and the same work goes on with a cancelled or crashed run: files that are done are skipped, failed ones are tried again. ' +
      'Shows up in the activity list with progress and can be cancelled: files in progress are finished first. ' +
      'Returns { ok, files, done, changed, failed: [{ file, error }], skipped, changedFiles, exported, findings, report, backup?, cancelled?, results? (up to 20 files) }. ' +
      'Example: { "files": ["C:/game/models"], "commands": [{ "tool": "scene_set_smooth", "params": { "ids": ["*Rock*"], "smooth": true } }], "check": true, "backup": true, "concurrency": 4 }.',
    params: z.object({
      files: filesParam,
      commands: z
        .array(z.object({ tool: z.string().min(1), params: z.record(z.string(), z.unknown()).optional(), as: z.string().min(1).max(100).optional() }))
        .min(1)
        .max(500)
        .optional(),
      script: z
        .union([
          absolute('script'),
          z.object({
            language: z.enum(['js', 'python']).optional().describe('Default: by the file, else js.'),
            code: z.string().max(5_000_000).optional(),
            file: absolute('file').optional(),
            include: z.array(absolute('include')).max(20).optional(),
            args: z.unknown().optional(),
            timeoutMs: z.number().int().min(100).max(MAX_SCRIPT_TIMEOUT).default(DEFAULT_SCRIPT_TIMEOUT),
          }),
        ])
        .optional(),
      args: z.unknown().optional().describe('The args of the script (instead of args in script).'),
      check: z.union([z.boolean(), checkSchema]).default(false).describe('true = model_check with its defaults; high findings keep a file from being written.'),
      save: z.boolean().default(true),
      output: absolute('output').optional().describe('Folder for the saved models instead of replacing the files.'),
      export: exportSchema.optional(),
      concurrency: concurrencyParam,
      memoryLimit: memoryLimitParam,
      backup: z.union([z.boolean(), absolute('backup')]).default(false).describe('true: a new folder in the data folder of the app; or an absolute folder.'),
      dryRun: z.boolean().default(false),
      overwrite: z.boolean().default(false).describe('Save even if the file changed on disk while it was worked on.'),
      resume: z.boolean().default(false),
      report: absolute('report').refine((path) => /\.jsonl$/i.test(path), 'report must end in .jsonl').optional().describe('The log. Default: a new file in the data folder of the app.'),
      async: asyncParam,
    }),
    history: false,
    concurrent: true,
    async run(ctx, p) {
      const { services } = ctx;
      const { files: disk } = requireBatch(services);
      const jobs = requireFileJobs(services);
      const find = await commandLookup();
      if (!p.commands && !p.script && !p.check && !p.export && p.output === undefined) throw new Error('Nothing to do: give commands, script, check, export or output');
      if (p.commands) checkSteps(p.commands as Step[], find);
      if (p.check && !find('model.check')) throw new Error(NO_CHECK);
      if (p.resume && !p.report) throw new Error('resume needs the report of the run to go on with');
      const given = typeof p.script === 'string' ? { file: p.script, timeoutMs: DEFAULT_SCRIPT_TIMEOUT } : p.script;
      if (p.args !== undefined && !given) throw new Error('args are for a script: give script too');
      const script = given && {
        ...given,
        language: ('language' in given ? given.language : undefined) ?? (/\.py$/i.test(given.file ?? '') ? ('python' as const) : ('js' as const)),
        ...(p.args === undefined ? {} : { args: p.args }),
      } as { language: 'js' | 'python'; code?: string; file?: string; include?: string[]; args?: unknown; timeoutMs: number } | undefined;
      if (script && (script.code === undefined) === (script.file === undefined)) throw new Error('script needs exactly one of "code" or "file"');

      const planned = await planFiles(services, p.files);
      if (planned.length === 0) throw new Error('No model files found');
      const foreign = planned.find((file) => !/\.lowpo$/i.test(file.path));
      if (p.save && p.output === undefined && foreign && (p.commands || script)) throw new Error(`"${foreign.path}" is not a .lowpo file: give output (models are saved there as .lowpo) or save: false`);
      const formats = p.export ? formatsOf(p.export.format) : [];
      const at = stamp();
      const backup = p.backup === true ? `${await jobs.dataPath('backups')}/${at}` : p.backup === false ? undefined : slashes(p.backup).replace(/\/+$/, '');
      const items = planned.map((file): TaskItem => {
        const saveTo = p.save && (p.output !== undefined || /\.lowpo$/i.test(file.path)) ? targetPath(file, p.output, 'lowpo') : undefined;
        return {
          file: file.path,
          ...(saveTo === undefined ? {} : { saveTo }),
          ...(saveTo !== undefined && p.output !== undefined ? { always: true } : {}),
          ...(saveTo !== undefined && backup !== undefined ? { backup: `${backup}/${saveTo.replace(/^([a-z]):/i, '$1').replace(/^\/+/, '')}` } : {}),
          ...(p.export ? { exports: formats.map((format) => ({ format, path: targetPath(file, p.export!.output, format) })) } : {}),
        };
      });
      checkTargets(items.flatMap((item) => [...(item.saveTo ? [{ file: item.file, path: item.saveTo }] : []), ...(item.exports ?? []).map(({ path }) => ({ file: item.file, path }))]));

      const checking = p.check === true ? { stopAt: 'high' as const, params: {} } : p.check || null;
      const task: ModelTask = {
        op: 'model',
        ...(p.commands ? { steps: p.commands as Step[] } : {}),
        ...(script ? { script } : {}),
        ...(checking ? { check: { params: checking.params, stopAt: checking.stopAt === 'never' ? null : checking.stopAt } } : {}),
        dryRun: p.dryRun,
        overwrite: p.overwrite,
        ...(p.export ? { animations: p.export.animations } : {}),
      };
      const work = JSON.stringify({ ...task, save: p.save, output: p.output, export: p.export });
      const workers = workerCount(services, items.length, p.concurrency, p.memoryLimit);
      const report = p.report === undefined ? `${await jobs.dataPath('runs')}/${at}-${crypto.randomUUID().slice(0, 4)}.jsonl` : slashes(p.report);
      const journal = await Journal.open(jobs, report, work, p.dryRun, p.resume);

      return asJob(ctx, { kind: 'batch', title: 'files_run', detail: report, total: items.length, background: p.async }, async (progress) => {
        const started = Date.now();
        const todo: TaskItem[] = [];
        let skipped = 0;
        for (const item of items) {
          const begun = journal.begun.get(item.file);
          // Files are replaced as a whole: if this one is newer than when it was begun, the work is in it.
          if (begun !== undefined && !p.dryRun && item.saveTo === item.file && ((await disk.stat(item.file))?.modified ?? 0) !== begun) {
            await journal.end({ file: item.file, ok: true, changed: true, saved: item.file, warnings: ['Was saved right before the run was interrupted; a check or an export may be missing'] });
          }
          const entry = journal.done.get(item.file);
          // One that failed after it was saved over itself is not worked on twice either.
          if (entry && (entry.ok || (!p.dryRun && entry.saved === item.file))) skipped++;
          else todo.push(item);
        }
        const temp = task.check ? await jobs.tempFolder() : undefined;
        try {
          let done = skipped;
          progress.step(done);
          await runPool(services, { ...task, temp }, todo, {
            workers,
            memoryMb: p.memoryLimit,
            agent: ctx.agent,
            signal: progress.signal,
            async started(index) {
              const { file, saveTo } = todo[index];
              await journal.begin(file, (await disk.stat(saveTo ?? file))?.modified ?? 0);
              progress.step(done, file);
            },
            async done(index, outcome) {
              const { file } = todo[index];
              await journal.end({ file, ok: outcome.ok, ...(outcome.error === undefined ? {} : { error: outcome.error }), ...((outcome.result ?? {}) as Partial<ModelResult>) });
              progress.step(++done, file);
            },
          });
        } finally {
          if (temp !== undefined) await jobs.removeTemp(temp).catch(() => undefined);
        }

        const entries = items.map((item) => journal.done.get(item.file)).filter((entry): entry is Entry => entry !== undefined);
        const failed = entries.filter((entry) => !entry.ok);
        const saved = entries.flatMap((entry) => (entry.saved ? [entry.saved] : []));
        const findings = entries.filter((entry) => (entry.findings?.total ?? 0) > 0);
        const told = entries.filter((entry) => entry.result !== undefined || entry.logs || entry.warnings);
        return {
          ok: failed.length === 0 && !progress.signal.aborted,
          files: items.length,
          done: entries.length - failed.length,
          changed: entries.filter((entry) => entry.changed).length,
          failedCount: failed.length,
          failed: failed.slice(0, LISTED).map(({ file, error }) => ({ file, error })),
          skipped,
          ...(p.dryRun ? { dryRun: true, wouldChange: saved.slice(0, LISTED) } : { changedFiles: saved.slice(0, LISTED) }),
          ...(saved.length > LISTED ? { more: saved.length - LISTED } : {}),
          ...(p.export ? { exported: entries.reduce((sum, entry) => sum + (entry.exported?.length ?? 0), 0) } : {}),
          ...(task.check
            ? {
                findings: findings.reduce((sum, entry) => sum + entry.findings!.total, 0),
                filesWithFindings: findings.slice(0, LISTED).map(({ file, findings: counts, worst }) => ({ file, ...counts, worst: worst?.[0] })),
              }
            : {}),
          report,
          ...(backup !== undefined && entries.some((entry) => entry.backup) ? { backup } : {}),
          processes: Math.max(1, workers),
          seconds: Math.round((Date.now() - started) / 100) / 10,
          ...(progress.signal.aborted ? { cancelled: true, open: items.length - entries.length } : {}),
          ...(told.length > 0 && entries.length <= 20 ? { results: told.map(({ file, result, logs, warnings }) => ({ file, result, logs, warnings })) } : {}),
        };
      });
    },
  }),
];
