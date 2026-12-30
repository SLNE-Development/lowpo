// Vertex colours: `PolyMesh.colors`, r, g, b, a per face corner like UVs. Values are LINEAR (as glTF's COLOR_0) and
// multiply the material's base colour and opacity; commands and files that speak of "#rrggbb" mean sRGB. DOM-free.
import type { PolyMesh } from '../types';

export type CornerColors = readonly (readonly number[])[];
export type Rgba = readonly [number, number, number, number];

/** Colours are kept in steps of 1 / 65535, which is what a project file stores: saving changes nothing. */
const STEPS = 65535;
export const colorStep = (x: number): number => Math.round(Math.min(1, Math.max(0, Number.isFinite(x) ? x : 0)) * STEPS) / STEPS;

export const srgbToLinear = (c: number): number => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
export const linearToSrgb = (c: number): number => (c <= 0.0031308 ? c * 12.92 : 1.055 * c ** (1 / 2.4) - 0.055);

/** "#rrggbb" (sRGB) as linear r, g, b with an alpha. */
export function linearColor(hex: string, alpha = 1): Rgba {
  const n = parseInt(hex.slice(1), 16);
  const part = (shift: number) => colorStep(srgbToLinear(((n >> shift) & 255) / 255));
  return [part(16), part(8), part(0), colorStep(alpha)];
}

/** Linear r, g, b as "#rrggbb" (sRGB). */
export function hexOfLinear(color: readonly number[]): string {
  const part = (i: number) =>
    Math.round(linearToSrgb(Math.min(1, Math.max(0, color[i]))) * 255)
      .toString(16)
      .padStart(2, '0');
  return `#${part(0)}${part(1)}${part(2)}`;
}

/** One colour on every corner of a face. */
export function facedColor(corners: number, color: readonly number[]): number[] {
  const out: number[] = [];
  for (let c = 0; c < corners; c++) out.push(color[0], color[1], color[2], color[3]);
  return out;
}

export const whiteColors = (mesh: Pick<PolyMesh, 'faces'>): CornerColors => mesh.faces.map((face) => new Array<number>(face.length * 4).fill(1));

export const isWhite = (colors: CornerColors): boolean => colors.every((face) => face.every((x) => x === 1));

/** `mesh` with these colours; undefined takes them away. */
export function withColors(mesh: PolyMesh, colors: CornerColors | undefined): PolyMesh {
  if (colors) return { ...mesh, colors };
  if (!mesh.colors) return mesh;
  const { colors: _old, ...rest } = mesh;
  return rest;
}

/** Corner data (`width` numbers per corner) of a face whose loop is turned round; `keepFirst` leaves the first corner in front. */
export function turnedCorners(values: readonly number[], width: number, keepFirst: boolean): number[] {
  const count = values.length / width;
  const out: number[] = [];
  for (let c = 0; c < count; c++) {
    const from = (keepFirst ? (count - c) % count : count - 1 - c) * width;
    for (let k = 0; k < width; k++) out.push(values[from + k]);
  }
  return out;
}

/** `{ colors }` for a mesh all of whose faces were turned round, or nothing. */
export const turnedColors = (mesh: PolyMesh, keepFirst: boolean): { colors?: CornerColors } => (mesh.colors ? { colors: mesh.colors.map((face) => turnedCorners(face, 4, keepFirst)) } : {});
