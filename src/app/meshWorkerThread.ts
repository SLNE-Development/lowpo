// The worker side of meshWorker.ts.
import { workHere, type HeavyName, type HeavyWork } from '../core/mesh/heavy';

export type MeshWorkerMessage = { type: 'done'; output: HeavyWork[HeavyName]['output'] } | { type: 'error'; message: string };

self.onmessage = (event: MessageEvent<{ name: HeavyName; input: HeavyWork[HeavyName]['input'] }>) => {
  const post = (message: MeshWorkerMessage) => (self as unknown as Worker).postMessage(message);
  workHere(event.data.name, event.data.input).then(
    (output) => post({ type: 'done', output }),
    (error: unknown) => post({ type: 'error', message: error instanceof Error ? error.message : String(error) }),
  );
};
