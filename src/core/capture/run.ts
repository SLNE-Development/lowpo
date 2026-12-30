// What the image.* commands share: which models they draw, the job the user sees, and where the pictures go. DOM-free.
import { emitAgentEvent } from '../agent/events';
import type { AgentToolsService } from '../agent/service';
import { fileStem, loadModel, MODEL_EXTENSIONS, requireBatch } from '../batch/load';
import type { CommandContext } from '../commands/registry';
import { requireOpenDocument } from '../commands/targeting';
import type { JobKind } from '../jobs';
import { activeDoc } from '../state';
import type { DocState, Services } from '../types';
import { cardLayout, cardSheet } from './cards';
import { isAbsolutePath } from './findings';
import type { SnapshotService } from './service';

export function requireSnapshots(services: Services): SnapshotService {
  if (!services.snapshots) throw new Error('Drawing pictures needs the app window (it may be hidden)');
  return services.snapshots;
}

export function requireSheets(services: Services): AgentToolsService {
  if (!services.agent) throw new Error('Contact sheets need the app window (it may be hidden)');
  return services.agent;
}

/** Several views of one model on one sheet, each with its name; `rects` = where they are on it. One picture stays as it is. */
export async function viewSheet(services: Services, pictures: readonly { name: string; base64: string }[], width: number, height: number, columnsWanted?: number) {
  if (pictures.length === 1) return { base64: pictures[0].base64, rects: [{ x: 0, y: 0, width, height }] };
  const columns = Math.min(pictures.length, columnsWanted ?? Math.ceil(Math.sqrt(pictures.length)));
  const layout = { ...cardLayout(pictures.length, 1, width, height, columns, Math.ceil(pictures.length / columns)) };
  layout.labelHeight = layout.fontSize + 8;
  const sheet = cardSheet(layout, pictures.map((picture) => ({ caption: [picture.name, ''] as const, pictures: [picture] })));
  const base64 = await requireSheets(services).composeSheet({ ...sheet, tiles: sheet.tiles.map((tile) => ({ ...tile, label: tile.label.trimEnd() })) });
  return { base64, rects: sheet.tiles.map((tile) => tile.image) };
}

/** A model to draw. Files are read when their turn comes and dropped again afterwards. */
export interface Target {
  name: string;
  file?: string;
  documentId?: string;
  load(): Promise<{ state: DocState; warnings: string[] }>;
}

const fromDocument = (doc: { id: string; name: string; state: DocState }): Target => ({
  name: doc.name,
  documentId: doc.id,
  load: () => Promise.resolve({ state: doc.state, warnings: [] }),
});

export const fromFile = (services: Services, path: string): Target => ({ name: fileStem(path), file: path, load: () => loadModel(services, path) });

/** The files, then the open documents; without either the document the call is about. Documents are taken as they are now. */
export async function findTargets(ctx: CommandContext, files: readonly string[] | undefined, documents: readonly string[] | undefined): Promise<Target[]> {
  const app = ctx.get();
  const open = (documents ?? []).map((id) => fromDocument(requireOpenDocument(app, id)));
  if (!files?.length) return open.length ? open : [fromDocument(activeDoc(app))];
  for (const file of files) if (!isAbsolutePath(file)) throw new Error(`"${file}" is not an absolute path`);
  const found = await requireBatch(ctx.services).files.list(files, MODEL_EXTENSIONS);
  if (found.length === 0 && open.length === 0) throw new Error(`No model files (${MODEL_EXTENSIONS.map((e) => `.${e}`).join(', ')}) in: ${files.join(', ')}`);
  return [...found.map((f) => fromFile(ctx.services, f.path)), ...open];
}

export async function singleTarget(ctx: CommandContext, file: string | undefined): Promise<Target> {
  const targets = await findTargets(ctx, file === undefined ? undefined : [file], undefined);
  if (targets.length !== 1) throw new Error(`"${file}" names ${targets.length} models; this tool takes one`);
  return targets[0];
}

export interface Progress {
  /** Throws when the user or an agent cancelled the job. */
  step(done: number, current?: string): void;
  /** Aborted when the job is cancelled, for work that is not done step by step. */
  readonly signal: AbortSignal;
}

