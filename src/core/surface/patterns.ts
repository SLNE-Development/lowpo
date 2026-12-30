// Computed surfaces that tile: wood, brick, plaster, asphalt, fabric, metal, rust. Colour, height, roughness and metal
// come from one and the same description, so the maps match. Deterministic (seed) and DOM-free.
import { hash32 } from '../../bake/sampling';
import { linearToSrgb, linearColor } from '../mesh/cornerColors';
import { newImage, type Image } from './common';

export const patternKinds = ['wood', 'brick', 'plaster', 'asphalt', 'fabric', 'metal', 'rust'] as const;
export type PatternKind = (typeof patternKinds)[number];

export interface PatternOptions {
  kind: PatternKind;
  size: number;
  seed: number;
  /** Whole number: how many times as many bricks, boards, threads ... on one tile. */
  density: number;
  /** Colours in the order of `patternDefaults`; missing ones take the default. */
  colors: readonly string[];
  /** 0 = even colours, 1 = as uneven as usual, 2 = twice that. */
  variation: number;
  /** Factor on the relief of the normal map. */
  relief: number;
}

export const patternDefaults: Record<PatternKind, { colors: readonly string[]; names: readonly string[]; meters: number }> = {
  wood: { colors: ['#9a6b3f', '#5b3a1e'], names: ['wood', 'grain and gaps'], meters: 0.6 },
  brick: { colors: ['#97442f', '#b3aa9c'], names: ['brick', 'mortar'], meters: 1 },
  plaster: { colors: ['#d8d0c0', '#b8ae9b'], names: ['plaster', 'hollows'], meters: 1 },
  asphalt: { colors: ['#3a3a3c', '#77757a'], names: ['tar', 'stones'], meters: 0.5 },
  fabric: { colors: ['#5a6d8c', '#40506b'], names: ['warp', 'weft'], meters: 0.05 },
  metal: { colors: ['#b4b8bc', '#8a8f94'], names: ['metal', 'scratches'], meters: 0.5 },
  rust: { colors: ['#8b9096', '#7a3c1a', '#b5652b'], names: ['metal', 'dark rust', 'light rust'], meters: 1 },
};

/** Smooth noise -1..1 on a lattice of px x py cells per tile, repeating with the tile. u, v in tiles. */
function noise(u: number, v: number, px: number, py: number, seed: number): number {
  const [x, y] = [u * px, v * py];
  const [ix, iy] = [Math.floor(x), Math.floor(y)];
  const [fx, fy] = [x - ix, y - iy];
  const corner = (cx: number, cy: number) => {
    const h = hash32(hash32(hash32(seed) + (((cx % px) + px) % px)) ^ (((cy % py) + py) % py));
    const angle = (h / 4294967296) * 2 * Math.PI;
    return Math.cos(angle) * (x - cx) + Math.sin(angle) * (y - cy);
  };
  const fade = (t: number) => t * t * t * (t * (t * 6 - 15) + 10);
  const [a, b] = [fade(fx), fade(fy)];
  const top = corner(ix, iy) * (1 - a) + corner(ix + 1, iy) * a;
  const bottom = corner(ix, iy + 1) * (1 - a) + corner(ix + 1, iy + 1) * a;
  return Math.max(-1, Math.min(1, (top * (1 - b) + bottom * b) * 1.5));
}

function fractal(u: number, v: number, px: number, py: number, octaves: number, seed: number): number {
  let [sum, weight, total] = [0, 1, 0];
  for (let o = 0; o < octaves; o++) {
    sum += noise(u, v, px << o, py << o, seed + o * 101) * weight;
    total += weight;
    weight *= 0.5;
  }
  return sum / total;
}

/** 0..1, the same for the same numbers. */
const chance = (a: number, b: number, seed: number) => hash32(hash32(hash32(seed) + a) ^ b) / 4294967296;
const clamp = (x: number, low = 0, high = 1) => Math.min(high, Math.max(low, x));
const smooth = (from: number, to: number, x: number) => {
  const t = clamp((x - from) / (to - from));
  return t * t * (3 - 2 * t);
};
const wrap = (n: number, count: number) => ((n % count) + count) % count;

