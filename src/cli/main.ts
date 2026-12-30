// The hidden page of a command line instance (src-tauri/src/cli.rs): runs one command with the same registry and
// services as the editor, prints its result as JSON and ends the process.
import './hiddenPage';
import { invoke } from '@tauri-apps/api/core';
import { z } from 'zod';
import { useJobs } from '../app/jobs';
import { installServices } from '../app/services';
import { execute, services, useApp } from '../app/store';
import { guardedBatch } from '../core/batch/guard';
import { loadModel, requireBatch } from '../core/batch/load';
import { commands, commandsById } from '../core/commands';
import type { AnyCommand } from '../core/commands/registry';
import { paramsError } from '../core/fileJobs/errors';
import { isAbsolutePath, resolvePath } from '../core/fileJobs/paths';
import { serveWorker } from '../core/fileJobs/worker';
import { isFinished } from '../core/jobs';
import { initModifiers } from '../core/modifiers/evaluate';
import { serializeProject } from '../core/project';
import { activeDoc, createDoc } from '../core/state';
import { initMinecraftAssets } from '../mcassets';
import { installTextureLibrary } from '../texlib';
import { absolutePaths, describeOptions, exitCode, parseCommandLine, UsageError, VERBS, type Options, type Schema } from './args';

interface Invocation {
  verb: string;
  args: string[];
  cwd: string;
  agent: string | null;
}

const print = (text: string) => invoke<void>('cli_print', { text });
const note = (text: string) => invoke<void>('cli_note', { text });
const exit = (code: number) => invoke<void>('cli_exit', { code });

const schemaOf = (def: AnyCommand) => z.toJSONSchema(def.params, { io: 'input', unrepresentable: 'any' }) as Schema & { required?: string[] };

function findCommand(name: string): AnyCommand {
  const def = commandsById.get(name) ?? commands.find((c) => c.id.replaceAll('.', '_') === name);
  if (def) return def;
  const last = name.split(/[._]/).at(-1)!.toLowerCase();
  const close = commands.filter((c) => c.id.includes(last)).slice(0, 5).map((c) => c.id);
  throw new UsageError(`Unknown command "${name}".${close.length > 0 ? ` Similar: ${close.join(', ')}.` : ''} "commands" lists all`);
}

/** Lines about the running jobs on standard error, at most two per second. */
function showProgress(): () => void {
  let last = '';
  let next = 0;
  return useJobs.subscribe(({ jobs }) => {
    const job = jobs.findLast((j) => !isFinished(j.status) && j.total !== null);
    if (!job || Date.now() < next) return;
    const line = `[${job.done}/${job.total}] ${job.current ?? job.title}${job.eta ? ` (${Math.ceil(job.eta)} s left)` : ''}`;
    if (line === last) return;
    last = line;
    next = Date.now() + 500;
    void note(line);
  });
}

/** What a command that went on as a job came to. */
async function finished(result: unknown): Promise<unknown> {
  const id = (result as { jobId?: unknown } | null)?.jobId;
  if (typeof id !== 'string' || !useJobs.getState().jobs.some((job) => job.id === id)) return result;
  const job = await new Promise<ReturnType<typeof useJobs.getState>['jobs'][number]>((resolve) => {
    const look = () => {
      const now = useJobs.getState().jobs.find((j) => j.id === id);
      if (!now || !isFinished(now.status)) return false;
      stop();
      resolve(now);
      return true;
    };
    const stop = useJobs.subscribe(look);
    look();
  });
  if (job.status === 'failed') throw new Error(typeof job.error === 'string' ? job.error : 'The job failed');
  return job.result ?? result;
}

/** Writes the pictures of a result to files and puts their paths in their place. */
async function savePictures(result: unknown, command: string, folder: string): Promise<unknown> {
  const { files } = requireBatch(services);
  const save = async (picture: Record<string, unknown>): Promise<Record<string, unknown>> => {
    const { base64, mimeType, ...rest } = picture;
    const type = typeof mimeType === 'string' ? mimeType.replace('image/', '').replace('jpeg', 'jpg') : 'png';
    const label = typeof rest.label === 'string' ? `-${rest.label.replaceAll(/[^\p{L}\p{N}]+/gu, '-').slice(0, 40)}` : '';
    let path: string;
    let n = 1;
    do path = `${folder}/${command.replaceAll(/[._]/g, '-')}${label}${n === 1 ? '' : `-${n}`}.${type}`;
    while (n++ < 10_000 && (await files.stat(path)));
    await files.writeBytes(path, Uint8Array.from(atob(base64 as string), (c) => c.charCodeAt(0)));
    return { ...rest, file: path };
  };
  const isPicture = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && typeof (value as { base64?: unknown }).base64 === 'string';
  if (typeof result !== 'object' || result === null || Array.isArray(result)) return result;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(result)) {
    if (isPicture(value)) out[key] = await save(value);
    else if (Array.isArray(value) && value.some(isPicture)) {
      const list = [];
      for (const item of value) list.push(isPicture(item) ? await save(item) : item);
      out[key] = list;
    } else out[key] = value;
  }
  return out;
}

