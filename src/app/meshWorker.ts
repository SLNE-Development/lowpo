// Runs long mesh work (core/mesh/heavy.ts) in a worker of its own per call; cancelling terminates it.
import type { HeavyName, HeavyWork, MeshWorkerService } from '../core/mesh/heavy';
import type { MeshWorkerMessage } from './meshWorkerThread';

export function createMeshWorkerService(): MeshWorkerService {
  return {
    run<K extends HeavyName>(name: K, input: HeavyWork[K]['input'], signal?: AbortSignal) {
      return new Promise<HeavyWork[K]['output']>((resolve, reject) => {
        if (signal?.aborted) return reject(new Error('Cancelled'));
        const worker = new Worker(new URL('./meshWorkerThread.ts', import.meta.url), { type: 'module' });
        const end = () => {
          signal?.removeEventListener('abort', cancel);
          worker.terminate();
        };
        const cancel = () => {
          end();
          reject(new Error('Cancelled'));
        };
        signal?.addEventListener('abort', cancel, { once: true });
        worker.onmessage = (event: MessageEvent<MeshWorkerMessage>) => {
          end();
          if (event.data.type === 'done') resolve(event.data.output as HeavyWork[K]['output']);
          else reject(new Error(event.data.message));
        };
        worker.onerror = (event) => {
          end();
          reject(new Error(`The mesh work failed: ${event.message || 'the worker could not be started'}`));
        };
        worker.onmessageerror = () => {
          end();
          reject(new Error('The mesh work failed: the answer of the worker could not be read'));
        };
        worker.postMessage({ name, input });
      });
    },
  };
}
