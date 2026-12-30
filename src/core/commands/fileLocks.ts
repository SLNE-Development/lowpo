// Several AI clients at once: locks on files and taking back only one's own steps.
import { z } from 'zod';
import { agentSteps, withoutStep } from '../agentUndo';
import { requireBatch } from '../batch/load';
import { englishHistoryLabel } from '../history';
import { pushHistory } from '../historyMemory';
import { isAbsolutePath, slashes } from '../fileJobs/paths';
import { requireFileJobs, type FileLock } from '../fileJobs/service';
import { activeDoc, withDoc } from '../state';
import { agentStep, defineCommand, type CommandContext } from './registry';

function agentName(ctx: CommandContext): string {
  if (ctx.agent === undefined) throw new Error('Pass "agent": the name you use on all your calls');
  return ctx.agent;
}

const describe = (lock: FileLock) => ({
  path: lock.path,
  agent: lock.agent,
  ...(lock.note ? { note: lock.note } : {}),
  since: new Date(lock.since).toISOString(),
  expires: new Date(lock.expires).toISOString(),
  minutesLeft: Math.max(0, Math.round((lock.expires - Date.now()) / 6000) / 10),
});

const path = z.string().min(1).refine(isAbsolutePath, 'must be an absolute path');

/** Files as given, patterns and folders as the .lowpo files in them. A single file need not exist yet. */
async function lockable(ctx: CommandContext, files: readonly string[]): Promise<string[]> {
  const found = new Set<string>();
  for (const file of files) {
    if (/[*?]/.test(file) || !/\.[a-z0-9]+$/i.test(file)) for (const { path } of await requireBatch(ctx.services).files.list([file], ['lowpo'])) found.add(path);
    else found.add(slashes(file));
  }
  if (found.size === 0) throw new Error('No files found');
  return [...found];
}

export const fileLockCommands = [
  defineCommand({
    id: 'file.lock',
    title: 'Datei sperren',
    description:
      'Keep files for yourself while you work on them: until file_unlock or the time is over, no tool writes them for another agent (file_save, file_export, files_run, model_fix, ...), in this window, in other Lowpo windows and on the command line alike; the refusal names you and the note. The user can still save, after a question. Needs the per-call "agent" (your name, the same on all calls). ' +
      'Locking again renews the time. Fails without locking anything if another agent holds one of the files. Returns { locked: [{ path, agent, note?, since, expires, minutesLeft }] }. Example: { "agent": "roofs", "files": ["C:/game/models/house.lowpo"], "note": "new roof", "minutes": 30 }.',
    params: z.object({
      files: z.array(path).min(1).max(2000).describe('Absolute paths; folders and patterns stand for the .lowpo files in them.'),
      note: z.string().max(200).optional().describe('What for; shown to whoever is refused.'),
      minutes: z.number().min(0.1).max(1440).default(30),
    }),
    history: false,
    async run(ctx, p) {
      const agent = agentName(ctx);
      const locks = await requireFileJobs(ctx.services).locks.take(await lockable(ctx, p.files), agent, p.note, p.minutes);
      return { locked: locks.map(describe) };
    },
  }),

  defineCommand({
    id: 'file.unlock',
    title: 'Dateisperre aufheben',
    description: 'Give back files locked with file_lock: those in files, or without files all of yours. Only your own (per-call "agent"), unless force is true. Returns { unlocked: [paths] }.',
    params: z.object({
      files: z.array(path).min(1).max(2000).optional(),
      force: z.boolean().default(false).describe('Also the locks of others, e.g. of an agent that is gone. Only with files.'),
    }),
    history: false,
    async run(ctx, p) {
      if (p.force && !p.files) throw new Error('force needs files: name what to unlock');
      if (!p.force) agentName(ctx);
      const released = await requireFileJobs(ctx.services).locks.release(p.files ? await lockable(ctx, p.files) : null, ctx.agent, p.force);
      return { unlocked: released.map((lock) => lock.path) };
    },
  }),

  defineCommand({
    id: 'file.locks',
    title: 'Dateisperren auflisten',
    description: 'The files that are locked with file_lock now, by any agent in any Lowpo on this computer. Returns { locks: [{ path, agent, note?, since, expires, minutesLeft }] }.',
    params: z.object({}),
    history: false,
    async run(ctx) {
      return { locks: (await requireFileJobs(ctx.services).locks.list()).map(describe) };
    },
  }),

  defineCommand({
    id: 'history.undo_agent',
    title: 'Eigene Schritte zurücknehmen',
    description:
      'Take back your own last change of the active document (or your last steps) and leave what others did since: history_undo would undo whatever came last, whoever made it. Works for the changes of calls that carried the per-call "agent" with your name. ' +
      'Changes to different objects, or to different properties of the same object, do not get in the way. If somebody changed the same thing again, or uses an object you added, nothing is undone and the error names it. This is an undo step of its own: history_undo brings your change back. ' +
      'Returns { undone: [labels], left: steps of yours that could still be taken back }.',
    params: z.object({ steps: z.number().int().min(1).max(100).default(1) }),
    history: false,
    run(ctx, p) {
      const agent = agentName(ctx);
      const doc = activeDoc(ctx.get());
      const mine = agentSteps(doc, agent);
      if (mine.length === 0) return { undone: [], left: 0 };
      const chosen = mine.slice(0, p.steps);
      const state = chosen.reduce((current, { index }) => withoutStep(doc, index, current), doc.state);
      ctx.set((app) =>
        withDoc(app, {
          ...doc,
          state,
          dirty: true,
          ...pushHistory(doc, state, app.preferences.undoSteps),
          step: {
            command: 'history.undo_agent',
            detail: chosen.map(({ step }) => englishHistoryLabel(step)).slice(0, 3).join(', '),
            time: Date.now(),
            ...agentStep(ctx),
            undid: chosen.flatMap(({ step }) => (step.key === undefined ? [] : [step.key])),
          },
        }),
      );
      return { undone: chosen.map(({ step }) => englishHistoryLabel(step)), left: mine.length - chosen.length };
    },
  }),
];
