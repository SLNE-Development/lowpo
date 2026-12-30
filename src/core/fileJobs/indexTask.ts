// What files.index does with one file, in a worker (core/batch/run.ts).
import { readModel, type FileTaskEnv, type FileTaskInput } from '../batch/run';
import { initModifiers } from '../modifiers/evaluate';
import { describeModel, type ModelFacts } from './facts';
import { drawThumbnail } from './thumbnail';

export interface IndexResult {
  facts: ModelFacts;
  /** A small PNG; absent if none was wanted or there is nothing to see. */
  picture?: Uint8Array;
}

export async function indexFileTask(input: FileTaskInput, { pictures }: { pictures: boolean }, env: FileTaskEnv): Promise<IndexResult> {
  const { state } = await readModel(input, env.importer);
  await initModifiers();
  const facts = describeModel(state);
  return { facts, ...(pictures && facts.triangles > 0 ? { picture: await drawThumbnail(state) } : {}) };
}
