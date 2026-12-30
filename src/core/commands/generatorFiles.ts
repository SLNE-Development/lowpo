// generator.*: own model generators from .js files (core/generators/definition.ts), used like the built-in ones.
import { z } from 'zod';
import { createScriptSession, type ScriptStats } from '../agent/script';
import type { AgentToolsService } from '../agent/service';
import { headlessDocument } from '../batch/headless';
import { requireBatch } from '../batch/load';
import { FREE_ONLY } from '../formats';
import { buildScript, definitionScript, GENERATOR_FILE_HINT, readDefinition, resolveParams, type GeneratorDefinition, type GeneratorFileParam } from '../generators/definition';
import { resolveGroupId } from '../refs';
import { emptyDocState } from '../state';
import { GENERATORS, generateAsset, generatorKinds, type GeneratorKind } from '../studio/generators';
import { viewPresets, type DocState, type ImportedScene } from '../types';
import { dryRunParam, finiteVec3 } from './addShape';
import { DEFAULT_SCRIPT_TIMEOUT, MAX_SCRIPT_TIMEOUT, scriptTimings } from './agentScript';
import { addImported, projectToScene } from './importScene';
import { defineCommand, docState, updateDocState, withWarnings, type AnyCommand, type CommandContext } from './registry';

const MAX_FILES = 200;
const DEFINITION_TIMEOUT = 10_000;

/** Generators registered as code: kept until the app is closed. */
const session = new Map<string, string>();
/** Definitions by the code they come from, so that listing does not run every file again. */
const known = new Map<string, GeneratorDefinition>();

/** For tests: forgets the generators registered as code. */
export function clearSessionGenerators(): void {
  session.clear();
  known.clear();
}

interface FileGenerator {
  definition: GeneratorDefinition;
  code: string;
  /** Absent for one registered as code. */
  file?: string;
}

function runner(ctx: CommandContext): Required<Pick<AgentToolsService, 'runJs'>> & AgentToolsService {
  const agent = ctx.services.agent;
  if (!agent?.runJs) throw new Error('Generator files need the desktop editor (the script sandbox is not available)');
  return agent as Required<Pick<AgentToolsService, 'runJs'>> & AgentToolsService;
}

async function define(ctx: CommandContext, code: string): Promise<GeneratorDefinition> {
  const found = known.get(code);
  if (found) return found;
  const raw = await runner(ctx).runJs(definitionScript(code), { seed: 1 }, async (request) => {
    if (request.op === 'log') return null;
    throw new Error('A generator file may use lowpo only inside build()');
  }, DEFINITION_TIMEOUT);
  const definition = readDefinition(raw);
  if ((generatorKinds as readonly string[]).includes(definition.name)) throw new Error(`"${definition.name}" is the name of a built-in generator`);
  if (known.size > 500) known.clear();
  known.set(code, definition);
  return definition;
}

async function readFile(ctx: CommandContext, file: string): Promise<FileGenerator> {
  const agent = runner(ctx);
  if (!agent.readScriptFile) throw new Error('Generator files can only be read in the desktop app');
  const code = await agent.readScriptFile(file);
  return { definition: await define(ctx, code), code, file };
}

/** Everything registered; files are read anew, so a changed file counts at once. Broken ones are listed with their error. */
async function registered(ctx: CommandContext): Promise<{ generators: FileGenerator[]; broken: { file: string; error: string }[] }> {
  const generators: FileGenerator[] = [];
  const broken: { file: string; error: string }[] = [];
  for (const file of ctx.get().preferences.generatorFiles) {
    try {
      generators.push(await readFile(ctx, file));
    } catch (e) {
      broken.push({ file, error: e instanceof Error ? e.message : String(e) });
    }
  }
  for (const code of session.values()) generators.push({ definition: await define(ctx, code), code });
  return { generators, broken };
}

const setFiles = (ctx: CommandContext, change: (files: readonly string[]) => string[]) => ctx.set((app) => ({ ...app, preferences: { ...app.preferences, generatorFiles: change(app.preferences.generatorFiles) } }));

