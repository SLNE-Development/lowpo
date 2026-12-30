// The command line of `lowpo-cli <verb> ...` as a command and its parameters. The options of a verb are the parameters
// of its command, typed by the command's schema: --max-findings 5 is { maxFindings: 5 }.
import { resolvePath } from '../core/fileJobs/paths';

/** A mistake in the command line itself (exit code 2). */
export class UsageError extends Error {}

export const VERBS: Readonly<Record<string, string>> = {
  check: 'model.check',
  fix: 'model.fix',
  export: 'files.export',
  render: 'image.contact_sheet',
  lod: 'lod.generate',
  run: 'files.run',
};

/** The part of a JSON schema that says what an option can be. */
export interface Schema {
  type?: string | string[];
  properties?: Record<string, Schema>;
  anyOf?: Schema[];
  oneOf?: Schema[];
  allOf?: Schema[];
  items?: Schema | false;
  prefixItems?: Schema[];
  enum?: unknown[];
  const?: unknown;
  default?: unknown;
  description?: string;
  additionalProperties?: Schema | boolean;
}

export interface Options {
  /** call: the model file the command works on. */
  document?: string;
  /** call: write the model back (true) or to another file. */
  save?: string | true;
  agent?: string;
  images?: string;
  /** Seconds. */
  timeout?: number;
  pretty: boolean;
  quiet: boolean;
  /** --json: inline JSON, @file or - for standard input. */
  json?: string;
}

export interface CommandLine {
  params: Record<string, unknown>;
  options: Options;
}

const ALWAYS = new Set(['json', 'agent', 'pretty', 'quiet']);
/** Options of the program that a command with a parameter of that name takes for itself. */
const PROGRAM = new Set(['document', 'save', 'images', 'timeout']);

const camel = (name: string) => name.replaceAll(/-([a-z0-9])/g, (_, c: string) => c.toUpperCase());

const choices = (schema: Schema): Schema[] => (schema.anyOf ?? schema.oneOf ?? schema.allOf ?? null)?.flatMap(choices) ?? [schema];
const has = (schema: Schema, type: string) => choices(schema).some((s) => [s.type].flat().includes(type) || (type === 'string' && s.enum?.some((v) => typeof v === 'string')));
const isOpen = (schema: Schema) => choices(schema).some((s) => s.type === undefined && s.enum === undefined && s.const === undefined && !s.properties);

