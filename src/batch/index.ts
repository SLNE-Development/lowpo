// The files behind commands that work on many models (core/batch/service.ts), over the Rust backend
// (src-tauri/src/batch_files.rs).
import { invoke, isTauri } from '@tauri-apps/api/core';
import { readLibraries } from '../core/batch/run';
import type { BatchFile, BatchService } from '../core/batch/service';
import { runInPool, type PoolWorker } from './pool';

function toBase64(bytes: Uint8Array): string {
  let text = '';
  for (let i = 0; i < bytes.length; i += 0x8000) text += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(text);
}

/** Null outside the desktop app. */
export function createBatchService(): BatchService | null {
  if (!isTauri()) return null;
  const cores = Math.max(1, navigator.hardwareConcurrency || 4);
  const readBytes = async (path: string) => new Uint8Array(await invoke<ArrayBuffer>('batch_read_bytes', { path }));
  const stat = (path: string) => invoke<BatchFile | null>('batch_stat', { path });
  const readSide = (path: string, bytes: Uint8Array) => readLibraries({ readBytes, stat }, path, bytes);
  return {
    cores,
    // One core stays free for the window.
    runTask: (name, items, params, options) =>
      runInPool({ createWorker: () => new Worker(new URL('./worker.ts', import.meta.url), { type: 'module' }) as PoolWorker, readBytes, readSide, size: Math.max(1, cores - 1) }, name, items, params, options),
    files: {
      list: (patterns, extensions) => invoke<BatchFile[]>('batch_list_files', { patterns, extensions }),
      readText: (path) => invoke<string>('batch_read_text', { path }),
      readBytes,
      writeText: (path, contents, { agent, expected } = {}) => invoke<void>('batch_write_text', { path, contents, agent, expected }),
      writeBytes: (path, bytes, { agent } = {}) => invoke<void>('batch_write_bytes', { path, base64: toBase64(bytes), agent }),
      stat,
      folderExists: (path) => invoke<boolean>('batch_folder_exists', { path }),
    },
  };
}
