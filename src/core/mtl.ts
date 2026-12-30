// Material libraries (.mtl) of Wavefront OBJ files: what they say, and which files they name. DOM-free.
import { bytesToBase64 } from './fileFormat';
import { defaultMaterial } from './materials';
import type { Material, TextureSlot } from './types';

/** A file that lies next to an .obj: its material library or one of the images. `name` as the OBJ or MTL writes it. */
export interface SideFile {
  name: string;
  base64: string;
}

export interface MtlMaterial {
  name: string;
  values: Omit<Material, 'id' | 'name' | 'maps'>;
  /** Image file names by slot. */
  maps: Partial<Record<TextureSlot, string>>;
  /** An image that only holds the transparency, unless it is the base colour's. */
  alphaImage?: string;
}

const SLOT_OF: Readonly<Record<string, TextureSlot>> = {
  map_kd: 'baseColor',
  map_pr: 'roughness',
  map_pm: 'metallic',
  map_ke: 'emissive',
  map_ka: 'occlusion',
  map_ao: 'occlusion',
  map_bump: 'normal',
  bump: 'normal',
  norm: 'normal',
  map_kn: 'normal',
};

/** How many values the options of a map statement take; the offsets, scales and turbulence have one to three numbers. */
const OPTIONS: Readonly<Record<string, number | 'numbers'>> = {
  '-blendu': 1, '-blendv': 1, '-boost': 1, '-cc': 1, '-clamp': 1, '-imfchan': 1, '-texres': 1, '-type': 1, '-bm': 1, '-mm': 2,
  '-o': 'numbers', '-s': 'numbers', '-t': 'numbers',
};

/** Splits a map statement into its file name (which may hold spaces) and the bump strength. */
export function mapStatement(rest: string): { file: string; strength?: number } {
  const words = rest.trim().split(/\s+/);
  let strength: number | undefined;
  let at = 0;
  while (at < words.length) {
    const takes = OPTIONS[words[at].toLowerCase()];
    if (takes === undefined) break;
    if (words[at].toLowerCase() === '-bm') strength = Number(words[at + 1]);
    at++;
    if (takes === 'numbers') for (let n = 0; n < 3 && at < words.length - 1 && Number.isFinite(Number(words[at])); n++) at++;
    else at += takes;
  }
  return { file: words.slice(at).join(' '), ...(strength !== undefined && Number.isFinite(strength) ? { strength } : {}) };
}

const clamp01 = (x: number) => Math.min(1, Math.max(0, x));
const hex = (rgb: readonly number[]) => `#${rgb.map((c) => Math.round(clamp01(c) * 255).toString(16).padStart(2, '0')).join('')}`;

