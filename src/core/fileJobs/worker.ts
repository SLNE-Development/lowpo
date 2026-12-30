// The worker side of files.run: a process of its own takes files one at a time. Lines of JSON both ways:
// <- { ready: true }   -> { task, memoryMb? }   -> { id, item }   <- { id, ok, result | error, recycle? }
import type { Services } from '../types';
import { paramsError } from './errors';
import { runTask, type ModelTask as Task, type TaskItem } from './task';

export type WorkerRequest = { task: Task; memoryMb?: number } | { id: number; item: TaskItem };

export interface WorkerAnswer {
  id: number;
  ok: boolean;
  result?: unknown;
  error?: string;
  /** The process has grown and wants to be replaced. */
  recycle?: boolean;
}

/** Share of the memory limit from which a worker asks to be replaced: the rest is for the next file. */
const FULL = 0.5;

/** Works until there are no more lines. */
export async function serveWorker(services: Services, next: () => Promise<string | null>, print: (line: string) => Promise<void>): Promise<void> {
  let task: Task | null = null;
  let limit: number | undefined;
  await print(JSON.stringify({ ready: true }));
  for (let line = await next(); line !== null; line = await next()) {
    if (line.trim() === '') continue;
    const request = JSON.parse(line) as WorkerRequest;
    if ('task' in request) {
      ({ task, memoryMb: limit } = request);
      continue;
    }
    const answer: WorkerAnswer = await answerOf(services, task, request);
    const used = services.fileJobs?.memoryUsed() ?? null;
    if (limit !== undefined && used !== null && used > limit * FULL) answer.recycle = true;
    await print(JSON.stringify(answer));
  }
}

async function answerOf(services: Services, task: Task | null, { id, item }: { id: number; item: TaskItem }): Promise<WorkerAnswer> {
  if (!task) return { id, ok: false, error: 'The worker has no task' };
  try {
    return { id, ok: true, result: await runTask(services, task, item) };
  } catch (error) {
    return { id, ok: false, error: paramsError(error), result: (error as { result?: unknown } | null)?.result };
  }
}
