// Paths as text, with forward slashes (Windows takes them too). Nothing here looks at the disk.

export const slashes = (path: string): string => path.replace(/\\/g, '/');

export const isAbsolutePath = (path: string): boolean => /^([a-z]:)?[\\/]/i.test(path);

/** Folder of a path, without a slash at the end (but `C:/` and `/` keep theirs). */
export function folderOf(path: string): string {
  const cut = slashes(path).replace(/\/[^/]*$/, '');
  return cut === '' || /^[a-z]:$/i.test(cut) ? `${cut}/` : cut;
}

export const baseName = (path: string): string => slashes(path).replace(/^.*\//, '');

export const withoutExtension = (path: string): string => path.replace(/\.[^./\\]*$/, '');

/** `path` as seen from `base`, with `.` and `..` worked out. An absolute path stays what it is. */
export function resolvePath(base: string, path: string): string {
  const joined = isAbsolutePath(path) ? slashes(path) : `${slashes(base)}/${slashes(path)}`;
  const root = /^(\/\/|[a-z]:\/|\/)?/i.exec(joined)![0];
  const parts: string[] = [];
  for (const part of joined.slice(root.length).split('/')) {
    if (part === '' || part === '.') continue;
    if (part === '..') parts.pop();
    else parts.push(part);
  }
  return root + parts.join('/');
}

/** `path` below `root`, or null if it is not in there. Case does not matter. */
export function pathBelow(root: string, path: string): string | null {
  const folder = `${slashes(root).replace(/\/+$/, '')}/`;
  const file = slashes(path);
  return file.toLowerCase().startsWith(folder.toLowerCase()) ? file.slice(folder.length) : null;
}

/** The folder a pattern searches: the pattern itself without wildcards, else everything before the first part with one. */
export function patternRoot(pattern: string): string {
  const text = slashes(pattern).replace(/(?<=[^:/])\/+$/, '');
  const wild = text.search(/[*?]/);
  if (wild < 0) return text;
  return folderOf(`${text.slice(0, wild)}x`);
}

/** One spelling per file for comparing. */
export const pathKey = (path: string): string => resolvePath('', path).toLowerCase();
