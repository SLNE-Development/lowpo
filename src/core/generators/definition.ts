// Generator files: a .js file that names its parameters and builds a model from them. This module knows what such a file
// looks like: how it is wrapped to run in the script sandbox, its definition, and the values given for its parameters.
import { z } from 'zod';

const key = z.string().regex(/^[A-Za-z_][\w]{0,63}$/, 'must be letters, digits and _');
const color = /^#[0-9a-fA-F]{6}$/;
const value = z.union([z.number(), z.boolean(), z.string()]);

const paramSchema = z
  .object({
    type: z.enum(['number', 'integer', 'boolean', 'choice', 'color', 'string']).optional(),
    title: z.string().max(200).optional(),
    default: value,
    min: z.number().finite().optional(),
    max: z.number().finite().optional(),
    step: z.number().positive().finite().optional(),
    options: z.array(z.string()).min(1).max(200).optional(),
  })
  .strict();

const definitionSchema = z
  .object({
    name: z.string().regex(/^[\w-]{1,64}$/, 'must be 1 to 64 letters, digits, _ or -'),
    title: z.string().min(1).max(200).optional(),
    description: z.string().max(4000).default(''),
    params: z.record(key, paramSchema).default({}),
  })
  .strict();

export type ParamValue = z.output<typeof value>;
export interface GeneratorFileParam extends Omit<z.output<typeof paramSchema>, 'type'> {
  type: NonNullable<z.output<typeof paramSchema>['type']>;
}
export interface GeneratorDefinition {
  name: string;
  title: string;
  description: string;
  params: Record<string, GeneratorFileParam>;
}

export const GENERATOR_FILE_HINT =
  'A generator file is a plain .js script (no import / export) with two things in it: `const generator = { name: "tower", title: "Tower", description: "...", params: { height: { type: "number", default: 10, min: 2, max: 50, step: 0.5 }, style: { type: "choice", options: ["round", "square"], default: "round" } } }` and ' +
  '`async function build(p, lowpo) { ... }`. Parameter types: number, integer (both with min / max / step), boolean, choice (options), color ("#rrggbb"), string. build gets the checked values and the `lowpo` API of script_run (execute any editor command, addMesh, addMeshes, state, box, prism); it starts in an empty document with the origin as the place of the model. Math.random is seeded, so the same parameters and seed give the same model.';

/** Why a value does not fit a parameter, or null. */
function problem(param: GeneratorFileParam, v: unknown): string | null {
  switch (param.type) {
    case 'number':
    case 'integer':
      if (typeof v !== 'number' || !Number.isFinite(v)) return 'must be a number';
      if (param.type === 'integer' && !Number.isInteger(v)) return 'must be a whole number';
      if (param.min !== undefined && v < param.min) return `must be at least ${param.min}`;
      if (param.max !== undefined && v > param.max) return `must be at most ${param.max}`;
      return null;
    case 'boolean':
      return typeof v === 'boolean' ? null : 'must be true or false';
    case 'choice':
      return param.options!.includes(v as string) ? null : `must be one of ${param.options!.join(', ')}`;
    case 'color':
      return typeof v === 'string' && color.test(v) ? null : 'must be a colour "#rrggbb"';
    case 'string':
      return typeof v === 'string' && v.length <= 10_000 ? null : 'must be a text of at most 10000 characters';
  }
}

/** Reads what a file declares as `generator`. */
export function readDefinition(raw: unknown): GeneratorDefinition {
  const parsed = definitionSchema.safeParse(raw);
  if (!parsed.success) throw new Error(`The "generator" object is not valid:\n${z.prettifyError(parsed.error)}`);
  const params: Record<string, GeneratorFileParam> = {};
  for (const [name, given] of Object.entries(parsed.data.params)) {
    const type = given.type ?? (given.options ? 'choice' : typeof given.default === 'boolean' ? 'boolean' : typeof given.default === 'number' ? 'number' : color.test(String(given.default)) ? 'color' : 'string');
    const param: GeneratorFileParam = { ...given, type };
    if (type === 'choice' && !given.options) throw new Error(`Parameter "${name}" is a choice and needs options`);
    if (type !== 'choice' && given.options) throw new Error(`Parameter "${name}" has options, which only a choice can have`);
    if (type !== 'number' && type !== 'integer' && (given.min ?? given.max ?? given.step) !== undefined) throw new Error(`Parameter "${name}" has min, max or step, which only numbers can have`);
    if (given.min !== undefined && given.max !== undefined && given.min > given.max) throw new Error(`Parameter "${name}": min is greater than max`);
    const wrong = problem(param, given.default);
    if (wrong) throw new Error(`The default of parameter "${name}" ${wrong}`);
    params[name] = param;
  }
  return { name: parsed.data.name, title: parsed.data.title ?? parsed.data.name, description: parsed.data.description, params };
}

/** All values for a run: those given, checked against the limits, and the defaults of the others. */
export function resolveParams(name: string, params: Readonly<Record<string, GeneratorFileParam>>, given: Readonly<Record<string, unknown>>): Record<string, ParamValue> {
  const problems = Object.keys(given).filter((k) => !Object.hasOwn(params, k)).map((k) => `"${k}" is not a parameter`);
  const out: Record<string, ParamValue> = {};
  for (const [k, param] of Object.entries(params)) {
    const v = given[k] ?? param.default;
    const wrong = problem(param, v);
    if (wrong) problems.push(`"${k}" ${wrong}, got ${JSON.stringify(v)}`);
    out[k] = v as ParamValue;
  }
  if (problems.length > 0) throw new Error(`Generator "${name}": ${problems.join('; ')}. Parameters: ${Object.keys(params).join(', ') || 'none'}`);
  return out;
}

/** The file's code as a script body with a seeded Math.random (args.seed), followed by `tail`. */
function wrap(code: string, tail: string): string {
  if (/^\s*(export|import)\b(?!\s*\()/m.test(code)) throw new Error('A generator file is a plain script: remove "import" and "export"');
  // All before the code is on its first line: errors name the lines of the file.
  const start = [
    'const seeded = (() => {',
    'let a = args.seed >>> 0;',
    'return Object.create(Math, { random: { value: () => {',
    'a = (a + 0x6d2b79f5) | 0;',
    'let t = Math.imul(a ^ (a >>> 15), 1 | a);',
    't = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;',
    'return ((t ^ (t >>> 14)) >>> 0) / 4294967296;',
    '} } });',
    '})();',
    'return await (async (Math) => {',
  ].join(' ');
  return `${start} ${code}
;if (typeof generator !== 'object' || generator === null) throw new Error('The file has no "const generator = { name, params, ... }"');
if (typeof build !== 'function') throw new Error('The file has no "async function build(p, lowpo)"');
${tail}
})(seeded);`;
}

export const definitionScript = (code: string): string => wrap(code, 'return generator;');
export const buildScript = (code: string): string => wrap(code, 'return await build(args.params, lowpo);');
