// File jobs over an in-memory disk (core/batch/testing.ts), with worker "processes" in the same thread. For tests.
import { memoryBatch } from '../batch/testing';
import type { Services } from '../types';
import { pathKey } from './paths';
import type { FileJobsService, FileLock } from './service';
import { serveWorker } from './worker';

export type MemoryDisk = ReturnType<typeof memoryBatch>;

export function memoryFileJobs(batch: MemoryDisk, services: () => Services): FileJobsService & { started: number; crashOn: string | null } {
  const { disk } = batch;
  let locks: FileLock[] = [];
  let temp = 0;
  const now = () => Date.now();
  const current = () => (locks = locks.filter((lock) => lock.expires > now()));
  const text = (path: string) => {
    const data = disk.get(path)?.data;
    return data === undefined ? null : typeof data === 'string' ? data : new TextDecoder().decode(data);
  };
  const check = (paths: readonly string[], agent?: string) => {
    for (const path of paths) {
      const lock = current().find((l) => pathKey(l.path) === pathKey(path));
      if (lock && lock.agent !== agent) throw new Error(`"${path}" is locked by "${lock.agent}"`);
    }
  };
  const self = {
    started: 0,
    /** A worker that is given this file dies without an answer. */
    crashOn: null as string | null,
    async append(path: string, more: string) {
      disk.set(path, { data: (text(path) ?? '') + more, modified: (disk.get(path)?.modified ?? 0) + 1 });
    },
    readLog: async (path: string) => text(path),
    async copy(from: string, to: string, agent?: string) {
      check([to], agent);
      await batch.files.writeText(to, await batch.files.readText(from));
    },
    async hash(path: string) {
      const data = await batch.files.readText(path);
      let h = 0;
      for (let i = 0; i < data.length; i++) h = (Math.imul(h, 31) + data.charCodeAt(i)) | 0;
      return String(h);
    },
    tempFolder: async () => `/temp/${++temp}`,
    async removeTemp(folder: string) {
      for (const path of [...disk.keys()]) if (path.startsWith(`${folder}/`)) disk.delete(path);
    },
    dataPath: async (name: string) => `/data/${name}`,
    locks: {
      async take(paths: readonly string[], agent: string, note: string | undefined, minutes: number) {
        check(paths, agent);
        const taken = paths.map((path) => ({ path, agent, ...(note ? { note } : {}), since: now(), expires: now() + minutes * 60_000 }));
        locks = [...current().filter((l) => !paths.some((p) => pathKey(p) === pathKey(l.path))), ...taken];
        return taken;
      },
      async release(paths: readonly string[] | null, agent: string | undefined, force: boolean) {
        const gone = current().filter((l) => (!paths || paths.some((p) => pathKey(p) === pathKey(l.path))) && (force || l.agent === agent));
        locks = locks.filter((l) => !gone.includes(l));
        return gone;
      },
      list: async () => [...current()],
      check: async (paths: readonly string[], agent: string | undefined) => check(paths, agent),
    },
    async startWorker(_options: { agent?: string; memoryMb?: number }, onLine: (line: string) => void, onEnd: (reason: string) => void) {
      self.started++;
      const lines: string[] = [];
      let wake: (() => void) | null = null;
      let ended = false;
      const end = (reason: string) => {
        if (ended) return;
        ended = true;
        wake?.();
        queueMicrotask(() => onEnd(reason));
      };
      const next = async (): Promise<string | null> => {
        while (lines.length === 0 && !ended) await new Promise<void>((resolve) => (wake = resolve));
        return ended ? null : lines.shift()!;
      };
      void serveWorker(services(), next, async (line) => {
        if (!ended) onLine(line);
      }).then(() => end('exit code 0'));
      return {
        async send(line: string) {
          if (ended) throw new Error('The worker process has ended');
          if (self.crashOn !== null && line.includes(self.crashOn)) return end('exit code 3: out of memory');
          lines.push(line);
          wake?.();
        },
        stop: async () => end('stopped'),
      };
    },
    memoryUsed: () => null,
  };
  return self;
}
