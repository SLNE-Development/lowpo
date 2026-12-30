// The material library of an OBJ file (.mtl), read when the importer may see the files next to the model. Colours are
// taken as sRGB, as Lowpo writes them; Pr / Pm and their maps are the PBR extension, else roughness comes from Ns.
import { imageSize, sniffImage } from '../core/imageInfo';
import { defaultMaterial } from '../core/materials';
import type { ImportedScene, TextureSlot } from '../core/types';
import { toBase64 } from './bytes';

export type ReadBeside = (name: string) => Promise<Uint8Array | null>;

export interface MtlLibrary {
  /** By the name that `usemtl` uses. */
  materials: ReadonlyMap<string, Omit<ImportedScene['materials'][number], 'name'>>;
  textures: ImportedScene['textures'];
  warnings: string[];
}

const SLOTS: Readonly<Record<string, TextureSlot>> = {
  map_kd: 'baseColor',
  map_pr: 'roughness',
  map_pm: 'metallic',
  map_ke: 'emissive',
  map_ka: 'occlusion',
  map_bump: 'normal',
  bump: 'normal',
  norm: 'normal',
};

/** How many values follow an option of a map statement. */
const OPTION_VALUES: Readonly<Record<string, number>> = { '-bm': 1, '-blendu': 1, '-blendv': 1, '-boost': 1, '-cc': 1, '-clamp': 1, '-imfchan': 1, '-mm': 2, '-o': 3, '-s': 3, '-t': 3, '-texres': 1, '-type': 1 };

/** The file name and the bump multiplier of a map statement; names may have spaces. */
function mapStatement(rest: string): { file: string; bump?: number } {
  const words = rest.split(/\s+/);
  let bump: number | undefined;
  while (words.length > 1 && Object.hasOwn(OPTION_VALUES, words[0].toLowerCase())) {
    const option = words.shift()!.toLowerCase();
    if (option === '-bm') bump = Number(words[0]);
    // The later values of -o, -s and -t are optional.
    for (let n = 0; n < OPTION_VALUES[option] && words.length > 1 && (n === 0 || Number.isFinite(Number(words[0]))); n++) words.shift();
  }
  return { file: words.join(' '), ...(bump !== undefined && Number.isFinite(bump) ? { bump } : {}) };
}

const clamp01 = (x: number) => Math.min(1, Math.max(0, x));
const hex = (rgb: readonly number[]) => `#${rgb.map((c) => Math.round(clamp01(c) * 255).toString(16).padStart(2, '0')).join('')}`;

export async function readMtl(text: string, beside: ReadBeside): Promise<MtlLibrary> {
  const materials = new Map<string, Omit<ImportedScene['materials'][number], 'name'>>();
  const textures: ImportedScene['textures'] = [];
  const warnings: string[] = [];
  const indexOf = new Map<string, number | null>();
  const missing = new Set<string>();
  const image = async (file: string): Promise<number | null> => {
    const known = indexOf.get(file);
    if (known !== undefined) return known;
    const bytes = await beside(file);
    const mimeType = bytes && sniffImage(bytes);
    const size = bytes && imageSize(bytes);
    let index: number | null = null;
    if (bytes && mimeType && size) index = textures.push({ name: file.replace(/^.*[\\/]/, '').replace(/\.[^.]*$/, ''), mimeType, data: toBase64(bytes), ...size }) - 1;
    else missing.add(file);
    indexOf.set(file, index);
    return index;
  };

  let current: { -readonly [K in keyof Omit<ImportedScene['materials'][number], 'name'>]: Omit<ImportedScene['materials'][number], 'name'>[K] } | null = null;
  let hasPr = false;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (line === '' || line[0] === '#') continue;
    const [, word, rest] = /^(\S+)\s*(.*)$/.exec(line)!;
    const keyword = word.toLowerCase();
    if (keyword === 'newmtl') {
      const { name: _name, ...values } = { name: '', ...defaultMaterial };
      current = { ...values, maps: {} };
      hasPr = false;
      if (rest) materials.set(rest, current);
      continue;
    }
    if (!current) continue;
    const slot = Object.hasOwn(SLOTS, keyword) ? SLOTS[keyword] : undefined;
    if (slot) {
      const { file, bump } = mapStatement(rest);
      const index = file ? await image(file) : null;
      if (index !== null) current.maps = { ...current.maps, [slot]: index };
      if (slot === 'normal' && bump !== undefined) current.normalScale = bump;
      continue;
    }
    const values = rest.split(/\s+/).map(Number);
    if (keyword === 'map_d') {
      // A picture of the opacity: Lowpo has it in the alpha channel of the colour, where its own files come from.
      if (current.alphaMode === undefined) current.alphaMode = 'mask';
      continue;
    }
    if (!Number.isFinite(values[0])) continue;
    const rgb = values.length >= 3 && values.slice(0, 3).every(Number.isFinite) ? values.slice(0, 3) : [values[0], values[0], values[0]];
    switch (keyword) {
      case 'kd':
        current.baseColor = hex(rgb);
        break;
      case 'ke': {
        const strength = Math.max(1, ...rgb);
        current.emissive = hex(rgb.map((c) => c / strength));
        current.emissiveStrength = strength;
        break;
      }
      case 'd':
      case 'tr': {
        const opacity = clamp01(keyword === 'd' ? values[0] : 1 - values[0]);
        if (opacity < 1) Object.assign(current, { alphaMode: 'blend', opacity });
        break;
      }
      case 'pr':
        hasPr = true;
        current.roughness = clamp01(values[0]);
        break;
      case 'ns':
        if (!hasPr) current.roughness = clamp01(1 - Math.sqrt(clamp01(values[0] / 1000)));
        break;
      case 'pm':
        current.metallic = clamp01(values[0]);
        break;
    }
  }
  if (missing.size > 0) warnings.push(`Skipped ${missing.size} texture(s) of the .mtl that are missing or no PNG, JPEG or WebP: ${[...missing].slice(0, 5).join(', ')}`);
  return { materials, textures, warnings };
}

/** The name of the material library that an OBJ file refers to. */
export const mtlNameOf = (obj: string): string | null => /^[ \t]*mtllib[ \t]+(.+?)[ \t]*$/m.exec(obj)?.[1] ?? null;
