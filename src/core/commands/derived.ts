// Objects made from others (levels of detail, collision shapes): which objects they are made from, how they are named and
// replaced, pictures of them, and the same over many files.
import { flattenAssets, type FlatObject } from '../assets/model';
import { objectWorldBounds, unionBounds, type Bounds } from '../bounds';
import { emitAgentEvent } from '../agent/events';
import type { ComposeTile } from '../agent/service';
import { gridContactSheet } from '../agent/sheet';
import { fileExtension, fileStem, loadModel, MODEL_EXTENSIONS, requireBatch } from '../batch/load';
import type { BatchFile } from '../batch/service';
import { groupWithDescendants } from '../groups';
import { initModifiers } from '../modifiers/evaluate';
import { serializeProject } from '../project';
import { resolveObjectIds } from '../refs';
import { cameraBasis, fitDistance } from '../screenshotViews';
import { activeDoc, createDoc } from '../state';
import type { DocState, ScreenshotCamera, Services, Vec3 } from '../types';
import type { CommandContext } from './registry';

/** Metadata of generated objects: the object they were made from. */
export const LOD_KEY = 'lodOf';
export const COLLIDER_KEY = 'colliderOf';

const isGenerated = (o: FlatObject) => o.meta !== undefined && (Object.hasOwn(o.meta, LOD_KEY) || Object.hasOwn(o.meta, COLLIDER_KEY));

/** A name without the mark of the most detailed level. */
export const baseName = (name: string): string => name.replace(/_LOD0$/i, '');

export interface Sources {
  /** The document with placed assets as plain objects: `objects` are ids in it. */
  flat: DocState;
  objects: FlatObject[];
  name: string;
  /** The group all of them are in, if it is one. */
  groupId: string | null;
}

/** The meshes named by `refs`; without refs every visible one that was not generated. Loads what modifiers need. */
export async function sourcesOf(state: DocState, refs: readonly string[] | undefined, documentName: string, name: string | undefined): Promise<Sources> {
  const wanted = new Set(refs ? resolveObjectIds(state, refs) : state.order.filter((id) => state.objects[id].visible));
  if (state.order.some((id) => state.objects[id].modifiers.some((m) => m.type === 'boolean' && m.enabled))) await initModifiers();
  const flat = flattenAssets(state);
  const objects = flat.order.map((id) => flat.objects[id] as FlatObject).filter((o) => wanted.has(o.sourceId ?? o.id) && !isGenerated(o) && !o.empty && !o.armature && (o.mesh.faces.length > 0 || o.modifiers.length > 0));
  if (objects.length === 0) throw new Error(refs ? 'None of the given objects has a mesh of its own (generated levels of detail and colliders are left out)' : 'The document has no visible mesh');
  const groups = new Set(objects.map((o) => o.groupId));
  const groupId = groups.size === 1 ? objects[0].groupId : null;
  const own = name ?? baseName(objects.length === 1 ? objects[0].name : groupId !== null ? state.groups[groupId].name : documentName);
  return { flat, objects, name: own, groupId };
}

/** Size of a unit of the object in meters, per axis. */
export const sizeOf = (o: FlatObject): Vec3 => o.transform.scale.map(Math.abs) as Vec3;

/** The state without objects that an earlier run made from `sources`, and without groups that are empty then. */
export function withoutEarlier(state: DocState, key: string, sources: readonly FlatObject[]): DocState {
  const ids = new Set(sources.map((o) => o.sourceId ?? o.id));
  const gone = new Set(state.order.filter((id) => ids.has(String(state.objects[id].meta?.[key] ?? ''))));
  if (gone.size === 0) return state;
  const objects = Object.fromEntries(Object.entries(state.objects).filter(([id]) => !gone.has(id)));
  const used = new Set(Object.values(objects).map((o) => o.groupId));
  const emptied = new Set([...gone].map((id) => state.objects[id].groupId).filter((id): id is string => id !== null && ![...groupWithDescendants(state, id)].some((g) => used.has(g))));
  const groups = Object.fromEntries(Object.entries(state.groups).filter(([id]) => !emptied.has(id)));
  return {
    ...state,
    objects,
    groups,
    order: state.order.filter((id) => !gone.has(id)),
    groupOrder: state.groupOrder.filter((id) => !emptied.has(id)),
    selection: state.selection.filter((id) => !gone.has(id)),
    activeId: state.activeId !== null && gone.has(state.activeId) ? null : state.activeId,
  };
}

