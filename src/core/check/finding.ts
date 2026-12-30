// What a check of a model found (model.check, the check at export, pictures per finding). Plain data, written to the
// JSON report as it is. DOM-free.
import type { Vec3 } from '../types';

export const checkRules = [
  'coplanar',
  'hidden',
  'intersect',
  'loose',
  'flipped',
  'open_edge',
  'non_manifold',
  'degenerate',
  'duplicate',
  'thin',
  'uv',
  'budget',
  'size',
  'origin',
  'naming',
  'gap',
  'sign',
  'sweep',
] as const;
export type CheckRule = (typeof checkRules)[number];

export const severities = ['low', 'medium', 'high'] as const;
export type Severity = (typeof severities)[number];

/** One side of a finding. */
export interface FindingPart {
  object: string;
  /** Material name, null = none. */
  material: string | null;
  /** The model it belongs to, for checks of several models placed together. */
  model?: string;
}

export interface Finding {
  file: string;
  rule: CheckRule;
  severity: Severity;
  /** m² concerned (coplanar, hidden, flipped, ...). */
  area?: number;
  /** m² of it that can be seen from outside or from within a room. */
  visibleArea?: number;
  /** Places (planes, parts, holes, faces) this finding stands for. */
  count?: number;
  /** World space, metres. */
  position: Vec3;
  a?: FindingPart;
  b?: FindingPart;
  /** A view that shows the place from the side it can be seen from. */
  camera?: { position: Vec3; target: Vec3; fov: number };
  /** The faces concerned as triangles in world space (9 numbers each), for the picture; a sample when there are many. */
  triangles?: number[];
  /** What is wrong in one short English sentence. */
  message?: string;
  /** What model.fix or the author would do. */
  fix?: string;
}
