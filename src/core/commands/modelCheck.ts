// Checking model files and repairing them: model.check, model.fix, several models placed together (model.*).
import { z } from 'zod';
import type { SheetAnnotation } from '../agent/service';
import { fileExtension, fileStem, loadModel, MODEL_EXTENSIONS, requireBatch } from '../batch/load';
import { CANCELLED, runFileTask } from '../batch/run';
import type { BatchFile } from '../batch/service';
import '../batch/tasks';
import { cardLayout, cardSheet, type Card } from '../capture/cards';
import { isAbsolutePath, resolveFile } from '../capture/findings';
import { asJob, checkOutput, deliver, type Progress } from '../capture/run';
import type { SnapshotView } from '../capture/service';
import { assemblyRules, checkAssembly, type AssemblyModel } from '../check/assembly';
import { Exceptions, exceptionSchema, parseExceptions } from '../check/exceptions';
import { severities, type Finding } from '../check/finding';
import { fixDocument, fixRules, type FixOptions } from '../check/fix';
import { defaultLimits, limitsSchema, modelRules, type CheckOptions } from '../check/options';
import { atLeast, countFindings, countSeverities, reportText, shortFinding } from '../check/report';
import { checkDocument, compareFindings, type CheckResult } from '../check/run';
import type { FixTaskParams, FixTaskResult } from '../check/tasks';
import { initModifiers } from '../modifiers/evaluate';
import { parseProject } from '../project';
import { REFS_HINT, resolveObjectIds } from '../refs';
import { activeDoc } from '../state';
import type { DocState, Services } from '../types';
import { defineCommand, docState, updateDocState, type AnyCommand, type CommandContext } from './registry';

/** Entries of a list in a result; the report has them all. */
const MAX_LISTED = 20;
/** A file that takes longer is given up (milliseconds); only possible with workers. */
const FILE_TIME = 10 * 60_000;
/** An open document is checked in the window: each rule stops after this time (milliseconds). */
const DOCUMENT_TIME = 6000;
/** More files than this are repaired as a job, because a command that writes keeps all others waiting. */
const FIX_AT_ONCE = 10;
const PICTURE = { width: 360, height: 270 };

const listed = <T>(key: string, items: readonly T[], max = MAX_LISTED): Record<string, unknown> =>
  items.length === 0 ? {} : { [key]: items.slice(0, max), ...(items.length > max ? { [`more${key[0].toUpperCase()}${key.slice(1)}`]: items.length - max } : {}) };

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

const finite = z.number().finite();
const vec = z.tuple([finite, finite, finite]);
const filesParam = z
  .array(z.string().min(1))
  .min(1)
  .max(5000)
  .optional()
  .describe('Absolute paths of model files (.lowpo, .obj, .glb, .gltf), of folders (with their subfolders) or patterns with * ? **. They are not opened as tabs. Default: the document the call is about.');
const limitsParam = limitsSchema.optional().describe('Limits of the rules; what is left out keeps its default.');
const reportParam = z.string().min(1).optional().describe('Absolute path of a .json file that gets every finding, with camera and triangles; image_findings draws it.');
const topParam = z.number().int().min(0).max(200).default(10).describe('How many of the worst findings to return; all of them are in the report.');
const asyncParam = z.boolean().default(false).describe('Return { jobId } at once; the result waits in the job (job_status).');

function requireReport(path: string | undefined): void {
  if (path === undefined) return;
  if (!isAbsolutePath(path) || fileExtension(path) !== 'json') throw new Error(`report must be the absolute path of a .json file, not "${path}"`);
}

async function modelFiles(services: Services, patterns: readonly string[]): Promise<BatchFile[]> {
  for (const file of patterns) if (!isAbsolutePath(file)) throw new Error(`"${file}" is not an absolute path`);
  const found = await requireBatch(services).files.list(patterns, MODEL_EXTENSIONS);
  if (found.length === 0) throw new Error(`No model files (${MODEL_EXTENSIONS.map((e) => `.${e}`).join(', ')}) in: ${patterns.join(', ')}`);
  return found;
}

const forJob = (progress: Progress, total: number) => {
  let done = 0;
  // The pool reports from its own callbacks: a cancelled job ends through the signal, not through a throw in there.
  return (path: string) => {
    done = Math.min(total, done + 1);
    if (!progress.signal.aborted) progress.step(done, path);
  };
};

