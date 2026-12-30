// Shapes from profiles and paths, more primitives and curves.
import { buildCommands } from './build';
import { curveCommands } from './curve';
import { generatorFileCommands } from './generatorFiles';
import { profileShapeCommands } from './profileShapes';
import type { AnyCommand } from './registry';

// Free models only: Minecraft documents have no meshes of their own.
export const profilesCommands: readonly AnyCommand[] = [
  ...[...profileShapeCommands, ...curveCommands, ...buildCommands].map((c): AnyCommand => ({ ...c, formats: ['free'] })),
  ...generatorFileCommands,
];
