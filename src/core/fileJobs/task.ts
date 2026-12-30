// The work of files.run, files.export and files.index on one file, the same in the editor and in a worker process.
import { fileExtension, fileStem, loadModel, requireBatch } from '../batch/load';
import { headlessDocument, type HeadlessDocument } from '../batch/headless';
import type { AnyCommand } from '../commands/registry';
import { serializeProject } from '../project';
import { sameFileContent } from '../savedState';
import type { ExportFormat, Services } from '../types';
import { paramsError } from './errors';
import { describeModel, type ModelFacts } from './facts';
import { folderOf } from './paths';
import { requireFileJobs } from './service';
import { runSteps, type Step } from './steps';
import { drawThumbnail } from './thumbnail';

export interface ScriptSpec {
  language: 'js' | 'python';
  code?: string;
  file?: string;
  include?: string[];
  args?: unknown;
  timeoutMs?: number;
}

export interface CheckSpec {
  /** Parameters of model.check besides `files`. */
  params: Record<string, unknown>;
  /** What keeps a file from being written: `high` findings, any finding, or nothing. */
  stopAt: 'high' | 'any' | null;
}

export interface ModelTask {
  op: 'model';
  steps?: Step[];
  script?: ScriptSpec;
  check?: CheckSpec;
  /** Write nothing. */
  dryRun?: boolean;
  /** Save even if the file changed on disk meanwhile. */
  overwrite?: boolean;
  animations?: boolean;
  /** Folder for temporary files (needed for `check` of changed models). */
  temp?: string;
}

export interface IndexTask {
  op: 'index';
  /** Folder for the pictures; null: none. */
  thumbnails: string | null;
}

export type Task = ModelTask | IndexTask;

export interface TaskItem {
  file: string;
  /** Where a changed model goes; absent: it is not saved. */
  saveTo?: string;
  /** Save even if nothing changed (to another place). */
  always?: boolean;
  /** Where the file that `saveTo` replaces is copied first. */
  backup?: string;
  exports?: { format: ExportFormat; path: string }[];
}

export interface FindingCounts {
  total: number;
  high: number;
  medium: number;
  low: number;
}

export interface ModelResult {
  changed: boolean;
  saved?: string;
  backup?: string;
  /** Every file written by the exports, side files included. */
  exported?: string[];
  findings?: FindingCounts;
  /** The worst findings, in short. */
  worst?: { rule: string; severity: string; message?: string; object?: string }[];
  /** What the script returned, or the results of the commands. */
  result?: unknown;
  logs?: string[];
  warnings?: string[];
}

export type CommandLookup = (name: string) => AnyCommand | undefined;

/** Commands by id or tool name. Loaded when needed: the registry imports the commands that use this. */
export async function commandLookup(): Promise<CommandLookup> {
  const { commandsById } = await import('../commands');
  const byTool = new Map([...commandsById.values()].map((def) => [def.id.replaceAll('.', '_'), def]));
  return (name) => commandsById.get(name) ?? byTool.get(name);
}

export async function runTask(services: Services, task: Task, item: TaskItem): Promise<ModelResult | ModelFacts> {
  if (task.op === 'model') return runModel(services, task, item);
  const { state } = await loadModel(services, item.file);
  const facts = describeModel(state);
  if (task.thumbnails === null || facts.triangles === 0) return facts;
  const path = `${task.thumbnails}/${facts.hash}.png`;
  const { files } = requireBatch(services);
  if (!(await files.stat(path))) await files.writeBytes(path, await drawThumbnail(state));
  return { ...facts, thumbnail: path };
}

/** Long results stay in the log of the run, not in memory. */
const MAX_RESULT = 20_000;

function short(value: unknown): unknown {
  const text = JSON.stringify(value);
  return text !== undefined && text.length > MAX_RESULT ? `${text.slice(0, 200)}... (${text.length} characters, left out)` : value;
}

