// Export on save: a document can name model files that are written again whenever it is saved, so that an engine always
// has the current state. The setting is part of the document (`DocState.exportOnSave`) and its file. DOM-free.
import { z } from 'zod';
import type { BatchFileService } from './batch/service';
import { exportDocument, exportPresets, type ExportedDocument } from './exportDocument';
import { exportFormats, type DocState, type ExportFormat, type Services } from './types';
import { collisionStyles } from './unityPreset';

/** Most files one document writes on save. */
export const MAX_EXPORT_TARGETS = 16;

const isAbsolute = (path: string) => /^([A-Za-z]:\/|\/)/.test(path);

export function targetFormat(path: string): ExportFormat | null {
  const extension = /\.([^./]+)$/.exec(path)?.[1].toLowerCase();
  // A Minecraft model (.json) is no file to write unasked: the ending says too little about what is there.
  return extension !== 'json' && (exportFormats as readonly string[]).includes(extension ?? '') ? (extension as ExportFormat) : null;
}

const targetFormats = exportFormats.filter((f) => f !== 'json').map((f) => `.${f}`).join(', ');

export const exportTargetSchema = z.object({
  path: z
    .string()
    .min(1)
    .max(1024)
    .transform((path) => path.replace(/\\/g, '/'))
    .refine((path) => targetFormat(path) !== null, `must end in ${targetFormats}`)
    .describe(`The file to write; its ending chooses the format (${targetFormats}). Absolute, or relative to the folder of the .lowpo file (e.g. "../Models/crate.fbx"), which keeps working when the project is moved. The folder must exist.`),
  preset: z.enum(exportPresets).optional().describe('unity: names LODs and collision meshes as Unity wants them and writes FBX textures next to the file (see export_file).'),
  collision: z.enum(collisionStyles).optional().describe('With preset unity: _COL (default) or UCX_.'),
  textures: z.enum(['embed', 'files']).optional().describe('fbx: images inside the file or next to it.'),
  animations: z.boolean().optional().describe('glb, gltf, fbx: false = the static pose only. Default true.'),
});
export type ExportTarget = z.infer<typeof exportTargetSchema>;

/** The setting of a file, read leniently: entries that make no sense are dropped. */
export function parseExportTargets(raw: unknown): ExportTarget[] {
  if (!Array.isArray(raw)) return [];
  return raw.slice(0, MAX_EXPORT_TARGETS).flatMap((entry) => {
    const parsed = exportTargetSchema.safeParse(entry);
    return parsed.success ? [parsed.data] : [];
  });
}

/** `path` without `.` and `..`. */
function normalized(path: string): string {
  const [, root, rest] = /^([A-Za-z]:\/|\/\/|\/)?(.*)$/.exec(path)!;
  const out: string[] = [];
  for (const part of rest.split('/')) {
    if (part === '' || part === '.') continue;
    if (part === '..') out.pop();
    else out.push(part);
  }
  return (root ?? '') + out.join('/');
}

/** The absolute path of a target of the document in `filePath`; throws for a relative one of a document without a file. */
export function resolveTarget(path: string, filePath: string | null): string {
  if (isAbsolute(path)) return normalized(path);
  if (filePath === null) throw new Error(`"${path}" is relative to the .lowpo file, and the document has none yet`);
  return normalized(`${filePath.replace(/\\/g, '/').replace(/[^/]*$/, '')}${path}`);
}

/** What became of one target. */
export type ExportOutcome = { path: string; bytes: number; files?: string[]; warnings?: string[] } | { path: string; error: string };

const bytesOf = (base64: string): Uint8Array => Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
const folderOf = (path: string) => path.replace(/[^/]*$/, '');

/** Writes an export and its side files next to it. */
export async function writeExported(files: BatchFileService, path: string, exported: ExportedDocument): Promise<{ bytes: number; files: string[] }> {
  const beside = folderOf(path);
  const written: string[] = [];
  // Side files first: a program that watches the model finds them when it reads it.
  for (const file of exported.files ?? []) {
    await files.writeBytes(beside + file.name, bytesOf(file.base64));
    written.push(beside + file.name);
  }
  if (exported.mtl !== undefined && exported.mtlName) {
    await files.writeText(beside + exported.mtlName, exported.mtl);
    written.push(beside + exported.mtlName);
  }
  if (exported.text !== undefined) {
    await files.writeText(path, exported.text);
    return { bytes: new TextEncoder().encode(exported.text).length, files: written };
  }
  const bytes = bytesOf(exported.base64 ?? '');
  await files.writeBytes(path, bytes);
  return { bytes: bytes.length, files: written };
}

/** Writes the targets of `state`, the content of the project file `filePath`. A target that fails does not stop the others. */
export async function runExportTargets(services: Services, state: DocState, filePath: string | null): Promise<ExportOutcome[]> {
  const outcomes: ExportOutcome[] = [];
  for (const target of state.exportOnSave ?? []) {
    let path = target.path;
    try {
      path = resolveTarget(target.path, filePath);
      if (!services.batch) throw new Error('Writing files needs the desktop app');
      const { files } = services.batch;
      // Never makes folders: a path of another computer must not leave traces here.
      if (!(await files.folderExists(folderOf(path)))) throw new Error(`The folder "${folderOf(path)}" does not exist`);
      const name = path.slice(folderOf(path).length).replace(/\.[^.]*$/, '');
      const { preset, collision, textures, animations } = target;
      const exported = await exportDocument(services.exporter, state, { format: targetFormat(path)!, name, preset, collision, textures, animations });
      const written = await writeExported(files, path, exported);
      outcomes.push({ path, bytes: written.bytes, ...(written.files.length > 0 ? { files: written.files } : {}), ...(exported.warnings?.length ? { warnings: exported.warnings } : {}) });
    } catch (error) {
      outcomes.push({ path, error: error instanceof Error ? error.message : String(error) });
    }
  }
  return outcomes;
}