/** Parameters of a built-in generator in the form of those of a file. */
const builtInParams = (kind: GeneratorKind): Record<string, GeneratorFileParam> =>
  Object.fromEntries([
    ...GENERATORS[kind].params.map((p): [string, GeneratorFileParam] => [p.key, { type: Number.isInteger(p.step) && Number.isInteger(p.min) ? 'integer' : 'number', title: p.label, default: p.default, min: p.min, max: p.max, step: p.step }]),
    ...GENERATORS[kind].colors.map((c): [string, GeneratorFileParam] => [c.key, { type: 'color', title: c.label, default: c.default }]),
  ]);

const isBuiltIn = (name: string): name is GeneratorKind => (generatorKinds as readonly string[]).includes(name);

interface Built {
  title: string;
  params: Record<string, unknown>;
  scene: ImportedScene;
  /** The document the model was built in. */
  state: DocState;
  result?: unknown;
  logs: ScriptStats['logs'];
}

/** Builds a model in a document of its own; nothing of it reaches the open documents. */
async function buildModel(ctx: CommandContext, p: { name: string; params: Record<string, unknown>; seed: number; timeoutMs: number }): Promise<Built> {
  if (isBuiltIn(p.name)) {
    const params = resolveParams(p.name, builtInParams(p.name), p.params);
    const scene = generateAsset(p.name, params as Record<string, number | string>);
    return { title: GENERATORS[p.name].title, params, scene, state: addImported(emptyDocState, scene, p.name).state, logs: [] };
  }
  const { generators, broken } = await registered(ctx);
  const found = generators.find((g) => g.definition.name === p.name);
  if (!found) {
    const names = [...generatorKinds, ...generators.map((g) => g.definition.name)];
    throw new Error(`There is no generator "${p.name}". Available: ${names.join(', ')}${broken.length > 0 ? `. Not readable: ${broken.map((b) => `${b.file} (${b.error})`).join('; ')}` : ''}`);
  }
  const params = resolveParams(p.name, found.definition.params, p.params);
  // Loaded late: this module is part of the command list itself.
  const { commandsById } = await import('./index');
  const byTool = new Map([...commandsById.values()].map((c) => [c.id.replaceAll('.', '_'), c]));
  const lookup = (name: string): AnyCommand | undefined => {
    const def = commandsById.get(name) ?? byTool.get(name);
    if (def?.id.startsWith('generator.')) throw new Error(`${def.id} cannot be run from a generator`);
    return def;
  };
  const own = headlessDocument(found.definition.title, emptyDocState, ctx.services);
  const stats: ScriptStats = { commands: 0, objectsAdded: 0, logs: [] };
  const run = createScriptSession(own.ctx, own.doc.id, lookup, stats);
  let result: unknown;
  try {
    result = await runner(ctx).runJs(buildScript(found.code), { params, seed: p.seed }, run.host, p.timeoutMs);
    if (!(await run.settle(scriptTimings.settleMs))) throw new Error('commands that build() did not await were still running when it ended');
  } catch (e) {
    const output = stats.logs.slice(-20).map((l) => `[${l.level}] ${l.text}`).join('\n');
    throw new Error(`Generator "${p.name}" failed, nothing was added: ${e instanceof Error ? e.message : String(e)}${output ? `\nConsole output:\n${output}` : ''}`);
  } finally {
    run.end();
  }
  const { state } = own;
  if (state.order.length === 0) throw new Error(`Generator "${p.name}" made no objects`);
  return { title: found.definition.title, params, scene: projectToScene(state), state, result, logs: stats.logs };
}

const runParams = {
  name: z.string().min(1).describe('Name of the generator (generator_list).'),
  params: z.record(z.string(), z.unknown()).default({}).describe('Values by parameter; missing ones take their default. A value outside the limits is an error.'),
  seed: z.number().int().min(0).max(4294967295).default(1).describe('Seed of Math.random in the generator.'),
  timeoutMs: z.number().int().min(100).max(MAX_SCRIPT_TIMEOUT).default(DEFAULT_SCRIPT_TIMEOUT),
};

const extras = (built: Built) => ({
  ...(built.result !== undefined && built.result !== null ? { result: built.result } : {}),
  ...(built.logs.length > 0 ? { logs: built.logs } : {}),
});

