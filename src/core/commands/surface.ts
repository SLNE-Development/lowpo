// Texture mapping in metres, images on faces, atlases, vertex colours, baking and the project material library.
import type { AnyCommand } from './registry';
import { colorCommands } from './surfaceColors';

export const surfaceCommands: readonly AnyCommand[] = [...colorCommands];
