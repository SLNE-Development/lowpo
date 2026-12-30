// Skeletons, inverse kinematics, clothing and motion checks.
import { figureClothCommands } from './figureCloth';
import { motionCommands } from './figureMotion';
import { physicsCommands } from './figurePhysics';
import { figurePoseCommands } from './figurePose';
import { skeletonCommands } from './figureSkeleton';
import type { AnyCommand } from './registry';

export const figureCommands: readonly AnyCommand[] = [...skeletonCommands, ...figurePoseCommands, ...figureClothCommands, ...motionCommands, ...physicsCommands];