const RULES_HINT =
  'Rules: coplanar = faces that look the same way in (nearly) one plane and flicker, also within an object, with the overlapping m² and both materials; hidden = faces inside solids that can never be seen; intersect = meshes that run through each other (depth and length of the cut); loose = parts that touch nothing; flipped = faces that look inwards; open_edge = holes; non_manifold = edges with more than two faces; degenerate = faces without area; duplicate = the same face twice; thin = walls and parts that are too thin; uv = missing, stretched, mirrored or (uvOverlap) overlapping UVs and texture density outside the limits; budget = too many triangles, materials or objects; size, origin = implausible size, origin not where it belongs; naming = materials that are not in limits.materials. ' +
  'Severity: high = seen by the player (a visible coplanar overlap of two different materials, or visible faces looking inwards, from limits.highArea on); medium = worth a look; low = harmless or out of sight. ';

/** The findings of one or more models as a result, and as a file when a report is wanted. */
async function handOver(
  ctx: CommandContext,
  p: { report?: string; top: number },
  head: Record<string, unknown>,
  findings: Finding[],
  models: number,
  withFile: boolean,
): Promise<Record<string, unknown>> {
  findings.sort(compareFindings);
  const summary = { models, modelsWithFindings: new Set(findings.map((f) => f.file)).size, findings: findings.length, ...countSeverities(findings), rules: countFindings(findings) };
  if (p.report !== undefined) await requireBatch(ctx.services).files.writeText(p.report, reportText({ ...head, summary }, findings));
  return { ...summary, worst: findings.slice(0, p.top).map((f) => shortFinding(f, withFile)), ...(p.report !== undefined ? { report: p.report } : {}) };
}

const assemblyItem = z
  .object({
    file: z.string().min(1).describe('Model file; in a JSON file also relative to that file.'),
    name: z.string().min(1).max(200).optional().describe('Default: the file name. Several of the same name get numbers.'),
    position: vec.default([0, 0, 0]),
    rotation: vec.default([0, 0, 0]).describe('Euler XYZ, degrees.'),
    scale: z.union([finite.positive(), z.tuple([finite.positive(), finite.positive(), finite.positive()])]).default(1),
    gap: z
      .union([z.literal(true), z.object({ max: finite.min(0).default(10) }).strict()])
      .optional()
      .describe('This is a door leaf: report slits to its frame wider than max mm (default 10).'),
    sign: z
      .union([z.literal(true), z.object({ maxDistance: finite.min(0).default(10), overhang: finite.min(0).max(1).default(0.02) }).strict()])
      .optional()
      .describe('This is a sign: report when it is stuck in what is behind it, floats more than maxDistance mm (default 10) in front of it, or sticks out over its edge with more than the share overhang (default 0.02) of its area.'),
    sweep: z
      .object({
        axis: vec.default([0, 1, 0]).refine((a) => Math.hypot(...a) > 1e-9, 'axis must not be [0, 0, 0]'),
        pivot: vec.default([0, 0, 0]),
        from: finite.min(-720).max(720).default(0),
        to: finite.min(-720).max(720).default(90),
        step: finite.min(0.25).max(45).default(2),
        clearance: finite.min(0).max(100).default(2),
      })
      .strict()
      .optional()
      .describe("This turns: about axis through pivot (both in the model's own space, default the vertical axis through its origin), from ... to degrees. It is tried every step degrees; each side is made clearance mm smaller, so that touching does not count. What it already touches at from is left out."),
  })
  .strict();
type AssemblyItem = z.infer<typeof assemblyItem>;