/** The statements of an OBJ or MTL file: lines without comments, continued lines joined. */
function* statements(text: string): Generator<[keyword: string, rest: string]> {
  for (const line of text.replace(/\\\r?\n/g, ' ').split(/\r?\n/)) {
    const match = /^\s*([^#\s]\S*)\s*(.*?)\s*$/.exec(line);
    if (match) yield [match[1], match[2]];
  }
}

/** Reads a material library. Colours are taken as sRGB, as Lowpo writes them. Unknown statements are skipped. */
export function parseMtl(text: string): MtlMaterial[] {
  const out: MtlMaterial[] = [];
  let m: MtlMaterial | null = null;
  let shininess: number | null = null;
  let roughness: number | null = null;
  const finish = () => {
    if (m && roughness === null && shininess !== null) m.values = { ...m.values, roughness: Math.round(clamp01(1 - Math.sqrt(clamp01(shininess / 1000))) * 1000) / 1000 };
  };
  for (const [word, rest] of statements(text)) {
    const keyword = word.toLowerCase();
    if (keyword === 'newmtl') {
      finish();
      const { maps: _maps, ...values } = defaultMaterial;
      m = { name: rest, values, maps: {} };
      shininess = roughness = null;
      out.push(m);
      continue;
    }
    if (!m) continue;
    const numbers = rest.split(/\s+/).map(Number);
    const first = numbers[0];
    const color = numbers.length >= 3 && numbers.slice(0, 3).every(Number.isFinite) ? numbers.slice(0, 3) : numbers.length === 1 && Number.isFinite(first) ? [first, first, first] : null;
    const slot = Object.hasOwn(SLOT_OF, keyword) ? SLOT_OF[keyword] : undefined;
    if (slot) {
      const { file, strength } = mapStatement(rest);
      if (file) m.maps[slot] = file;
      if (slot === 'normal' && strength !== undefined) m.values = { ...m.values, normalScale: Math.min(10, Math.max(0, strength)) };
    } else if (keyword === 'map_d') {
      const { file } = mapStatement(rest);
      if (file) m.alphaImage = file;
    } else if (keyword === 'kd' && color) m.values = { ...m.values, baseColor: hex(color) };
    else if (keyword === 'ke' && color) {
      const strength = Math.max(1, ...color);
      m.values = { ...m.values, emissive: hex(color.map((c) => c / strength)), emissiveStrength: Math.min(100, strength) };
    } else if (keyword === 'ns' && Number.isFinite(first)) shininess = first;
    else if (keyword === 'pr' && Number.isFinite(first)) m.values = { ...m.values, roughness: (roughness = clamp01(first)) };
    else if (keyword === 'pm' && Number.isFinite(first)) m.values = { ...m.values, metallic: clamp01(first) };
    else if ((keyword === 'd' || keyword === 'tr') && Number.isFinite(numbers[numbers.length - 1])) {
      const opacity = clamp01(keyword === 'd' ? numbers[numbers.length - 1] : 1 - first);
      if (opacity < 1) m.values = { ...m.values, alphaMode: 'blend', opacity };
    }
  }
  finish();
  for (const material of out) if (material.alphaImage && material.values.alphaMode === undefined) material.values = { ...material.values, alphaMode: 'mask' };
  return out;
}

/** The material libraries an OBJ names. One statement may name several files, or one with spaces in its name. */
export function libraryNames(obj: string): string[] {
  const names = new Set<string>();
  for (const match of obj.matchAll(/^[ \t]*mtllib[ \t]+(.+?)[ \t]*\r?$/gm)) {
    const several = match[1].split(/\s+(?=\S)/);
    if (several.length > 1 && several.every((name) => /\.mtl$/i.test(name))) for (const name of several) names.add(name);
    else names.add(match[1]);
  }
  return [...names];
}

/** The image files a material library names. */
export function imageNames(mtl: string): string[] {
  return [...new Set(parseMtl(mtl).flatMap((m) => [...Object.values(m.maps), ...(m.alphaImage ? [m.alphaImage] : [])]))];
}

/** The file a reference in an OBJ or MTL means, as a path relative to the .obj: an absolute one is looked for next to it. */
export function relativeReference(name: string): string {
  const path = name.replace(/\\+/g, '/').replace(/^\.\//, '');
  return /^([a-z]:|\/)/i.test(path) ? path.replace(/^.*\//, '') : path;
}

const IMAGE = /\.(png|jpe?g|webp)$/i;

/**
 * Collects what lies next to an OBJ: its material libraries and their images. `read` gets a path relative to the .obj
 * and answers with the file, or null if there is none. Only .mtl, PNG, JPEG and WebP files are asked for.
 */
export async function collectSideFiles(obj: string, read: (relative: string) => Promise<Uint8Array | null>): Promise<SideFile[]> {
  const files: SideFile[] = [];
  for (const library of libraryNames(obj)) {
    const path = relativeReference(library);
    if (!/\.mtl$/i.test(path)) continue;
    const bytes = await read(path);
    if (!bytes) continue;
    files.push({ name: library, base64: bytesToBase64(bytes) });
    const folder = path.includes('/') ? path.replace(/[^/]*$/, '') : '';
    for (const image of imageNames(new TextDecoder().decode(bytes))) {
      if (!IMAGE.test(image) || files.some((f) => f.name === image)) continue;
      const relative = relativeReference(image);
      const data = await read(folder + relative);
      if (data) files.push({ name: image, base64: bytesToBase64(data) });
    }
  }
  return files;
}
