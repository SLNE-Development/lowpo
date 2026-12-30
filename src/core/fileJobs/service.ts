// What work on many files needs from the desktop app beyond reading and writing them (core/batch/service.ts):
// journals, backups, file locks and worker processes. Implemented by src/batch/fileJobs.ts.
import type { Services } from '../types';

/** A lock on a file, held by name until it is given back or its time is over. */
export interface FileLock {
  path: string;
  agent: string;
  note?: string;
  /** Milliseconds since 1970. */
  since: number;
  expires: number;
}

/** A running worker process: takes one line per task and prints one line per answer. */
export interface WorkerProcess {
  /** Rejects when the process has ended. */
  send(line: string): Promise<void>;
  /** Ends it at once. */
  stop(): Promise<void>;
}

export interface FileJobsService {
  /** Adds text to the end of a .jsonl file (absolute path), creating it. */
  append(path: string, text: string): Promise<void>;
  /** Text of a .jsonl file, null if there is none. */
  readLog(path: string): Promise<string | null>;
  /** Copies a model file, creating folders. */
  copy(from: string, to: string, agent?: string): Promise<void>;
  /** A hash of a file's content. */
  hash(path: string): Promise<string>;
  /** A new folder for temporary files, and removing it. */
  tempFolder(): Promise<string>;
  removeTemp(folder: string): Promise<void>;
  /** Absolute path of the app's own data file `name`. */
  dataPath(name: string): Promise<string>;
  locks: {
    take(paths: readonly string[], agent: string, note: string | undefined, minutes: number): Promise<FileLock[]>;
    release(paths: readonly string[] | null, agent: string | undefined, force: boolean): Promise<FileLock[]>;
    list(): Promise<FileLock[]>;
    /** Rejects if somebody else than `agent` holds one of the files. */
    check(paths: readonly string[], agent: string | undefined): Promise<void>;
  };
  /** Starts a worker process. `onEnd` is called once, after the last line. */
  startWorker(options: { agent?: string; memoryMb?: number }, onLine: (line: string) => void, onEnd: (reason: string) => void): Promise<WorkerProcess>;
  /** Megabytes of JavaScript data this process holds; null if the browser does not say. */
  memoryUsed(): number | null;
}

export function requireFileJobs(services: Services): FileJobsService {
  if (!services.fileJobs) throw new Error('Working on files needs the desktop app');
  return services.fileJobs;
}