/** The models of an assembly and what relative file names count from. */
async function assemblyItems(ctx: CommandContext, models: string | AssemblyItem[]): Promise<{ items: AssemblyItem[]; root: string | null; file: string }> {
  if (typeof models !== 'string') return { items: models, root: null, file: 'assembly' };
  if (!isAbsolutePath(models)) throw new Error(`models must be a list or the absolute path of a JSON file, not "${models}"`);
  let json: unknown;
  try {
    json = JSON.parse((await requireBatch(ctx.services).files.readText(models)).replace(/^\uFEFF/, ''));
  } catch (error) {
    throw new Error(`"${models}" cannot be read as JSON: ${errorText(error)}`);
  }
  const list = Array.isArray(json) ? json : (json as { models?: unknown } | null)?.models;
  if (!Array.isArray(list) || list.length === 0) throw new Error(`"${models}" must hold a list of models, or { "models": [...] }`);
  const items = list.map((entry, i) => {
    const one = assemblyItem.safeParse(entry);
    if (!one.success) throw new Error(`"${models}", model ${i + 1}: ${one.error.issues.map((x) => `${x.path.join('.') || 'entry'}: ${x.message}`).join('; ')}`);
    return one.data;
  });
  return { items, root: models.replace(/\\/g, '/').replace(/\/[^/]*$/, ''), file: models };
}

interface Comparison {
  name: string;
  before: DocState;
  after: DocState;
  caption: string;
  worst?: Finding;
}

/** The same views before and after a repair, one row of a sheet per model. */
async function comparisonCard(services: Services, { name, before, after, caption, worst }: Comparison): Promise<Card> {
  const views: SnapshotView[] = ['iso', ...(worst?.camera ? [{ ...worst.camera, name: 'place' }] : [])];
  const old = await services.snapshots!.render(before, views, PICTURE);
  // A preset frames the model as it is now; the camera of the first picture keeps both the same.
  const now = await services.snapshots!.render(after, old.pictures.map((picture) => picture.camera), PICTURE);
  const label = (text: string): SheetAnnotation[] => [{ x: 26, y: 16, text }];
  return {
    caption: [name, caption],
    pictures: old.pictures.flatMap((picture, i) => [
      { base64: picture.base64, annotations: label('before') },
      { base64: now.pictures[i].base64, annotations: label('after') },
    ]),
  };
}

const sentence = (before: CheckResult, after: CheckResult): string => {
  const words = (r: CheckResult) => {
    const { high } = countSeverities(r.findings);
    const area = countFindings(r.findings).coplanar?.area ?? 0;
    return `${high} high, coplanar ${Number(area.toPrecision(3))} m²`;
  };
  return `${words(before)} -> ${words(after)}`;
};

async function comparisonSheets(services: Services, cards: readonly Card[], output: string | undefined) {
  const views = Math.max(...cards.map((card) => card.pictures.length));
  const layout = cardLayout(cards.length, views, PICTURE.width, PICTURE.height, 1);
  const images: { label: string; base64: string }[] = [];
  for (let at = 0; at < cards.length; at += layout.rows) images.push({ label: `${at + 1}`, base64: await services.agent!.composeSheet(cardSheet(layout, cards.slice(at, at + layout.rows))) });
  return deliver(services, 'Repair', images, output, 'fix');
}

/** The first free name for a copy of the old file. */
async function backupPath(services: Services, path: string): Promise<string> {
  const { files } = requireBatch(services);
  for (let i = 0; ; i++) {
    const name = `${path}${i === 0 ? '' : `.${i}`}.bak`;
    if ((await files.stat(name)) === null) return name;
  }
}

const pathKey = (path: string) => path.replace(/\\/g, '/').toLowerCase();

interface FixParams {
  files: string[];
  dryRun: boolean;
  backup: boolean;
  report?: string;
  pictures: number;
  output?: string;
  async: boolean;
}

