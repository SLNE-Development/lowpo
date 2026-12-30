// Long work of a command as an entry of the activity list: with progress, a cancel button and, on request, in the
// background.
import type { CommandContext } from '../commands/registry';
import type { JobKind } from '../jobs';

export interface JobProgress {
  signal: AbortSignal;
  step(done: number, current?: string): void;
}

interface JobStart {
  kind: JobKind;
  title: string;
  detail?: string;
  total: number;
  background: boolean;
}

/**
 * Runs `work`; `background` returns the id of the job at once. A cancelled job ends with what `work` returns then, so
 * that the caller learns what has been done.
 */
export async function asJob<T extends object>(ctx: CommandContext, init: JobStart, work: (progress: JobProgress) => Promise<T>): Promise<T | { jobId: string; total: number }> {
  const { jobs } = ctx.services;
  if (init.background && !jobs) throw new Error('"async" needs the activity list of the app');
  const abort = new AbortController();
  const job = jobs?.start({ kind: init.kind, title: init.title, detail: init.detail, total: init.total, origin: 'agent', cancel: () => abort.abort() });
  const run = async (): Promise<T> => {
    try {
      const result = await work({ signal: abort.signal, step: (done, current) => job?.progress(done, init.total, current) });
      job?.finish(result, abort.signal.aborted ? { status: 'cancelled' } : undefined);
      return result;
    } catch (error) {
      if (abort.signal.aborted) job?.cancelled();
      else job?.fail(error);
      throw error;
    }
  };
  if (!init.background || !job) return run();
  // The activity list has the error.
  run().catch(() => undefined);
  return { jobId: job.id, total: init.total };
}
