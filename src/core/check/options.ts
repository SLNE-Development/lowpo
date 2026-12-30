// What a check looks for and the limits its rules use, as command parameters. DOM-free.
import { z } from 'zod';
import type { CheckRule } from './finding';

/** The rules one model can be checked with (gap, sign and sweep need several models placed together). */
export const modelRules = [
  'coplanar', 'hidden', 'intersect', 'loose', 'flipped', 'open_edge', 'non_manifold', 'degenerate', 'duplicate', 'thin', 'uv', 'budget', 'size', 'origin', 'naming',
] as const satisfies readonly CheckRule[];
export type ModelRule = (typeof modelRules)[number];

const num = z.number().finite();

export const limitsSchema = z
  .object({
    coplanarGap: num.min(0).max(100).default(1.5).describe('coplanar: faces that look the same way and are at most this far apart flicker (mm).'),
    coplanarArea: num.min(0).default(0.0002).describe('coplanar: smallest overlap that is reported (m²).'),
    highArea: num.min(0).default(0.02).describe('coplanar, flipped: visible area from which a finding is "high" (m²).'),
    intersectDepth: num.min(0).default(20).describe('intersect: parts may sink into each other this deep (mm).'),
    looseGap: num.min(0).max(1000).default(5).describe('loose: parts closer than this touch (mm).'),
    thin: num.min(0).default(2).describe('thin: walls and parts thinner than this are reported (mm).'),
    uvStretch: num.min(1).default(8).describe('uv: longest to shortest side of the stretched texture from which a face counts as distorted.'),
    uvDensityMin: num.min(0).optional().describe('uv: fewest texture repeats per metre. Default: not checked.'),
    uvDensityMax: num.min(0).optional().describe('uv: most texture repeats per metre. Default: not checked.'),
    uvOverlap: z.boolean().default(false).describe('uv: also report faces that share texture space (normal for tiling textures).'),
    maxTriangles: num.min(0).default(100_000).describe('budget: most triangles of a model.'),
    maxMaterials: num.min(0).default(32).describe('budget: most materials of a model.'),
    maxObjects: num.min(0).default(500).describe('budget: most objects of a model.'),
    minSize: num.min(0).default(0.005).describe('size: the longest side is at least this (m).'),
    maxSize: num.min(0).default(500).describe('size: the longest side is at most this (m).'),
    origin: z.enum(['bottom', 'center', 'hinge', 'any']).default('bottom').describe('origin: where the origin belongs: at the height of the lowest point, in the middle, on an upright edge (doors), or anywhere.'),
    originTolerance: num.min(0).default(50).describe('origin: how far off it may be (mm).'),
    materials: z.array(z.string().min(1)).max(5000).optional().describe('naming: the allowed material names; * and ? are wildcards. Default: names are not checked.'),
  })
  .strict();
export type CheckLimits = z.infer<typeof limitsSchema>;

export const defaultLimits: CheckLimits = limitsSchema.parse({});

export interface CheckOptions {
  rules: readonly CheckRule[];
  limits: CheckLimits;
  /** Only compare different models with each other (several models placed together). */
  between?: boolean;
  /** Triangles kept per finding. */
  triangles?: number;
  /** The work of a rule stops after this many milliseconds; it is then listed as incomplete. */
  timeLimit?: number;
}
