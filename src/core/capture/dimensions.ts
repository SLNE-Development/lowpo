// Dimension lines around a model and the figure that gives its scale. DOM-free.
import type { Bounds } from '../bounds';
import { cameraBasis } from '../screenshotViews';
import type { PolyMesh, Vec3 } from '../types';
import { projectPoint, type Camera } from './cameras';

export interface DimensionLine {
  axis: 'x' | 'y' | 'z';
  /** Pixels: the ends of the line, and of the box edge it measures. */
  from: [number, number];
  to: [number, number];
  edgeFrom: [number, number];
  edgeTo: [number, number];
  label: string;
}

/** Distance of a dimension line from the box in the picture. */
const GAP = 16;

/** Metres with as many digits as make sense: 0.045 m, 1.75 m, 23.4 m, 148 m. */
export function metres(v: number): string {
  const digits = v < 0.1 ? 3 : v < 10 ? 2 : v < 100 ? 1 : 0;
  return `${v.toFixed(digits)} m`;
}

/** "12.4 × 6.2 × 8.0 m" (width X, height Y, depth Z). */
export function sizeWords(b: Bounds): string {
  return `${b.min.map((v, i) => metres(b.max[i] - v).slice(0, -2)).join(' × ')} m`;
}

/**
 * For each axis that can be seen in this view one line beside the outline of the box: of the four edges along the axis
 * the one furthest out, bottom and left ones first.
 */
export function dimensionLines(bounds: Bounds, camera: Camera, width: number, height: number): DimensionLine[] {
  const lines: DimensionLine[] = [];
  const centre = projectPoint(bounds.min.map((v, i) => (v + bounds.max[i]) / 2) as Vec3, camera, width, height);
  if (!centre) return lines;
  const { back } = cameraBasis(camera.position, camera.target);
  for (let axis = 0; axis < 3; axis++) {
    const size = bounds.max[axis] - bounds.min[axis];
    // Seen end-on there is nothing to measure, even if perspective leaves a stub.
    if (size < 1e-4 || Math.abs(back[axis]) > 0.92) continue;
    let best: { a: [number, number]; b: [number, number]; normal: [number, number]; score: number } | null = null;
    for (let corner = 0; corner < 4; corner++) {
      const start: Vec3 = [0, 0, 0];
      const others = [0, 1, 2].filter((i) => i !== axis);
      others.forEach((other, bit) => (start[other] = corner & (1 << bit) ? bounds.max[other] : bounds.min[other]));
      start[axis] = bounds.min[axis];
      const end: Vec3 = [...start];
      end[axis] = bounds.max[axis];
      const a = projectPoint(start, camera, width, height);
      const b = projectPoint(end, camera, width, height);
      if (!a || !b) continue;
      const length = Math.hypot(b[0] - a[0], b[1] - a[1]);
      if (length < 24) continue;
      // Across the edge, away from the middle of the box.
      let normal: [number, number] = [-(b[1] - a[1]) / length, (b[0] - a[0]) / length];
      const out = normal[0] * ((a[0] + b[0]) / 2 - centre[0]) + normal[1] * ((a[1] + b[1]) / 2 - centre[1]);
      if (out < 0) normal = [-normal[0], -normal[1]];
      const score = Math.abs(out) + (normal[1] > 0.3 ? 6 : 0) + (normal[0] < -0.3 ? 3 : 0);
      if (!best || score > best.score + 1e-6) best = { a, b, normal, score };
    }
    if (!best) continue;
    const { a, b, normal } = best;
    const shift = (p: [number, number]): [number, number] => [p[0] + normal[0] * GAP, p[1] + normal[1] * GAP];
    lines.push({ axis: (['x', 'y', 'z'] as const)[axis], from: shift(a), to: shift(b), edgeFrom: a, edgeTo: b, label: metres(size) });
  }
  return lines;
}

export const FIGURE_HEIGHT = 1.75;

/** Eight-sided tube through rings of [centre x, y, z, radius x, radius z]. */
function tube(rings: readonly (readonly [number, number, number, number, number])[]): PolyMesh {
  const sides = 8;
  const positions: number[] = [];
  const faces: number[][] = [];
  for (const [x, y, z, rx, rz] of rings) {
    for (let i = 0; i < sides; i++) {
      const angle = ((i + 0.5) / sides) * Math.PI * 2;
      positions.push(x + Math.sin(angle) * rx, y, z + Math.cos(angle) * rz);
    }
  }
  for (let r = 0; r + 1 < rings.length; r++) {
    for (let i = 0; i < sides; i++) {
      const j = (i + 1) % sides;
      faces.push([r * sides + i, r * sides + j, (r + 1) * sides + j, (r + 1) * sides + i]);
    }
  }
  const ring = [...Array(sides).keys()];
  faces.push([...ring].reverse(), ring.map((i) => i + (rings.length - 1) * sides));
  return { positions, faces };
}

/** A standing figure 1.75 m tall, its feet on y = 0, looking along +Z. */
export function figureMeshes(): PolyMesh[] {
  const leg = (x: number) => tube([[x, 0, 0.03, 0.055, 0.12], [x, 0.07, 0, 0.05, 0.06], [x, 0.48, 0, 0.06, 0.065], [x, 0.86, 0, 0.085, 0.09]]);
  const arm = (s: number) => tube([[s * 0.27, 0.74, 0.02, 0.035, 0.04], [s * 0.25, 1.05, 0, 0.04, 0.045], [s * 0.21, 1.42, 0, 0.055, 0.06]]);
  return [
    leg(-0.1),
    leg(0.1),
    tube([[0, 0.84, 0, 0.17, 0.11], [0, 1.08, 0, 0.145, 0.095], [0, 1.36, 0, 0.19, 0.115], [0, 1.47, 0, 0.12, 0.08], [0, 1.53, 0, 0.055, 0.055]]),
    tube([[0, 1.51, 0, 0.05, 0.055], [0, 1.57, 0.01, 0.075, 0.09], [0, 1.66, 0.01, 0.08, 0.1], [0, 1.72, 0, 0.06, 0.075], [0, FIGURE_HEIGHT, 0, 0.02, 0.025]]),
    arm(-1),
    arm(1),
  ];
}

/** Where the figure stands: on the ground of the model, beside its front right corner. */
export function figurePlace(bounds: Bounds): { position: Vec3; bounds: Bounds } {
  const x = bounds.max[0] + 0.5 + Math.min(1, (bounds.max[0] - bounds.min[0]) * 0.05);
  const z = bounds.max[2] - Math.min(0.3, (bounds.max[2] - bounds.min[2]) / 2);
  const y = bounds.min[1];
  return { position: [x, y, z], bounds: { min: [x - 0.31, y, z - 0.12], max: [x + 0.31, y + FIGURE_HEIGHT, z + 0.15] } };
}