async function fixFiles(ctx: CommandContext, p: FixParams, fix: FixOptions) {
  const { services } = ctx;
  const found = await modelFiles(services, p.files);
  const { files } = requireBatch(services);
  const detached = found.length > FIX_AT_ONCE && !!services.jobs;
  return asJob(ctx, { kind: 'check', title: 'model_fix', detail: p.files.join(', '), total: found.length, background: p.async || detached }, async (progress) => {
    const check: CheckOptions = { rules: modelRules, limits: fix.limits, triangles: 0 };
    const drawn = services.snapshots && services.agent ? p.pictures : 0;
    const params: FixTaskParams = { fix, check, write: !p.dryRun || drawn > 0 };
    const failed: { file: string; error: string }[] = [];
    const results: { file: string; entry: Record<string, unknown>; high: number }[] = [];
    const cards: Card[] = [];
    const count = forJob(progress, found.length);
    let unchanged = 0;
    let written = 0;
    let pictures = 0;
    let removed = 0;
    // Files are written one after the other as they come from the workers, so that no text waits in memory for long.
    let tail: Promise<void> = Promise.resolve();

    const take = async (file: BatchFile, r: FixTaskResult) => {
      if (progress.signal.aborted) return;
      if (!r.changed) {
        unchanged++;
        return;
      }
      const text = r.text;
      r.text = undefined;
      const picture = drawn > 0 && pictures < drawn && text !== undefined;
      let states: [DocState, DocState] | null = null;
      if (picture) {
        pictures++;
        // Read before the file is replaced.
        try {
          states = [(await loadModel(services, file.path)).state, await afterState(services, file.path, text)];
        } catch (error) {
          r.report.notes.push(`No pictures: ${errorText(error)}`);
        }
      }
      let backup: string | undefined;
      if (!p.dryRun) {
        const app = (ctx.root ?? ctx).get();
        const open = Object.values(app.docs).find((doc) => doc.filePath && pathKey(doc.filePath) === pathKey(file.path));
        if (open) throw new Error(`The file is open in the editor as document "${open.id}": call model.fix with that documentId and save it, or close it first`);
        const now = await files.stat(file.path);
        if (!now || now.modified !== file.modified || now.size !== file.size) throw new Error('The file was changed by someone else meanwhile; nothing was written');
        if (p.backup) {
          backup = await backupPath(services, file.path);
          await files.writeBytes(backup, await files.readBytes(file.path));
        }
        await files.writeText(file.path, text!);
        written++;
      }
      const { removed: gone, notes, ...rest } = r.report;
      removed += r.before.triangles - r.after.triangles;
      const after = countSeverities(r.after.findings);
      results.push({
        file: file.path,
        high: after.high,
        entry: {
          file: file.path,
          ...changes(gone, rest),
          triangles: [r.before.triangles, r.after.triangles],
          before: { ...countSeverities(r.before.findings), rules: countFindings(r.before.findings) },
          after: { ...after, rules: countFindings(r.after.findings) },
          look: r.look,
          ...(notes.length ? { notes } : {}),
          ...(backup ? { backup } : {}),
        },
      });
      if (states) {
        try {
          await initModifiers();
          cards.push(await comparisonCard(services, { name: fileStem(file.path), before: states[0], after: states[1], caption: sentence(r.before, r.after), worst: r.before.findings[0] }));
        } catch (error) {
          failed.push({ file: file.path, error: `The pictures could not be drawn: ${errorText(error)}` });
        }
      }
    };

    try {
      await runFileTask<FixTaskResult>(services, 'model.fix', found, params, {
        signal: progress.signal,
        timeout: FILE_TIME,
        onDone(index, outcome) {
          const file = found[index];
          tail = tail
            .then(async () => {
              if (outcome.ok) await take(file, outcome.value);
              else failed.push({ file: file.path, error: outcome.error });
            })
            .catch((error: unknown) => void failed.push({ file: file.path, error: errorText(error) }))
            .then(() => count(file.path));
        },
      });
    } catch (error) {
      await tail;
      if (progress.signal.aborted && written > 0) throw new Error(`${CANCELLED}: ${written} of ${found.length} files were already repaired`);
      throw error;
    }
    await tail;
    const byFile = (a: { file: string }, b: { file: string }) => (a.file < b.file ? -1 : a.file > b.file ? 1 : 0);
    results.sort(byFile);
    failed.sort(byFile);
    if (failed.length === found.length && results.length === 0) throw new Error(`None of the ${found.length} files could be repaired. ${failed[0].file}: ${failed[0].error}`);
    if (p.report !== undefined) {
      await files.writeText(p.report, `${JSON.stringify({ tool: 'model.fix', dryRun: p.dryRun, models: found.length, unchanged, failed, files: results.map((r) => r.entry) }, null, 2)}\n`);
    }
    let sheet: Record<string, unknown> = {};
    if (cards.length > 0) {
      cards.sort((a, b) => (a.caption[0] < b.caption[0] ? -1 : 1));
      sheet = await comparisonSheets(services, cards, p.output).then(
        ({ files: paths, ...rest }) => ({ ...rest, ...(paths ? { pictures: paths } : {}) }),
        (error: unknown) => ({ note: `The pictures could not be put together: ${errorText(error)}` }),
      );
    }
    return {
      dryRun: p.dryRun,
      models: found.length,
      changed: results.length,
      unchanged,
      written,
      trianglesRemoved: removed,
      highAfter: results.reduce((sum, r) => sum + r.high, 0),
      ...listed('files', results.map((r) => r.entry), 10),
      ...listed('failed', failed),
      ...(p.report !== undefined ? { report: p.report } : {}),
      ...sheet,
      ...(p.dryRun && results.length ? { next: 'Nothing was written. Call again with dryRun false to change the files.' } : {}),
    };
  });
}

