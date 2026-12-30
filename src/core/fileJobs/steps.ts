// A list of commands on one document, where later ones use the results of earlier ones: the notation of the MCP tool
// `batch` (src-tauri/src/batch.rs): "$label", "$label.path.0.to", "$<index>", "$prev"; "$$" starts a literal "$".
import { scriptMayRun } from '../agent/script';
import type { HeadlessDocument } from '../batch/headless';
import type { AnyCommand } from '../commands/registry';
import { paramsError } from './errors';

export interface Step {
  /** Command id or MCP tool name. */
  tool: string;
  params?: Record<string, unknown>;
  /** Label of the result. */
  as?: string;
}

/** Whether a command can run on a file that is not open: nothing about tabs, preferences, other files or other jobs. */
export const mayRunOnFile = (id: string): boolean => (id === 'script.run' || scriptMayRun(id)) && !/^(files?|jobs?|app)\./.test(id);

const LABEL = /^[\p{L}\p{N}_-]+$/u;

/** Problems that can be seen without running anything. */
export function checkSteps(steps: readonly Step[], find: (tool: string) => AnyCommand | undefined): void {
  const labels = new Set<string>();
  steps.forEach((step, index) => {
    const what = `Command ${index} (${step.tool})`;
    const def = find(step.tool);
    if (!def) throw new Error(`${what}: unknown command "${step.tool}"`);
    if (!mayRunOnFile(def.id)) throw new Error(`${what}: this command cannot run on a file that is not open`);
    walk(step.params ?? {}, (text) => {
      const ref = reference(text);
      if (ref) indexOf(ref, index, labels, what);
      return undefined;
    });
    if (step.as !== undefined) {
      if (!LABEL.test(step.as) || step.as === 'prev' || /^\d+$/.test(step.as)) throw new Error(`${what}: "${step.as}" cannot be a label`);
      if (labels.has(step.as)) throw new Error(`${what}: the label "${step.as}" is used twice`);
      labels.add(step.as);
    }
  });
}

interface Reference {
  name: string;
  path: string[];
}

function reference(text: string): Reference | null {
  if (!text.startsWith('$') || text.startsWith('$$')) return null;
  const [name, ...path] = text.slice(1).split('.');
  if (!LABEL.test(name) || path.includes('')) {
    throw new Error(`"${text}" is not a valid reference. A reference is "$label", "$label.path.to.field", "$<index>" or "$prev"; write "$$" to start a literal string with $`);
  }
  return { name, path };
}

function indexOf(ref: Reference, index: number, labels: ReadonlySet<string>, what: string): void {
  const known = ref.name === 'prev' ? index > 0 : /^\d+$/.test(ref.name) ? Number(ref.name) < index : labels.has(ref.name);
  if (!known) throw new Error(`${what}: "$${ref.name}" does not name an earlier command`);
}

function walk(value: unknown, replace: (text: string) => { value: unknown } | undefined): unknown {
  if (typeof value === 'string') {
    const found = replace(value);
    return found ? found.value : value;
  }
  if (Array.isArray(value)) return value.map((item) => walk(item, replace));
  if (typeof value === 'object' && value !== null) return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, walk(item, replace)]));
  return value;
}

function read(value: unknown, ref: Reference): unknown {
  let current = value;
  for (const key of ref.path) {
    if (typeof current !== 'object' || current === null || !Object.hasOwn(current, key)) throw new Error(`"$${[ref.name, ...ref.path].join('.')}": the result has no "${key}"`);
    current = (current as Record<string, unknown>)[key];
  }
  return current;
}

/** Runs the steps in order and returns their results; the first that fails ends it. */
export async function runSteps(doc: HeadlessDocument, steps: readonly Step[], find: (tool: string) => AnyCommand | undefined): Promise<unknown[]> {
  const results: unknown[] = [];
  const labels = new Map<string, number>();
  for (const [index, step] of steps.entries()) {
    try {
      const params = walk(step.params ?? {}, (text) => {
        if (text.startsWith('$$')) return { value: text.slice(1) };
        const ref = reference(text);
        if (!ref) return undefined;
        const from = ref.name === 'prev' ? index - 1 : (labels.get(ref.name) ?? Number(ref.name));
        return { value: read(results[from], ref) };
      });
      results.push(await doc.run(find(step.tool)!, params));
    } catch (error) {
      throw new Error(`command ${index} (${step.tool}): ${paramsError(error)}`);
    }
    if (step.as !== undefined) labels.set(step.as, index);
  }
  return results;
}
