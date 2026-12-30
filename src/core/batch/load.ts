// Model files as document states, without opening them: what every command over many files starts from.
import { addImported } from '../commands/importScene';
import { bytesToBase64 } from '../fileFormat';
import { collectSideFiles, type SideFile } from '../mtl';
import { parseProject } from '../project';
import { emptyDocState } from '../state';
import type { DocState, ImportFormat, ImportMaterials, Services } from '../types';
import type { BatchFileService, BatchService } from './service';

/** Formats that commands over many files read. */
export const MODEL_EXTENSIONS = ['lowpo', 'obj', 'glb', 'gltf'] as const;

/** File name without folder and extension. */
export const fileStem = (path: string): string => path.replace(/^.*[\\/]/, '').replace(/\.[^.]*$/, '');
export const fileExtension = (path: string): string => /\.([^.\\/]+)$/.exec(path)?.[1].toLowerCase() ?? '';

export function requireBatch(services: Services): BatchService {
  if (!services.batch) throw new Error('Working on files needs the desktop app');
  return services.batch;
}

/** Folder of a path, with the separator at its end. */
const folderOf = (path: string): string => path.replace(/[^\\/]*$/, '');

/** `folder` (ending in a separator) and a relative path as one path, without "." and "..". */
export function joinPath(folder: string, relative: string): string {
  const separator = folder.includes('\\') ? '\\' : '/';
  const parts = folder.split(/[\\/]/).slice(0, -1);
  for (const part of relative.split(/[\\/]/)) {
    if (part === '..') {
      if (parts.length > 1) parts.pop();
    } else if (part !== '.' && part !== '') parts.push(part);
  }
  return parts.join(separator);
}

/** The material library and images next to the .obj at `path` (core/mtl.ts). */
export function readSideFiles(files: BatchFileService, path: string, obj: string): Promise<SideFile[]> {
  return collectSideFiles(obj, async (relative) => {
    const file = joinPath(folderOf(path), relative);
    return (await files.stat(file)) ? files.readBytes(file) : null;
  });
}

/** Reads the images that an .fbx names: only from its folder and the folders below it. */
function besideReader(files: BatchFileService, path: string) {
  return async (name: string): Promise<Uint8Array | null> => {
    const given = name.replace(/\\/g, '/');
    const inside = /^([A-Za-z]:|\/)/.test(given) || given.split('/').includes('..') ? given.replace(/^.*\//, '') : given;
    const file = folderOf(path) + inside;
    return /\.(png|jpe?g|webp)$/i.test(inside) && (await files.stat(file)) ? files.readBytes(file) : null;
  };
}

/**
 * Reads a model file into a document state, with the .mtl and the images next to it. Rejects with a clear English message. `materials`: what a mesh with several
 * materials becomes, an object per material (default) or one object with materials per face.
 */
export async function loadModel(services: Services, path: string, materials?: ImportMaterials): Promise<{ name: string; state: DocState; warnings: string[] }> {
  const { files } = requireBatch(services);
  const name = fileStem(path);
  const format = fileExtension(path);
  if (format === 'lowpo') return { name, state: parseProject(await files.readText(path)).state, warnings: [] };
  if (!services.importer) throw new Error('The importer is not ready yet');
  let content: { text: string; files: SideFile[] } | { base64: string };
  if (format === 'obj') {
    const text = await files.readText(path);
    content = { text, files: await readSideFiles(files, path, text) };
  } else content = { base64: bytesToBase64(await files.readBytes(path)) };
  const scene = await services.importer.import({ format: format as Exclude<ImportFormat, 'lowpo'>, name, ...content, ...(format === 'fbx' ? { beside: besideReader(files, path) } : {}), ...(materials ? { materials } : {}) });
  const { state } = addImported(emptyDocState, scene, name, { reuseMaterials: true });
  return { name, state: { ...state, selection: [], activeId: null }, warnings: scene.warnings };
}
