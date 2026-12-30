// The index of model files: what is known about each one, kept in one JSON file, and searching in it.
import type { BatchFileService } from '../batch/service';
import type { ModelFacts } from './facts';
import { baseName, folderOf, pathBelow, pathKey, withoutExtension } from './paths';

/** Counts up when the entries say something else than before: older ones are made anew. */
const VERSION = 2;

export interface IndexEntry extends Partial<ModelFacts> {
  path: string;
  bytes: number;
  modified: number;
  /** Tags given by hand with files.index. */
  tags?: string[];
  /** The file could not be read. */
  error?: string;
}

/** An entry of a file that could be read. */
export type ModelEntry = IndexEntry & ModelFacts;
export const isModel = (entry: IndexEntry): entry is ModelEntry => entry.error === undefined && entry.shape !== undefined;

export class ModelIndex {
  private constructor(
    private readonly files: BatchFileService,
    readonly path: string,
    readonly entries: Map<string, IndexEntry>,
  ) {}

  static async open(files: BatchFileService, path: string): Promise<ModelIndex> {
    let entries: IndexEntry[] = [];
    if (await files.stat(path)) {
      const data = JSON.parse(await files.readText(path)) as { format?: string; version?: number; files?: IndexEntry[] };
      if (data.format !== 'lowpo-index') throw new Error(`"${path}" is not an index of Lowpo models`);
      if (data.version === VERSION) entries = data.files ?? [];
    }
    return new ModelIndex(files, path, new Map(entries.map((entry) => [pathKey(entry.path), entry])));
  }

  get(path: string): IndexEntry | undefined {
    return this.entries.get(pathKey(path));
  }

  set(entry: IndexEntry): void {
    this.entries.set(pathKey(entry.path), entry);
  }

  list(folders?: readonly string[]): IndexEntry[] {
    return [...this.entries.values()]
      .filter((entry) => !folders || folders.some((folder) => pathBelow(folder, entry.path) !== null || pathKey(folder) === pathKey(entry.path)))
      .sort((a, b) => (a.path < b.path ? -1 : 1));
  }

  async save(): Promise<void> {
    const files = this.list();
    await this.files.writeText(this.path, `{"format":"lowpo-index","version":${VERSION},"files":[\n${files.map((entry) => JSON.stringify(entry)).join(',\n')}\n]}\n`, { overwrite: true });
  }
}

const plain = (text: string): string =>
  text
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .replaceAll('ß', 'ss')
    .toLowerCase();

/** Without the endings of a plural, English or German: chairs and Stühle find chair and Stuhl. */
const stem = (word: string): string => word.replace(/(?<=.{3})(ern|er|en|es|e|n|s)$/, '');

/** Words of a name: "OakChair_v2" is oak, chair, v2. */
export function wordsOf(text: string): string[] {
  return plain(text.replace(/(\p{Ll})(\p{Lu})/gu, '$1 $2'))
    .split(/[^\p{L}\p{N}]+/u)
    .filter((word) => word !== '');
}

export interface Match {
  score: number;
  /** Where the words were found. */
  where: string[];
}

/**
 * How well an entry fits the words; null if one of them is nowhere. File name before tags before folders, objects
 * and materials.
 */
export function matchWords(entry: IndexEntry, query: string): Match | null {
  const places: [string, number, readonly string[]][] = [
    ['name', 8, wordsOf(withoutExtension(baseName(entry.path)))],
    ['tags', 6, (entry.tags ?? []).flatMap(wordsOf)],
    ['folder', 3, wordsOf(folderOf(entry.path))],
    ['objects', 2, (entry.words ?? []).flatMap(wordsOf)],
    ['materials', 1, (entry.materials ?? []).flatMap(wordsOf)],
  ];
  const where = new Set<string>();
  let score = 0;
  for (const word of wordsOf(query)) {
    const wanted = stem(word);
    let best = 0;
    for (const [place, weight, words] of places) {
      // Whole words count double; "stuhl" is also in "holzstuhl".
      const fit = words.some((w) => stem(w) === wanted) ? 2 : wanted.length >= 3 && words.some((w) => w.includes(wanted)) ? 1 : 0;
      if (fit > 0) where.add(place);
      best = Math.max(best, fit * weight);
    }
    if (best === 0) return null;
    score += best;
  }
  return { score, where: [...where] };
}
