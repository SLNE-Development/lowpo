// A document that is open nowhere: commands run on it exactly as on a tab, but the editor's state is not touched, so
// the user sees nothing and several files can be worked on at once.
import { runCommand, type AnyCommand, type CommandContext } from '../commands/registry';
import { defaultPreferences } from '../preferences';
import { activeDoc, createDoc } from '../state';
import type { AppState, Doc, DocState, Services } from '../types';

export interface HeadlessDocument {
  readonly ctx: CommandContext;
  readonly doc: Doc;
  readonly state: DocState;
  run(def: AnyCommand, params?: unknown): Promise<unknown>;
}

/**
 * A document of its own. `services`: those of the app; the viewport and the background jobs are left out, because both
 * belong to the open tabs (work that would become a job is done in the call).
 */
export function headlessDocument(name: string, state: DocState, services: Services, filePath: string | null = null): HeadlessDocument {
  const doc = createDoc(name, state, filePath);
  let app: AppState = {
    preferences: defaultPreferences,
    docs: { [doc.id]: doc },
    docOrder: [doc.id],
    activeDocId: doc.id,
    workspace: 'modeling',
    shading: 'solid',
    tool: 'select',
  };
  const ctx: CommandContext = {
    get: () => app,
    set: (update) => {
      app = update(app);
    },
    services: { ...services, viewport: null, jobs: null, uvUnwrap: null, autoWeights: null, clipPreview: null, synchronousJobs: true },
  };
  return {
    ctx,
    get doc() {
      return activeDoc(app);
    },
    get state() {
      return activeDoc(app).state;
    },
    run: (def, params) => runCommand(def, ctx, params),
  };
}