function parseJson(text: string, what: string): unknown {
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new UsageError(`${what} is not valid JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/** One value of an option as the schema wants it. */
function convert(text: string, schema: Schema, option: string): unknown {
  if (/^\s*[[{]/.test(text) && (has(schema, 'object') || has(schema, 'array') || isOpen(schema))) return parseJson(text, option);
  const array = choices(schema).find((s) => s.type === 'array');
  if (array) {
    const item = (array.prefixItems?.[0] ?? array.items) || {};
    // Numbers and fixed words can be joined by commas; a text or a path may have one in it.
    const words = has(item, 'number') || has(item, 'integer') || choices(item).some((s) => s.enum);
    if (words && (text.includes(',') || !has(schema, 'string'))) return text.split(',').map((part) => convert(part.trim(), item, option));
    if (!has(schema, 'string')) return [convert(text, item, option)];
  }
  if (has(schema, 'boolean') && /^(true|false)$/i.test(text)) return text.toLowerCase() === 'true';
  if ((has(schema, 'number') || has(schema, 'integer')) && text.trim() !== '' && Number.isFinite(Number(text))) return Number(text);
  if (has(schema, 'string')) return text;
  if (isOpen(schema)) {
    try {
      return JSON.parse(text);
    } catch {
      return text;
    }
  }
  if (has(schema, 'number') || has(schema, 'integer')) throw new UsageError(`${option} needs a number, not "${text}"`);
  if (has(schema, 'object')) throw new UsageError(`${option} needs JSON ({...}), or its fields as ${option}.name value`);
  if (has(schema, 'boolean')) throw new UsageError(`${option} is true or false, not "${text}"`);
  return text;
}

/** Whether an option without a value is allowed, and whether the next word can be its value at all. */
const takesNothing = (schema: Schema) => has(schema, 'boolean');
function takes(word: string, schema: Schema): boolean {
  if (!takesNothing(schema)) return true;
  if (/^(true|false)$/i.test(word)) return true;
  if (/^[[{]/.test(word)) return has(schema, 'object') || has(schema, 'array');
  return has(schema, 'string') || has(schema, 'number');
}

function propertyOf(schema: Schema, name: string): Schema | undefined {
  for (const s of choices(schema)) {
    const found = s.properties && Object.hasOwn(s.properties, name) ? s.properties[name] : undefined;
    if (found) return found;
    if (typeof s.additionalProperties === 'object') return s.additionalProperties;
  }
  return undefined;
}

export function parseCommandLine(args: readonly string[], schema: Schema): CommandLine {
  const params: Record<string, unknown> = {};
  const options: Options = { pretty: false, quiet: false };
  const own = schema.properties ?? {};
  const positional: string[] = [];
  const queue = [...args];
  while (queue.length > 0) {
    const word = queue.shift()!;
    if (!word.startsWith('--') || word === '--') {
      if (word === '--') positional.push(...queue.splice(0));
      else positional.push(word);
      continue;
    }
    const cut = word.indexOf('=');
    const option = cut < 0 ? word : word.slice(0, cut);
    const inline = cut < 0 ? undefined : word.slice(cut + 1);
    const name = camel(option.slice(2));
    const value = (required: boolean): string | undefined => {
      if (inline !== undefined) return inline;
      if (queue.length > 0 && !queue[0].startsWith('--')) return queue.shift();
      if (required) throw new UsageError(`${option} needs a value`);
      return undefined;
    };
    if (ALWAYS.has(name) || (PROGRAM.has(name) && !Object.hasOwn(own, name))) {
      if (name === 'pretty' || name === 'quiet') options[name] = true;
      else if (name === 'save') options.save = value(false) ?? true;
      else if (name === 'timeout') {
        options.timeout = Number(value(true));
        if (!(options.timeout > 0)) throw new UsageError('--timeout needs seconds');
      } else options[name as 'json' | 'agent' | 'document' | 'images'] = value(true);
      continue;
    }
    const path = name.split('.');
    let target = path.reduce<Schema | undefined>((s, key) => s && propertyOf(s, key), schema);
    let given: unknown;
    if (!target && /^no[A-Z]/.test(path[0])) {
      path[0] = path[0][2].toLowerCase() + path[0].slice(3);
      target = path.reduce<Schema | undefined>((s, key) => s && propertyOf(s, key), schema);
      if (target && !has(target, 'boolean')) target = undefined;
      given = false;
    }
    if (!target) throw new UsageError(`Unknown option ${option}. ${Object.keys(own).length > 0 ? `Options: ${Object.keys(own).map(dashed).join(', ')}` : 'This command takes no options'}`);
    if (given === undefined) {
      const text = inline ?? (queue.length > 0 && !queue[0].startsWith('--') && takes(queue[0], target) ? queue.shift()! : undefined);
      if (text === undefined && !takesNothing(target)) throw new UsageError(`${option} needs a value`);
      given = text === undefined ? true : convert(text, target, option);
    }
    put(params, path, given, has(target, 'array'));
  }
  if (positional.length > 0) {
    if (Object.hasOwn(own, 'files')) params.files = [...((params.files as string[] | undefined) ?? []), ...positional];
    else if (Object.hasOwn(own, 'file') && positional.length === 1) params.file ??= positional[0];
    else throw new UsageError(`Unexpected "${positional[0]}": this command takes no files`);
  }
  return { params, options };
}

/** --max-findings for maxFindings. */
export const dashed = (name: string): string => `--${name.replaceAll(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)}`;

function put(params: Record<string, unknown>, path: readonly string[], value: unknown, list: boolean): void {
  let at = params;
  for (const key of path.slice(0, -1)) {
    if (Object.hasOwn(at, key) && (typeof at[key] !== 'object' || at[key] === null)) throw new UsageError(`${dashed(key)} is given both as a value and by its fields (${dashed(path.join('.'))})`);
    at[key] ??= {};
    at = at[key] as Record<string, unknown>;
  }
  const key = path.at(-1)!;
  // A repeated option is a list.
  at[key] = list && Object.hasOwn(at, key) ? [...[at[key]].flat(), ...[value].flat()] : value;
}

/** Parameters that name files, in every command. */
const PATH_KEYS = new Set(['files', 'file', 'filePath', 'path', 'paths', 'output', 'outDir', 'report', 'saveTo', 'folder', 'include', 'index', 'backup', 'script', 'exceptions', 'models']);

/** Relative paths against the folder of the shell: in parameters that name files, and wherever ./ or ../ starts a text. */
export function absolutePaths(value: unknown, cwd: string, key = ''): unknown {
  if (typeof value === 'string') return /^\.\.?([\\/]|$)/.test(value) || (PATH_KEYS.has(key) && value !== '') ? resolvePath(cwd, value) : value;
  if (Array.isArray(value)) return value.map((item) => absolutePaths(item, cwd, key));
  if (typeof value === 'object' && value !== null) return Object.fromEntries(Object.entries(value).map(([name, item]) => [name, name === 'code' ? item : absolutePaths(item, cwd, name)]));
  return value;
}

/** Commands whose findings are what the exit code is about. */
const CHECKS = new Set(['model.check', 'model.check_assembly', 'scene.check', 'files.stale_exports']);
const some = (value: unknown): boolean => (typeof value === 'number' ? value > 0 : Array.isArray(value) ? value.length > 0 : typeof value === 'object' && value !== null && Object.values(value).some((n) => typeof n === 'number' && n > 0));

/** 0: done and nothing found; 1: findings or failures. */
export function exitCode(command: string, result: unknown): 0 | 1 {
  if (typeof result !== 'object' || result === null) return 0;
  const r = result as Record<string, unknown>;
  if (r.ok === false || r.passed === false || some(r.failed) || some(r.failedCount)) return 1;
  return CHECKS.has(command) && (some(r.findings) || some(r.total) || some(r.staleCount)) ? 1 : 0;
}

/** The parameters of a command, one line each. */
export function describeOptions(schema: Schema, required: readonly string[] = []): { option: string; type: string; default?: unknown; description?: string }[] {
  const typeOf = (s: Schema): string => [...new Set(choices(s).map((c) => (c.enum ? c.enum.map(String).join('|') : c.type === 'array' ? `${typeOf((c.prefixItems?.[0] ?? c.items) || {})}[]` : ([c.type].flat().join('|') || 'json'))))].join(' or ');
  return Object.entries(schema.properties ?? {}).map(([name, s]) => ({
    option: dashed(name),
    type: typeOf(s) + (required.includes(name) ? ' (required)' : ''),
    ...(s.default === undefined ? {} : { default: s.default }),
    ...(s.description ? { description: s.description } : {}),
  }));
}
