// Colours that show a measure of each triangle instead of its material, with the legend that explains them. DOM-free.
import type { Heatmap, Legend } from './service';
import { areaVector, triangleArea, type ModelSoup } from './soup';

export interface HeatmapColors {
  /** Per triangle r, g, b (0..255, sRGB). `facing` colours by side of the face instead: see `FACING`. */
  colors: Uint8Array;
  legend: Legend;
  /** Ends of the scale that was used, to pass on to pictures that should be comparable. */
  range?: [number, number];
}

/** Colours of the front and the back of faces. */
export const FACING = { front: '#3f7fd6', back: '#e0201b' } as const;
const NONE = '#6b7075';

/** The world axis a face looks along: +X, -X, +Y, -Y, +Z, -Z. */
const AXES = [
  ['+X', '#e5484d'],
  ['-X', '#7d2529'],
  ['+Y', '#4cc265'],
  ['-Y', '#1f6331'],
  ['+Z', '#4b8df8'],
  ['-Z', '#1f3f86'],
] as const;

const CATEGORIES = ['#4e9ae8', '#f0913a', '#59b567', '#e0575b', '#a779d6', '#c9a227', '#36b5b0', '#e67fb5', '#9a7b5c', '#8fae3a', '#6d7ddb', '#d9d4c5'];
/** Most materials a legend names. */
export const MAX_LEGEND = 24;

const VIRIDIS = ['#440154', '#3b528b', '#21918c', '#5ec962', '#fde725'].map(parseHex);