export const diagonalOf = (b: Bounds): number => Math.hypot(b.max[0] - b.min[0], b.max[1] - b.min[1], b.max[2] - b.min[2]);

export function boundsOfAll(state: DocState, objects: readonly FlatObject[]): Bounds {
  const bounds = unionBounds(objects.map((o) => objectWorldBounds(state, o.id)));
  if (!bounds) throw new Error('The objects have no vertices');
  return bounds;
}

// ---------------------------------------------------------------------------------------------------------
// Pictures

const SIDE: Vec3 = [0.75, 0.35, 1];
const FOV = 35;

/** A camera that shows the box from the front right, filling the picture. */
export function nearCamera(b: Bounds, aspect = 1, direction: Vec3 = SIDE): ScreenshotCamera {
  const center = b.min.map((v, i) => (v + b.max[i]) / 2) as Vec3;
  const length = Math.hypot(...direction);
  const dir = direction.map((v) => v / length) as Vec3;
  const corners: Vec3[] = [];
  for (const x of [b.min[0], b.max[0]]) for (const y of [b.min[1], b.max[1]]) for (const z of [b.min[2], b.max[2]]) corners.push([x, y, z]);
  const distance = fitDistance(corners, center, dir, FOV, aspect);
  return { position: center.map((v, i) => v + dir[i] * distance) as Vec3, target: center, fov: FOV };
}

/** The same side from `distance` meters, so that a picture `height` pixels high shows the model with as many pixels as a screen of `screenHeight` does. */
export function farCamera(b: Bounds, distance: number, fov: number, screenHeight: number, height: number): ScreenshotCamera {
  const near = nearCamera(b);
  const { back } = cameraBasis(near.position, near.target);
  const own = (Math.atan((Math.tan((fov * Math.PI) / 360) * height) / screenHeight) * 360) / Math.PI;
  return { position: near.target.map((v, i) => v + back[i] * distance) as Vec3, target: near.target, fov: Math.max(0.5, own) };
}

export interface Shot {
  state: DocState;
  onlyIds: string[];
  camera: ScreenshotCamera;
  label: string;
}

export const canPicture = (services: Services): boolean => !!services.viewport && !!services.agent;

/** The shots on one sheet, as base64 PNG. */
export async function shotSheet(services: Services, documentId: string, shots: readonly Shot[], size: number, columns: number) {
  const { viewport, agent } = services;
  if (!viewport || !agent) throw new Error('Pictures need the desktop editor');
  const sheet = gridContactSheet(shots.length, size, size, columns);
  const tiles: ComposeTile[] = [];
  for (const [i, shot] of shots.entries()) {
    const { tile, image } = sheet.tiles[i];
    const picture = await viewport.screenshot(
      { width: image.width, height: image.height, view: 'current', camera: shot.camera, fit: false, onlyIds: shot.onlyIds, offscreen: true },
      { id: documentId, state: { ...shot.state, selection: [], activeId: null, edit: null } },
    );
    tiles.push({ base64: picture.base64, tile, image, label: shot.label });
  }
  return agent.composeSheet({ width: sheet.width, height: sheet.height, labelHeight: sheet.labelHeight, fontSize: sheet.fontSize, tiles });
}

/** The picture as part of a command result; `saveTo` writes it instead. */
export async function pictureResult(ctx: CommandContext, title: string, shots: readonly Shot[], size: number, columns: number, saveTo: string | undefined) {
  const base64 = await shotSheet(ctx.services, activeDoc(ctx.get()).id, shots, size, columns);
  if (saveTo) {
    await ctx.services.agent!.writePng(saveTo, base64);
    emitAgentEvent({ type: 'gallery', title, images: [{ label: title, path: saveTo }] });
    return { picture: saveTo };
  }
  return { image: { mimeType: 'image/png', base64 } };
}

