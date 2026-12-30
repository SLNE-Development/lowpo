// Work on many files: files.run, exports, the search index, file locks and undo per agent.
import { fileLockCommands } from './fileLocks';
import { filesExportCommands } from './filesExport';
import { filesIndexCommands } from './filesIndex';
import { filesRunCommands } from './filesRun';
import type { AnyCommand } from './registry';

export const fileJobsCommands: readonly AnyCommand[] = [...filesRunCommands, ...filesExportCommands, ...filesIndexCommands, ...fileLockCommands];
