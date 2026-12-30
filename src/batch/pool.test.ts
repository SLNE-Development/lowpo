// The worker pool with stand-in workers: order, crashes, hangs and cancelling.
import { describe, expect, it, vi } from 'vitest';
import { runInPool, type PoolReply, type PoolRequest, type PoolSetup, type PoolWorker } from './pool';

const items = (n: number) => Array.from({ length: n }, (_, i) => ({ path: `C:/${i}.obj`, size: i }));

function setup(answer: (request: PoolRequest, worker: PoolWorker) => PoolReply | null, size = 3) {
  const workers: (PoolWorker & { ended: boolean })[] = [];
  const started: string[] = [];
  const pool: PoolSetup = {
    size,
    readBytes: async (path) => {
      if (path.includes('missing')) throw new Error('Could not read it');
      return new Uint8Array([path.length]);
    },
    createWorker() {
      const worker: (typeof workers)[number] = {
        ended: false,
        onmessage: null,
        onerror: null,
        onmessageerror: null,
        postMessage(request) {
          started.push(request.path);
          setTimeout(() => {
            if (worker.ended) return;
            const reply = answer(request, worker);
            if (reply) worker.onmessage?.({ data: reply } as MessageEvent<PoolReply>);
          }, 1);
        },
        terminate() {
          worker.ended = true;
        },
      };
      workers.push(worker);
      return worker;
    },
  };
  return { pool, workers, started };
}

const echo = (request: PoolRequest): PoolReply => ({ id: request.id, ok: true, value: request.path });

describe('runInPool', () => {
  it('gives the results in the order of the files, starts the largest first and ends its workers', async () => {
    const { pool, workers, started } = setup(echo);
    const done: number[] = [];
    const list = items(20);
    const out = await runInPool(pool, 'x', list, {}, { onDone: (i) => done.push(i) });
    expect(out).toEqual(list.map(({ path }) => ({ ok: true, value: path })));
    expect(started[0]).toBe('C:/19.obj');
    expect(done.sort((a, b) => a - b)).toEqual(list.map((_, i) => i));
    expect(workers).toHaveLength(3);
    expect(workers.every((w) => w.ended)).toBe(true);
  });

  it('goes on after a file that fails, cannot be read or brings its worker down', async () => {
    const { pool, workers } = setup((request, worker) => {
      if (request.path === 'C:/3.obj') return { id: request.id, ok: false, error: 'bad file' };
      if (request.path === 'C:/5.obj') {
        worker.onerror?.({ message: 'out of memory', preventDefault() {} } as ErrorEvent);
        return null;
      }
      return echo(request);
    });
    const list = [...items(12), { path: 'C:/missing.obj', size: 1 }];
    const out = await runInPool(pool, 'x', list, {});
    expect(out[3]).toEqual({ ok: false, error: 'bad file' });
    expect(out[5]).toMatchObject({ ok: false, error: expect.stringContaining('out of memory') });
    expect(out[12]).toEqual({ ok: false, error: 'Could not read it' });
    expect(out.filter((o) => o.ok)).toHaveLength(10);
    expect(workers.length).toBeGreaterThan(3);
  });

  it('gives up a file that hangs', async () => {
    const { pool } = setup((request) => (request.path === 'C:/1.obj' ? null : echo(request)), 1);
    const out = await runInPool(pool, 'x', items(4), {}, { timeout: 60 });
    expect(out.map((o) => o.ok)).toEqual([true, false, true, true]);
  });

  it('ends all workers at once when it is cancelled', async () => {
    const { pool, workers } = setup(() => null);
    const abort = new AbortController();
    const running = runInPool(pool, 'x', items(50), {}, { signal: abort.signal });
    await vi.waitFor(() => expect(workers).toHaveLength(3));
    abort.abort();
    await expect(running).rejects.toThrow('Cancelled');
    expect(workers.every((w) => w.ended)).toBe(true);
  });
});
