// Runs the rules over a scene and puts the findings in order. DOM-free.
import { CheckContext } from './context';
import { checkIntersect, checkLoose } from './contact';
import { checkCoplanar } from './coplanar';
import { severities, type CheckRule, type Finding } from './finding';
import { checkHidden } from './hidden';
import { checkBudget, checkNaming, checkOrigin, checkSize, checkUv } from './model';
import type { CheckOptions, ModelRule } from './options';
import { buildScene, type CheckScene } from './scene';
import { checkDegenerate, checkDuplicates, checkFlipped, checkNonManifold, checkOpenEdges, checkThin } from './surface';
import type { DocState } from '../types';

const rules: Record<ModelRule, (ctx: CheckContext) => Finding[]> = {
  coplanar: checkCoplanar,
  hidden: checkHidden,
  intersect: checkIntersect,
  loose: checkLoose,
  flipped: checkFlipped,
  open_edge: checkOpenEdges,
  non_manifold: checkNonManifold,
  degenerate: checkDegenerate,
  duplicate: checkDuplicates,
  thin: checkThin,
  uv: checkUv,
  budget: checkBudget,
  size: checkSize,
  origin: checkOrigin,
  naming: checkNaming,
};

export interface CheckResult {
  findings: Finding[];
  triangles: number;
  objects: number;
  /** Rules that ran out of time, so that they may have missed something. */
  incomplete: CheckRule[];
}

const rank = (f: Finding) => severities.indexOf(f.severity);

/** Worst first: by severity, then by the area in sight, then by the area. */
export function compareFindings(a: Finding, b: Finding): number {
  return (
    rank(b) - rank(a) ||
    (b.visibleArea ?? 0) - (a.visibleArea ?? 0) ||
    (b.area ?? 0) - (a.area ?? 0) ||
    (a.file < b.file ? -1 : a.file > b.file ? 1 : 0) ||
    a.rule.localeCompare(b.rule) ||
    (a.message ?? '').localeCompare(b.message ?? '')
  );
}

export function checkScene(scene: CheckScene, file: string, options: CheckOptions): CheckResult {
  const ctx = new CheckContext(file, scene, options);
  const findings: Finding[] = [];
  if (scene.count > 0) {
    for (const rule of options.rules) {
      if (!Object.hasOwn(rules, rule)) continue;
      ctx.begin();
      findings.push(...rules[rule as ModelRule](ctx));
    }
  }
  findings.sort(compareFindings);
  return { findings, triangles: scene.count, objects: scene.objects.length, incomplete: [...ctx.incomplete] };
}

export function checkDocument(state: DocState, file: string, options: CheckOptions, ids?: readonly string[]): CheckResult {
  return checkScene(buildScene([{ name: file, state }], ids), file, options);
}
