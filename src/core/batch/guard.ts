// What keeps two writers from undoing each other's work: a model file is only written back if it is still the one that
// was read, and the lock of a file (file.lock) is respected under the name of the caller.
import { pathKey } from '../fileJobs/paths';
import type { BatchService } from './service';

/**
 * The view of the files one call gets. It remembers how old every .lowpo file was when it was read; writing it back is
 * refused if it changed since (unless `overwrite`).
 */
export function guardedBatch(batch: BatchService, agent?: string): BatchService {
  const { files } = batch;
  const read = new Map<string, number>();
  const guarded = (path: string) => /\.lowpo$/i.test(path);
  const remember = async (path: string) => {
    if (guarded(path)) read.set(pathKey(path), (await files.stat(path))?.modified ?? 0);
  };
  return {
    ...batch,
    files: {
      ...files,
      async readText(path) {
        // Before reading: a change in between counts as one.
        await remember(path);
        return files.readText(path);
      },
      async writeText(path, text, options = {}) {
        const { overwrite, ...rest } = options;
        const expected = overwrite ? undefined : (rest.expected ?? read.get(pathKey(path)));
        await files.writeText(path, text, { ...(agent === undefined ? {} : { agent }), ...rest, expected });
        await remember(path);
      },
      writeBytes: (path, bytes, options) => files.writeBytes(path, bytes, { ...(agent === undefined ? {} : { agent }), ...options }),
    },
  };
}
