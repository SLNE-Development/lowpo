// Editing a model file of a game project (.fbx, .obj, .glb, .gltf): "Open in Lowpo" of the Unity script in docs/unity
// starts Lowpo with it. If its project (<name>.lowpo next to it) exists, that is opened, else the file is read into a new
// document. Either way the document writes the model again when it is saved (core/exportOnSave.ts) - unless something in
// the file could not be read: then saving must not replace it.
import { execute, services, useApp } from '../app/store';
import { fileExtension, fileStem, loadModel, requireBatch } from '../core/batch/load';
import { MAX_EXPORT_TARGETS, resolveTarget, type ExportTarget } from '../core/exportOnSave';
import { serializeProject } from '../core/project';
import { createDoc } from '../core/state';
import type { Doc } from '../core/types';
import { getT } from '../i18n';
import { samePath } from '../ui/projects/projectModel';
import { notifyInfo } from '../ui/toast';
import { openOrActivate } from './openFile';

export const EDITABLE_MODELS = ['fbx', 'obj', 'glb', 'gltf'];

export const isEditableModel = (path: string): boolean => EDITABLE_MODELS.includes(fileExtension(path));

const writes = (doc: Doc, path: string): boolean =>
  (doc.state.exportOnSave ?? []).some((target) => {
    try {
      return samePath(resolveTarget(target.path, doc.filePath), path);
    } catch {
      return false;
    }
  });

/** What an engine reads best goes out as it came in; FBX with the names and textures that Unity wants. */
const targetFor = (path: string): ExportTarget => ({ path, ...(fileExtension(path) === 'fbx' ? { preset: 'unity' as const } : {}) });

/** The header of an FBX file names its creator. */
const writtenByLowpo = (bytes: Uint8Array): boolean => new TextDecoder('latin1').decode(bytes.subarray(0, 4096)).includes('Lowpo');

export async function openModelForEditing(given: string): Promise<void> {
  const path = given.replace(/\\/g, '/');
  const name = path.replace(/^.*\//, '');
  const t = getT().files;
  const { files } = requireBatch(services);

  const project = path.replace(/\.[^.]*$/, '.lowpo');
  if (await files.stat(project)) {
    const { id } = await openOrActivate(project, () => files.readText(project), { name: fileStem(project) });
    const doc = useApp.getState().docs[id];
    const targets = doc.state.exportOnSave ?? [];
    if (!writes(doc, path) && targets.length < MAX_EXPORT_TARGETS) {
      // Relative: the project stays next to its model.
      await execute('export.on_save', { targets: [...targets, { ...targetFor(path), path: name }] }, { documentId: id });
    }
    notifyInfo(t.modelOpened(name), t.savingWrites(name), 6000);
    return;
  }

  // Opened from this file before and not saved yet.
  const open = Object.values(useApp.getState().docs).find((doc) => writes(doc, path));
  if (open) {
    await execute('document.switch', { id: open.id });
    return;
  }

  const { state, warnings } = await loadModel(services, path, 'faces');
  // The importer does not tell of everything it leaves out of the FBX of another program (empties, vertex colours, ...).
  if (fileExtension(path) === 'fbx' && !writtenByLowpo(await files.readBytes(path))) warnings.unshift(t.foreignFbx);
  const complete = warnings.length === 0;
  const doc = createDoc(fileStem(path), complete ? { ...state, exportOnSave: [targetFor(path)] } : state);
  await execute('document.load', { json: serializeProject(doc), name: doc.name });
  if (complete) notifyInfo(t.modelOpened(name), t.savingWrites(name), 6000);
  else notifyInfo(t.modelOpened(name), `${t.savingKeeps(name)} ${warnings.join(' ')}`, 0);
}

/** Where a document that was opened from a model file wants its project: next to the model. */
export function projectBesideModel(doc: Doc): string | null {
  const first = doc.filePath === null ? doc.state.exportOnSave?.[0]?.path : undefined;
  return first !== undefined && /^([A-Za-z]:)?\//.test(first) ? first.replace(/\.[^./]*$/, '.lowpo') : null;
}
