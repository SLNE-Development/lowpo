// What model.check and its relatives hand back: a short summary for the call, everything for the JSON file. DOM-free.
import { severities, type Finding, type Severity } from './finding';

export interface RuleCount {
  findings: number;
  high: number;
  /** m². */
  area?: number;
}

/** How many findings and how much area per rule, in the order they come. */
export function countFindings(findings: readonly Finding[]): Record<string, RuleCount> {
  const out: Record<string, RuleCount> = {};
  for (const f of findings) {
    const entry = (out[f.rule] ??= { findings: 0, high: 0 });
    entry.findings++;
    if (f.severity === 'high') entry.high++;
    if (f.area !== undefined) entry.area = (entry.area ?? 0) + f.area;
  }
  for (const entry of Object.values(out)) if (entry.area !== undefined) entry.area = Math.round(entry.area * 1e4) / 1e4;
  return Object.fromEntries(Object.entries(out).sort(([a], [b]) => (a < b ? -1 : 1)));
}

export function countSeverities(findings: readonly Finding[]): Record<Severity, number> {
  const out: Record<Severity, number> = { high: 0, medium: 0, low: 0 };
  for (const f of findings) out[f.severity]++;
  return out;
}

export const atLeast = (findings: readonly Finding[], severity: Severity): Finding[] =>
  severity === 'low' ? [...findings] : findings.filter((f) => severities.indexOf(f.severity) >= severities.indexOf(severity));

/** A finding without what only pictures need. */
export function shortFinding({ triangles: _triangles, camera: _camera, ...rest }: Finding, withFile = true): Omit<Finding, 'file'> & { file?: string } {
  if (withFile) return rest;
  const { file: _file, ...own } = rest;
  return own;
}

/** JSON with one finding per line: large reports stay readable, and two of them can be compared line by line. */
export function reportText(head: Record<string, unknown>, findings: readonly Finding[]): string {
  const open = JSON.stringify(head, null, 2).replace(/\n?\}$/, '');
  return `${open}${Object.keys(head).length ? ',' : ''}\n  "findings": [${findings.map((f) => `\n    ${JSON.stringify(f)}`).join(',')}${findings.length ? '\n  ' : ''}]\n}\n`;
}
