// How commands take a cross-section or a flat outline: a preset with measures, points, or SVG.
import { z } from 'zod';
import { cleanContour, makeShape, polygonArea, type Shape2D, type Vec2 } from '../mesh/outline2d';
import { anchorProfiles, presetProfiles, presetShape, profileAnchors, svgShapes, type PresetProfile } from '../mesh/profiles2d';
import type { Profile } from '../mesh/sweep';
import type { Services } from '../types';
import { finiteVec2 } from './addShape';

const meters = z.number().positive().finite();
const outline = z.array(finiteVec2).min(3).max(5000);

export const svgFields = {
  path: z.string().min(1).max(1_000_000).optional().describe('SVG path data ("M0 0H10V5Z", curves and arcs included) or the whole text of an SVG file.'),
  file: z.string().min(1).optional().describe('Absolute path of an .svg file.'),
  svgScale: meters.optional().describe('Meters per SVG unit. Default: the size the file states in mm, cm, in or pt, else 0.01 (1 unit = 1 cm).'),
  fitWidth: meters.optional().describe('Scale the drawing to this width in meters instead.'),
  fitHeight: meters.optional().describe('Scale the drawing to this height in meters instead.'),
  tolerance: meters.optional().describe('How far polygons may be off a curve, in meters. Default: 1/500 of the larger side.'),
  fillRule: z.enum(['nonzero', 'evenodd']).default('nonzero').describe('For path data; a file states its own.'),
};

export const profileParam = z
  .object({
    type: z
      .enum(['points', 'line', 'svg', ...presetProfiles])
      .default('points')
      .describe(
        'points = closed outline (points, holes); line = open line of points, which gives a sheet without thickness (or with thickness a wall of that strength); svg = path or file; the rest are ready-made: rect, rounded_rect (radius), circle, pipe (hollow, thickness), half_round, l, u, t, i (thickness), gutter (half round channel, open at the top, thickness), handrail (round top, flat underside), skirting (flat back at the left, upper right edge rounded by radius).',
      ),
    points: z.array(finiteVec2).min(2).max(5000).optional().describe('[x, y] in meters. Seen along the path, x points right and y up.'),
    holes: z.array(outline).max(200).optional().describe('Holes of a points outline.'),
    width: meters.default(0.1),
    height: meters.optional().describe('Default: the width.'),
    thickness: meters.optional().describe('Wall thickness. Default: a tenth of the smaller side; for line: none.'),
    radius: meters.optional().describe('Corner radius. Default: a quarter of the smaller side.'),
    segments: z.number().int().min(3).max(256).default(16).describe('Pieces of a full circle in round presets.'),
    ...svgFields,
    anchor: z.enum(profileAnchors).optional().describe('Which point of the profile\'s bounding box runs along the path. origin = its own 0, 0. Default: origin for points, line and svg, center for the ready-made ones.'),
  })
  .describe('The cross-section.');

export type ProfileParam = z.infer<typeof profileParam>;
type SvgParam = Pick<ProfileParam, 'path' | 'file' | 'svgScale' | 'fitWidth' | 'fitHeight' | 'tolerance' | 'fillRule'>;

/** The shapes of an SVG given as text or as a file. */
export async function readSvg(services: Services, p: SvgParam) {
  if ((p.path === undefined) === (p.file === undefined)) throw new Error('Give either path (SVG path data or text) or file (an .svg file), not both');
  let text = p.path;
  if (p.file !== undefined) {
    if (!services.batch) throw new Error('Files cannot be read here (only in the desktop app); pass the text of the SVG as path');
    if (!/\.svg$/i.test(p.file)) throw new Error(`"${p.file}" is not an .svg file`);
    text = await services.batch.files.readText(p.file);
  }
  return svgShapes(text!, { scale: p.svgScale, width: p.fitWidth, height: p.fitHeight, tolerance: p.tolerance, fillRule: p.fillRule });
}

/** An open line as a wall of even thickness, half of it on each side, with mitred corners. */
export function thickLine(line: readonly Vec2[], thickness: number): Shape2D {
  const points = cleanContour(line, false);
  if (points.length < 2) throw new Error('The line needs at least 2 different points');
  const n = points.length;
  const dir = points.slice(1).map((p, i): Vec2 => {
    const l = Math.hypot(p[0] - points[i][0], p[1] - points[i][1]);
    return [(p[0] - points[i][0]) / l, (p[1] - points[i][1]) / l];
  });
  const side = (s: number) =>
    points.map((p, i): Vec2 => {
      const [a, b] = [dir[Math.max(0, i - 1)], dir[Math.min(n - 2, i)]];
      const [mx, my] = [-(a[1] + b[1]), a[0] + b[0]];
      const length = mx * mx + my * my;
      if (length < 0.05) throw new Error(`The line turns back too sharply at point ${i} for a wall of even thickness`);
      const f = (s * thickness) / length;
      return [p[0] + mx * f, p[1] + my * f];
    });
  return makeShape([...side(-1), ...side(1).reverse()], [], 'The thickened line');
}

/** What the parameters describe: usually one profile, several for an SVG with separate shapes. */
export async function resolveProfile(services: Services, p: ProfileParam): Promise<{ profiles: Profile[]; warnings: string[] }> {
  const unused = (keys: (keyof ProfileParam)[]) => {
    const given = keys.filter((k) => p[k] !== undefined);
    if (given.length > 0) throw new Error(`${given.join(', ')} ${given.length > 1 ? 'do' : 'does'} not belong to a profile of type "${p.type}"`);
  };
  let profiles: Profile[];
  let warnings: string[] = [];
  if (p.type === 'svg') {
    unused(['points', 'holes']);
    const read = await readSvg(services, p);
    profiles = read.shapes.map((shape) => ({ shape }));
    warnings = read.warnings;
  } else {
    unused(['path', 'file']);
    if (p.type === 'points' || p.type === 'line') {
      if (!p.points) throw new Error(`A profile of type "${p.type}" needs points`);
      if (p.type === 'points') profiles = [{ shape: makeShape(p.points, p.holes, 'The profile') }];
      else {
        unused(['holes']);
        const line = cleanContour(p.points, false);
        if (line.length < 2) throw new Error('The line needs at least 2 different points');
        profiles = [p.thickness ? { shape: thickLine(line, p.thickness) } : { line }];
      }
    } else {
      unused(['points', 'holes']);
      const height = p.height ?? p.width;
      const small = Math.min(p.width, height);
      profiles = [{ shape: presetShape(p.type as PresetProfile, { width: p.width, height, thickness: p.thickness ?? small / 10, radius: p.radius ?? small / 4, segments: p.segments }) }];
    }
  }
  const anchor = p.anchor ?? (p.type === 'points' || p.type === 'line' || p.type === 'svg' ? 'origin' : 'center');
  return { profiles: anchorProfiles(profiles, anchor), warnings };
}

/** The outline of a section without holes. */
export async function resolveOutline(services: Services, p: ProfileParam, what: string): Promise<readonly Vec2[]> {
  const { profiles } = await resolveProfile(services, p);
  const [first] = profiles;
  if (profiles.length !== 1 || !('shape' in first) || first.shape.holes.length > 0) throw new Error(`${what} has to be one closed outline without holes`);
  return polygonArea(first.shape.outer) > 0 ? first.shape.outer : [...first.shape.outer].reverse();
}