/** Distances to the nearest and second nearest of one random point per cell (in cells), and a number of the nearest. */
function cells(u: number, v: number, count: number, seed: number): { first: number; second: number; id: number } {
  const [x, y] = [u * count, v * count];
  const [ix, iy] = [Math.floor(x), Math.floor(y)];
  let [first, second, id] = [Infinity, Infinity, 0];
  for (let dy = -1; dy <= 1; dy++) {
    for (let dx = -1; dx <= 1; dx++) {
      const [cx, cy] = [wrap(ix + dx, count), wrap(iy + dy, count)];
      const distance = Math.hypot(ix + dx + chance(cx, cy, seed) - x, iy + dy + chance(cx, cy, seed + 7) - y);
      if (distance < first) [second, first, id] = [first, distance, chance(cx, cy, seed + 13)];
      else if (distance < second) second = distance;
    }
  }
  return { first, second, id };
}

interface Point {
  /** Linear r, g, b. */
  color: number[];
  /** Meters. */
  height: number;
  roughness: number;
  metallic: number;
}

type Shader = (u: number, v: number) => Point;

const mix = (a: readonly number[], b: readonly number[], t: number) => [0, 1, 2].map((k) => a[k] + (b[k] - a[k]) * t);
const shade = (c: readonly number[], factor: number) => c.map((x) => clamp(x * factor));

