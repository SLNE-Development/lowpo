// The editor side of script.run: answers what a running script asks for (run a command, add many meshes at
// once, read the scene) and parses the NDJSON lines a Python script prints. DOM-free; the sandbox itself (a
// worker, a subprocess) is in src/agentTools.
import { z } from 'zod';
import { commandAllowedIn, docFormat } from '../formats';
import { activeDoc } from '../state';
import type { AppState, DocState } from '../types';
import type { AnyCommand, CommandContext } from '../commands/registry';
import { updateDocState } from '../commands/registry';
import { withRollback } from '../commands/rollback';
import { targetContext } from '../commands/targeting';
import { folderOf, isAbsolutePath, resolvePath } from '../fileJobs/paths';
import { resolveObjectId } from '../refs';
import { addMeshes, meshSpecSchema } from './meshes';
import { emitAgentEvent } from './events';
import type { ScriptHandler, ScriptRequest } from './service';

/** The error of a write after the script has ended (see createScriptSession). */
const SCRIPT_ENDED = 'The script has ended: it can no longer change the document';

/** Commands a script may not run: no nesting, no undo/redo inside the one undo step a script is, no closing tabs. */
export function scriptMayRun(commandId: string): boolean {
  return !/^(script\.|history\.|document\.(close|switch|load|new)|app\.set_workspace|preferences\.)/.test(commandId);
}

export interface ScriptStats {
  commands: number;
  objectsAdded: number;
  logs: { level: 'log' | 'warn' | 'error'; text: string }[];
}

/** Most log lines a result carries (the UI console shows them all as they come). */
export const MAX_SCRIPT_LOGS = 500;

const itemsSchema = z.array(meshSpecSchema).max(200_000);

/** A compact view of the document for scripts: everything but the meshes. */
export function scriptSceneSummary(state: DocState) {
  return {
    objects: state.order.map((id) => {
      const o = state.objects[id];
      return {
        id,
        name: o.name,
        groupId: o.groupId,
        materialId: o.materialId,
        visible: o.visible,
        position: o.transform.position,
        rotation: o.transform.rotation,
        scale: o.transform.scale,
        vertexCount: o.mesh.positions.length / 3,
        faceCount: o.mesh.faces.length,
        ...(o.meta ? { meta: o.meta } : {}),
      };
    }),
    groups: state.groupOrder.map((id) => ({ id, name: state.groups[id].name, parentId: state.groups[id].parentId })),
    materials: Object.values(state.materials).map((m) => ({ id: m.id, name: m.name, baseColor: m.baseColor })),
  };
}

/** Where a script finds the files it includes. */
export interface ScriptFiles {
  /** Folder of the script itself; null for inline code. */
  folder: string | null;
  /** More folders to look in, in this order. */
  include: readonly string[];
  /** Rejects if the file does not exist. */
  read(path: string): Promise<string>;
}

/** The file `path` names in a script: next to the file that asks (`./`, `../`), or in one of the include folders. */
async function includeFile(files: ScriptFiles | undefined, path: string, from: string | null): Promise<{ path: string; code: string }> {
  if (!files) throw new Error('Including files needs the desktop app');
  const folder = from === null ? files.folder : folderOf(from);
  const folders = isAbsolutePath(path) ? [''] : [...(folder === null ? [] : [folder]), ...files.include];
  if (folders.length === 0) throw new Error(`include "${path}": inline code has no folder of its own; give the folder in "include" or use an absolute path`);
  const tried = folders.map((base) => {
    const full = resolvePath(base, path);
    return /\.m?js$/i.test(full) ? full : `${full}.js`;
  });
  for (const candidate of tried) {
    const code = await files.read(candidate).catch(() => null);
    if (code !== null) return { path: candidate, code };
  }
  throw new Error(`include "${path}": no such file (looked for ${tried.join(', ')})`);
}

/** The names of the objects the params of a failed command mean, for its error message. */
function namesOfTargets(state: DocState, params: unknown): string {
  if (typeof params !== 'object' || params === null) return '';
  const { id, ids, objectId } = params as Record<string, unknown>;
  const refs = [id, objectId, ...(Array.isArray(ids) ? ids : [])].filter((ref): ref is string => typeof ref === 'string');
  const names = refs.map((ref) => (Object.hasOwn(state.objects, ref) ? state.objects[ref].name : ref));
  if (names.length === 0) return '';
  return ` on ${names.slice(0, 3).map((name) => `"${name}"`).join(', ')}${names.length > 3 ? ` and ${names.length - 3} more` : ''}`;
}

const reason = (error: unknown): string => (error instanceof z.ZodError ? `invalid parameters: ${z.prettifyError(error)}` : error instanceof Error ? error.message : String(error));