async function runModel(services: Services, task: ModelTask, item: TaskItem): Promise<ModelResult> {
  const { files } = requireBatch(services);
  const find = await commandLookup();
  const { name, state, warnings } = await loadModel(services, item.file);
  const doc = headlessDocument(name, state, services, item.file);
  const out: ModelResult = { changed: false };
  const notes = [...warnings];

  if (task.steps) out.result = short(await runSteps(doc, task.steps, find));
  if (task.script) {
    const { result, logs } = (await doc.run(find('script.run')!, task.script)) as { result: unknown; logs: { level: string; text: string }[] };
    out.result = short(result);
    if (logs.length > 0) out.logs = logs.slice(0, 50).map((l) => (l.level === 'log' ? l.text : `${l.level}: ${l.text}`));
  }
  out.changed = !sameFileContent(doc.state, state);

  if (task.check) {
    const { counts, worst } = await check(services, doc, find, task, item, out.changed);
    out.findings = counts;
    if (worst.length > 0) out.worst = worst;
    const stop = task.check.stopAt === 'any' ? counts.total : task.check.stopAt === 'high' ? counts.high : 0;
    if (stop > 0) {
      throw Object.assign(new Error(`The check found ${stop} ${task.check.stopAt === 'high' ? 'serious ' : ''}problem${stop === 1 ? '' : 's'}, so nothing was written. Worst: ${worst[0]?.rule ?? '?'}${worst[0]?.message ? ` - ${worst[0].message}` : ''}`), { result: out });
    }
  }

  const saves = item.saveTo !== undefined && (out.changed || item.always === true);
  // Everything is worked out before the first file is written: an export that fails leaves the model as it was.
  const exports: { path: string; result: ExportedFile }[] = [];
  for (const { format, path } of item.exports ?? []) {
    const result = (await doc.run(find('export.file')!, { format, name: fileStem(path), animations: task.animations ?? true })) as ExportedFile;
    notes.push(...(result.warnings ?? []).map((w) => `${format}: ${w}`));
    exports.push({ path, result });
  }
  if (saves) {
    if (!task.dryRun && item.backup !== undefined && (await files.stat(item.saveTo!))) {
      await requireFileJobs(services).copy(item.saveTo!, item.backup);
      out.backup = item.backup;
    }
    if (!task.dryRun) await files.writeText(item.saveTo!, serializeProject({ ...doc.doc, name: fileStem(item.saveTo!) }, { compact: true }), { overwrite: task.overwrite });
    out.saved = item.saveTo;
  }
  if (exports.length > 0) {
    out.exported = [];
    try {
      for (const { path, result } of exports) out.exported.push(...(await writeExport(services, path, result, task.dryRun === true)));
    } catch (error) {
      throw Object.assign(new Error(`${out.saved ? 'The model was saved, but an export was not written' : 'An export was not written'}: ${paramsError(error)}`), { result: out });
    }
  }
  if (notes.length > 0) out.warnings = [...new Set(notes)].slice(0, 20);
  return out;
}

interface ExportedFile {
  text?: string;
  base64?: string;
  mtl?: string;
  mtlName?: string;
  files?: { name: string; base64: string }[];
  warnings?: string[];
}

const fromBase64 = (text: string): Uint8Array => Uint8Array.from(atob(text), (c) => c.charCodeAt(0));

async function writeExport(services: Services, path: string, result: ExportedFile, dryRun: boolean): Promise<string[]> {
  const { files } = requireBatch(services);
  const folder = folderOf(path).replace(/\/$/, '');
  const side = (result.files ?? []).map((file) => ({ path: `${folder}/${file.name}`, base64: file.base64 }));
  const library = result.mtl !== undefined && result.mtlName ? `${folder}/${result.mtlName}` : null;
  if (!dryRun) {
    // The model last: a file that is there is complete.
    for (const file of side) await files.writeBytes(file.path, fromBase64(file.base64));
    if (library) await files.writeText(library, result.mtl!);
    if (result.base64 !== undefined) await files.writeBytes(path, fromBase64(result.base64));
    else if (/\.(obj|gltf|json)$/i.test(path)) await files.writeText(path, result.text!);
    else await files.writeBytes(path, new TextEncoder().encode(result.text!));
  }
  return [path, ...(library ? [library] : []), ...side.map((file) => file.path)];
}

/** What a result of model.check says, however much of it there is. */
export function readFindings(result: unknown): { counts: FindingCounts; worst: NonNullable<ModelResult['worst']> } {
  // { findings: 12, high: 1, medium: 4, low: 7, worst: [...] }
  const { findings: total, high = 0, medium = 0, low = 0, worst } = (result ?? {}) as { findings?: unknown; high?: number; medium?: number; low?: number; worst?: unknown };
  // Not understood must never look like nothing found.
  if (typeof total !== 'number') throw new Error('gave no number of findings');
  const findings = Array.isArray(worst) ? (worst as { rule?: string; severity?: string; message?: string; a?: { object?: string } }[]) : [];
  return {
    counts: { total, high, medium, low },
    worst: ['high', 'medium', 'low']
      .flatMap((severity) => findings.filter((f) => f.severity === severity))
      .slice(0, 3)
      .map((f) => ({ rule: f.rule ?? '?', severity: f.severity!, ...(f.message ? { message: f.message } : {}), ...(f.a?.object ? { object: f.a.object } : {}) })),
  };
}

export const NO_CHECK = 'model.check is not part of this Lowpo';

async function check(services: Services, doc: HeadlessDocument, find: CommandLookup, task: ModelTask, item: TaskItem, changed: boolean) {
  const def = find('model.check');
  if (!def) throw new Error(NO_CHECK);
  let file = item.file;
  if (changed || fileExtension(file) !== 'lowpo') {
    if (!task.temp) throw new Error('Checking a changed model needs a temporary folder');
    // The name counts for the naming rules, so it stays; the folder is its own.
    file = `${task.temp}/${crypto.randomUUID()}/${fileStem(item.file)}.lowpo`;
    await requireBatch(services).files.writeText(file, serializeProject(doc.doc, { compact: true }));
  }
  try {
    return readFindings(await doc.run(def, { ...task.check!.params, files: [file] }));
  } catch (error) {
    throw new Error(`model.check: ${paramsError(error)}`);
  }
}
