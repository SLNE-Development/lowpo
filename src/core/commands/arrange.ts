// Measuring, comparing, placing, anchors, and the exchange with Unity.
import { anchorCommands } from './anchors';
import { exportOnSaveCommands } from './exportOnSave';
import { measureCommands } from './measure';
import { modelDiffCommands } from './modelDiff';
import { placeCommands } from './place';
import type { AnyCommand } from './registry';
import { unityPreviewCommands } from './unityPreview';

export const arrangeCommands: readonly AnyCommand[] = [...measureCommands, ...modelDiffCommands, ...placeCommands, ...anchorCommands, ...exportOnSaveCommands, ...unityPreviewCommands];