/** What is at u, v (0..1, v down) of a tile that is `meters` wide. */
function shader(o: PatternOptions): Shader {
  const { density: n, seed, variation: vary } = o;
  const [a, b, c] = patternDefaults[o.kind].colors.map((color, i) => linearColor(o.colors[i] ?? color));
  const texel = 1 / o.size;
  switch (o.kind) {
    case 'wood': {
      const boards = 4 * n;
      return (u, v) => {
        const row = Math.floor(v * boards);
        const across = v * boards - row;
        // Every board is another piece of the tree and starts elsewhere.
        const own = Math.floor(chance(row, 1, seed) * 1e6);
        const start = chance(row, 2, seed);
        const along = wrap(u - start, 1);
        // Growth rings: lines along the board that wander and crowd.
        const wander = noise(u, v, 3, boards, seed + own) * 0.5 + noise(u, v, 8, boards * 2, seed + own + 3) * 0.15;
        const rings = Math.abs(Math.sin((across * (3 + chance(row, 3, seed) * 3) + wander * 1.6 + chance(row, 4, seed)) * Math.PI));
        const fibre = fractal(u, v, 6, boards * 24, 3, seed + own + 11);
        const grain = clamp(0.5 * (1 - rings) ** 2 + 0.28 + fibre * 0.5);
        // Gaps between the boards and at their ends, at least a texel wide.
        const gap = Math.max(0.018, 0.75 * texel * boards);
        const end = Math.max(0.0035 / n, 0.75 * texel);
        const inside = smooth(0, gap, Math.min(across, 1 - across)) * smooth(0, end, Math.min(along, 1 - along));
        const tone = 1 + (chance(row, 5, seed) - 0.5) * 0.45 * vary;
        const wood = shade(mix(a, b, grain * 0.75), tone);
        return { color: mix(shade(b, 0.25), wood, inside), height: (inside - 1) * 0.002 - grain * 0.00025, roughness: clamp(0.55 + grain * 0.2 + (1 - inside) * 0.25), metallic: 0 };
      };
    }
    case 'brick': {
      const [columns, rows] = [4 * n, 8 * n];
      // Joint: 1 cm of a brick of 25 x 12.5 cm.
      const [jx, jy] = [0.02, 0.04];
      return (u, v) => {
        const row = Math.floor(v * rows);
        const x = u * columns + (row % 2) * 0.5;
        const column = wrap(Math.floor(x), columns);
        const [fx, fy] = [x - Math.floor(x), v * rows - row];
        const rough = fractal(u, v, columns * 4, rows * 2, 4, seed);
        // Distance from the joint, with worn, uneven edges.
        const edge = Math.min((Math.min(fx, 1 - fx) - jx) * 2, Math.min(fy, 1 - fy) - jy) + rough * 0.012;
        const brick = smooth(-0.5 * texel * rows, Math.max(0.035, 1.5 * texel * rows), edge);
        const tone = 1 + (chance(row, column, seed) - 0.5) * 0.7 * vary + rough * 0.25 * vary;
        const mortar = shade(b, 1 + fractal(u, v, columns * 8, rows * 4, 3, seed + 5) * 0.2 * vary);
        const tilt = (chance(row, column, seed + 3) - 0.5) * 0.0015;
        return { color: mix(mortar, shade(a, tone), brick), height: brick * (0.007 + tilt) + rough * 0.0008, roughness: clamp(0.9 - brick * 0.1 + rough * 0.06), metallic: 0 };
      };
    }
    case 'plaster':
      return (u, v) => {
        const broad = fractal(u, v, 3 * n, 3 * n, 4, seed);
        const fine = fractal(u, v, 40 * n, 40 * n, 3, seed + 31);
        const stroke = fractal(u + noise(u, v, 4 * n, 4 * n, seed + 77) * 0.03, v, 8 * n, 24 * n, 3, seed + 61);
        const hollow = clamp(0.4 - broad * 0.8 - fine * 0.25);
        return { color: shade(mix(a, b, hollow * vary), 1 + fine * 0.06 * vary), height: broad * 0.003 + stroke * 0.0025 + fine * 0.0015, roughness: clamp(0.88 + fine * 0.06), metallic: 0 };
      };
    case 'asphalt':
      return (u, v) => {
        const big = cells(u, v, 48 * n, seed);
        const small = cells(u, v, 110 * n, seed + 41);
        const patch = fractal(u, v, 3 * n, 3 * n, 3, seed + 5);
        const stone = big.id > 0.35 ? smooth(0.52, 0.3, big.first) : 0;
        const grit = small.id > 0.5 ? smooth(0.5, 0.3, small.first) : 0;
        const tar = shade(a, 1 + patch * 0.25 * vary);
        const pebble = shade(b, 1 + (big.id - 0.65) * 1.2 * vary);
        return { color: mix(mix(tar, shade(b, 0.7), grit * 0.35), pebble, stone * 0.7), height: stone * 0.0022 + grit * 0.0008 + patch * 0.0006, roughness: clamp(0.93 - stone * 0.12 + patch * 0.04), metallic: 0 };
      };
    case 'fabric': {
      const threads = 32 * n;
      return (u, v) => {
        const [x, y] = [u * threads, v * threads];
        const [ix, iy] = [Math.floor(x), Math.floor(y)];
        const [fx, fy] = [x - ix - 0.5, y - iy - 0.5];
        // Plain weave: warp (up and down) and weft take turns on top.
        const warpOnTop = (ix + iy) % 2 === 0;
        const round = (across: number) => Math.sqrt(Math.max(0, 1 - (across * 2.05) ** 2));
        const arch = (along: number) => Math.cos(along * Math.PI);
        const warp = round(fx) * (warpOnTop ? 0.6 + 0.4 * arch(fy) : 0.55 - 0.35 * arch(fy));
        const weft = round(fy) * (warpOnTop ? 0.55 - 0.35 * arch(fx) : 0.6 + 0.4 * arch(fx));
        const isWarp = warp >= weft;
        const height = Math.max(warp, weft);
        const thread = isWarp ? chance(ix, 1, seed) : chance(iy, 2, seed);
        const twist = noise(u, v, isWarp ? threads * 2 : threads, isWarp ? threads : threads * 2, seed + 9);
        return { color: shade(isWarp ? a : b, (0.45 + 0.6 * height) * (1 + (thread - 0.5) * 0.35 * vary + twist * 0.12 * vary)), height: height * 0.0004 / n, roughness: clamp(0.9 + twist * 0.05), metallic: 0 };
      };
    }
    case 'metal':
      return (u, v) => {
        // Brushed: very long along u, very fine along v.
        const brush = fractal(u, v, 2, 128 * n, 3, seed);
        const deep = smooth(0.35, 0.75, fractal(u, v, 3, 64 * n, 2, seed + 21));
        const cloud = fractal(u, v, 3 * n, 3 * n, 3, seed + 51);
        return { color: shade(mix(a, b, clamp(deep * 0.6 + brush * 0.25 * vary + 0.1)), 1 + cloud * 0.08 * vary), height: brush * 0.00005 - deep * 0.0002, roughness: clamp(0.34 + brush * 0.1 + deep * 0.12 + cloud * 0.06 * vary), metallic: 1 };
      };
    case 'rust':
      return (u, v) => {
        const broad = fractal(u, v, 3 * n, 3 * n, 5, seed);
        const fine = fractal(u, v, 32 * n, 32 * n, 3, seed + 31);
        const rust = smooth(-0.08, 0.12, broad + fine * 0.2 + 0.05);
        const depth = clamp(0.5 + fractal(u, v, 8 * n, 8 * n, 4, seed + 71) * 0.9 + fine * 0.3);
        const steel = shade(a, 1 + fine * 0.08 * vary);
        return { color: mix(steel, shade(mix(b, c, depth), 1 + fine * 0.3 * vary), rust), height: rust * (0.0008 + fine * 0.0012 + depth * 0.0005), roughness: clamp(0.4 + rust * 0.5 + fine * 0.06), metallic: 1 - rust };
      };
  }
}