export const generatorFileCommands: AnyCommand[] = [
  defineCommand({
    id: 'generator.register',
    title: 'Generator registrieren',
    description:
      'Register own model generators, which can then be used like the built-in ones (generator_list, generator_run, generator_preview). Give one of: file (absolute path of a .js / .mjs file), folder (every such file in it) or code. Files stay registered between launches and are read anew at every use, so changes count at once; code is kept until Lowpo is closed. Nothing is built and no document changes. ' +
      GENERATOR_FILE_HINT +
      ' Returns { registered: [{ name, title, description, params, file }], failed: [{ file, error }] }.',
    params: z.object({
      file: z.string().min(1).max(4096).optional(),
      folder: z.string().min(1).max(4096).optional(),
      code: z.string().min(1).max(1_000_000).optional(),
    }),
    history: false,
    async run(ctx, p) {
      if ([p.file, p.folder, p.code].filter((v) => v !== undefined).length !== 1) throw new Error('Give exactly one of "file", "folder" or "code"');
      const others = (await registered(ctx)).generators;
      const taken = (g: FileGenerator, list: readonly FileGenerator[]) => {
        const other = list.find((o) => o.definition.name === g.definition.name && (o.file === undefined || g.file === undefined || !samePath(o.file, g.file)));
        // Code replaces code of the same name.
        if (other && (other.file !== undefined || g.file !== undefined)) throw new Error(`The name "${g.definition.name}" is taken by ${other.file ?? 'a generator registered as code'}; unregister that one first`);
      };
      if (p.code !== undefined) {
        const g: FileGenerator = { definition: await define(ctx, p.code), code: p.code };
        taken(g, others);
        session.set(g.definition.name, p.code);
        return { registered: [g.definition], failed: [] };
      }
      const given = (p.file ?? p.folder)!.replaceAll('\\', '/');
      if (!/^([A-Za-z]:\/|\/)/.test(given)) throw new Error(`"${given}" must be an absolute path`);
      if (p.file !== undefined && !/\.m?js$/i.test(given)) throw new Error('A generator file must end in .js or .mjs');
      const files = p.file !== undefined ? [given] : (await requireBatch(ctx.services).files.list([given], ['js', 'mjs'])).map((f) => f.path);
      if (files.length === 0) throw new Error(`There are no .js or .mjs files in "${given}"`);
      const added: FileGenerator[] = [];
      const failed: { file: string; error: string }[] = [];
      for (const file of files) {
        try {
          const g = await readFile(ctx, file);
          taken(g, [...others, ...added]);
          added.push(g);
        } catch (e) {
          if (p.file !== undefined) throw e;
          failed.push({ file, error: e instanceof Error ? e.message : String(e) });
        }
      }
      if (added.length === 0) throw new Error(`None of the ${files.length} files in "${given}" is a generator:\n${failed.slice(0, 5).map((f) => `${f.file}: ${f.error}`).join('\n')}`);
      const fresh = added.map((g) => g.file!).filter((file) => !ctx.get().preferences.generatorFiles.some((f) => samePath(f, file)));
      if (ctx.get().preferences.generatorFiles.length + fresh.length > MAX_FILES) throw new Error(`At most ${MAX_FILES} generator files can be registered`);
      setFiles(ctx, (list) => [...list, ...fresh]);
      return { registered: added.map((g) => ({ ...g.definition, file: g.file })), failed };
    },
  }),

  defineCommand({
    id: 'generator.unregister',
    title: 'Generator entfernen',
    description: 'Remove an own generator from the list, by its name or by the path of its file (also one that can no longer be read). The file itself stays. Returns { removed }.',
    params: z.object({ name: z.string().min(1).max(4096).describe('Name of the generator or path of its file.') }),
    history: false,
    async run(ctx, p) {
      if (isBuiltIn(p.name)) throw new Error(`"${p.name}" is built in and cannot be removed`);
      if (session.delete(p.name)) return { removed: p.name };
      const files = ctx.get().preferences.generatorFiles;
      const path = p.name.replaceAll('\\', '/');
      const file = files.find((f) => samePath(f, path)) ?? (await registered(ctx)).generators.find((g) => g.definition.name === p.name)?.file;
      if (file === undefined) throw new Error(`There is no own generator "${p.name}"`);
      setFiles(ctx, (list) => list.filter((f) => f !== file));
      return { removed: p.name, file };
    },
  }),

  defineCommand({
    id: 'generator.list',
    title: 'Alle Generatoren auflisten',
    description: 'All model generators, built-in and own ones, with their parameters: { generators: [{ name, title, description, builtIn, file, params: { key: { type, title, default, min, max, step, options } } }], broken: [{ file, error }] }. broken are registered files that cannot be read or have errors. Changes nothing.',
    params: z.object({}),
    history: false,
    async run(ctx) {
      const builtIn = generatorKinds.map((kind) => ({ name: kind, title: GENERATORS[kind].title, builtIn: true, params: builtInParams(kind) }));
      const none = ctx.get().preferences.generatorFiles.length === 0 && session.size === 0;
      const { generators, broken } = none ? { generators: [], broken: [] } : await registered(ctx);
      return { generators: [...builtIn, ...generators.map((g) => ({ ...g.definition, builtIn: false, ...(g.file ? { file: g.file } : {}) }))], broken };
    },
  }),

  defineCommand({
    id: 'generator.run',
    title: 'Generator ausführen',
    description:
      'Build a model with a generator (built-in or own, see generator_list) and add it to the document as ONE group, one undo step, all or nothing: an own generator works in an empty document of its own, and only its finished model is added. Materials that the document already has are used again. position and rotation (Y turn in degrees) place the origin of the model. Returns { generator, params (all values used), groupId, objects (count), bounds, result (what build returned), logs }.',
    params: z.object({
      ...runParams,
      position: finiteVec3.default([0, 0, 0]),
      rotation: z.number().finite().default(0),
      groupName: z.string().min(1).optional().describe('Name of the group. Default: the title of the generator.'),
      groupId: z.string().nullable().default(null).describe('Group (id or name) to put the new group into. Default: top level.'),
      dryRun: dryRunParam,
    }),
    formats: FREE_ONLY,
    async run(ctx, p) {
      const parent = p.groupId === null ? null : resolveGroupId(docState(ctx), p.groupId);
      const built = await buildModel(ctx, p);
      const title = p.groupName ?? built.title;
      // The built-in ones bring a group of their own.
      const wrapped = isBuiltIn(p.name) ? {} : { groupName: title };
      const scene = isBuiltIn(p.name) ? { ...built.scene, groups: built.scene.groups.map((g, i) => (i === 0 ? { ...g, name: title } : g)) } : built.scene;
      const added = addImported(docState(ctx), scene, built.title, { position: p.position, rotation: [0, p.rotation, 0], groupId: parent, ...wrapped });
      const notes = p.dryRun ? [] : updateDocState(ctx, () => added.state);
      const group = topGroup(added.state, added.result.objects[0].id, parent);
      return {
        ...(p.dryRun ? { dryRun: true } : {}),
        generator: p.name,
        params: built.params,
        ...(p.dryRun ? {} : { groupId: group }),
        objects: added.result.objects.length,
        bounds: added.result.bounds,
        ...extras(built),
        ...withWarnings(added.result.warnings, notes),
      };
    },
  }),

  defineCommand({
    id: 'generator.preview',
    title: 'Generator-Vorschau',
    description: 'Show what a generator would build with these parameters, without changing any document. Returns the image and { generator, params, objects (count), bounds, width, height, result, logs }.',
    params: z.object({
      ...runParams,
      width: z.number().int().min(64).max(2048).default(768),
      height: z.number().int().min(64).max(2048).default(576),
      view: z.enum(viewPresets).default('iso'),
    }),
    history: false,
    async run(ctx, p) {
      const viewport = ctx.services.viewport;
      if (!viewport) throw new Error('The viewport is not ready yet');
      const built = await buildModel(ctx, p);
      const { result } = addImported(emptyDocState, built.scene, built.title);
      const state: DocState = { ...built.state, selection: [], activeId: null, edit: null };
      const shot = await viewport.screenshot({ width: p.width, height: p.height, view: p.view, fit: true, shading: 'material', offscreen: true }, { id: `generator-preview-${p.name}`, state });
      return { image: { mimeType: 'image/png', base64: shot.base64 }, generator: p.name, params: built.params, objects: result.objects.length, bounds: result.bounds, width: shot.width, height: shot.height, ...extras(built) };
    },
  }),
];

/** Windows paths differ in case only by accident. */
const samePath = (a: string, b: string) => (/^[A-Za-z]:/.test(a) ? a.toLowerCase() === b.toLowerCase() : a === b);

/** The group around an object that lies directly in `parent`. */
function topGroup(state: DocState, id: string, parent: string | null): string | null {
  let group = state.objects[id].groupId;
  while (group !== null && state.groups[group].parentId !== parent) group = state.groups[group].parentId;
  return group;
}
