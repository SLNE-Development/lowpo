// An in-memory `BatchService` for tests.
import type { BatchService } from './service';

/** Like the backend's matching: `*` and `?` stay within a folder, `**` crosses folders. */
export function globRegex(pattern: string): RegExp {
  const source = pattern
    .replace(/\\/g, '/')
    .replace(/[.+^${}()|[\]]/g, '\\$&')
    .replace(/\*\*\/|\*\*|\*|\?/g, (m) => (m === '**/' ? '(?:.*/)?' : m === '**' ? '.*' : m === '*' ? '[^/]*' : '[^/]'));
  return new RegExp(`^${source}$`, 'i');
}

export function memoryBatch(initial: Readonly<Record<string, string | Uint8Array>> = {}): BatchService & { disk: Map<string, { data: string | Uint8Array; modified: number }> } {
  let clock = 1;
  const disk = new Map(Object.entries(initial).map(([path, data]) => [path, { data, modified: clock++ }]));
  const read = (path: string) => {
    const file = disk.get(path);
    if (!file) throw new Error(`Could not read "${path}": it does not exist`);
    return file.data;
  };
  const info = (path: string) => ({ path, size: disk.get(path)!.data.length, modified: disk.get(path)!.modified });
  return {
    disk,
    cores: 1,
    files: {
      async list(patterns, extensions) {
        const found = new Set<string>();
        for (const pattern of patterns) {
          const wild = /[*?]/.test(pattern);
          const matches = [...disk.keys()].filter((path) => (wild ? globRegex(pattern).test(path) : path === pattern || path.startsWith(`${pattern.replace(/\/$/, '')}/`)));
          if (!wild && matches.length === 0) throw new Error(`"${pattern}" does not exist`);
          for (const path of matches) if (path === pattern || extensions.includes(path.split('.').pop()!.toLowerCase())) found.add(path);
        }
        return [...found].sort().map(info);
      },
      async readText(path) {
        const data = read(path);
        return typeof data === 'string' ? data : new TextDecoder().decode(data);
      },
      async readBytes(path) {
        const data = read(path);
        return typeof data === 'string' ? new TextEncoder().encode(data) : data;
      },
      async writeText(path, text, { expected } = {}) {
        if (expected !== undefined && (disk.get(path)?.modified ?? 0) !== expected) throw new Error(`Nothing was written: "${path}" changed on disk since it was read`);
        disk.set(path, { data: text, modified: clock++ });
      },
      async writeBytes(path, bytes) {
        disk.set(path, { data: bytes, modified: clock++ });
      },
      async stat(path) {
        return disk.has(path) ? info(path) : null;
      },
      /** Folders are where files are. */
      async folderExists(path) {
        return [...disk.keys()].some((file) => file.startsWith(`${path.replace(/\/$/, '')}/`));
      },
    },
  };
}
