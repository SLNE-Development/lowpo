// `import` and `export` in scripts. A script is the body of a function, where neither is allowed, so statements at the
// start of a line are rewritten to `include()` calls and assignments - without moving any line, so that line numbers
// in error messages stay right.

const NAME = '[A-Za-z_$][\\w$]*';
/** A quoted path; `group` is the number of the group its quote is in. */
const quoted = (group: number) => `(['"])([^'"\\n]+)\\${group}`;
const statement = (source: string) => new RegExp(`^([ \\t]*)${source}`, 'gm');

const IMPORT = statement(`import\\s+(?:(${NAME})\\s*,?\\s*)?(?:\\*\\s*as\\s+(${NAME})|(\\{[^}]*\\}))?\\s*from\\s*${quoted(5)}`);
const IMPORT_ONLY = statement(`import\\s*${quoted(2)}`);
const EXPORT_ALL = statement(`export\\s*\\*\\s*from\\s*${quoted(2)}`);
const EXPORT_FROM = statement(`export\\s*\\{([^}]*)\\}\\s*from\\s*${quoted(3)}`);
const EXPORT_LIST = statement('export\\s*\\{([^}]*)\\}');
const EXPORT_DEFAULT = statement('export\\s+default\\s+');
const EXPORT_DECLARED = statement(`export\\s+((?:async\\s+)?function\\s*\\*?|class|const|let|var)\\s+(${NAME})`);
const EXPORT_PATTERN = statement('export\\s+(?:const|let|var)\\s*[[{]');

/** `a as b, c` as pairs [a, b], [c, c]. */
const pairs = (names: string): [string, string][] =>
  names
    .split(',')
    .map((name) => name.trim())
    .filter((name) => name !== '')
    .map((name) => {
      const [from, to = from] = name.split(/\s+as\s+/);
      return [from, to];
    });

const newlines = (text: string) => text.replace(/[^\n]/g, '');

/** The code of a script or module as statements that use `include(path)` and `exports`. */
export function scriptBody(code: string): string {
  if (code.search(EXPORT_PATTERN) >= 0) throw new SyntaxError('"export" of a destructuring pattern is not supported: export the names with export { a, b }');
  const exported: string[] = [];
  const module = (path: string) => `await include(${JSON.stringify(path)})`;
  const body = code
    .replace(IMPORT, (whole: string, indent: string, main?: string, all?: string, names?: string, _quote?: string, path = '') => {
      if (all) return `${indent}const ${all} = ${module(path)}${main ? `, ${main} = ${all}.default` : ''}`;
      if (!main && !names) return whole;
      // `{ a as b }` is the pattern `{ a: b }`.
      const inner = [main && `default: ${main}`, names?.slice(1, -1).replace(/\s+as\s+/g, ': ')].filter(Boolean).join(', ');
      return `${indent}const {${inner}} = ${module(path)}`;
    })
    .replace(IMPORT_ONLY, (_whole, indent: string, _quote: string, path: string) => indent + module(path))
    .replace(EXPORT_ALL, (_whole, indent: string, _quote: string, path: string) => `${indent}Object.assign(exports, ${module(path)})`)
    .replace(EXPORT_FROM, (_whole, indent: string, names: string, _quote: string, path: string) => {
      const picked = pairs(names).map(([from, to]) => `${to}: m.${from}`);
      return `${indent}Object.assign(exports, ((m) => ({ ${picked.join(', ')} }))(${module(path)}))${newlines(names)}`;
    })
    .replace(EXPORT_LIST, (_whole, indent: string, names: string) => {
      for (const [from, to] of pairs(names)) exported.push(`exports.${to} = ${from};`);
      return indent + newlines(names);
    })
    .replace(EXPORT_DEFAULT, '$1exports.default = ')
    .replace(EXPORT_DECLARED, (_whole, indent: string, kind: string, name: string) => {
      exported.push(`exports.${name} = ${name};`);
      return `${indent}${kind} ${name}`;
    });
  return exported.length > 0 ? `${body}\n;${exported.join(' ')}` : body;
}