/** Only what happened: zeros say nothing. */
function changes(removed: { degenerate: number; duplicate: number; hidden: number }, rest: { turned: number; holesClosed: number; lifted: number; largestLift: number; cut: number; objects: string[] }) {
  const { objects, ...counts } = rest;
  const own = Object.entries({ removedDegenerate: removed.degenerate, removedDuplicate: removed.duplicate, removedHidden: removed.hidden, ...counts }).filter(([, n]) => n > 0);
  return { ...Object.fromEntries(own), ...listed('objects', objects) };
}

/** The new content of a file as a state. */
async function afterState(services: Services, path: string, text: string): Promise<DocState> {
  if (fileExtension(path) === 'lowpo') return parseProject(text).state;
  const batch = requireBatch(services);
  return (await loadModel({ ...services, batch: { ...batch, files: { ...batch.files, readText: () => Promise.resolve(text) } } }, path)).state;
}

async function fixOpenDocument(ctx: CommandContext, p: { dryRun: boolean; pictures: number; output?: string; report?: string }, fix: FixOptions) {
  await initModifiers();
  const before = docState(ctx);
  const name = activeDoc(ctx.get()).name;
  const { state: after, report, look } = fixDocument(before, fix);
  const { removed, notes, ...rest } = report;
  const check: CheckOptions = { rules: modelRules, limits: fix.limits, triangles: 0, timeLimit: DOCUMENT_TIME };
  const old = checkDocument(before, name, check, fix.ids);
  const now = after === before ? old : checkDocument(after, name, check, fix.ids);
  if (!p.dryRun && after !== before) updateDocState(ctx, () => after);
  const result: Record<string, unknown> = {
    dryRun: p.dryRun,
    changed: after !== before,
    ...changes(removed, rest),
    triangles: [old.triangles, now.triangles],
    before: { ...countSeverities(old.findings), rules: countFindings(old.findings) },
    after: { ...countSeverities(now.findings), rules: countFindings(now.findings) },
    look,
    ...(notes.length ? { notes } : {}),
  };
  if (p.report !== undefined) await requireBatch(ctx.services).files.writeText(p.report, `${JSON.stringify({ tool: 'model.fix', model: name, ...result }, null, 2)}\n`);
  if (after === before || p.pictures === 0 || !ctx.services.snapshots || !ctx.services.agent) return result;
  try {
    const card = await comparisonCard(ctx.services, { name, before, after, caption: sentence(old, now), worst: old.findings[0] });
    const { files: paths, ...sheet } = await comparisonSheets(ctx.services, [card], p.output);
    return { ...result, ...sheet, ...(paths ? { pictures: paths } : {}) };
  } catch (error) {
    // The repair is done; a picture that fails must not undo it.
    return { ...result, note: `The pictures could not be drawn: ${errorText(error)}` };
  }
}

