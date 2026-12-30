// Runs file tasks (core/batch/run.ts) off the main thread; started by src/batch/pool.ts.
import '../core/batch/tasks';
import { fileTask } from '../core/batch/run';
import { createExporter, createImporter } from '../io';
import type { PoolReply, PoolRequest } from './pool';

const scope = self as unknown as { onmessage: ((event: MessageEvent<PoolRequest>) => void) | null; postMessage(message: PoolReply, transfer?: Transferable[]): void };
const env = { importer: createImporter(), exporter: createExporter() };

/** One after the other, also when a task waits for something in between. */
let tail: Promise<void> = Promise.resolve();

scope.onmessage = ({ data }) => {
  tail = tail.then(async () => {
    let reply: PoolReply;
    try {
      reply = { id: data.id, ok: true, value: await fileTask(data.task)({ path: data.path, bytes: data.bytes, files: data.files }, data.params, env) };
    } catch (error) {
      reply = { id: data.id, ok: false, error: error instanceof Error ? error.message : String(error) };
    }
    scope.postMessage(reply);
  });
};