export interface PatternMaps {
  baseColor: Image;
  normal: Image;
  roughness: Image;
  /** Null where the whole surface has one value. */
  metallic: Image | null;
  metallicValue: number;
  /** Size of a tile in meters. */
  meters: number;
}

export async function drawPattern(o: PatternOptions, pause: () => Promise<void> | void): Promise<PatternMaps> {
  const { size } = o;
  const at = shader(o);
  const meters = patternDefaults[o.kind].meters * o.density;
  const baseColor = newImage(size, size, [0, 0, 0, 255]);
  const roughness = newImage(size, size, [0, 0, 0, 255]);
  const metal = newImage(size, size, [0, 0, 0, 255]);
  const normal = newImage(size, size, [0, 0, 0, 255]);
  const heights = new Float64Array(size * size);
  let [low, high] = [1, 0];
  for (let y = 0; y < size; y++) {
    await pause();
    for (let x = 0; x < size; x++) {
      const i = y * size + x;
      const p = at((x + 0.5) / size, (y + 0.5) / size);
      for (let k = 0; k < 3; k++) {
        baseColor.pixels[i * 4 + k] = linearToSrgb(clamp(p.color[k])) * 255;
        roughness.pixels[i * 4 + k] = p.roughness * 255;
        metal.pixels[i * 4 + k] = p.metallic * 255;
      }
      heights[i] = p.height;
      [low, high] = [Math.min(low, p.metallic), Math.max(high, p.metallic)];
    }
  }
  // True slopes: heights and texels are both in meters. Green = up (OpenGL), and rows run down.
  const step = (2 * meters) / size;
  for (let y = 0; y < size; y++) {
    const [up, down] = [wrap(y - 1, size) * size, wrap(y + 1, size) * size];
    for (let x = 0; x < size; x++) {
      const dx = ((heights[y * size + wrap(x + 1, size)] - heights[y * size + wrap(x - 1, size)]) / step) * o.relief;
      const dy = ((heights[up + x] - heights[down + x]) / step) * o.relief;
      const length = Math.hypot(dx, dy, 1);
      const i = (y * size + x) * 4;
      normal.pixels[i] = (-dx / length / 2 + 0.5) * 255;
      normal.pixels[i + 1] = (-dy / length / 2 + 0.5) * 255;
      normal.pixels[i + 2] = (1 / length / 2 + 0.5) * 255;
    }
  }
  return { baseColor, normal, roughness, metallic: high - low > 1 / 255 ? metal : null, metallicValue: high, meters };
}

export interface TilingReport {
  /** Per direction: the step across the edge of the tile, compared with the usual step between neighbours. */
  seams: { edge: 'left/right' | 'top/bottom'; step: number; usual: number; ratio: number; visible: boolean }[];
  /** Copies inside the tile: the image already repeats itself. */
  copies: [number, number];
  /** Spots that stand out from the rest and show the repetition from afar: centre in pixels, difference in brightness -1..1. */
  spots: { x: number; y: number; difference: number }[];
  /** Brightness that drifts from one side to the other, 0..1. */
  drift: { across: number; down: number };
}

