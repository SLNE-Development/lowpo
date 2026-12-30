// A folder of small models on an in-memory disk with everything files.* needs. For tests.
import { runSandboxed } from '../../agentTools/scriptSandbox';
import { jobService } from '../../app/jobs';
import { createExporter, createImporter } from '../../io';
import type { AgentToolsService } from '../agent/service';
import { guardedBatch } from '../batch/guard';
import { headlessDocument } from '../batch/headless';
import { memoryBatch } from '../batch/testing';
import { memoryFileJobs } from '../fileJobs/testing';
import { createPrimitive } from '../mesh/primitives';
import { parseProject, serializeProject } from '../project';
import { createDoc, emptyDocState } from '../state';
import type { DocState, SceneObject, Services, Vec3 } from '../types';
import { commandsById } from './index';
import { runCommand, type CommandContext } from './registry';

export const testBox = (name: string, scale: Vec3 = [1, 1, 1], position: Vec3 = [0, 0, 0], more: Partial<SceneObject> = {}): SceneObject =>
  ({ id: name, name, mesh: createPrimitive('cube', { size: 1 }), transform: { position, rotation: [0, 0, 0], scale }, materialId: null, groupId: null, visible: true, smooth: false, modifiers: [], ...more }) as unknown as SceneObject;

export const testState = (objects: SceneObject[], more: Partial<DocState> = {}): DocState => ({
  ...emptyDocState,
  objects: Object.fromEntries(objects.map((o) => [o.id, o])),
  order: objects.map((o) => o.id),
  ...more,
});

export const testModel = (...objects: SceneObject[]): string => serializeProject(createDoc('m', testState(objects)), { compact: true });

/** `files`: name below /art to its content. */
export function fileJobsSetup(files: Record<string, string>, more: Partial<Services> = {}) {
  const batch = memoryBatch(Object.fromEntries(Object.entries(files).map(([name, data]) => [`/art/${name}`, data])));
  const agent = {
    runJs: (code: string, args: unknown, handler: Parameters<typeof runSandboxed>[2]) => runSandboxed(code, args, handler, (level, text) => void handler({ op: 'log', level, text })),
  } as unknown as AgentToolsService;
  const services: Services = { viewport: null, exporter: createExporter(), importer: createImporter(), batch: { ...batch, files: { ...batch.files, writeText: (...call) => batch.files.writeText(...call) } }, agent, jobs: jobService, ...more };
  const jobs = memoryFileJobs(batch, () => services);
  services.fileJobs = jobs;
  // The backend checks the locks of every file it writes.
  const { writeText } = batch.files;
  batch.files.writeText = async (path, text, options) => {
    await jobs.locks.check([path], options?.agent);
    return writeText(path, text, options);
  };
  const ctx: CommandContext = { ...headlessDocument('user', emptyDocState, services).ctx, services };
  const contextOf = (agent: string | undefined): CommandContext => ({ ...ctx, ...(agent === undefined ? {} : { agent }), services: { ...services, batch: guardedBatch(batch, agent) } });
  const read = (path: string) => parseProject(batch.disk.get(path)!.data as string).state;
  return {
    disk: batch.disk,
    jobs,
    ctx,
    services,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    run: (id: string, params: object, agentName?: string) => runCommand(commandsById.get(id)!, contextOf(agentName), params) as Promise<any>,
    read,
    namesIn: (path: string) => read(path).order.map((id) => read(path).objects[id].name),
  };
}