export function parseHex(hex: string): [number, number, number] {
  const n = parseInt(hex.slice(1), 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}
const toHex = (rgb: readonly number[]) => `#${rgb.map((v) => Math.round(v).toString(16).padStart(2, '0')).join('')}`;

/** The colour at `t` (0..1) of the scale dark violet - blue - green - yellow. */
export function scaleColor(t: number): [number, number, number] {
  const x = Math.min(1, Math.max(0, t)) * (VIRIDIS.length - 1);
  const i = Math.min(VIRIDIS.length - 2, Math.floor(x));
  const f = x - i;
  return [0, 1, 2].map((c) => VIRIDIS[i][c] + (VIRIDIS[i + 1][c] - VIRIDIS[i][c]) * f) as [number, number, number];
}

/** A colour of its own for the n-th category. */
export function categoryColor(index: number): string {
  if (index < CATEGORIES.length) return CATEGORIES[index];
  // Hues a golden angle apart, lighter and darker in turn.
  const hue = (index * 137.508) % 360;
  const light = index % 2 ? 0.42 : 0.66;
  const a = 0.6 * Math.min(light, 1 - light);
  const channel = (n: number) => {
    const k = (n + hue / 30) % 12;
    return (light - a * Math.max(-1, Math.min(k - 3, 9 - k, 1))) * 255;
  };
  return toHex([channel(0), channel(8), channel(4)]);
}

/** Texture pixels per metre of each triangle, NaN where there is no texture or no UVs. */
export function texelDensity(soup: ModelSoup): Float64Array {
  const sizes = soup.surfaces.map((surface) => {
    const texture = surface.texture ?? (surface.material?.maps.baseColor !== undefined ? soup.textures[surface.material.maps.baseColor] : undefined);
    return texture ? texture.width * texture.height : 0;
  });
  const out = new Float64Array(soup.count);
  for (let t = 0; t < soup.count; t++) {
    const pixels = sizes[soup.surface[t]];
    const area = triangleArea(soup.positions, t);
    if (!pixels || !soup.hasUv[t] || area < 1e-12) {
      out[t] = NaN;
      continue;
    }
    const [u0, v0, u1, v1, u2, v2] = soup.uvs.subarray(t * 6, t * 6 + 6);
    const uvArea = Math.abs((u1 - u0) * (v2 - v0) - (u2 - u0) * (v1 - v0)) / 2;
    out[t] = Math.sqrt((uvArea * pixels) / area);
  }
  return out;
}

/** Triangles per m² around each triangle (its own density), NaN for triangles without area. */
export function triangleDensity(soup: ModelSoup): Float64Array {
  const out = new Float64Array(soup.count);
  for (let t = 0; t < soup.count; t++) {
    const area = triangleArea(soup.positions, t);
    out[t] = area < 1e-12 ? NaN : 1 / area;
  }
  return out;
}

/** Three significant digits, thousands as k. */
export function shortNumber(v: number): string {
  if (v >= 1e6) return `${Number((v / 1e6).toPrecision(3))}M`;
  if (v >= 1e4) return `${Number((v / 1e3).toPrecision(3))}k`;
  return String(Number(v.toPrecision(3)));
}

function sequential(values: Float64Array, title: string, unit: string, missing: string, range?: readonly [number, number]): HeatmapColors {
  const known = [...values].filter((v) => v > 0).sort((a, b) => a - b);
  let ends: [number, number];
  if (range) {
    ends = [range[0], range[1]];
    if (!(ends[0] > 0 && ends[1] > ends[0])) throw new Error('heatmapRange must be [low, high] with 0 < low < high');
  } else if (known.length === 0) ends = [1, 10];
  else {
    // The outermost 2 % would stretch the scale until everything else had one colour.
    ends = [known[Math.floor((known.length - 1) * 0.02)], known[Math.ceil((known.length - 1) * 0.98)]];
    if (ends[1] / ends[0] < 1.5) {
      const middle = Math.sqrt(ends[0] * ends[1]);
      ends = [middle / 1.25, middle * 1.25];
    }
  }
  const low = Math.log(ends[0]);
  const span = Math.log(ends[1]) - low;
  const colors = new Uint8Array(values.length * 3);
  const none = parseHex(NONE);
  let gaps = false;
  values.forEach((v, t) => {
    if (Number.isNaN(v)) gaps = true;
    colors.set(Number.isNaN(v) ? none : scaleColor(v > 0 ? (Math.log(v) - low) / span : 0), t * 3);
  });
  const steps = 5;
  const entries = Array.from({ length: steps }, (_, i) => {
    const t = i / (steps - 1);
    return { color: toHex(scaleColor(t)), label: `${shortNumber(Math.exp(low + span * t))} ${unit}` };
  });
  // A scale that no face is on would only mislead.
  if (known.length === 0) entries.length = 0;
  if (gaps) entries.push({ color: NONE, label: missing });
  return { colors, legend: { title, entries, scale: true }, range: ends };
}

export function heatmapColors(soup: ModelSoup, kind: Heatmap, range?: readonly [number, number]): HeatmapColors {
  switch (kind) {
    case 'texel_density':
      return sequential(texelDensity(soup), 'Texture density', 'px/m', 'no texture', range);
    case 'triangle_density':
      return sequential(triangleDensity(soup), 'Triangle density', '/m²', 'no area', range);
    case 'facing':
      return {
        colors: new Uint8Array(soup.count * 3).fill(255),
        legend: { title: 'Facing', entries: [{ color: FACING.front, label: 'front' }, { color: FACING.back, label: 'back' }] },
      };
    case 'direction': {
      const colors = new Uint8Array(soup.count * 3);
      const rgb = AXES.map(([, color]) => parseHex(color));
      for (let t = 0; t < soup.count; t++) {
        const n = areaVector(soup.positions, t);
        const size = n.map(Math.abs);
        const axis = size[1] >= size[0] && size[1] >= size[2] ? 1 : size[0] >= size[2] ? 0 : 2;
        colors.set(rgb[axis * 2 + (n[axis] < 0 ? 1 : 0)], t * 3);
      }
      return { colors, legend: { title: 'Direction', entries: AXES.map(([label, color]) => ({ color, label })) } };
    }
    case 'material': {
      const stats = soup.surfaces.map((surface, index) => ({ index, name: surface.texture?.name ?? surface.material?.name ?? 'no material', area: 0, triangles: 0 }));
      for (let t = 0; t < soup.count; t++) {
        stats[soup.surface[t]].area += triangleArea(soup.positions, t);
        stats[soup.surface[t]].triangles++;
      }
      const sorted = stats.sort((a, b) => b.area - a.area || (a.name < b.name ? -1 : 1));
      const rgb: [number, number, number][] = [];
      sorted.forEach((s, rank) => (rgb[s.index] = parseHex(categoryColor(rank))));
      const colors = new Uint8Array(soup.count * 3);
      for (let t = 0; t < soup.count; t++) colors.set(rgb[soup.surface[t]], t * 3);
      const entries = sorted.slice(0, MAX_LEGEND).map((s, rank) => ({ color: categoryColor(rank), label: `${s.name} (${shortNumber(s.area)} m², ${s.triangles})` }));
      if (sorted.length > MAX_LEGEND) entries.push({ color: NONE, label: `+ ${sorted.length - MAX_LEGEND} more` });
      return { colors, legend: { title: 'Material (area, triangles)', entries } };
    }
  }
}
