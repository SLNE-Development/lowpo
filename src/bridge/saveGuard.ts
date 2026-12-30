// Saving over a file that changed on disk since the document read or wrote it (see fileTimes.ts): the user is
// asked once, an AI client is refused unless it says `overwrite`.
import { create } from 'zustand';
import { services, useApp } from '../app/store';
import { documentName, getT } from '../i18n';
import { samePath } from '../ui/projects/projectModel';
import { changedOnDisk, rememberDiskTime } from './fileTimes';

/** What the user decided: write over the file, choose another file, or leave everything as it is. */
export type DiskChoice = 'overwrite' | 'saveAs' | 'cancel';

interface PendingChoice {
  /** Name of the document the question is about; null: no question. */
  name: string | null;
  /** The agent that locked the file; null: the file changed on disk. */
  agent: string | null;
  answer: ((choice: DiskChoice) => void) | null;
}

/** The question the dialog shows (ChangedOnDiskDialog in ui/Dialogs.tsx). */
export const usePendingDiskChange = create<PendingChoice>(() => ({ name: null, agent: null, answer: null }));

/** Settles the open question; the dialog calls it. */
export function answerDiskChange(choice: DiskChoice): void {
  const { answer } = usePendingDiskChange.getState();
  usePendingDiskChange.setState({ name: null, agent: null, answer: null });
  answer?.(choice);
}

/** Cancels the open question, if any: for a dialog that opens on top of it and then saves itself. */
export function cancelDiskQuestion(): void {
  if (usePendingDiskChange.getState().answer) answerDiskChange('cancel');
}

/** How many dialogs that show the question are mounted (none in a crashed editor). */
let dialogs = 0;

/** The dialog calls this while it is mounted; returns the function that undoes it. */
export function registerDiskDialog(): () => void {
  dialogs++;
  return () => {
    dialogs--;
    // Nobody is left to answer: the save does not go on.
    if (dialogs === 0) answerDiskChange('cancel');
  };
}

function ask(name: string, agent: string | null): Promise<DiskChoice> {
  // A question is open already: nothing is written.
  if (usePendingDiskChange.getState().answer) return Promise.resolve('cancel');
  // Nobody to ask (the editor crashed and only offers Save All): a copy under another name is safe, so go on with that.
  if (dialogs === 0) return Promise.resolve('saveAs');
  return new Promise((resolve) => usePendingDiskChange.setState({ name, agent, answer: resolve }));
}

/** The agent that locked `path` (file.lock), if any. Locks that cannot be read do not keep the user from saving. */
async function lockedBy(path: string): Promise<string | null> {
  try {
    const locks = (await services.fileJobs?.locks.list()) ?? [];
    return locks.find((lock) => samePath(lock.path, path))?.agent ?? null;
  } catch {
    return null;
  }
}

/**
 * Before a document is written to its own file `path`: 'overwrite' if the file is as the document last saw it and no
 * agent has locked it, or the user agreed to replace it, otherwise what the user chose.
 */
export async function confirmSaveOver(docId: string, path: string): Promise<DiskChoice> {
  const changed = await changedOnDisk(docId, path);
  const agent = changed ? null : await lockedBy(path);
  if (!changed && agent === null) return 'overwrite';
  const doc = useApp.getState().docs[docId];
  return ask(doc ? documentName(doc, getT()) : path, agent);
}

/** The editor side of `files.saved`: an AI client wrote the document's file, which is now the state the document knows. */
export async function agentRememberTime({ id, path }: { id?: string; path: string }): Promise<Record<string, never>> {
  const app = useApp.getState();
  const docId = id ?? app.activeDocId;
  if (docId in app.docs) await rememberDiskTime(docId, path);
  return {};
}

/** The editor side of the MCP tools file_save and project_save without `overwrite`: throws if the file changed. */
export async function agentBeforeSave({ id, path }: { id?: string; path: string }): Promise<Record<string, never>> {
  const app = useApp.getState();
  const doc = app.docs[id ?? app.activeDocId];
  if (doc?.filePath && (await changedOnDisk(doc.id, path))) {
    throw new Error(
      `Nothing was written: ${path} changed on disk since "${doc.name}" was opened or last saved (a pull, another program or another Lowpo window). ` +
        'Saving would replace that newer version. Look at what changed, or pass overwrite: true to replace it anyway.',
    );
  }
  return {};
}
