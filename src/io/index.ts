// The file format services: registered in main.tsx, called by the export.file / import.file commands.
import { shownLaterInClips } from '../core/animationShown';
import { pickClips } from '../core/clips';
import { flattenAssets } from '../core/assets/model';
import { isSceneFormat, type DocState, type ExportResult, type ExportService, type ImportService, type ImportedScene } from '../core/types';
import { FileError, fromBase64, toBase64 } from './bytes';
import { writeFbx } from './fbxWrite';
import { animationNotWritten } from './gltfAnimation';
import { readGltf } from './gltfRead';
import { hasLinkedEmpties } from './gltfNodes';
import { writeGlb, writeGltf } from './gltfWrite';
import { browserImageOps, type ImageOps } from './imageOps';
import { mergeParts } from './mergeParts';
import { mtlNameOf, readMtl } from './mtl';
import { fileStem } from './names';
import { objAnchors, parseObj, writeObj } from './obj';
import { collectItems } from './scene';
import { writePly, writeStl } from './stlPly';
import { readFbx, readPly, readStl } from './threeLoaders';
import { writeUsdz } from './usdz';
import { exportJavaModel } from '../core/minecraft/javaExport';

/** `exported` (`source` with its assets resolved, or `source` itself) with the objects `ids` of `source` visible. */
function withShown(exported: DocState, source: DocState, ids: readonly string[]): DocState {
  const visible = (state: DocState): DocState => ({ ...state, objects: { ...state.objects, ...Object.fromEntries(ids.map((id) => [id, { ...state.objects[id], visible: true }])) } });
  return exported === source ? visible(source) : flattenAssets(visible(source));
}

export function createExporter(ops: ImageOps = browserImageOps): ExportService {
  return {
    async export(exported, { format, ids, name = 'model', source = exported, sourceIds = ids, animations = true, clips, textures }) {
      // The formats with nodes, skins and clips.
      const scene = isSceneFormat(format);
      const warnings: string[] = [];
      // Hidden objects that a key shows (in any clip that is written) are written visible; the animation hides them (scale 0) until then.
      const shown = scene && animations ? shownLaterInClips(source, sourceIds, pickClips(source, clips)) : [];
      const state = shown.length > 0 ? withShown(exported, source, shown) : exported;
      const items = collectItems(state, ids);
      if (!scene && format !== 'json') {
        const warning = animationNotWritten(source, format);
        if (warning) warnings.push(warning);
      }
      // glTF does not allow empty lists, and an empty file of another format helps nobody. A Java model may have no elements.
      // Only glTF and FBX have empties; alone, without a parent or children, they are no reason for a file.
      if (items.length === 0 && format !== 'json' && !(scene &&hasLinkedEmpties(source, sourceIds))) throw new Error('Nothing to export: none of the objects to export is visible and has a face');
      const write = async (): Promise<ExportResult> => {
        switch (format) {
          case 'glb':
            return { base64: toBase64(await writeGlb(state, items, ops, { source, ids: sourceIds, animations, clips, warnings })) };
          case 'gltf':
            return { text: await writeGltf(state, items, ops, { source, ids: sourceIds, animations, clips, warnings }) };
          case 'fbx': {
            const { bytes, files } = writeFbx(state, items, { source, ids: sourceIds, animations, clips, warnings, name, textures });
            return { base64: toBase64(bytes), ...(files.length > 0 ? { files } : {}) };
          }
          case 'obj':
            return writeObj(state, items, name, ops, objAnchors(source, sourceIds));
          case 'stl':
            return { base64: toBase64(writeStl(items)) };
          case 'ply':
            return { base64: toBase64(writePly(items)) };
          case 'usdz':
            return { base64: toBase64(await writeUsdz(state, items)) };
          case 'json':
            return { text: exportJavaModel(state, ids ? { ids } : {}) };
        }
      };
      const result = await write();
      return warnings.length > 0 ? { ...result, warnings } : result;
    },
  };
}

export function createImporter(ops: ImageOps = browserImageOps): ImportService {
  return {
    async import({ format, name, base64, text, hierarchy, materials = 'split', beside }) {
      const stem = fileStem(name) || 'Import';
      // Loaders throw all kinds of things on malformed files; callers get one clear sentence.
      const guarded = async (read: () => ImportedScene | Promise<ImportedScene>): Promise<ImportedScene> => {
        try {
          return mergeParts(await read(), materials === 'faces');
        } catch (error) {
          if (error instanceof FileError) throw error;
          const message = error instanceof Error ? error.message : String(error);
          throw new Error(`The ${format.toUpperCase()} file could not be read (it may be damaged or not a ${format.toUpperCase()} file): ${message}`);
        }
      };
      if (format === 'obj') {
        return guarded(async () => {
          const obj = text ?? new TextDecoder().decode(fromBase64(base64 ?? ''));
          const mtlName = beside ? mtlNameOf(obj) : null;
          const mtl = mtlName ? await beside!(mtlName) : null;
          return parseObj(obj, stem, mtl && (await readMtl(new TextDecoder().decode(mtl), beside!)));
        });
      }
      const bytes = base64 !== undefined ? fromBase64(base64) : new TextEncoder().encode(text ?? '');
      if (bytes.length === 0) throw new FileError('The file is empty');
      switch (format) {
        case 'glb':
        case 'gltf':
          return guarded(() => readGltf(bytes, stem, ops, hierarchy));
        case 'stl':
          return guarded(() => readStl(bytes, stem));
        case 'ply':
          return guarded(() => readPly(bytes, stem));
        case 'fbx':
          return guarded(() => readFbx(bytes, stem, hierarchy, beside));
      }
    },
  };
}
