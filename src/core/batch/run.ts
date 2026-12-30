// Work done once per file, spread over all processor cores: a task is a named function of the file's bytes that touches
// nothing else, so that it can run in a worker (src/batch/pool.ts). Without workers (tests) the files go one by one.
import { addImported } from '../commands/importScene';
import { parseProject } from '../project';
import { emptyDocState } from '../state';
import type { DocState, ExportService, ImportFormat, ImportService, Services } from '../types';
import { libraryNames, type SideFile } from '../mtl';
import { fileExtension, fileStem, joinPath, requireBatch } from './load';
import type { BatchFileService } from './service';

export interface FileTaskInput {
  path: string;
  bytes: Uint8Array;
  /** The material libraries of an .obj, without their images. */
  files?: readonly SideFile[];
}

/** Of an .obj only its start is searched for the names of its material libraries. */
const HEAD = 64 * 1024;

/** The material libraries next to an .obj: they say what is transparent. Other files have none. */
export async function readLibraries(files: Pick<BatchFileService, 'readBytes' | 'stat'>, path: string, bytes: Uint8Array): Promise<SideFile[]> {
  if (fileExtension(path) !== 'obj') return [];
  const out: SideFile[] = [];
  for (const name of libraryNames(new TextDecoder().decode(bytes.subarray(0, HEAD)))) {
    if (!/\.mtl$/i.test(name) || /^([a-z]:|[\\/])/i.test(name)) continue;
    const file = joinPath(path.replace(/[^\\/]*$/, ''), name);
    // A library that cannot be read is as good as none: the materials come in by name.
    const library = await files.stat(file).then((found) => (found ? files.readBytes(file) : null)).catch(() => null);
    if (library) out.push({ name, base64: toBase64(library) });
  }
  return out;
}

/** What a task may use besides its input. */
export interface FileTaskEnv {
  importer: ImportService | null;
  exporter: ExportService | null;
}

/** Params and result must survive structured cloning. Bytes in the result are handed over without a copy. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type FileTask = (input: FileTaskInput, params: any, env: FileTaskEnv) => Promise<unknown> | unknown;

export type FileOutcome<R> = { ok: true; value: R } | { ok: false; error: string };

export interface FileTaskItem {
  path: string;
  /** Bytes on disk: the largest files start first, so that none of them is left over at the end. */
  size?: number;
}

export interface FileTaskOptions<R> {
  signal?: AbortSignal;
  /** Called as each file is done, in no particular order. */
  onDone?(index: number, outcome: FileOutcome<R>): void;
  /** A file that takes longer than this (milliseconds) is given up. Needs workers. */
  timeout?: number;
}

export const CANCELLED = 'Cancelled';

const tasks = new Map<string, FileTask>();

/** Makes a task known by name, in the main thread and in the workers alike. */
export function registerFileTask(name: string, task: FileTask): void {
  tasks.set(name, task);
}

export function fileTask(name: string): FileTask {
  const task = tasks.get(name);
  if (!task) throw new Error(`There is no file task "${name}"`);
  return task;
}

/** Runs a task on every file; one that fails does not stop the others. The outcomes come in the order of `items`. */
export async function runFileTask<R>(services: Services, name: string, items: readonly FileTaskItem[], params: unknown, options: FileTaskOptions<R> = {}): Promise<FileOutcome<R>[]> {
  const batch = requireBatch(services);
  if (batch.runTask) return batch.runTask<R>(name, items, params, options);
  const task = fileTask(name);
  const out: FileOutcome<R>[] = [];
  for (const [index, { path }] of items.entries()) {
    if (options.signal?.aborted) throw new Error(CANCELLED);
    let outcome: FileOutcome<R>;
    try {
      const bytes = await batch.files.readBytes(path);
      outcome = { ok: true, value: (await task({ path, bytes, files: await readLibraries(batch.files, path, bytes) }, params, { importer: services.importer ?? null, exporter: services.exporter })) as R };
    } catch (error) {
      outcome = { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
    out.push(outcome);
    options.onDone?.(index, outcome);
  }
  if (options.signal?.aborted) throw new Error(CANCELLED);
  return out;
}

/** Largest text a file may unpack to. */
const MAX_TEXT = 1024 * 1024 * 1024;

/** The text of a file; packed project files are unpacked. */
export async function decodeText(bytes: Uint8Array): Promise<string> {
  let plain = bytes;
  if (bytes[0] === 0x1f && bytes[1] === 0x8b) {
    const stream = new Blob([bytes as Uint8Array<ArrayBuffer>]).stream().pipeThrough(new DecompressionStream('gzip'));
    const reader = stream.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > MAX_TEXT) {
        await reader.cancel();
        throw new Error('The file is too large');
      }
      chunks.push(value);
    }
    plain = new Uint8Array(size);
    let at = 0;
    for (const chunk of chunks) {
      plain.set(chunk, at);
      at += chunk.length;
    }
  }
  const encoding = plain[0] === 0xff && plain[1] === 0xfe ? 'utf-16le' : plain[0] === 0xfe && plain[1] === 0xff ? 'utf-16be' : 'utf-8';
  try {
    return new TextDecoder(encoding, { fatal: true }).decode(plain);
  } catch {
    throw new Error('The file is not valid text');
  }
}

function toBase64(bytes: Uint8Array): string {
  let text = '';
  for (let i = 0; i < bytes.length; i += 0x8000) text += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(text);
}

/** A model file as a document state, from its bytes alone. */
export async function readModel({ path, bytes, files }: FileTaskInput, importer: ImportService | null): Promise<{ name: string; state: DocState; warnings: string[] }> {
  const name = fileStem(path);
  const format = fileExtension(path);
  if (format === 'lowpo') return { name, state: parseProject(await decodeText(bytes)).state, warnings: [] };
  if (format !== 'obj' && format !== 'glb' && format !== 'gltf') throw new Error(`"${path}" is not a model file (.lowpo, .obj, .glb or .gltf)`);
  if (!importer) throw new Error('The importer is not ready yet');
  const content = format === 'obj' ? { text: await decodeText(bytes), files } : { base64: toBase64(bytes) };
  const scene = await importer.import({ format: format as Exclude<ImportFormat, 'lowpo'>, name, ...content });
  const { state } = addImported(emptyDocState, scene, name, { reuseMaterials: true });
  return { name, state: { ...state, selection: [], activeId: null }, warnings: scene.warnings };
}
