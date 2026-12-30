// Cross-sections: ready-made ones with their usual measures, free outlines, and outlines from SVG. DOM-free.
import { initManifold, manifoldModule } from '../modifiers/boolean';
import { arcPoints, circlePoints, cleanContour, contourCrossing, makeShape, nestContours, pointInPolygon, polygonArea, rectPoints, roundRectPoints, type FillRule, type Shape2D, type Vec2 } from './outline2d';
import { flattenPath, isSvgDocument, MAX_SVG_TEXT, parseSvg, type SvgDrawing, type SvgOutline } from './svg';
import type { Profile } from './sweep';

export const presetProfiles = ['rect', 'rounded_rect', 'circle', 'pipe', 'half_round', 'l', 'u', 't', 'i', 'gutter', 'handrail', 'skirting'] as const;
export type PresetProfile = (typeof presetProfiles)[number];

export interface PresetMeasures {
  width: number;
  height: number;
  /** Wall thickness of hollow and angled sections. */
  thickness: number;
  radius: number;
  /** Pieces of a full circle. */
  segments: number;
}

/** Lower left corner of the bounding box at the origin, then centred by the anchor. */
export function presetShape(type: PresetProfile, m: PresetMeasures): Shape2D {
  const { width: w, height: h, thickness: t, radius: r } = m;
  const quarter = Math.max(1, Math.round(m.segments / 4));
  const thin = (limit: number, what: string) => {
    if (!(t < limit)) throw new Error(`thickness (${t}) must be smaller than ${what} (${limit}) for the profile "${type}"`);
  };
  const plain = (outer: readonly Vec2[], holes: readonly (readonly Vec2[])[] = []) => makeShape(outer, holes, 'The profile');
  switch (type) {
    case 'rect':
      return plain(rectPoints(0, 0, w, h));
    case 'rounded_rect':
      return plain(roundRectPoints(0, 0, w, h, r, quarter));
    case 'circle':
      return plain(arcPoints(w / 2, h / 2, w / 2, h / 2, 0, 2 * Math.PI, Math.max(3, m.segments)).slice(0, -1));
    case 'pipe':
      thin(Math.min(w, h) / 2, 'half of the width and height');
      return plain(circleOf(w, h, 0, m.segments), [circleOf(w, h, t, m.segments)]);
    case 'half_round':
      // Flat underneath, a half ellipse above.
      return plain(arcPoints(w / 2, 0, w / 2, h, 0, Math.PI, Math.max(2, quarter * 2)));
    case 'l':
      thin(Math.min(w, h), 'the width and height');
      return plain([[0, 0], [w, 0], [w, t], [t, t], [t, h], [0, h]]);
    case 'u':
      thin(Math.min(w / 2, h), 'half of the width and the height');
      return plain([[0, 0], [w, 0], [w, h], [w - t, h], [w - t, t], [t, t], [t, h], [0, h]]);
    case 't':
      thin(Math.min(w, h), 'the width and height');
      return plain([[(w - t) / 2, 0], [(w + t) / 2, 0], [(w + t) / 2, h - t], [w, h - t], [w, h], [0, h], [0, h - t], [(w - t) / 2, h - t]]);
    case 'i':
      thin(Math.min(w, h / 2), 'the width and half of the height');
      return plain([[0, 0], [w, 0], [w, t], [(w + t) / 2, t], [(w + t) / 2, h - t], [w, h - t], [w, h], [0, h], [0, h - t], [(w - t) / 2, h - t], [(w - t) / 2, t], [0, t]]);
    case 'gutter': {
      // An open half round channel.
      thin(Math.min(w / 2, h), 'half of the width and the height');
      const steps = Math.max(2, quarter * 2);
      return plain([...arcPoints(w / 2, h, w / 2, h, Math.PI, 2 * Math.PI, steps), ...arcPoints(w / 2, h, w / 2 - t, h - t, 2 * Math.PI, Math.PI, steps)]);
    }
    case 'handrail': {
      // Round on top, straight sides and a flat underside.
      const top = Math.min(w / 2, h);
      return plain([[0, 0], [w, 0], ...arcPoints(w / 2, h - top, w / 2, top, 0, Math.PI, Math.max(2, quarter * 2))]);
    }
    case 'skirting': {
      // Flat back at x = 0; the upper front edge is rounded.
      const c = Math.min(r, w, h);
      return plain([[0, 0], [w, 0], ...arcPoints(w - c, h - c, c, c, 0, Math.PI / 2, quarter), [0, h]]);
    }
  }
}

const circleOf = (w: number, h: number, inset: number, segments: number) => circlePoints(1, Math.max(3, segments)).map(([x, y]): Vec2 => [w / 2 + x * (w / 2 - inset), h / 2 + y * (h / 2 - inset)]);

export const profileAnchors = ['origin', 'center', 'top', 'bottom', 'left', 'right', 'top_left', 'top_right', 'bottom_left', 'bottom_right'] as const;
export type ProfileAnchor = (typeof profileAnchors)[number];

const pointsOf = (p: Profile): readonly Vec2[] => ('line' in p ? p.line : p.shape.outer);

const mapProfile = (p: Profile, f: (v: Vec2) => Vec2): Profile =>
  'line' in p ? { line: p.line.map(f) } : { shape: { outer: p.shape.outer.map(f), holes: p.shape.holes.map((h) => h.map(f)) } };

