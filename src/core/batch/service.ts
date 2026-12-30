// What commands that work on many files need from outside core (model.check, files.run, ...). Implemented by
// src/batch over the Rust backend and registered as `services.batch`; tests use an in-memory one (batch/testing.ts).
// Nothing here opens a tab: documents are read into contexts of their own (batch/headless.ts).

import type { FileOutcome, FileTaskItem, FileTaskOptions } from './run';

/** A file found on disk. */
export interface BatchFile {
  /** Absolute path with forward slashes. */
  path: string;
  /** Bytes. */
  size: number;
  /** Milliseconds since 1970. */
  modified: number;
}

export interface WriteOptions {
  /** Replace the file even if it changed on disk since it was read (see `guardedBatch`). */
  overwrite?: boolean;
  /** Who writes: a file somebody else has locked is refused. */
  agent?: string;
  /** The `modified` the file must still have; 0 = it must not exist. */
  expected?: number;
}

export interface BatchFileService {
  /**
   * The files that `patterns` name, sorted by path, each once. A pattern is an absolute path of a file, of a folder
   * (searched with its subfolders) or one with * ? ** in it. Folders and wildcards only give files with one of
   * `extensions` (lower case, without the dot). Rejects when a pattern without wildcards does not exist.
   */
  list(patterns: readonly string[], extensions: readonly string[]): Promise<BatchFile[]>;
  /** Text of a file; compressed .lowpo files are unpacked. */
  readText(path: string): Promise<string>;
  readBytes(path: string): Promise<Uint8Array>;
  /** Writes a text file (a .lowpo is compressed when large), creating folders; the file is replaced as a whole or not at all. */
  writeText(path: string, text: string, options?: WriteOptions): Promise<void>;
  writeBytes(path: string, bytes: Uint8Array, options?: Pick<WriteOptions, 'agent'>): Promise<void>;
  /** Null for a file that does not exist. */
  stat(path: string): Promise<BatchFile | null>;
  folderExists(path: string): Promise<boolean>;
}

export interface BatchService {
  files: BatchFileService;
  /** Processor threads a job may use. */
  cores: number;
  /** Runs a named file task in several workers (batch/run.ts; call `runFileTask`). Absent = one file after the other in this thread. */
  runTask?<R>(name: string, items: readonly FileTaskItem[], params: unknown, options: FileTaskOptions<R>): Promise<FileOutcome<R>[]>;
}
