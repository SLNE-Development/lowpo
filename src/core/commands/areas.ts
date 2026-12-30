// The commands of the model workshop by area (one file each).
import { modelCheckCommands } from './modelCheck';
import { meshEditCommands } from './meshEdit';
import { profilesCommands } from './profiles';
import { arrangeCommands } from './arrange';
import { lodCommands } from './lod';
import { surfaceCommands } from './surface';
import { organicCommands } from './organic';
import { figureCommands } from './figure';
import { captureCommands } from './capture';
import { fileJobsCommands } from './fileJobs';
import type { AnyCommand } from './registry';

export const workshopCommands: readonly AnyCommand[] = [
  ...modelCheckCommands,
  ...meshEditCommands,
  ...profilesCommands,
  ...arrangeCommands,
  ...lodCommands,
  ...surfaceCommands,
  ...organicCommands,
  ...figureCommands,
  ...captureCommands,
  ...fileJobsCommands,
];
