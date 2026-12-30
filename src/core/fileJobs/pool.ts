// Runs one task over many files: in this process, or handed out to worker processes. A file that fails, or takes its
// process down with it, does not stop the others.
// Not the pool of core/batch/run.ts: that one runs pure functions of a file's bytes in web workers and is the faster
// choice for them (checks, the index). Any command or script needs the whole app around it (services, the script
// sandbox, Python, the file system), and only a process can be given a memory limit.
import type { Services } from '../types';
import { paramsError } from './errors';
import type { WorkerProcess } from './service';
import { runTask, type ModelTask as Task, type TaskItem } from './task';
import type { WorkerAnswer, WorkerRequest } from './worker';

export interface Outcome {
  ok: boolean;
  result?: unknown;
  error?: string;
}

export interface PoolOptions {
  /** Worker processes; 0: the work is done here. */
  workers: number;
  /** Most megabytes per worker process. */
  memoryMb?: number;
  agent?: string;
  signal: AbortSignal;
  /** Called before a file is handed out; its result comes to `done`. */
  started?(index: number): Promise<void> | void;
  done(index: number, outcome: Outcome): Promise<void> | void;
}

/** How long workers may finish their current file after a cancellation. */
export const poolTimings = { graceMs: 10_000 };
/** Workers that end before they took a file: after this many the run gives up. */
const MAX_FAILED_STARTS = 3;

/** Resolves when every file is done, or after a cancellation when nothing runs any more. */
export async function runPool(services: Services, task: Task, items: readonly TaskItem[], options: PoolOptions): Promise<void> {
  if (options.workers <= 0) {
    for (const [index, item] of items.entries()) {
      if (options.signal.aborted) return;
      await options.started?.(index);
      const outcome = await runTask(services, task, item).then(
        (result): Outcome => ({ ok: true, result }),
        (error): Outcome => ({ ok: false, error: paramsError(error), result: (error as { result?: unknown } | null)?.result }),
      );
      await options.done(index, outcome);
      // Lets the window draw and the cancel button work between files.
      await new Promise((resolve) => setTimeout(resolve));
    }
    return;
  }
  const queue = items.map((_, index) => index);
  let failedStarts = 0;
  let problem: Error | null = null;
  const lane = async () => {
    while (queue.length > 0 && !options.signal.aborted && !problem) {
      const took = await oneWorker(services, task, items, queue, options);
      if (took.files > 0) failedStarts = 0;
      else if (took.reason !== null && ++failedStarts >= MAX_FAILED_STARTS) problem = new Error(`The worker processes do not start: ${took.reason}`);
    }
  };
  await Promise.all(Array.from({ length: Math.min(options.workers, items.length) }, lane));
  if (problem) throw problem;
}

/** One worker process from its start to its end; it takes files off the queue. */
async function oneWorker(services: Services, task: Task, items: readonly TaskItem[], queue: number[], options: PoolOptions): Promise<{ files: number; reason: string | null }> {
  let files = 0;
  let current: number | null = null;
  let wake: ((message: { answer: Partial<WorkerAnswer> } | { end: string }) => void) | null = null;
  const inbox: ({ answer: Partial<WorkerAnswer> } | { end: string })[] = [];
  const receive = (message: { answer: Partial<WorkerAnswer> } | { end: string }) => {
    if (wake) {
      wake(message);
      wake = null;
    } else inbox.push(message);
  };
  const next = () => new Promise<{ answer: Partial<WorkerAnswer> } | { end: string }>((resolve) => (inbox.length > 0 ? resolve(inbox.shift()!) : (wake = resolve)));
  let worker: WorkerProcess;
  try {
    worker = await services.fileJobs!.startWorker(
      { agent: options.agent, memoryMb: options.memoryMb },
      (line) => {
        // Anything else on standard output is noise of a library.
        if (!line.startsWith('{')) return;
        try {
          receive({ answer: JSON.parse(line) as Partial<WorkerAnswer> });
        } catch {
          // Half a line of a process that was killed.
        }
      },
      (reason) => receive({ end: reason }),
    );
  } catch (error) {
    return { files, reason: paramsError(error) };
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  const stopSoon = () => (timer = setTimeout(() => void worker.stop(), current === null ? 0 : poolTimings.graceMs));
  options.signal.addEventListener('abort', stopSoon, { once: true });
  if (options.signal.aborted) stopSoon();
  const send = (request: WorkerRequest) => worker.send(JSON.stringify(request)).catch(() => undefined);
  try {
    for (;;) {
      const message = await next();
      if ('end' in message) {
        const reason = `The worker process ended while it worked on this file (${message.end})${options.memoryMb ? `; it may use ${options.memoryMb} MB` : ''}`;
        if (current !== null) await options.done(current, { ok: false, error: options.signal.aborted ? 'Cancelled while this file was worked on' : reason });
        return { files, reason: current === null ? message.end : null };
      }
      const { answer } = message;
      if (answer.id !== undefined && answer.id === current) {
        current = null;
        await options.done(answer.id, { ok: answer.ok === true, result: answer.result, error: answer.error });
        if (answer.recycle) return { files, reason: null };
      } else if (!('ready' in answer)) continue;
      else await send({ task, memoryMb: options.memoryMb });
      const index = options.signal.aborted ? undefined : queue.shift();
      if (index === undefined) return { files, reason: null };
      await options.started?.(index);
      current = index;
      files++;
      await send({ id: index, item: items[index] });
    }
  } finally {
    clearTimeout(timer);
    options.signal.removeEventListener('abort', stopSoon);
    await worker.stop().catch(() => undefined);
  }
}
