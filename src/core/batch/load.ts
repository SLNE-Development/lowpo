// Model files as document states, without opening them: what every command over many files starts from.
import { addImported } from '../commands/importScene';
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

const toBase64 = (bytes: Uint8Array): string => {
  let text = '';
  for (let i = 0; i < bytes.length; i += 0x8000) text += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(text);
};

/** Reads the files that a model names (materials, images): only from its folder and the folders below it. */
function besideReader(files: BatchFileService, path: string) {
  const folder = path.replace(/[^\\/]*$/, '');
  return async (name: string): Promise<Uint8Array | null> => {
    const given = name.replace(/\\/g, '/');
    const inside = /^([A-Za-z]:|\/)/.test(given) || given.split('/').includes('..') ? given.replace(/^.*\//, '') : given;
    if (!/\.(mtl|png|jpe?g|webp)$/i.test(inside) || !(await files.stat(folder + inside))) return null;
    return /\.mtl$/i.test(inside) ? new TextEncoder().encode(await files.readText(folder + inside)) : files.readBytes(folder + inside);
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
  const content = format === 'obj' ? { text: await files.readText(path) } : { base64: toBase64(await files.readBytes(path)) };
  const scene = await services.importer.import({ format: format as Exclude<ImportFormat, 'lowpo'>, name, ...content, beside: besideReader(files, path), ...(materials ? { materials } : {}) });
  const { state } = addImported(emptyDocState, scene, name, { reuseMaterials: true });
  return { name, state: { ...state, selection: [], activeId: null }, warnings: scene.warnings };
}
