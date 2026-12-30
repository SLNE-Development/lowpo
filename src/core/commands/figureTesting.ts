// Test helper for the figure commands: an app with `run`, and a simple body of boxes.
import { boneEnds, MAT, poseMatrices, transformPoint } from '../rig/pose';
import { transformMatrix } from '../modifiers/boolean';
import { animatedState } from '../animation';
import { activeDoc, createAppState } from '../state';
import type { AppState, DocState, Vec3 } from '../types';
import { commands } from './index';
import { runCommand, type AnyCommand, type CommandContext } from './registry';

export function figureApp(services: Partial<CommandContext['services']> = {}) {
  let app: AppState = createAppState();
  const byId = new Map<string, AnyCommand>(commands.map((c) => [c.id, c]));
  const ctx: CommandContext = {
    get: () => app,
    set: (update) => {
      app = update(app);
    },
    services: { viewport: null, exporter: null, ...services },
  };
  const state = (): DocState => activeDoc(app).state;
  return {
    ctx,
    state,
    doc: () => activeDoc(app),
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    run: async (id: string, params?: unknown): Promise<any> => runCommand(byId.get(id)!, ctx, params),
    /** Puts a document state in directly. */
    put: (change: (s: DocState) => DocState) => {
      const doc = activeDoc(app);
      app = { ...app, docs: { ...app.docs, [doc.id]: { ...doc, state: change(doc.state) } } };
    },
    /** A joint in the world, in the static pose or at a frame. */
    joint: (armature: string, bone: string, end: 'head' | 'tail' = 'head', frame?: number): Vec3 => {
      const shown = frame === undefined ? state() : animatedState(state(), frame);
      const obj = Object.values(shown.objects).find((o) => o.id === armature || o.name === armature)!;
      const i = obj.armature!.bones.findIndex((b) => b.name === bone);
      const ends = boneEnds(poseMatrices(obj.armature!).subarray(i * MAT, i * MAT + MAT), obj.armature!.bones[i]);
      return transformPoint(transformMatrix(obj.transform), ends[end]);
    },
  };
}

export type FigureApp = ReturnType<typeof figureApp>;

/** A person of boxes, 1.75 m tall, arms out: [name, size, centre]. */
export const boxPerson: readonly [string, Vec3, Vec3][] = [
  ['LegL', [0.13, 0.95, 0.15], [0.1, 0.475, 0]],
  ['LegR', [0.13, 0.95, 0.15], [-0.1, 0.475, 0]],
  ['FootL', [0.1, 0.07, 0.26], [0.1, 0.035, 0.05]],
  ['FootR', [0.1, 0.07, 0.26], [-0.1, 0.035, 0.05]],
  ['Trunk', [0.34, 0.58, 0.2], [0, 1.2, 0]],
  ['ArmL', [0.62, 0.09, 0.09], [0.46, 1.42, 0]],
  ['ArmR', [0.62, 0.09, 0.09], [-0.46, 1.42, 0]],
  ['Neck', [0.11, 0.1, 0.11], [0, 1.53, 0]],
  ['Head', [0.17, 0.23, 0.2], [0, 1.635, 0.01]],
];

export async function addBoxPerson(app: FigureApp): Promise<string[]> {
  const ids: string[] = [];
  for (const [name, dimensions, position] of boxPerson) ids.push((await app.run('scene.add_primitive', { type: 'cube', name, dimensions, position })).id);
  return ids;
}