async function readParams(json: string | undefined, cwd: string): Promise<Record<string, unknown>> {
  if (json === undefined) return {};
  let text = json;
  if (json === '-') text = await invoke<string>('cli_stdin');
  else if (json.startsWith('@')) {
    try {
      text = await requireBatch(services).files.readText(resolvePath(cwd, json.slice(1)));
    } catch (error) {
      throw new UsageError(paramsError(error));
    }
  }
  let value: unknown;
  try {
    value = JSON.parse(text.replace(/^\uFEFF/, ''));
  } catch (error) {
    throw new UsageError(`--json is not valid JSON: ${paramsError(error)}`);
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new UsageError('--json must be an object with the parameters');
  return value as Record<string, unknown>;
}

/** Commands that look through the viewport (or may, in a script). Its start takes a moment, so only they get one. */
const needsViewport = (id: string) => id.startsWith('view.') || id === 'script.run' || id === 'app.capabilities';

async function startViewport(): Promise<void> {
  const { ViewportEngine } = await import('../viewport/engine');
  let problem: string | null = null;
  const engine = new ViewportEngine(document.getElementById('view')!, (state) => (problem = JSON.stringify(state)));
  if (problem) await note(`No viewport: ${problem}`);
  services.viewport = engine.service;
}

async function runCommandLine(def: AnyCommand, args: readonly string[], call: Invocation): Promise<{ result: unknown; options: Options }> {
  const { params: given, options } = parseCommandLine(args, schemaOf(def));
  const agent = options.agent ?? call.agent ?? undefined;
  const params = absolutePaths({ ...(await readParams(options.json, call.cwd)), ...given }, call.cwd) as Record<string, unknown>;
  // Wrong parameters are wrong usage, whatever the command would say to them.
  const checked = def.params.safeParse(params);
  if (!checked.success) throw new UsageError(paramsError(checked.error));
  if (options.save !== undefined && options.document === undefined) throw new UsageError('--save needs --document');

  const files = guardedBatch(requireBatch(services), agent).files;
  const file = options.document === undefined ? null : resolvePath(call.cwd, options.document);
  if (file !== null) {
    const own = { ...services, batch: { ...services.batch!, files } };
    const { name, state } = await loadModel(own, file);
    await execute('document.load', { json: serializeProject(createDoc(name, state)), name, ...(/\.lowpo$/i.test(file) ? { filePath: file } : {}) });
  }
  if (needsViewport(def.id)) await startViewport();
  const stop = options.quiet ? null : showProgress();
  const work = execute(def.id, params, { origin: 'agent', ...(agent === undefined ? {} : { agent }) }).then(finished);
  const result = await (options.timeout === undefined
    ? work
    : Promise.race([work, new Promise((_, reject) => setTimeout(() => reject(new Error(`Not done after ${options.timeout} s`)), options.timeout! * 1000))]));
  stop?.();
  const shown = await savePictures(result, def.id, options.images === undefined ? call.cwd.replaceAll('\\', '/').replace(/\/$/, '') : resolvePath(call.cwd, options.images));
  if (options.save !== undefined) {
    const target = options.save === true ? file! : resolvePath(call.cwd, options.save);
    if (!/\.lowpo$/i.test(target)) throw new UsageError('--save writes .lowpo files: name one, or use files.export for other formats');
    await files.writeText(target, serializeProject(activeDoc(useApp.getState()), { compact: true }));
    if (!options.quiet) await note(`Saved ${target}`);
  }
  return { result: shown, options };
}

async function main(): Promise<number> {
  const call = await invoke<Invocation>('cli_request');
  installServices();
  initMinecraftAssets();
  installTextureLibrary(services);
  await initModifiers();
  if (!isAbsolutePath(call.cwd)) throw new Error('The current folder is unknown');

  if (call.verb === 'work') {
    const agent = call.agent ?? undefined;
    await serveWorker({ ...services, batch: guardedBatch(requireBatch(services), agent) }, () => invoke<string | null>('cli_next_line'), print);
    return 0;
  }
  if (call.verb === 'commands') {
    const text = call.args.join(' ').toLowerCase();
    const list = commands.filter((def) => !def.internal && `${def.id} ${def.description}`.toLowerCase().includes(text));
    await print(JSON.stringify(list.map((def) => ({ command: def.id, description: def.description.split(/(?<=\.)\s(?=[A-Z])/)[0].slice(0, 200) })), null, 1));
    return 0;
  }
  if (call.verb === 'describe') {
    if (call.args.length !== 1) throw new UsageError('Usage: lowpo-cli describe <command>');
    const def = findCommand(call.args[0]);
    const schema = schemaOf(def);
    await print(JSON.stringify({ command: def.id, description: def.description, options: describeOptions(schema, schema.required) }, null, 1));
    return 0;
  }

  let args = call.args;
  let def: AnyCommand;
  if (call.verb === 'call') {
    if (args.length === 0 || args[0].startsWith('--')) throw new UsageError('Usage: lowpo-cli call <command> [--json {...}] [--option value ...]');
    def = findCommand(args[0]);
    args = args.slice(1);
  } else {
    const id = VERBS[call.verb];
    const known = commandsById.get(id);
    if (!known) throw new Error(`"${call.verb}" needs the command ${id}, which this version of Lowpo does not have`);
    def = known;
  }
  const { result, options } = await runCommandLine(def, args, call);
  await print(JSON.stringify(result ?? null, null, options.pretty ? 2 : undefined));
  return exitCode(def.id, result);
}

async function fail(error: unknown): Promise<void> {
  const message = paramsError(error);
  await note(`lowpo: ${message}`);
  await print(JSON.stringify({ ok: false, error: message }));
  await exit(error instanceof UsageError ? 2 : 1);
}

main().then(exit, fail);
