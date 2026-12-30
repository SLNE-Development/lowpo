import { describe, expect, it } from 'vitest';
import type { ScriptRequest } from '../core/agent/service';
import { scriptBody } from './scriptModules';
import { runSandboxed } from './scriptSandbox';

const run = (code: string, files: Record<string, string> = {}, answer: (r: ScriptRequest) => unknown = () => null) =>
  runSandboxed(
    code,
    { n: 2 },
    async (request) => {
      if (request.op !== 'include') return answer(request);
      const path = `/lib/${request.path.replace('./', '')}`;
      if (files[path] === undefined) throw new Error(`no such file ${path}`);
      return { path, code: files[path] };
    },
    () => {},
    'main.js',
  );

describe('files of a script', () => {
  it('imports what other files export, each file once', async () => {
    const files = {
      '/lib/walls.js': `import { unit as u } from './units.js';\nexport const height = 2 * u;\nexport default function wall(w) {\n  return w * height;\n}\nexport async function later() { return 'later'; }`,
      '/lib/units.js': `args.loads = (args.loads ?? 0) + 1;\nconst one = 1;\nexport { one as unit, one };\nexport class Unit {}`,
      '/lib/all.js': `export * from './units.js';\nexport { height as h } from './walls.js';`,
    };
    const code = `import wall, {\n  height,\n  later as soon\n} from './walls.js';\nimport * as all from "./all.js"\nconst { unit } = await include('./units.js');\nreturn [wall(3), height, await soon(), all.h, all.unit, unit, args.loads, typeof all.Unit];`;
    expect(await run(code, files)).toEqual([6, 2, 'later', 2, 1, 1, 1, 'function']);
  });

  it('leaves lines where they are and other text alone', () => {
    const code = `import {\n a,\n b\n} from './x.js';\nconst text = 'say import x from y';\nexport {\n a\n};\nlast;`;
    expect(scriptBody(code).split('\n').indexOf('last;')).toBe(code.split('\n').indexOf('last;'));
    expect(scriptBody(`const s = 'import a from "b"';`)).toBe(`const s = 'import a from "b"';`);
    expect(() => scriptBody('export const { a } = b;')).toThrow(/not supported/);
  });

  it('lets a script use the names of its parameters', async () => {
    expect(await run('const include = 1, exports = 2; return include + exports;')).toBe(3);
  });

  it('says in which file and line something failed', async () => {
    await expect(run(`const a = 1;\n\nnope();`)).rejects.toThrow('nope is not defined (main.js, line 3)');
    const files = { '/lib/bad.js': `export function build() {\n  return null.x;\n}` };
    await expect(run(`import { build } from './bad.js';\nbuild();`, files)).rejects.toThrow(/\(bad\.js, line 2\)$/);
    // The answer to a command comes later than its line.
    const failing = () => {
      throw new Error('mesh.bevel on "Door": too wide');
    };
    await expect(run(`await lowpo.state;\nawait lowpo.execute('mesh.bevel', {});`, {}, failing)).rejects.toThrow('mesh.bevel on "Door": too wide (main.js, line 2)');
    await expect(run(`await include('./none.js')`)).rejects.toThrow('no such file /lib/none.js (main.js, line 1)');
  });

  it('refuses files that include each other', async () => {
    const files = { '/lib/a.js': `import './b.js';`, '/lib/b.js': `import './a.js';` };
    await expect(run(`import './a.js';`, files)).rejects.toThrow('/lib/a.js includes itself (a.js → b.js → a.js)');
  });
});
