// The JavaScript script sandbox: a dedicated worker (no DOM) with network and code loading removed before
// the script runs. Every scene access goes to the editor as a message (see jsRunner.ts for the other side).
import type { ScriptRequest } from '../core/agent/service';
import { compile, HEADER_LINES, removeNetworkAccess, runSandboxed, ScriptSyntaxError } from './scriptSandbox';

export type ToWorker = { type: 'run'; code: string; args: unknown; name?: string } | { type: 'response'; id: number; ok: boolean; value?: unknown; error?: string };

export type FromWorker =
  | { type: 'request'; id: number; request: ScriptRequest }
  | { type: 'log'; level: 'log' | 'warn' | 'error'; text: string }
  | { type: 'done'; result: unknown }
  | { type: 'error'; message: string };

const scope = self as unknown as Worker & Record<string, unknown>;
const post = scope.postMessage.bind(scope) as (message: FromWorker) => void;

// No network, no loading of other code, no further workers: the script only talks to Lowpo.
removeNetworkAccess(scope);

const pending = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void }>();
let nextId = 1;

function request(req: ScriptRequest): Promise<unknown> {
  const id = nextId++;
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
    post({ type: 'request', id, request: req });
  });
}

scope.onmessage = (event: MessageEvent<ToWorker>) => {
  const message = event.data;
  if (message.type === 'response') {
    const waiting = pending.get(message.id);
    pending.delete(message.id);
    if (!waiting) return;
    if (message.ok) waiting.resolve(message.value);
    else waiting.reject(new Error(message.error ?? 'failed'));
    return;
  }
  runSandboxed(message.code, message.args, request, (level, text) => post({ type: 'log', level, text }), message.name).then(
    (result) => post({ type: 'done', result }),
    (error: unknown) => {
      if (error instanceof ScriptSyntaxError) reportSyntaxError(error);
      else post({ type: 'error', message: error instanceof Error ? error.message : String(error) });
    },
  );
};

/** Only the report of an uncaught error says where a script cannot be compiled, so it is compiled once more, uncaught. */
function reportSyntaxError(error: ScriptSyntaxError): void {
  const report = (line?: number) => post({ type: 'error', message: `${error.message} (${error.file}${line && line > HEADER_LINES ? `, line ${line - HEADER_LINES}` : ''})` });
  scope.addEventListener('error', (event) => {
    event.preventDefault();
    report(event.lineno);
  });
  setTimeout(() => {
    compile(error.source, error.file);
    // It compiles after all: the text itself was refused (scriptModules.ts).
    report();
  });
}
