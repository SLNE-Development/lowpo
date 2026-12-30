// .lowpo files as documents that are open nowhere: read, changed by a command and written back. DOM-free.
import { headlessDocument, type HeadlessDocument } from '../batch/headless';
import { loadModel, requireBatch } from '../batch/load';
import type { CommandContext } from '../commands/registry';
import { serializeProject } from '../project';

export const FILES_HINT = 'Absolute paths of .lowpo files, folders (searched with subfolders) or globs such as "C:/game/models/**/*.lowpo".';

/** Paths are compared like Windows does: either slash, any case. */
export const samePath = (path: string): string => path.replace(/\\/g, '/').toLowerCase();

/** The .lowpo files that the patterns name. */
export async function lowpoFiles(ctx: CommandContext, patterns: readonly string[]): Promise<string[]> {
  const found = await requireBatch(ctx.services).files.list(patterns, ['lowpo']);
  const other = found.find((f) => !/\.lowpo$/i.test(f.path));
  if (other) throw new Error(`"${other.path}" is not a .lowpo file. Convert it first (document.convert_models), then run this on the result.`);
  if (found.length === 0) throw new Error('No .lowpo file matches');
  return found.map((f) => f.path);
}

/** Refuses files that are open in a tab: the tab would not see the change and would overwrite it on its next save. */
export function assertNotOpen(ctx: CommandContext, paths: readonly string[]): void {
  const open = new Set(Object.values((ctx.root ?? ctx).get().docs).flatMap((doc) => (doc.filePath ? [samePath(doc.filePath)] : [])));
  const clash = paths.filter((path) => open.has(samePath(path)));
  if (clash.length > 0) throw new Error(`${clash.length} of these files are open in the editor (${clash.slice(0, 5).join(', ')}). Close them first, or run the command on the open document with "ids".`);
}

export async function openFile(ctx: CommandContext, path: string): Promise<HeadlessDocument> {
  const { name, state } = await loadModel(ctx.services, path);
  return headlessDocument(name, state, ctx.services, path);
}

export function saveFile(ctx: CommandContext, path: string, document: HeadlessDocument): Promise<void> {
  return requireBatch(ctx.services).files.writeText(path, serializeProject(document.doc, { compact: true }));
}
