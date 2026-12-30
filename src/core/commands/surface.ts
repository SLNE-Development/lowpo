// Texture mapping in metres, images on faces, atlases, vertex colours, baking and the project material library.
import type { AnyCommand } from './registry';
import { atlasCommands } from './surfaceAtlas';
import { bakeBatchCommand, lookBakeCommands } from './surfaceBake';
import { colorCommands } from './surfaceColors';
import { decalCommands } from './surfaceDecal';
import { libraryCommands } from './surfaceLibrary';
import { patternCommands } from './surfacePattern';
import { uvWorldCommands } from './surfaceUv';

export const surfaceCommands: readonly AnyCommand[] = [...uvWorldCommands, ...decalCommands, ...atlasCommands, ...lookBakeCommands, bakeBatchCommand, ...colorCommands, ...libraryCommands, ...patternCommands];
