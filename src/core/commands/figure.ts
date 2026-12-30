// Skeletons, inverse kinematics, clothing and motion checks.
import { skeletonCommands } from './figureSkeleton';
import type { AnyCommand } from './registry';

export const figureCommands: readonly AnyCommand[] = [...skeletonCommands];
