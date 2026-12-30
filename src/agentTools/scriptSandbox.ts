// The `lowpo` API a JavaScript script sees, running the script's code with it, and taking network access away
// from the global object. Runs inside the script worker (scriptWorker.ts), which removes network access first;
// kept free of worker specifics so that it can be tested directly.
import type { ScriptRequest } from '../core/agent/service';
import { box, prism } from '../core/agent/shapes';
import { scriptBody } from './scriptModules';

type Request = (request: ScriptRequest) => Promise<unknown>;
type Log = (level: 'log' | 'warn' | 'error', text: string) => void;

/** Queued meshes are sent in chunks of this many, so a single message never gets huge. */
const FLUSH_CHUNK = 20_000;

// What a worker could reach the network or load other code with. `fonts` and `FontFace` load a font from a URL,
// `Notification` loads its icon.
const BLOCKED = [
  'fetch',
  'XMLHttpRequest',
  'WebSocket',
  'WebSocketStream',
  'WebTransport',
  'EventSource',
  'importScripts',
  'indexedDB',
  'caches',
  'BroadcastChannel',
  'Worker',
  'SharedWorker',
  'navigator',
  'FontFace',
  'fonts',
  'Notification',
];

/**
 * Makes everything in `BLOCKED` unreachable from `scope` and its prototype chain: some of it lives on the global
 * object itself, some on a prototype (`fetch` is on WorkerGlobalScope.prototype). This cannot remove `import()`,
 * which is syntax; the Content Security Policy (tauri.conf.json) blocks that.
 */
export function removeNetworkAccess(scope: object): void {
  for (let target: object | null = scope; target && target !== Object.prototype; target = Object.getPrototypeOf(target)) {
    for (const key of BLOCKED) {
      if (target !== scope && !Object.hasOwn(target, key)) continue;
      try {
        Object.defineProperty(target, key, { value: undefined, configurable: false, writable: false });
      } catch {
        // Not every browser lets every property be redefined.
      }
    }
  }
}

function format(value: unknown): string {
  if (typeof value === 'string') return value;
  if (value instanceof Error) return value.stack ?? value.message;
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor as new (...params: string[]) => (...args: unknown[]) => Promise<unknown>;
const PARAMS = ['lowpo', 'args', 'console', 'include', 'exports', 'self', 'globalThis', 'postMessage', 'onmessage'];
/** Lines of the compiled function before the first line of the script. */
export const HEADER_LINES = 3;

/** Compiles a script. Its own block, so that a script may use the names of the parameters for itself. */
export const compile = (code: string, name: string) => new AsyncFunction(...PARAMS, `"use strict"; {\n${code}\n}\n//# sourceURL=${name}`);

/** A script that cannot be compiled; `source` and `file` are what `compile` was given. */
export class ScriptSyntaxError extends SyntaxError {
  constructor(
    message: string,
    readonly source: string,
    readonly file: string,
  ) {
    super(message);
  }
}

/** The innermost place in one of `files` a stack names, as ` (walls.js, line 7)`; '' without one. */
function placeOf(stack: string | undefined, files: Iterable<string>): string {
  const names = [...files];
  for (const row of (stack ?? '').split('\n').slice(1)) {
    for (const name of names) {
      const line = row.includes(`${name}:`) && /^(\d+)/.exec(row.slice(row.lastIndexOf(`${name}:`) + name.length + 1));
      if (line) return ` (${name}, line ${Number(line[1]) - HEADER_LINES})`;
    }
  }
  return '';
}

/**
 * Runs `code` as the body of an async function with `lowpo`, `args`, `console` and `include`; `self`, `globalThis`,
 * `postMessage` and `onmessage` are shadowed. Resolves with what the code returns (as JSON data), after the
 * last queued meshes are added. An error names the file and line it comes from.
 */
export async function runSandboxed(code: string, args: unknown, send: Request, log: Log, name = 'script.js'): Promise<unknown> {
  /** Names of the files that take part, as they are in stack traces. */
  const files = new Set([name]);
  const placed = new WeakSet<Error>();
  const place = (error: unknown, stack?: string): Error => {
    const known = error instanceof Error ? error : new Error(String(error));
    if (placed.has(known)) return known;
    const where = placeOf(stack ?? known.stack, files);
    if (where) known.message += where;
    placed.add(known);
    return known;
  };
  // The answer comes back in an event of its own: the line of the call is only known now.
  const request: Request = async (message) => {
    const { stack } = new Error();
    try {
      return await send(message);
    } catch (error) {
      throw place(error, stack);
    }
  };
  let queue: unknown[] = [];
  const flush = async (): Promise<string[]> => {
    const ids: string[] = [];
    while (queue.length > 0) {
      const items = queue.slice(0, FLUSH_CHUNK);
      queue = queue.slice(FLUSH_CHUNK);
      ids.push(...((await request({ op: 'addMeshes', items })) as string[]));
    }
    return ids;
  };
  const lowpo = Object.freeze({
    execute: async (command: string, params?: unknown) => {
      await flush();
      return request({ op: 'execute', command, params });
    },
    addMesh: (spec: unknown) => {
      queue.push(spec);
      return queue.length;
    },
    flush,
    addMeshes: async (items: unknown[]) => {
      await flush();
      return request({ op: 'addMeshes', items });
    },
    state: async () => {
      await flush();
      return request({ op: 'state' });
    },
    getObject: async (id: string) => {
      await flush();
      return request({ op: 'getObject', id });
    },
    box,
    prism,
  });
  const line = (values: unknown[]) => values.map(format).join(' ');
  const consoleApi = Object.freeze({
    log: (...values: unknown[]) => log('log', line(values)),
    info: (...values: unknown[]) => log('log', line(values)),
    warn: (...values: unknown[]) => log('warn', line(values)),
    error: (...values: unknown[]) => log('error', line(values)),
  });
  const loaded = new Map<string, Promise<unknown>>();
  /** Runs a file; `chain`: the files that wait for it, by path. */
  const start = (source: string, file: string, path: string | null, chain: readonly string[], exports: object): Promise<unknown> => {
    let body: ReturnType<typeof compile>;
    let text = source;
    try {
      text = scriptBody(source);
      body = compile(text, file);
    } catch (error) {
      throw new ScriptSyntaxError(`${error instanceof Error ? error.message : String(error)}`, text, file);
    }
    const include = async (wanted: unknown) => {
      const module = (await request({ op: 'include', path: String(wanted), from: path })) as { path: string; code: string };
      if (chain.includes(module.path)) throw place(new Error(`${module.path} includes itself (${[...chain, module.path].map(shortName).join(' → ')})`), new Error().stack);
      let running = loaded.get(module.path);
      if (!running) {
        const exported = {};
        const label = shortName(module.path);
        files.add(label);
        running = start(module.code, label, module.path, [...chain, module.path], exported).then(() => exported);
        loaded.set(module.path, running);
      }
      return running;
    };
    return body(lowpo, args, consoleApi, include, exports, undefined, undefined, undefined, undefined);
  };
  try {
    const result = await start(code, name, null, [], {});
    await flush();
    return result === undefined ? null : JSON.parse(JSON.stringify(result) ?? 'null');
  } catch (error) {
    throw error instanceof ScriptSyntaxError ? error : place(error);
  }
}

const shortName = (path: string) => path.replace(/^.*[\\/]/, '');
