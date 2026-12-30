// Spreads file tasks (core/batch/run.ts) over several workers. The main thread only reads the files and collects the
// results; a file that fails, hangs or brings its worker down costs that file and nothing else.
import type { SideFile } from '../core/mtl';
import { CANCELLED, type FileOutcome, type FileTaskItem, type FileTaskOptions } from '../core/batch/run';

export interface PoolRequest {
  id: number;
  task: string;
  path: string;
  bytes: Uint8Array;
  files?: readonly SideFile[];
  params: unknown;
}
export type PoolReply = { id: number; ok: true; value: unknown } | { id: number; ok: false; error: string };

/** The part of `Worker` the pool uses; tests pass a stand-in. */
export interface PoolWorker {
  onmessage: ((event: MessageEvent<PoolReply>) => void) | null;
  onerror: ((event: ErrorEvent) => void) | null;
  onmessageerror: ((event: MessageEvent) => void) | null;
  postMessage(message: PoolRequest, transfer: Transferable[]): void;
  terminate(): void;
}

/** Files each worker has at hand, so that it never waits for the next one to be read. */
const AHEAD = 2;
export const DEFAULT_TIMEOUT = 180_000;

export interface PoolSetup {
  createWorker(): PoolWorker;
  readBytes(path: string): Promise<Uint8Array>;
  /** What the file needs from beside it (`readLibraries`). */
  readSide?(path: string, bytes: Uint8Array): Promise<SideFile[]>;
  /** Most workers. */
  size: number;
}

export function runInPool<R>(setup: PoolSetup, task: string, items: readonly FileTaskItem[], params: unknown, options: FileTaskOptions<R> = {}): Promise<FileOutcome<R>[]> {
  const { signal, onDone, timeout = DEFAULT_TIMEOUT } = options;
  return new Promise((resolve, reject) => {
    const outcomes = new Array<FileOutcome<R>>(items.length);
    const queue = items.map((_, i) => i).sort((a, b) => (items[b].size ?? 0) - (items[a].size ?? 0) || a - b);
    let left = items.length;
    let over = false;

    interface Slot {
      worker: PoolWorker | null;
      /** Items it was given, the first is the one it works on. */
      held: number[];
      reading: number;
      timer: ReturnType<typeof setTimeout> | undefined;
    }
    const slots: Slot[] = [];

    const stop = () => {
      over = true;
      signal?.removeEventListener('abort', abort);
      for (const slot of slots) {
        clearTimeout(slot.timer);
        slot.worker?.terminate();
        slot.worker = null;
      }
    };
    const abort = () => {
      if (over) return;
      stop();
      reject(new Error(CANCELLED));
    };
    const settle = (index: number, outcome: FileOutcome<R>) => {
      if (over || outcomes[index]) return;
      outcomes[index] = outcome;
      left--;
      try {
        onDone?.(index, outcome);
      } catch (error) {
        stop();
        reject(error);
        return;
      }
      if (left === 0 && !over) {
        stop();
        resolve(outcomes);
      }
    };
    const watch = (slot: Slot) => {
      clearTimeout(slot.timer);
      slot.timer = slot.held.length > 0 ? setTimeout(() => lose(slot, `It took longer than ${Math.round(timeout / 1000)} s and was given up`), timeout) : undefined;
    };
    /** The worker is gone: the file it worked on failed, the one waiting behind it goes back into the queue. */
    const lose = (slot: Slot, error: string) => {
      if (over) return;
      slot.worker?.terminate();
      slot.worker = null;
      clearTimeout(slot.timer);
      const [first, ...waiting] = slot.held;
      slot.held = [];
      queue.unshift(...waiting);
      if (first !== undefined) settle(first, { ok: false, error });
      // A worker that dies without work will not do better the next time.
      else if (left > 0 && slots.every((s) => s.worker === null && s.held.length === 0 && s.reading === 0)) {
        for (const index of queue.splice(0)) settle(index, { ok: false, error });
      }
      if (!over && first !== undefined) for (const s of slots) feed(s);
    };
    const start = (slot: Slot): PoolWorker => {
      const worker = setup.createWorker();
      worker.onmessage = ({ data }) => {
        if (slot.worker !== worker) return;
        slot.held = slot.held.filter((i) => i !== data.id);
        watch(slot);
        settle(data.id, data.ok ? { ok: true, value: data.value as R } : { ok: false, error: data.error });
        feed(slot);
      };
      worker.onerror = (event) => {
        if (slot.worker === worker) lose(slot, `The background thread stopped: ${event.message || 'it could not be started'}`);
      };
      worker.onmessageerror = () => {
        if (slot.worker === worker) lose(slot, 'The result could not be read');
      };
      return worker;
    };
    const feed = (slot: Slot) => {
      while (!over && slot.held.length + slot.reading < AHEAD && queue.length > 0) {
        const index = queue.shift()!;
        slot.reading++;
        const { path } = items[index];
        setup
          .readBytes(path)
          .then(async (bytes) => ({ bytes, files: await setup.readSide?.(path, bytes) }))
          .then(({ bytes, files }) => {
            slot.reading--;
            if (over) return;
            slot.worker ??= start(slot);
            slot.held.push(index);
            if (slot.held.length === 1) watch(slot);
            // Views into larger buffers must not take the rest along.
            const own = bytes.byteLength === bytes.buffer.byteLength ? bytes : bytes.slice();
            slot.worker.postMessage({ id: index, task, path, bytes: own, ...(files?.length ? { files } : {}), params }, [own.buffer as ArrayBuffer]);
          })
          .catch((error: unknown) => {
            if (slot.held.includes(index)) slot.held = slot.held.filter((i) => i !== index);
            else if (slot.reading > 0) slot.reading--;
            settle(index, { ok: false, error: error instanceof Error ? error.message : String(error) });
            feed(slot);
          });
      }
    };

    if (signal?.aborted) return reject(new Error(CANCELLED));
    if (items.length === 0) return resolve([]);
    signal?.addEventListener('abort', abort);
    const size = Math.max(1, Math.min(setup.size, items.length));
    for (let i = 0; i < size; i++) slots.push({ worker: null, held: [], reading: 0, timer: undefined });
    for (const slot of slots) feed(slot);
  });
}
