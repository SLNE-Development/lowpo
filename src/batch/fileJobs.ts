// Journals, backups, file locks and worker processes (core/fileJobs/service.ts) over the Rust backend
// (src-tauri/src/file_jobs.rs, file_locks.rs, workers.rs).
import { invoke, isTauri } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import type { FileJobsService, FileLock } from '../core/fileJobs/service';

interface Listener {
  line(line: string): void;
  end(reason: string): void;
}

const workers = new Map<string, Listener>();
let listening: Promise<unknown> | null = null;

function listenOnce(): Promise<unknown> {
  listening ??= Promise.all([
    listen<{ id: string; line: string }>('worker://line', ({ payload }) => workers.get(payload.id)?.line(payload.line)),
    listen<{ id: string; code: number | null; stderr: string }>('worker://end', ({ payload }) => {
      const worker = workers.get(payload.id);
      workers.delete(payload.id);
      worker?.end(`exit code ${payload.code ?? 'unknown'}${payload.stderr ? `: ${payload.stderr.split('\n').at(-1)}` : ''}`);
    }),
  ]);
  return listening;
}

/** Null outside the desktop app. */
export function createFileJobsService(): FileJobsService | null {
  if (!isTauri()) return null;
  return {
    append: (path, text) => invoke('file_jobs_append', { path, text }),
    readLog: (path) => invoke<string | null>('file_jobs_read', { path }),
    copy: (from, to, agent) => invoke('file_jobs_copy', { from, to, agent }),
    hash: (path) => invoke<string>('file_jobs_hash', { path }),
    tempFolder: () => invoke<string>('file_jobs_temp'),
    removeTemp: (path) => invoke('file_jobs_remove_temp', { path }),
    dataPath: (name) => invoke<string>('file_jobs_data_path', { name }),
    locks: {
      take: (paths, agent, note, minutes) => invoke<FileLock[]>('file_locks_take', { paths, agent, note, minutes }),
      release: (paths, agent, force) => invoke<FileLock[]>('file_locks_release', { paths, agent, force }),
      list: () => invoke<FileLock[]>('file_locks_list'),
      check: (paths, agent) => invoke('file_locks_check', { paths, agent }),
    },
    async startWorker({ agent, memoryMb }, onLine, onEnd) {
      await listenOnce();
      const id = crypto.randomUUID();
      workers.set(id, { line: onLine, end: onEnd });
      try {
        await invoke('worker_start', { id, agent, memoryMb });
      } catch (error) {
        workers.delete(id);
        throw error;
      }
      return {
        send: (line) => invoke('worker_send', { id, line }),
        stop: () => invoke('worker_stop', { id }),
      };
    },
    memoryUsed() {
      const memory = (performance as Performance & { memory?: { usedJSHeapSize: number } }).memory;
      return memory ? memory.usedJSHeapSize / 1024 / 1024 : null;
    },
  };
}
