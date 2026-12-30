// English command titles by area.
import { modelCheckTitles } from './modelCheck';
import { meshEditTitles } from './meshEdit';
import { profilesTitles } from './profiles';
import { arrangeTitles } from './arrange';
import { lodTitles } from './lod';
import { surfaceTitles } from './surface';
import { organicTitles } from './organic';
import { figureTitles } from './figure';
import { captureTitles } from './capture';
import { fileJobsTitles } from './fileJobs';

export const areaTitles: Record<string, string> = {
  ...modelCheckTitles,
  ...meshEditTitles,
  ...profilesTitles,
  ...arrangeTitles,
  ...lodTitles,
  ...surfaceTitles,
  ...organicTitles,
  ...figureTitles,
  ...captureTitles,
  ...fileJobsTitles,
};
