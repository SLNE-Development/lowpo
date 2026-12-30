// The log of a files.run as JSON lines: a header, a line when a file is begun and one when it is done. A run that was
// cancelled or killed goes on from it. Written line by line, so it is right however the run ends.
import type { FileJobsService } from './service';
import type { ModelResult } from './task';

interface Header {
  type: 'run';
  /** What is done to the files; only the same work can be resumed. */
  work: string;
  started: string;
  dryRun: boolean;
}

interface Begun {
  type: 'begin';
  file: string;
  /** When the file to be written was last changed (0: there was none). */
  modified: number;
}

export interface Entry extends Partial<ModelResult> {
  type: 'file';
  file: string;
  ok: boolean;
  error?: string;
}

type Line = Header | Begun | Entry;

export class Journal {
  /** Files that are done, by path. */
  readonly done = new Map<string, Entry>();
  /** Files that were begun and never finished, with the age of the file to be written at that time. */
  readonly begun = new Map<string, number>();

  private constructor(
    private readonly service: FileJobsService,
    readonly path: string,
  ) {}

  /** A new log, or with `resume` the one that is there. */
  static async open(service: FileJobsService, path: string, work: string, dryRun: boolean, resume: boolean): Promise<Journal> {
    const journal = new Journal(service, path);
    const text = await service.readLog(path);
    if (text !== null && text !== '' && !resume) throw new Error(`"${path}" exists already: pass resume: true to go on with that run, or another report`);
    if (resume) {
      if (text === null) throw new Error(`There is no run to resume: "${path}" does not exist`);
      const lines = text.split('\n').flatMap(parseLine);
      const header = lines.find((line) => line.type === 'run');
      if (!header) throw new Error(`"${path}" is not the log of a files.run`);
      if (header.work !== work || header.dryRun !== dryRun) throw new Error(`"${path}" is the log of a run with other commands or options: resume it with the same ones`);
      for (const line of lines) {
        if (line.type === 'begin') journal.begun.set(line.file, line.modified);
        else if (line.type === 'file') {
          journal.begun.delete(line.file);
          journal.done.set(line.file, line);
        }
      }
      // The last line may be half written.
      if (!text.endsWith('\n')) await service.append(path, '\n');
    } else await journal.write({ type: 'run', work, started: new Date().toISOString(), dryRun });
    return journal;
  }

  begin(file: string, modified: number): Promise<void> {
    return this.write({ type: 'begin', file, modified });
  }

  async end(entry: Omit<Entry, 'type'>): Promise<void> {
    this.done.set(entry.file, { type: 'file', ...entry });
    await this.write({ type: 'file', ...entry });
  }

  private write(line: Line): Promise<void> {
    return this.service.append(this.path, `${JSON.stringify(line)}\n`);
  }
}

function parseLine(text: string): Line[] {
  if (!text.startsWith('{')) return [];
  try {
    return [JSON.parse(text) as Line];
  } catch {
    return [];
  }
}