// ---------------------------------------------------------------------------------------------------------
// Files

export const outputFormats = ['lowpo', 'obj', 'glb'] as const;
export type OutputFormat = (typeof outputFormats)[number];

const fromBase64 = (base64: string): Uint8Array => Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));

export const folderOf = (path: string): string => path.replace(/[\\/][^\\/]*$/, '');

/** Writes a document state as a model file (OBJ with its .mtl and images); returns what the format could not hold. */
export async function writeModel(services: Services, path: string, state: DocState): Promise<string[]> {
  const { files } = requireBatch(services);
  const format = fileExtension(path);
  const name = fileStem(path);
  if (format === 'lowpo') {
    await files.writeText(path, serializeProject(createDoc(name, state), { compact: true }));
    return [];
  }
  if (!services.exporter) throw new Error('The exporter is not ready yet');
  const result = await services.exporter.export(flattenAssets(state), { format: format as 'obj' | 'glb', name, source: state });
  const folder = folderOf(path);
  // Side files first: a model never points to a file that is not there yet.
  for (const file of result.files ?? []) await files.writeBytes(`${folder}/${file.name}`, fromBase64(file.base64));
  if (result.mtl !== undefined && result.mtlName) await files.writeText(`${folder}/${result.mtlName}`, result.mtl);
  if (result.text !== undefined) await files.writeText(path, result.text);
  else await files.writeBytes(path, fromBase64(result.base64 ?? ''));
  return result.warnings ?? [];
}

export interface FileRun {
  title: string;
  files: readonly string[];
  /** Generated files of an earlier run, not to be worked on again. */
  skip: RegExp;
  each(model: { path: string; name: string; state: DocState; warnings: string[] }, signal: AbortSignal): Promise<Record<string, unknown>>;
}

/**
 * Runs over model files without opening them: one file in the call, several as a job (returns `{ jobId }` at once; the
 * job's result is what the call would have returned). A file that fails does not stop the others.
 */
export async function overFiles(ctx: CommandContext, run: FileRun): Promise<Record<string, unknown>> {
  const { services } = ctx;
  const all = await requireBatch(services).files.list(run.files, MODEL_EXTENSIONS);
  const found = all.filter((f) => !run.skip.test(fileStem(f.path)));
  if (found.length === 0) throw new Error(`No model files (${MODEL_EXTENSIONS.join(', ')}) found`);
  const abort = new AbortController();
  const work = async (progress: (done: number, file: BatchFile) => void) => {
    const files: Record<string, unknown>[] = [];
    let failed = 0;
    for (const [i, file] of found.entries()) {
      if (abort.signal.aborted) throw new Error('Cancelled');
      progress(i, file);
      try {
        const model = await loadModel(services, file.path);
        files.push({ file: file.path, ...(await run.each({ path: file.path, ...model }, abort.signal)) });
      } catch (error) {
        if (abort.signal.aborted) throw error;
        failed++;
        files.push({ file: file.path, error: error instanceof Error ? error.message : String(error) });
      }
      // Lets the editor draw and other commands run between two files.
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    return { count: found.length, failed, files };
  };
  if (!services.jobs || services.synchronousJobs || found.length === 1) return work(() => {});
  const job = services.jobs.start({ kind: 'generator', title: run.title, detail: `${found.length} files`, total: found.length, cancel: () => abort.abort() });
  void Promise.resolve()
    .then(() => work((done, file) => job.progress(done, found.length, fileStem(file.path))))
    .then((result) => job.finish(result, { done: found.length }))
    .catch((error: unknown) => (abort.signal.aborted ? job.cancelled() : job.fail(error)));
  return { jobId: job.id, files: found.length, message: 'Started in the background. Poll job_status { jobId } for progress and the result; job_cancel { jobId } stops it.' };
}