/**
 * Runs `work` as a job. In the background the call returns the job's id at once and the result waits in the job
 * (job_status); otherwise it comes back when all is done.
 */
export async function asJob<T extends object>(ctx: CommandContext, init: { kind: JobKind; title: string; detail?: string; total: number; background?: boolean }, work: (progress: Progress) => Promise<T>): Promise<T | { jobId: string; total: number }> {
  const { jobs } = ctx.services;
  if (init.background && !jobs) throw new Error('"async" needs the job list of the app');
  const abort = new AbortController();
  const job = jobs?.start({ kind: init.kind, title: init.title, detail: init.detail, total: init.total, origin: 'agent', cancel: () => abort.abort() });
  const run = async (): Promise<T> => {
    try {
      const result = await work({
        signal: abort.signal,
        step(done, current) {
          if (abort.signal.aborted) throw new Error('Cancelled');
          job?.progress(done, init.total, current);
        },
      });
      const { image: _image, ...rest } = result as T & { image?: unknown };
      job?.finish(rest);
      return result;
    } catch (error) {
      if (abort.signal.aborted) job?.cancelled();
      else job?.fail(error);
      throw error;
    }
  };
  if (!init.background || !job) return run();
  // The job list has the error.
  run().catch(() => undefined);
  return { jobId: job.id, total: init.total };
}

const encodeBytes = (base64: string): Uint8Array => Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));

/** Paths for `count` pictures: a .png gets numbers when there are several, a folder is filled with `<stem>-N.png`. */
export function outputPaths(output: string, count: number, stem: string): string[] {
  const path = output.replace(/\\/g, '/').replace(/\/+$/, '');
  if (/\.png$/i.test(path)) return count === 1 ? [path] : Array.from({ length: count }, (_, i) => `${path.slice(0, -4)}-${i + 1}.png`);
  return Array.from({ length: count }, (_, i) => `${path}/${stem}${count === 1 ? '' : `-${i + 1}`}.png`);
}

export function checkOutput(output: string | undefined, extensions: readonly string[] = ['png']): void {
  if (output === undefined) return;
  if (!isAbsolutePath(output)) throw new Error(`output must be an absolute path, not "${output}"`);
  const extension = /\.([a-z0-9]{2,4})$/i.exec(output)?.[1].toLowerCase();
  if (extension !== undefined && !extensions.includes(extension)) throw new Error(`output is a folder or a ${extensions.map((e) => `.${e}`).join(' / ')} file, not "${output}"`);
}

export async function writeBytes(services: Services, path: string, bytes: Uint8Array): Promise<void> {
  await requireBatch(services).files.writeBytes(path, bytes);
}

const GALLERY_IMAGES = 12;

/**
 * Hands pictures over: written to `output` (then only the paths are returned), else the first one as the image of the
 * result. With a title they are in the user's gallery too, which does not open by itself.
 */
export async function deliver(services: Services, title: string | null,pictures: readonly { label: string; base64: string }[], output: string | undefined, stem: string): Promise<{ image?: { mimeType: string; base64: string }; files?: string[]; note?: string }> {
  const paths = output === undefined ? [] : outputPaths(output, pictures.length, stem);
  for (const [i, path] of paths.entries()) await writeBytes(services, path, encodeBytes(pictures[i].base64));
  // The gallery keeps what it shows in memory: of a long series on disk it gets the first ones and the paths of the rest.
  if (title !== null) emitAgentEvent({ type: 'gallery', title, quiet: true, images: pictures.map((p, i) => ({ label: p.label, ...(i < GALLERY_IMAGES || !paths[i] ? { base64: p.base64 } : {}), ...(paths[i] ? { path: paths[i] } : {}) })) });
  if (output !== undefined) return { files: paths };
  if (pictures.length === 0) return {};
  return {
    image: { mimeType: 'image/png', base64: pictures[0].base64 },
    ...(pictures.length > 1 ? { note: `${pictures.length} pictures were made; only the first is returned here. Pass output (a folder) to get them all as files.` } : {}),
  };
}
