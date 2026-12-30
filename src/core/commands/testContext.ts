// A command context for tests of commands that add things to a document.
import { activeDoc, createAppState } from '../state';
import type { AppState, DocState, SceneObject, Services } from '../types';
import { commandsById } from './index';
import { runCommand, type CommandContext } from './registry';

export function testContext(services: Partial<Services> = {}) {
  let app: AppState = createAppState();
  const ctx = {
    get: () => app,
    set: (update: (app: AppState) => AppState) => {
      app = update(app);
    },
    services,
  } as unknown as CommandContext;
  return {
    ctx,
    get app() {
      return app;
    },
    get state(): DocState {
      return activeDoc(app).state;
    },
    /** The object with this id or name. */
    object(ref: string): SceneObject {
      const { objects } = activeDoc(app).state;
      const found = objects[ref] ?? Object.values(objects).find((o) => o.name === ref);
      if (!found) throw new Error(`No object ${ref}`);
      return found;
    },
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    async run(id: string, params?: unknown): Promise<any> {
      const def = commandsById.get(id);
      if (!def) throw new Error(`Unknown command ${id}`);
      return runCommand(def, ctx, params);
    },
  };
}
