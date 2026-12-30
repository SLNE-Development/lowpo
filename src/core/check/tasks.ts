// Checking and repairing one model file from its bytes: what runs in the workers. DOM-free.
import { fileExtension } from '../batch/load';
import { decodeText, readModel, type FileTaskEnv, type FileTaskInput } from '../batch/run';
import { parseProject, serializeProject } from '../project';
import { createDoc } from '../state';
import type { DocState } from '../types';
import type { Finding } from './finding';
import { fixDocument, type FixOptions, type FixReport } from './fix';
import type { CheckOptions } from './options';
import { checkDocument, type CheckResult } from './run';

export async function checkFileTask(input: FileTaskInput, options: CheckOptions, env: FileTaskEnv): Promise<CheckResult> {
  const { state } = await readModel(input, env.importer);
  return checkDocument(state, input.path, options);
}

export interface FixTaskParams {
  fix: FixOptions;
  /** The check before and after the repair. */
  check: CheckOptions;
}

export interface FixTaskResult {
  changed: boolean;
  report: FixReport;
  look: { rays: number; changed: number };
  before: CheckResult;
  after: CheckResult;
  /** The new content of the file; only when something changed. */
  text?: string;
}

/** The repaired document in the format of its file. */
async function written(input: FileTaskInput, name: string, state: DocState, env: FileTaskEnv): Promise<string> {
  if (fileExtension(input.path) === 'lowpo') return serializeProject(createDoc(name, state, null), { compact: true });
  if (!env.exporter) throw new Error('The exporter is not ready yet');
  const result = await env.exporter.export(state, { format: 'obj', name });
  // The material library beside the file stays as it is, so the new file has to go on naming it.
  const library = /^mtllib .*$/m.exec(await decodeText(input.bytes))?.[0].trimEnd();
  return result.text!.replace(/^mtllib .*\n/m, () => (library ? `${library}\n` : ''));
}

export async function fixFileTask(input: FileTaskInput, params: FixTaskParams, env: FileTaskEnv): Promise<FixTaskResult> {
  const format = fileExtension(input.path);
  if (format !== 'lowpo' && format !== 'obj') throw new Error(`.${format} files cannot be repaired in place: open the file, run model.fix on the document and export it again`);
  const { name, state } = format === 'lowpo' ? parseProject(await decodeText(input.bytes)) : await readModel(input, env.importer);
  const { state: next, report, look } = fixDocument(state, params.fix);
  const before = checkDocument(state, input.path, params.check);
  if (next === state) return { changed: false, report, look, before, after: before };
  return { changed: true, report, look, before, after: checkDocument(next, input.path, params.check), text: await written(input, name, next, env) };
}

/** How many findings and how much area per rule. */
export function countFindings(findings: readonly Finding[]): Record<string, { findings: number; high: number; area?: number }> {
  const out: Record<string, { findings: number; high: number; area?: number }> = {};
  for (const f of findings) {
    const entry = (out[f.rule] ??= { findings: 0, high: 0 });
    entry.findings++;
    if (f.severity === 'high') entry.high++;
    if (f.area !== undefined) entry.area = Math.round(((entry.area ?? 0) + f.area) * 1e4) / 1e4;
  }
  return out;
}
