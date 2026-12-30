// Mesh work that takes seconds on big models. The app runs it in a worker (src/app/meshWorker.ts), so that the editor stays
// usable; without one, or for small meshes, it is done in the call. DOM-free.
import type { PolyMesh, Services } from '../types';
import { fitColliders, type ColliderFit, type ColliderOptions } from './colliders';
import { buildLods, type LodGoal, type LodLevel, type LodSource } from './lod';
import { remesh, type RemeshOptions, type Remeshed } from './remesh';

export interface HeavyWork {
  lods: { input: { sources: LodSource[]; goals: LodGoal[]; diagonal: number }; output: LodLevel[] };
  colliders: { input: { mesh: PolyMesh; options: ColliderOptions }; output: ColliderFit };
  remesh: { input: { mesh: PolyMesh; options: RemeshOptions }; output: Remeshed };
}

export type HeavyName = keyof HeavyWork;

const table: { [K in HeavyName]: (input: HeavyWork[K]['input']) => HeavyWork[K]['output'] | Promise<HeavyWork[K]['output']> } = {
  lods: ({ sources, goals, diagonal }) => buildLods(sources, goals, diagonal),
  colliders: ({ mesh, options }) => fitColliders(mesh, options),
  remesh: ({ mesh, options }) => remesh(mesh, options),
};

/** Does the work here and now. */
export async function workHere<K extends HeavyName>(name: K, input: HeavyWork[K]['input']): Promise<HeavyWork[K]['output']> {
  return table[name](input);
}

/** Meshes below this many faces are not worth starting a worker for. */
const SMALL = 4000;

export function heavyWork<K extends HeavyName>(services: Services, name: K, input: HeavyWork[K]['input'], faces: number, signal?: AbortSignal): Promise<HeavyWork[K]['output']> {
  return services.meshWorker && faces > SMALL ? services.meshWorker.run(name, input, signal) : workHere(name, input);
}

/** Implemented by src/app/meshWorker.ts. */
export interface MeshWorkerService {
  /** Rejects with the message of the work, or with "Cancelled" once `signal` is aborted. */
  run<K extends HeavyName>(name: K, input: HeavyWork[K]['input'], signal?: AbortSignal): Promise<HeavyWork[K]['output']>;
}