/**
 * The handler for one script run in `ctx` (the document the script works in). Commands run directly - not
 * through the command queue (the script itself is the running command) and without undo steps of their own:
 * the whole script is one undo step.
 */
export function createScriptHost(ctx: CommandContext, lookup: (name: string) => AnyCommand | undefined, stats: ScriptStats, files?: ScriptFiles): ScriptHandler {
  const log = (level: 'log' | 'warn' | 'error', text: string) => {
    if (stats.logs.length < MAX_SCRIPT_LOGS) stats.logs.push({ level, text });
    else if (stats.logs.length === MAX_SCRIPT_LOGS) stats.logs.push({ level: 'warn', text: `... more output is left out (only the first ${MAX_SCRIPT_LOGS} lines are kept)` });
    emitAgentEvent({ type: 'script-log', level, text });
  };
  return async (request: ScriptRequest) => {
    switch (request.op) {
      case 'log':
        log(request.level, String(request.text));
        return null;
      case 'state':
        return scriptSceneSummary(activeDoc(ctx.get()).state);
      case 'getObject': {
        const state = activeDoc(ctx.get()).state;
        return state.objects[resolveObjectId(state, String(request.id))];
      }
      case 'include':
        return includeFile(files, String(request.path), request.from);
      case 'addMeshes': {
        const parsed = itemsSchema.safeParse(request.items);
        if (!parsed.success) {
          const at = parsed.error.issues[0]?.path[0];
          const item = typeof at === 'number' && Array.isArray(request.items) ? (request.items[at] as { name?: unknown } | null) : null;
          throw new Error(`addMeshes: invalid items${typeof item?.name === 'string' ? `, first "${item.name}" (item ${String(at)})` : ''}:\n${z.prettifyError(parsed.error)}`);
        }
        let ids: string[] = [];
        updateDocState(ctx, (state) => {
          const result = addMeshes(state, parsed.data);
          ids = result.objects.map((o) => o.id);
          return result.state;
        });
        stats.objectsAdded += ids.length;
        stats.commands++;
        return ids;
      }
      case 'execute': {
        const def = lookup(String(request.command));
        if (!def) throw new Error(`Unknown command "${String(request.command).slice(0, 80)}"`);
        if (!scriptMayRun(def.id)) throw new Error(`${def.id} cannot be run from a script`);
        checkTarget(def, request.params, activeDoc(ctx.get()).id);
        const doc = activeDoc(ctx.get());
        if (!commandAllowedIn(def.id, def.formats, docFormat(doc.state))) throw new Error(`${def.id} is not available in this document`);
        // Taken before the command runs: a rollback or the command itself may remove what the ids mean.
        const targets = namesOfTargets(doc.state, request.params);
        const failed = (error: unknown) => new Error(`${def.id}${targets}: ${reason(error)}`, { cause: error });
        const checked = def.params.safeParse(request.params ?? {});
        if (!checked.success) throw failed(checked.error);
        const params = checked.data;
        const before = activeDoc(ctx.get()).state.order.length;
        // A script may catch the error and go on: the failed command must leave nothing behind.
        const attempt = withRollback(def, ctx);
        let result: unknown;
        try {
          result = await def.run(attempt.ctx, params);
        } catch (error) {
          try {
            attempt.rollback();
          } catch (rollbackError) {
            // The script has ended (see createScriptSession): its own rollback put the documents back and nothing
            // may be written any more. The command's error is what the caller needs to see.
            if (!(rollbackError instanceof Error) || rollbackError.message !== SCRIPT_ENDED) throw rollbackError;
          }
          throw failed(error);
        }
        stats.commands++;
        stats.objectsAdded += Math.max(0, activeDoc(ctx.get()).state.order.length - before);
        return result ?? { ok: true };
      }
    }
  };
}

/**
 * A script works in the document it was started in. A `documentId` in the params of a command would be
 * dropped by the command's schema (and the command would silently hit the script's own document), so it is
 * refused unless it names that document. Commands with a `documentId` parameter of their own keep it.
 */
function checkTarget(def: AnyCommand, params: unknown, ownId: string): void {
  if (typeof params !== 'object' || params === null || Array.isArray(params) || !('documentId' in params)) return;
  if (def.params.shape.documentId) return;
  const given = (params as { documentId?: unknown }).documentId;
  if (given === undefined || given === ownId) return;
  throw new Error(`${def.id}: scripts cannot target other documents (documentId ${JSON.stringify(given)}); a script works only in the document it was started in. Run the command outside the script with documentId.`);
}

export interface ScriptSession {
  /** The context the script's commands run in: bound to the script's document, read-only once the session has ended. */
  ctx: CommandContext;
  host: ScriptHandler;
  /** Waits (at most `timeoutMs`) until every request that is still running has finished. */
  settle(timeoutMs?: number): Promise<boolean>;
  /** Ids of the documents the script's own commands added (not those somebody else opened meanwhile). */
  readonly created: ReadonlySet<string>;
  /** True once one of the script's commands made a document it had opened the active one. */
  readonly activatedCreated: boolean;
  /** From now on the script can neither write nor start commands; requests in progress fail when they try to write. */
  end(): void;
}

