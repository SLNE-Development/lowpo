// Which files a command over many models works on, where their results go and how many processes share the work.
import { fileExtension, MODEL_EXTENSIONS, requireBatch } from '../batch/load';
import type { BatchFile } from '../batch/service';
import type { Services } from '../types';
import { folderOf, isAbsolutePath, pathBelow, pathKey, patternRoot, resolvePath, slashes, withoutExtension } from './paths';

export interface PlannedFile extends BatchFile {
  /** Path below the folder or pattern that named it. */
  relative: string;
}

/**
 * The files that `patterns` name. Folders and wildcards give .lowpo files, since the exports next to them would
 * otherwise come back as models; another format has to be named ("C:/art/*.obj").
 */
export async function planFiles(services: Services, patterns: readonly string[]): Promise<PlannedFile[]> {
  const { files } = requireBatch(services);
  const found = new Map<string, PlannedFile>();
  const roots: string[] = [];
  const listed: BatchFile[] = [];
  for (const pattern of patterns) {
    if (!isAbsolutePath(pattern)) throw new Error(`"${pattern}" is not an absolute path`);
    const extension = fileExtension(pattern);
    const known = (MODEL_EXTENSIONS as readonly string[]).includes(extension);
    const matches = await files.list([pattern], [known ? extension : 'lowpo']);
    const root = patternRoot(pattern);
    const single = matches.length === 1 && pathKey(matches[0].path) === pathKey(root);
    if (single && !known) throw new Error(`"${pattern}" is not a model file (${MODEL_EXTENSIONS.join(', ')})`);
    roots.push(single ? folderOf(root) : root);
    listed.push(...matches);
  }
  // The outermost folder counts, however the patterns overlap.
  roots.sort((a, b) => a.length - b.length || (a < b ? -1 : 1));
  for (const file of listed) {
    const relative = roots.map((root) => pathBelow(root, file.path)).find((path) => path !== null) ?? slashes(file.path).replace(/^.*\//, '');
    found.set(pathKey(file.path), { ...file, relative });
  }
  return [...found.values()].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

/** Where a file goes: below `output` with the folders of the source, or next to it. */
export function targetPath(file: PlannedFile, output: string | undefined, extension: string): string {
  return `${withoutExtension(output === undefined ? file.path : resolvePath(output, file.relative))}.${extension}`;
}

/** Refuses a plan in which two models would write the same file. */
export function checkTargets(targets: readonly { file: string; path: string }[]): void {
  const taken = new Map<string, string>();
  for (const { file, path } of targets) {
    const other = taken.get(pathKey(path));
    if (other !== undefined && other !== file) throw new Error(`"${other}" and "${file}" would both be written to "${path}"`);
    taken.set(pathKey(path), file);
  }
}

/** Files from which a run is worth the start of further processes. */
const MANY = 24;

/** Worker processes for `count` files; 0 = the work is done in this process. */
export function workerCount(services: Services, count: number, concurrency: number | undefined, memoryLimit: number | undefined): number {
  const wanted = concurrency ?? (count >= MANY ? Math.min(4, Math.max(1, Math.floor(requireBatch(services).cores / 2))) : 1);
  const workers = Math.min(wanted, count);
  // Only a process of its own can be held to a memory limit.
  if (workers <= 1 && memoryLimit === undefined) return 0;
  if (!services.fileJobs) {
    if (concurrency !== undefined || memoryLimit !== undefined) throw new Error('Worker processes need the desktop app: leave out concurrency and memoryLimit');
    return 0;
  }
  return Math.max(1, workers);
}
