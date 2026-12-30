// Measuring, comparing, placing, anchors, and the exchange with Unity.
import { anchorCommands } from './anchors';
import { measureCommands } from './measure';
import { placeCommands } from './place';
import type { AnyCommand } from './registry';

export const arrangeCommands: readonly AnyCommand[] = [...measureCommands, ...placeCommands, ...anchorCommands];
