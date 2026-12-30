// A quick look at what is about to be exported: only the errors a player sees, within a fraction of a second. DOM-free.
import type { DocState } from '../types';
import { defaultLimits, type ModelRule } from './options';
import { countSeverities, shortFinding } from './report';
import { checkScene } from './run';
import { buildScene } from './scene';

export const exportChecks = ['warn', 'fail', 'off'] as const;
export type ExportCheck = (typeof exportChecks)[number];

const RULES: readonly ModelRule[] = ['coplanar', 'flipped', 'duplicate', 'degenerate'];
/** Larger models take too long to look at on every export. */
const MAX_TRIANGLES = 60_000;
/** Milliseconds per rule. */
const TIME = 150;
const SHOWN = 5;

export interface ExportFindings {
  high: number;
  medium: number;
  low: number;
  /** The worst ones, without what is only of low severity. */
  findings: Record<string, unknown>[];
  /** Why the check is missing or only covers a part. */
  note?: string;
}

/** What is wrong with the exported objects; undefined when nothing worth a word was found. */
export function checkForExport(state: DocState, name: string, ids?: readonly string[]): ExportFindings | undefined {
  // The meshes before their modifiers are counted first: it costs nothing and keeps huge scenes out.
  let triangles = 0;
  for (const id of ids ?? state.order) for (const face of state.objects[id]?.mesh.faces ?? []) triangles += face.length - 2;
  const scene = triangles > MAX_TRIANGLES ? null : buildScene([{ name, state }], ids);
  if (!scene || scene.count > MAX_TRIANGLES) {
    return { high: 0, medium: 0, low: 0, findings: [], note: `Not checked: more than ${MAX_TRIANGLES} triangles. Use model.check.` };
  }
  const { findings, incomplete } = checkScene(scene, name, { rules: RULES, limits: defaultLimits, triangles: 0, timeLimit: TIME });
  const worth = findings.filter((f) => f.severity !== 'low');
  if (worth.length === 0 && incomplete.length === 0) return undefined;
  return {
    ...countSeverities(findings),
    findings: worth.slice(0, SHOWN).map((f) => shortFinding(f, false)),
    ...(incomplete.length ? { note: `Not finished in time: ${incomplete.join(', ')}. Use model.check.` } : {}),
  };
}