/** Looks for what gives a repeated image away. */
export function checkTiling(image: Image): TilingReport {
  const { width, height, pixels } = image;
  const value = (x: number, y: number, k: number) => pixels[(y * width + x) * 4 + k];
  const stepBetween = (across: boolean, i: number, j: number) => {
    const count = across ? height : width;
    let sum = 0;
    for (let t = 0; t < count; t++) for (let k = 0; k < 3; k++) sum += Math.abs(across ? value(i, t, k) - value(j, t, k) : value(t, i, k) - value(t, j, k));
    return sum / count / 3 / 255;
  };
  const seams = ([true, false] as const).map((across) => {
    const count = across ? width : height;
    const inner = Array.from({ length: Math.max(1, count - 1) }, (_, i) => stepBetween(across, i, Math.min(count - 1, i + 1))).sort((x, y) => x - y);
    const step = stepBetween(across, count - 1, 0);
    // Nearly the strongest step inside: joints and other lines of the pattern itself are no seam.
    const usual = inner[Math.floor(inner.length / 2)];
    const strong = inner[Math.floor((inner.length - 1) * 0.98)];
    return { edge: across ? ('left/right' as const) : ('top/bottom' as const), step, usual, ratio: step / Math.max(usual, 1 / 2550), visible: step > 0.02 && step > strong * 1.15 && step > usual * 1.8 };
  });

  const gray = new Float64Array(width * height);
  let mean = 0;
  for (let i = 0; i < gray.length; i++) mean += gray[i] = (0.2126 * pixels[i * 4] + 0.7152 * pixels[i * 4 + 1] + 0.0722 * pixels[i * 4 + 2]) / 255;
  mean /= gray.length;
  let power = 0;
  for (const g of gray) power += (g - mean) ** 2;
  const copiesAlong = (across: boolean) => {
    const count = across ? width : height;
    if (power / gray.length < 1e-6) return 1;
    for (const n of [8, 7, 6, 5, 4, 3, 2]) {
      if (count % n !== 0) continue;
      const shift = count / n;
      let difference = 0;
      for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) difference += (gray[y * width + x] - gray[across ? y * width + ((x + shift) % width) : ((y + shift) % height) * width + x]) ** 2;
      // 0 = the same, 2 = unrelated.
      if (difference / power < 0.02) return n;
    }
    return 1;
  };

  // The image as someone far away sees it: averages of an 8 x 8 grid.
  const grid = Math.min(8, width, height);
  const cells = new Float64Array(grid * grid);
  const counts = new Float64Array(grid * grid);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const c = Math.floor((y * grid) / height) * grid + Math.floor((x * grid) / width);
      cells[c] += gray[y * width + x];
      counts[c]++;
    }
  }
  for (let c = 0; c < cells.length; c++) cells[c] /= counts[c];
  const sorted = [...cells].sort((x, y) => x - y);
  const middle = sorted[Math.floor(sorted.length / 2)];
  const spread = [...cells].map((x) => Math.abs(x - middle)).sort((x, y) => x - y)[Math.floor(cells.length / 2)];
  const spots = [...cells]
    .map((x, c) => ({ x: Math.round((((c % grid) + 0.5) * width) / grid), y: Math.round(((Math.floor(c / grid) + 0.5) * height) / grid), difference: x - middle }))
    .filter((s) => Math.abs(s.difference) > Math.max(0.05, spread * 5))
    .sort((s, t) => Math.abs(t.difference) - Math.abs(s.difference));
  const half = (test: (c: number) => boolean) => {
    const list = [...cells].filter((_, c) => test(c));
    return list.reduce((x, y) => x + y, 0) / Math.max(1, list.length);
  };
  const q = Math.max(1, Math.floor(grid / 4));
  return {
    seams,
    copies: [copiesAlong(true), copiesAlong(false)],
    spots,
    drift: { across: Math.abs(half((c) => c % grid < q) - half((c) => c % grid >= grid - q)), down: Math.abs(half((c) => Math.floor(c / grid) < q) - half((c) => Math.floor(c / grid) >= grid - q)) },
  };
}
