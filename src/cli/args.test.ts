import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { commandsById } from '../core/commands';
import { absolutePaths, exitCode, parseCommandLine, UsageError, type Schema } from './args';

const schemaOf = (id: string) => z.toJSONSchema(commandsById.get(id)!.params, { io: 'input', unrepresentable: 'any' }) as Schema;
const parse = (id: string, ...args: string[]) => parseCommandLine(args, schemaOf(id));

describe('parseCommandLine', () => {
  it('types options by the schema of the command', () => {
    expect(parse('files.search', 'models', '--max-triangles', '2000', '--query', 'chair', '--query', 'stool', '--no-animated', '--min-height=0.5').params).toEqual({
      files: ['models'],
      maxTriangles: 2000,
      query: ['chair', 'stool'],
      animated: false,
      minHeight: 0.5,
    });
    expect(parse('files.export', 'a', 'b', '--format', 'obj,glb', '--check', 'warn', '--dry-run').params).toEqual({ files: ['a', 'b'], format: ['obj', 'glb'], check: 'warn', dryRun: true });
    expect(parse('files.export', 'a', '--format', 'obj').params.format).toBe('obj');
    expect(parse('scene.add_primitive', '--type', 'cube', '--position', '1,-2,3', '--name', '5').params).toEqual({ type: 'cube', position: [1, -2, 3], name: '5' });
  });

  it('takes nested options, JSON and options that may stand alone', () => {
    const { params } = parse('files.run', 'models', '--script', 'fix.js', '--backup', '--check', '--export.format', 'glb', '--export.output', '../out', '--commands', '[{"tool":"x"}]');
    expect(params).toEqual({ files: ['models'], script: 'fix.js', backup: true, check: true, export: { format: 'glb', output: '../out' }, commands: [{ tool: 'x' }] });
    expect(parse('files.run', '--backup', 'saved', 'models').params).toEqual({ files: ['models'], backup: 'saved' });
    expect(parse('script.run', '--args', '{"n":1}', '--code', 'return 1').params).toEqual({ args: { n: 1 }, code: 'return 1' });
  });

  it('keeps the options of the program apart from those of the command', () => {
    expect(parse('scene.list_objects', '--document', 'a.lowpo', '--save', '--pretty', '--timeout', '5')).toEqual({ params: {}, options: { document: 'a.lowpo', save: true, pretty: true, quiet: false, timeout: 5 } });
    // files.run has a parameter "save".
    expect(parse('files.run', 'a', '--no-save', '--agent', 'me')).toMatchObject({ params: { save: false }, options: { agent: 'me' } });
  });

  it('refuses what the command does not have', () => {
    expect(() => parse('files.search', '--max-tris', '5')).toThrow(/Unknown option --max-tris.*--max-triangles/);
    expect(() => parse('files.search', '--max-triangles', 'many')).toThrow('needs a number');
    expect(() => parse('files.search', '--max-triangles')).toThrow('needs a value');
    expect(() => parse('files.run', 'a', '--script', 'x.py', '--script.timeout-ms', '500')).toThrow('--script is given both');
    expect(parse('files.run', 'a', '--script', 'x.py', '--args', '{"n":7}').params).toMatchObject({ script: 'x.py', args: { n: 7 } });
    expect(() => parse('file.locks', 'x')).toThrow(UsageError);
  });
});

describe('absolutePaths', () => {
  it('counts relative paths from the current folder', () => {
    expect(absolutePaths({ files: ['models/*.lowpo', 'C:\\art'], output: '../out', name: 'chair', script: { code: './x', file: 'a.js' }, args: { config: './c.json' } }, 'C:/game/tools')).toEqual({
      files: ['C:/game/tools/models/*.lowpo', 'C:/art'],
      output: 'C:/game/out',
      name: 'chair',
      script: { code: './x', file: 'C:/game/tools/a.js' },
      args: { config: 'C:/game/tools/c.json' },
    });
  });
});

describe('exitCode', () => {
  it('is 1 for findings and failures only', () => {
    expect(exitCode('model.check', { findings: [] })).toBe(0);
    expect(exitCode('model.check', { findings: [{}] })).toBe(1);
    expect(exitCode('model.check', { findings: { high: 0, low: 2 } })).toBe(1);
    // Not a check: findings are part of the report.
    expect(exitCode('files.run', { ok: true, findings: 3, failed: [] })).toBe(0);
    expect(exitCode('files.run', { ok: false })).toBe(1);
    expect(exitCode('image.contact_sheet', { models: 3, failed: [{ file: 'x' }] })).toBe(1);
    expect(exitCode('files.stale_exports', { staleCount: 1 })).toBe(1);
  });
});
