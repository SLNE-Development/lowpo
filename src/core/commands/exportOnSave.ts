// The setting for exporting on save (core/exportOnSave.ts); `document.mark_saved` does the exporting.
import { z } from 'zod';
import { exportTargetSchema, MAX_EXPORT_TARGETS, resolveTarget, runExportTargets } from '../exportOnSave';
import { activeDoc } from '../state';
import { defineCommand, docState, updateDocState, type AnyCommand } from './registry';

export const exportOnSaveCommands: readonly AnyCommand[] = [
  defineCommand({
    id: 'export.on_save',
    title: 'Beim Speichern exportieren',
    description:
      'Let the document write model files again every time it is saved (file_save, Ctrl+S, the Projects panel), so that a game engine always has the current model: e.g. targets [{ path: "S:/game/Assets/Models/crate.fbx", preset: "unity" }]. ' +
      'The list replaces the one before; an empty list turns it off; without targets the current list is returned. The setting belongs to the document, is saved in the .lowpo file and is one undo step. ' +
      'The result of file_save then has exports: per file { path, bytes, files (textures and .mtl next to it), warnings } or { path, error }; an export that fails does not undo the save. Existing files are replaced, folders are never created. ' +
      'now: true also writes the files at once, from the document as it is. Returns { targets, exports? }.',
    params: z.object({
      targets: z.array(exportTargetSchema).max(MAX_EXPORT_TARGETS).optional(),
      now: z.boolean().default(false).describe('Write the files now as well, without saving the document.'),
      dryRun: z.boolean().default(false).describe('Only check the list and return the absolute paths.'),
    }),
    async run(ctx, { targets, now, dryRun }) {
      const doc = activeDoc(ctx.get());
      const list = targets ?? docState(ctx).exportOnSave ?? [];
      const paths = list.map(({ path }) => (doc.filePath === null && !/^([A-Za-z]:)?\//.test(path) ? null : resolveTarget(path, doc.filePath)));
      const known = paths.filter((p) => p !== null).map((p) => p.toLowerCase());
      const twice = known.find((p, i) => known.indexOf(p) !== i);
      if (twice !== undefined) throw new Error(`Two targets write the same file: ${twice}`);
      const listed = list.map((target, i) => ({ ...target, ...(paths[i] !== null && paths[i] !== target.path ? { writes: paths[i] } : {}) }));
      if (dryRun) return { dryRun: true, targets: listed };
      if (targets && JSON.stringify(targets) !== JSON.stringify(docState(ctx).exportOnSave ?? [])) {
        updateDocState(ctx, ({ exportOnSave: _old, ...state }) => (targets.length > 0 ? { ...state, exportOnSave: targets } : state));
      }
      return { targets: listed, ...(now ? { exports: await runExportTargets(ctx.services, docState(ctx), doc.filePath) } : {}) };
    },
  }),
];
