// What a save wrote besides the project (core/exportOnSave.ts).
import type { ExportOutcome } from '../core/exportOnSave';
import { getT } from '../i18n';
import { notifyInfo, notifySuccess } from './toast';

const nameOf = (path: string) => path.replace(/^.*[\\/]/, '');

/** `exports` of the result of `document.mark_saved`. A file that was not written stays on screen until it is closed. */
export function notifyExports(exports: readonly ExportOutcome[] | undefined): void {
  const t = getT().files;
  const written: string[] = [];
  const failed: string[] = [];
  for (const outcome of exports ?? []) {
    if ('error' in outcome) failed.push(`${nameOf(outcome.path)}: ${outcome.error}`);
    else written.push(nameOf(outcome.path));
  }
  if (written.length > 0) notifySuccess(t.exportedOnSave, written.join(', '));
  if (failed.length > 0) notifyInfo(t.exportOnSaveFailed, failed.join('\n'), 0);
}
