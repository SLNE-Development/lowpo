// Skeletons, inverse kinematics, clothing and motion checks.
import { figurePoseCommands } from './figurePose';
import { skeletonCommands } from './figureSkeleton';
import type { AnyCommand } from './registry';

export const figureCommands: readonly AnyCommand[] = [...skeletonCommands, ...figurePoseCommands];
