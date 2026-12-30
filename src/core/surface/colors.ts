// Changing vertex colours: fills, brush strokes, gradients and ambient occlusion in the corners. DOM-free.
import { Bvh } from '../../bake/bvh';
import { openness } from '../../bake/occlusion';
import { hammersley } from '../../bake/sampling';
import { colorStep, whiteColors, type Rgba } from '../mesh/cornerColors';
import type { PolyMesh, Vec3 } from '../types';
import { pointOf, type WorldMesh } from './common';

export const colorBlends = ['replace', 'multiply', 'add'] as const;
export type ColorBlend = (typeof colorBlends)[number];

function blended(old: readonly number[], at: number, color: readonly number[], blend: ColorBlend, weight: number, out: number[]): void {
  for (let k = 0; k < 4; k++) {
    const was = old[at + k];
    // Alpha is set, never added up: adding light must not change what shows through.
    const full = blend === 'multiply' ? was * color[k] : blend === 'add' && k < 3 ? was + color[k] : color[k];
    out.push(colorStep(was + (full - was) * weight));
  }
}

/** `mesh` with `color(face, corner)` blended in at weight 0..1 (null = leave the corner alone). Counts the corners that changed. */
export function blendColors(
  mesh: PolyMesh,
  faces: readonly number[],
  blend: ColorBlend,
  color: (face: number, corner: number) => { color: readonly number[]; weight: number } | null,
): { mesh: PolyMesh; changed: number } {
  const old = mesh.colors ?? whiteColors(mesh);
  const next = [...old];
  let changed = 0;
  for (const f of faces) {
    const out: number[] = [];
    for (let c = 0; c < mesh.faces[f].length; c++) {
      const value = color(f, c);
      if (value && value.weight > 0) blended(old[f], c * 4, value.color, blend, Math.min(1, value.weight), out);
      else out.push(...old[f].slice(c * 4, c * 4 + 4));
      if (out.slice(c * 4).some((x, k) => x !== old[f][c * 4 + k])) changed++;
    }
    next[f] = out;
  }
  return changed > 0 || !mesh.colors ? { mesh: { ...mesh, colors: next }, changed } : { mesh, changed };
}

export interface BrushStroke {
  center: Vec3;
  radius: number;
  color: Rgba;
  strength: number;
  /** 0 = hard edge, 1 = fades out from the centre. */
  softness: number;
}

/** Weight of a stroke at a point in world space. */
export function strokeWeight(stroke: BrushStroke, point: Vec3): number {
  const d = Math.hypot(point[0] - stroke.center[0], point[1] - stroke.center[1], point[2] - stroke.center[2]) / stroke.radius;
  if (d > 1) return 0;
  const hard = 1 - stroke.softness;
  if (d <= hard) return stroke.strength;
  const t = (1 - d) / stroke.softness;
  return stroke.strength * t * t * (3 - 2 * t);
}

export interface OcclusionOptions {
  samples: number;
  distance: number;
  /** Corners of one vertex share their value where their faces meet at less than 60 degrees. */
  smooth: boolean;
  /** Shifts the ray pattern, so that several objects do not repeat it. */
  seed: number;
}

/**
 * How open every face corner is (1 = nothing around it), against the triangles in `bvh`. The rays start a little inside
 * the face, so that a corner in a crease sees the other face instead of lying on it.
 */
export async function cornerOpenness(w: WorldMesh, bvh: Bvh, options: OcclusionOptions, pause: () => Promise<void> | void): Promise<number[][]> {
  const points = hammersley(options.samples);
  const { mesh } = w;
  const values: number[][] = [];
  let index = options.seed;
  for (let f = 0; f < mesh.faces.length; f++) {
    const face = mesh.faces[f];
    const n = w.normals[f];
    const centre: Vec3 = [0, 0, 0];
    for (const v of face) for (let k = 0; k < 3; k++) centre[k] += w.positions[v * 3 + k] / face.length;
    values.push(
      face.map((v) => {
        const p = pointOf(w, v);
        index++;
        if (w.areas[f] === 0) return 1;
        const at = p.map((x, k) => x + (centre[k] - x) * 0.02 + n[k] * options.distance * 1e-4);
        return openness(bvh, points, at[0], at[1], at[2], n[0], n[1], n[2], n[0], n[1], n[2], options.distance, index);
      }),
    );
    await pause();
  }
  return options.smooth ? smoothed(w, values) : values;
}

function smoothed(w: WorldMesh, values: readonly number[][]): number[][] {
  const corners = new Map<number, [face: number, corner: number][]>();
  w.mesh.faces.forEach((face, f) => face.forEach((v, c) => (corners.get(v) ?? corners.set(v, []).get(v)!).push([f, c])));
  return w.mesh.faces.map((face, f) =>
    face.map((v) => {
      const n = w.normals[f];
      let sum = 0;
      let weight = 0;
      for (const [g, c] of corners.get(v)!) {
        const m = w.normals[g];
        if (g !== f && n[0] * m[0] + n[1] * m[1] + n[2] * m[2] < 0.5) continue;
        const a = w.areas[g] || 1e-12;
        sum += values[g][c] * a;
        weight += a;
      }
      return sum / weight;
    }),
  );
}