/** Moves the profiles together so that the anchor of their common bounding box lies at 0, 0. */
export function anchorProfiles(profiles: readonly Profile[], anchor: ProfileAnchor): Profile[] {
  if (anchor === 'origin') return [...profiles];
  const all = profiles.flatMap(pointsOf);
  const [x0, x1] = [Math.min(...all.map((p) => p[0])), Math.max(...all.map((p) => p[0]))];
  const [y0, y1] = [Math.min(...all.map((p) => p[1])), Math.max(...all.map((p) => p[1]))];
  const x = anchor.includes('left') ? x0 : anchor.includes('right') ? x1 : (x0 + x1) / 2;
  const y = anchor.includes('top') ? y1 : anchor.includes('bottom') ? y0 : (y0 + y1) / 2;
  return profiles.map((p) => mapProfile(p, ([px, py]) => [px - x, py - y]));
}

// ---- SVG -----------------------------------------------------------------------------------------

export interface SvgOptions {
  /** Meters per user unit. Default: the physical size the file states, else 0.01. */
  scale?: number;
  /** Fit the drawing to this width or height in meters instead (keeps the proportions). */
  width?: number;
  height?: number;
  /** How far a polygon may be off its curve, in meters. Default: 1/500 of the larger side. */
  tolerance?: number;
  /** For path data; files say it themselves. */
  fillRule?: FillRule;
}

export interface SvgShapes {
  shapes: Shape2D[];
  scale: number;
  warnings: string[];
}

/**
 * The filled areas of an SVG file or of path data ("M0 0L10 0..."), in meters with y up. The drawing's origin stays at
 * 0, 0. Outlines that cross or overlap are united first. Needs the geometry engine for that (loaded here).
 */
export async function svgShapes(text: string, options: SvgOptions = {}): Promise<SvgShapes> {
  if (text.length > MAX_SVG_TEXT) throw new Error(`The SVG text is larger than ${MAX_SVG_TEXT / 1e6} MB`);
  const read = (tolerance: number): SvgDrawing =>
    isSvgDocument(text)
      ? parseSvg(text, tolerance)
      : { outlines: [{ contours: flattenPath(text, tolerance).map((s) => s.points), rule: options.fillRule ?? 'nonzero' }], metersPerUnit: null, skipped: [] };
  const sizeOf = (drawing: SvgDrawing) => {
    const box = [Infinity, Infinity, -Infinity, -Infinity];
    for (const outline of drawing.outlines) for (const contour of outline.contours) for (const [x, y] of contour) {
      box[0] = Math.min(box[0], x);
      box[1] = Math.min(box[1], y);
      box[2] = Math.max(box[2], x);
      box[3] = Math.max(box[3], y);
    }
    return { width: box[2] - box[0], height: box[3] - box[1] };
  };
  // A rough reading gives the size the tolerance is measured by.
  const rough = sizeOf(read(1e9));
  const extent = Math.max(rough.width, rough.height);
  if (!(extent > 0)) throw new Error('The SVG has no filled outlines (shapes that only have a stroke have no area)');
  const guess = options.width ? options.width / (rough.width || extent) : options.height ? options.height / (rough.height || extent) : null;
  const factor = options.scale ?? guess;
  const units = options.tolerance !== undefined ? options.tolerance / (factor ?? read(1e9).metersPerUnit ?? 0.01) : extent / 500;
  const drawing = read(units);
  const size = sizeOf(drawing);
  const scale = options.width ? options.width / size.width : options.height ? options.height / size.height : (options.scale ?? drawing.metersPerUnit ?? 0.01);
  if (!Number.isFinite(scale) || !(scale > 0)) throw new Error('The SVG drawing has no width or height to fit');
  const outlines = drawing.outlines
    .map((o): SvgOutline => ({ rule: o.rule, contours: o.contours.map((c) => cleanContour(c.map(([x, y]): Vec2 => [x * scale, -y * scale]))).filter((c) => c.length >= 3 && Math.abs(polygonArea(c)) > 1e-14) }))
    .filter((o) => o.contours.length > 0);
  if (outlines.length === 0) throw new Error('The SVG has no filled outlines that enclose an area');
  const contours = outlines.flatMap((o) => o.contours);
  let shapes: Shape2D[];
  if (contourCrossing(contours) === null) {
    shapes = outlines.flatMap((o) => nestContours(o.contours, o.rule));
    // A drawn shape on top of another one is part of it.
    const covers = (a: Shape2D, b: Shape2D) => pointInPolygon(b.outer[0], a.outer) && !a.holes.some((hole) => pointInPolygon(b.outer[0], hole));
    if (outlines.length > 1 && shapes.some((a, i) => shapes.some((b, k) => i !== k && covers(a, b)))) shapes = await united(outlines);
  } else shapes = await united(outlines);
  if (shapes.length === 0) throw new Error('The SVG has no filled outlines that enclose an area');
  return { shapes, scale, warnings: drawing.skipped.length > 0 ? [`Not read from the SVG: ${drawing.skipped.join(', ')}`] : [] };
}

/** Everything the outlines fill, as shapes that do not overlap. */
async function united(outlines: readonly SvgOutline[]): Promise<Shape2D[]> {
  await initManifold();
  const { CrossSection } = manifoldModule();
  const parts = outlines.map((o) => CrossSection[o.rule === 'evenodd' ? 'evenOdd' : 'nonZero'](o.contours.map((c) => c.map((p): [number, number] => [p[0], p[1]]))));
  const all = CrossSection.union(parts);
  const polygons = all.toPolygons() as [number, number][][];
  for (const part of [...parts, all]) part.delete();
  return nestContours(polygons.map((p) => cleanContour(p)), 'nonzero');
}
