// Writing a document in a file format, as `export.file` and the export on save (exportOnSave.ts) do it. DOM-free.
import { shownLaterInClips } from './animationShown';
import { flattenAssets } from './assets/model';
import { pickClips } from './clips';
import { isMinecraft } from './formats';
import { exportJavaModel } from './minecraft/javaExport';
import { isSceneFormat, type DocState, type ExportFormat, type ExportResult, type ExportService } from './types';
import { forUnity, type CollisionStyle } from './unityPreset';

export const exportPresets = ['unity'] as const;
export type ExportPreset = (typeof exportPresets)[number];

export interface DocumentExport {
  format: ExportFormat;
  /** File name without extension, for the side files. */
  name: string;
  /** Only these objects (default all). */
  ids?: readonly string[];
  animations?: boolean;
  clips?: readonly string[];
  /** `unity`: names and visibility for Unity (unityPreset.ts), FBX textures next to the file. */
  preset?: ExportPreset;
  collision?: CollisionStyle;
  /** FBX: images inside the file or next to it. Default: inside; next to it with the preset `unity`. */
  textures?: 'embed' | 'files';
}

export type ExportedDocument = ExportResult & {
  format: ExportFormat;
  /** Minecraft models: the name of the model file. */
  fileName?: string;
  preset?: ExportPreset;
  /** What the preset renamed in the file; the document keeps its names. */
  renamed?: { from: string; to: string }[];
  /** Hidden LODs and collision meshes that the preset exported. */
  shown?: string[];
};

export async function exportDocument(exporter: ExportService | null | undefined, document: DocState, options: DocumentExport): Promise<ExportedDocument> {
  const { format, name, animations = true, clips, preset } = options;
  if (format === 'json') {
    // Minecraft Java model: written by core itself; the export flag of elements decides, not visibility.
    if (!isMinecraft(document)) throw new Error('json (Minecraft Java model) can only be exported from a Minecraft Java document; this document is a Free model');
    return { format, text: exportJavaModel(document, options.ids ? { ids: options.ids } : {}), fileName: `${document.java!.fileName}.json` };
  }
  if (!exporter) throw new Error('The exporter is not ready yet');
  const unity = preset === 'unity' ? forUnity(document, format, { ids: options.ids, collision: options.collision }) : null;
  const state = unity?.state ?? document;
  const ids = options.ids ?? state.order;
  // glTF and FBX also write hidden objects that a key of the animation shows.
  const animated = isSceneFormat(format) && animations;
  const picked = animated ? pickClips(state, clips) : [];
  if (!ids.some((id) => state.objects[id]?.visible) && !(animated && shownLaterInClips(state, ids, picked).length > 0)) {
    throw new Error(options.ids ? 'Nothing to export: all selected objects are hidden' : 'Nothing to export: the document has no visible objects');
  }
  // Placed assets and instance sets are written as plain objects (one per part and instance; core/assets), and the selection follows.
  const flat = flattenAssets(options.ids ? { ...state, selection: options.ids } : state);
  const textures = options.textures ?? (preset === 'unity' ? 'files' : undefined);
  const result = await exporter.export(flat, {
    format,
    ids: options.ids ? flat.selection : undefined,
    name,
    source: state,
    sourceIds: options.ids,
    animations,
    ...(clips ? { clips } : {}),
    ...(textures ? { textures } : {}),
    ...(preset === 'unity' ? { vertexColors: 'linear' as const } : {}),
  });
  if (!unity) return { format, ...result };
  const warnings = [...unity.warnings, ...(result.warnings ?? [])];
  return {
    format,
    ...result,
    preset,
    ...(unity.renamed.length > 0 ? { renamed: unity.renamed.map(({ from, to }) => ({ from, to })) } : {}),
    ...(unity.shown.length > 0 ? { shown: unity.shown } : {}),
    ...(warnings.length > 0 ? { warnings } : {}),
  };
}