export const modelCheckCommands: readonly AnyCommand[] = [
  defineCommand({
    id: 'model.check',
    title: 'Modelle prüfen',
    description:
      'Checks model files or a document for geometry errors. Changes nothing and opens no tabs; files are spread over the processor cores, a folder of thousands is one call. ' +
      RULES_HINT +
      'Exceptions hide exactly one finding each: { model, rule, objects, materials?, area?, reason }; those that fit nothing are returned as unusedExceptions, those that fit several findings as ambiguousExceptions (they hide none). ' +
      'Returns { models, modelsWithFindings, findings, high, medium, low, rules: { rule: { findings, high, area } }, worst: [the top findings], failed: [{ file, error }], incomplete, report }. A file that cannot be read does not stop the others. ' +
      'Files run as a job with progress that can be cancelled. An open document is checked in the window with 6 s per rule at most; rules that ran out of time are named in incomplete. ' +
      'Example: { files: ["C:/game/models"], report: "C:/game/check.json", exceptions: "C:/game/exceptions.json" }, then image_findings { report: "C:/game/check.json" }.',
    params: z.object({
      files: filesParam,
      ids: z.array(z.string()).min(1).optional().describe(`Only these objects of the document (not with files). ${REFS_HINT}`),
      rules: z.array(z.enum(modelRules)).min(1).optional().describe('Default: all rules.'),
      limits: limitsParam,
      minSeverity: z.enum(severities).default('low').describe('Leaves out findings below this, also from the counts and the report.'),
      exceptions: z.union([z.string().min(1), z.array(exceptionSchema).max(5000)]).optional().describe('Accepted findings: absolute path of a JSON file (a list, or { "exceptions": [...] }) or the list itself.'),
      report: reportParam,
      top: topParam,
      async: asyncParam,
    }),
    history: false,
    concurrent: true,
    async run(ctx, p) {
      if (p.files && p.ids) throw new Error('ids are objects of the document; they cannot be used together with files');
      requireReport(p.report);
      const rules = modelRules.filter((rule) => !p.rules || p.rules.includes(rule));
      const limits = p.limits ?? defaultLimits;
      // Taken now: the document may change while files are read.
      const doc = p.files ? null : activeDoc(ctx.get());
      const ids = p.ids && doc ? resolveObjectIds(doc.state, p.ids) : undefined;
      const list = typeof p.exceptions === 'string' ? await readExceptions(ctx, p.exceptions) : (p.exceptions ?? []);
      const exceptions = new Exceptions(list);
      const options: CheckOptions = { rules, limits, ...(p.report === undefined ? { triangles: 0 } : {}) };
      const head = (more: Record<string, unknown>) => ({ tool: 'model.check', rules, minSeverity: p.minSeverity, limits, ...more });
      const accepted = (files: readonly string[]) => {
        const unused = exceptions.unused(files, rules);
        return {
          ...(list.length ? { exceptions: { hidden: exceptions.hidden, unused: unused.length } } : {}),
          ...listed('unusedExceptions', unused),
          ...listed('ambiguousExceptions', exceptions.ambiguous()),
        };
      };

      if (doc) {
        await initModifiers();
        const file = doc.filePath ?? doc.name;
        const result = checkDocument(doc.state, file, { ...options, timeLimit: DOCUMENT_TIME }, ids);
        const findings = atLeast(exceptions.apply(file, result.findings), p.minSeverity);
        const notes = { ...accepted([file]), ...(result.incomplete.length ? { incomplete: result.incomplete } : {}) };
        return { ...(await handOver(ctx, p, head(notes), findings, 1, false)), triangles: result.triangles, ...notes };
      }

      const found = await modelFiles(ctx.services, p.files!);
      return asJob(ctx, { kind: 'check', title: 'model_check', detail: p.report ?? p.files!.join(', '), total: found.length, background: p.async }, async (progress) => {
        const count = forJob(progress, found.length);
        const outcomes = await runFileTask<CheckResult>(ctx.services, 'model.check', found, options, { signal: progress.signal, timeout: FILE_TIME, onDone: (index) => count(found[index].path) });
        const findings: Finding[] = [];
        const failed: { file: string; error: string }[] = [];
        const incomplete: { file: string; rules: string[] }[] = [];
        outcomes.forEach((outcome, i) => {
          const file = found[i].path;
          if (!outcome.ok) {
            failed.push({ file, error: outcome.error });
            return;
          }
          for (const finding of atLeast(exceptions.apply(file, outcome.value.findings), p.minSeverity)) findings.push(finding);
          if (outcome.value.incomplete.length) incomplete.push({ file, rules: outcome.value.incomplete });
        });
        if (failed.length === found.length) throw new Error(`None of the ${found.length} files could be checked. ${failed[0].file}: ${failed[0].error}`);
        const checked = found.map((f) => f.path).filter((path) => !failed.some((f) => f.file === path));
        const notes = { ...accepted(checked), ...listed('incomplete', incomplete) };
        const result = await handOver(ctx, p, head({ failed, ...notes }), findings, checked.length, true);
        return { ...result, ...notes, ...listed('failed', failed) };
      });
    },
  }),

  defineCommand({
    id: 'model.fix',
    title: 'Modelle reparieren',
    description:
      'Repairs what model.check finds, in files (without opening them) or in a document (one undo step), without changing how the model looks. In this order: degenerate = removes faces without area; duplicate = removes copies of a face; hidden = removes faces inside solids; flipped = turns faces that look inwards; open_edge = closes flat holes up to hole mm; coplanar = separates faces that flicker: mode "lift" moves the upper one out by lift mm (its rim is closed), "cut" cuts the covered part out of the lower one, which moves nothing but adds faces. ' +
      'Which one is on top: the one in front; in exactly one plane the smaller one. The underside a model stands on is never moved. UVs, materials, marked edges, groups, origins and metadata stay. Objects that cannot be edited directly (placed assets, objects with modifiers, bound meshes) are left alone and named in notes. ' +
      'Files: dryRun is true by default, so nothing is written until you pass dryRun false; then each old file is kept beside the new one as <name>.bak (backup false: not). .lowpo and .obj are written; .glb and .gltf are not repaired in place. An .obj is written anew, still naming its old .mtl. More than 10 files run as a job: the call returns { jobId } at once. A file that is open in a tab is refused: pass documentId instead. Documents: dryRun is false by default. ' +
      'Afterwards the model is checked again: before and after have the counts and m² per rule; look = of so many rays from all around, how many now see something else (a few at the outline are normal with lift). ' +
      'When the window can draw, a sheet before / after is returned as the image, or written to output. ' +
      'Example: { files: ["C:/game/ferry.lowpo"] }, look at the result, then { files: ["C:/game/ferry.lowpo"], dryRun: false }.',
    params: z.object({
      files: filesParam,
      ids: z.array(z.string()).min(1).optional().describe(`Only change these objects of the document (not with files); the others still count as surroundings. ${REFS_HINT}`),
      rules: z.array(z.enum(fixRules)).min(1).optional().describe('What to repair. Default: everything.'),
      mode: z.enum(['lift', 'cut']).default('lift'),
      lift: finite.min(0.1).max(100).default(3).describe('Distance between two layers afterwards (mm).'),
      hole: finite.min(0).max(10_000).default(50).describe('Holes up to this size are closed (mm, longest side).'),
      limits: limitsParam,
      dryRun: z.boolean().optional().describe('Only say what would change. Default: true for files, false for a document.'),
      backup: z.boolean().default(true).describe('Files: keep the old file as <name>.bak (.1.bak, ... when there is one).'),
      report: z.string().min(1).optional().describe('Absolute path of a .json file with the changes of every model.'),
      pictures: z.number().int().min(0).max(50).default(4).describe('Of how many changed models to draw pictures before and after; 0 = none.'),
      output: z.string().min(1).optional().describe('Absolute path of a folder or .png file for the pictures. Default: the first sheet is returned as the image.'),
      async: asyncParam,
    }),
    async run(ctx, p) {
      if (p.files && p.ids) throw new Error('ids are objects of the document; they cannot be used together with files');
      requireReport(p.report);
      checkOutput(p.output);
      const limits = p.limits ?? defaultLimits;
      if (p.lift <= limits.coplanarGap) throw new Error(`lift (${p.lift} mm) must be more than limits.coplanarGap (${limits.coplanarGap} mm), or the faces would still count as lying in one plane`);
      const fix: FixOptions = {
        rules: fixRules.filter((rule) => !p.rules || p.rules.includes(rule)),
        lift: p.lift / 1000,
        mode: p.mode,
        hole: p.hole / 1000,
        limits,
        ...(p.ids ? { ids: resolveObjectIds(docState(ctx), p.ids) } : {}),
      };
      if (p.files) return fixFiles(ctx, { ...p, files: p.files, dryRun: p.dryRun ?? true }, fix);
      return fixOpenDocument(ctx, { ...p, dryRun: p.dryRun ?? false }, fix);
    },
  }),

  defineCommand({
    id: 'model.check_assembly',
    title: 'Zusammengestellte Modelle prüfen',
    description:
      'Checks several model files placed together, e.g. a house with its interior, doors and signs: only what goes wrong BETWEEN the models is reported (use model.check for each model alone). Changes nothing and opens no tabs. ' +
      'Rules: coplanar, intersect, hidden (faces only the other models hide), loose (a model that touches no other and does not stand on the ground), and for the models that ask for it gap (slits between a door leaf and its frame, measured on its four sides), sign (stuck in the wall, floating before it, over its edge) and sweep (a door, barrier or lid turned about its hinge runs into something; says at which angle). ' +
      'models is a list or a JSON file with one (or { "models": [...] }): { file, name?, position?, rotation?, scale?, gap?, sign?, sweep? }. Door leaf and sign are taken as flat boxes: their thin horizontal side is the way through the wall. Positions and cameras of the findings are in the space of the assembly. ' +
      'Returns { models, findings, high, medium, low, rules, worst, report }. ' +
      'Example: { models: [{ file: "C:/game/house.lowpo" }, { file: "C:/game/door.lowpo", position: [1.2, 0, 3], gap: { max: 8 }, sweep: { to: 100 } }, { file: "C:/game/sign.obj", position: [0, 2.6, 3.05], sign: true }] }.',
    params: z.object({
      models: z.union([z.string().min(1), z.array(assemblyItem).min(1).max(500)]).describe('The placed models, or the absolute path of a JSON file with them.'),
      rules: z.array(z.enum(assemblyRules)).min(1).optional().describe('Default: all.'),
      limits: limitsParam,
      minSeverity: z.enum(severities).default('low'),
      report: reportParam,
      top: topParam,
      async: asyncParam,
    }),
    history: false,
    concurrent: true,
    async run(ctx, p) {
      requireReport(p.report);
      const { items, root, file } = await assemblyItems(ctx, p.models);
      const rules = assemblyRules.filter((rule) => !p.rules || p.rules.includes(rule));
      const limits = p.limits ?? defaultLimits;
      return asJob(ctx, { kind: 'check', title: 'model_check_assembly', detail: file, total: items.length + 1, background: p.async }, async (progress) => {
        const loaded = new Map<string, DocState>();
        const used = new Map<string, number>();
        const models: AssemblyModel[] = [];
        for (const [i, item] of items.entries()) {
          progress.step(i, item.file);
          const path = resolveFile(item.file, root);
          if (!isAbsolutePath(path)) throw new Error(`"${item.file}" is not an absolute path`);
          let state = loaded.get(path);
          if (!state) {
            try {
              state = (await loadModel(ctx.services, path)).state;
            } catch (error) {
              throw new Error(`Model ${i + 1}, "${path}": ${errorText(error)}`);
            }
            loaded.set(path, state);
          }
          const name = item.name ?? fileStem(path);
          const nth = (used.get(name) ?? 0) + 1;
          used.set(name, nth);
          models.push({
            name: nth === 1 ? name : `${name} #${nth}`,
            state,
            position: item.position,
            rotation: item.rotation,
            scale: typeof item.scale === 'number' ? [item.scale, item.scale, item.scale] : item.scale,
            ...(item.gap ? { gap: item.gap === true ? { max: 10 } : item.gap } : {}),
            ...(item.sign ? { sign: item.sign === true ? { maxDistance: 10, overhang: 0.02 } : item.sign } : {}),
            ...(item.sweep ? { sweep: item.sweep } : {}),
          });
        }
        progress.step(items.length);
        await initModifiers();
        const result = checkAssembly(models, file, { rules, limits });
        const findings = atLeast(result.findings, p.minSeverity);
        const { modelsWithFindings: _one, ...summary } = await handOver(ctx, p, { tool: 'model.check_assembly', rules, minSeverity: p.minSeverity, limits, placed: items }, findings, models.length, false);
        progress.step(items.length + 1);
        return { ...summary, triangles: result.triangles };
      });
    },
  }),
];

async function readExceptions(ctx: CommandContext, path: string) {
  if (!isAbsolutePath(path)) throw new Error(`exceptions must be a list or the absolute path of a JSON file, not "${path}"`);
  return parseExceptions(await requireBatch(ctx.services).files.readText(path), path);
}