/**
 * Everything one script run works with: a context bound to the document the script was started in (so a
 * command that opens or activates another document does not move the script), the request handler, and the
 * means to end the run for good - after `end()` a command that is still working (a slow import, a command the
 * script did not await) can no longer change anything, so a rollback is final.
 */
export function createScriptSession(base: CommandContext, docId: string, lookup: (name: string) => AnyCommand | undefined, stats: ScriptStats, files?: ScriptFiles): ScriptSession {
  const bound = targetContext(base, docId);
  let ended = false;
  const created = new Set<string>();
  let activatedCreated = false;
  const tracked = (update: (app: AppState) => AppState) => (app: AppState) => {
    const next = update(app);
    for (const id of Object.keys(next.docs)) if (!Object.hasOwn(app.docs, id)) created.add(id);
    if (created.has(next.activeDocId)) activatedCreated = true;
    return next;
  };
  const endedError = () => new Error(SCRIPT_ENDED);
  // The unscoped context, for what a command's rollback needs to see (which tab is visible): it is the script's too.
  const real = base.root ?? base;
  // A script sees the result of every step and may be rolled back: a big unwrap runs on the calling thread, not as a job.
  const synchronous = <T extends CommandContext['services']>(services: T): T => ({ ...services, uvUnwrap: null, synchronousJobs: true });
  const ctx: CommandContext = {
    services: synchronous(bound.services),
    ...(bound.agent === undefined ? {} : { agent: bound.agent }),
    root: {
      services: synchronous(real.services),
      get: () => real.get(),
      set(update) {
        if (ended) throw endedError();
        real.set(tracked(update));
      },
    },
    get: () => bound.get(),
    set(update) {
      if (ended) throw endedError();
      bound.set(tracked(update));
    },
  };
  const inner = createScriptHost(ctx, lookup, stats, files);
  const running = new Set<Promise<unknown>>();
  const host: ScriptHandler = (request) => {
    if (ended) return request.op === 'log' ? Promise.resolve(null) : Promise.reject(new Error('The script has ended'));
    const promise = inner(request);
    running.add(promise);
    const forget = () => running.delete(promise);
    promise.then(forget, forget);
    return promise;
  };
  return {
    ctx,
    host,
    created,
    get activatedCreated() {
      return activatedCreated;
    },
    async settle(timeoutMs = 10_000) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      let timedOut = false;
      const timeout = new Promise<void>((resolve) => {
        timer = setTimeout(() => {
          timedOut = true;
          resolve();
        }, timeoutMs);
      });
      try {
        while (running.size > 0 && !timedOut) await Promise.race([Promise.allSettled([...running]), timeout]);
      } finally {
        clearTimeout(timer);
      }
      return running.size === 0;
    },
    end() {
      ended = true;
    },
  };
}

/** What one stdout line of a Python script means. */
export type PythonLine =
  | { kind: 'command'; command: string; params: unknown; id?: number; line?: number }
  | { kind: 'request'; request: ScriptRequest; id: number; line?: number }
  | { kind: 'log'; text: string };

/**
 * A line `{"tool": "scene_add_mesh", "params": {...}}` (or `"command"` instead of `"tool"`) is a command. With an
 * `"id"` the script waits for the answer; then `"op"` can also ask for the scene (python/lowpo/editor.py). `"line"` is
 * the line of the script. Everything else is console output.
 */
export function parsePythonLine(line: string): PythonLine {
  const text = line.replace(/\r$/, '');
  const trimmed = text.trim();
  if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
    try {
      const value = JSON.parse(trimmed) as Record<string, unknown>;
      const command = typeof value.tool === 'string' ? value.tool : typeof value.command === 'string' ? value.command : null;
      const call = { ...(typeof value.id === 'number' ? { id: value.id } : {}), ...(typeof value.line === 'number' ? { line: value.line } : {}) };
      if (command) return { kind: 'command', command, params: value.params ?? {}, ...call };
      if (call.id !== undefined && value.op === 'state') return { kind: 'request', request: { op: 'state' }, ...call, id: call.id };
      if (call.id !== undefined && value.op === 'getObject') return { kind: 'request', request: { op: 'getObject', id: String(value.object) }, ...call, id: call.id };
      if (call.id !== undefined && value.op === 'addMeshes') return { kind: 'request', request: { op: 'addMeshes', items: value.items }, ...call, id: call.id };
    } catch {
      // Not JSON after all: plain output.
    }
  }
  return { kind: 'log', text };
}
