// Many materials as one: their images side by side in one set of textures, plain colours as small swatches, and the UVs
// of the faces moved to their place. Works on one or many documents at once. DOM-free.
import { defaultMaterial, materialAlpha, withoutAlphaDefaults } from '../materials';
import { shownFaceMaterial, withFaceMaterials } from '../mesh/faceMaterials';
import { linearToSrgb, srgbToLinear } from '../mesh/cornerColors';
import { uvCharts } from '../mesh/uv';
import { own } from '../state';
import { textureSlots } from '../types';
import type { DocState, Material, PolyMesh, Services, Texture, TextureRegion, TextureSlot } from '../types';
import { newImage, readTexture, sampleImage, type Image } from './common';
import { withUvs } from './mapping';

export interface AtlasModel {
  /** Name for messages: the file, or the document. */
  name: string;
  state: DocState;
  ids: readonly string[];
}

export interface AtlasOptions {
  /** Pixels; undefined = the smallest power of two that holds everything at full resolution, up to maxSize. */
  size?: number;
  maxSize: number;
  /** Pixels around every cell. */
  margin: number;
  /** Edge of the cell of a plain colour, in pixels. */
  swatch: number;
  /** Materials whose texture repeats more often than this on some face stay as they are. */
  maxRepeats: number;
  /** Textured materials: with their image, as their average colour, or not at all. */
  textured: 'image' | 'average' | 'skip';
  /** Only these materials (by model index and id). */
  include?(material: Material): boolean;
}

interface Use {
  model: number;
  objectId: string;
  /** Face -> whole tiles it is moved by. */
  faces: Map<number, [number, number]>;
}

export interface AtlasEntry {
  material: Material;
  /** Every name the material has in the models. */
  names: Set<string>;
  maps: Partial<Record<TextureSlot, Texture>>;
  uses: Use[];
  /** The part of the texture that is used, in tiles: u0, v0, u1, v1. Null for a plain colour. */
  area: [number, number, number, number] | null;
  /** Pixels of the area at full resolution. */
  full: [number, number];
  /** Position of the cell without its margin, pixels from the top left. */
  cell: [number, number, number, number];
}

export interface AtlasPlan {
  entries: AtlasEntry[];
  size: number;
  /** Share of the full resolution that the images keep, 0..1. */
  scale: number;
  skipped: { material: string; reason: string }[];
}

const NONE: Material = { ...defaultMaterial, id: '', name: 'No material' };

/** Collects the materials of the models, equal ones (values and images) as one entry, and packs their cells. */
export function planAtlas(models: readonly AtlasModel[], options: AtlasOptions): AtlasPlan {
  const images = new Map<string, number>();
  const imageKey = (t: Texture) => images.get(t.data) ?? images.set(t.data, images.size).get(t.data)!;
  const byKey = new Map<string, AtlasEntry>();
  const skipped = new Map<string, string>();
  models.forEach(({ state, ids }, model) => {
    for (const objectId of ids) {
      const object = state.objects[objectId];
      const { mesh } = object;
      const groups = new Map<string | null, number[]>();
      mesh.faces.forEach((_, f) => {
        const id = shownFaceMaterial(mesh, f, object.materialId);
        (groups.get(id) ?? groups.set(id, []).get(id)!).push(f);
      });
      for (const [id, faces] of groups) {
        const material = (id !== null && own(state.materials, id)) || NONE;
        if (options.include && !options.include(material)) continue;
        if (materialAlpha(material).mode === 'blend') {
          skipped.set(material.name, 'transparent (blend): it has to stay a material of its own');
          continue;
        }
        const maps: AtlasEntry['maps'] = {};
        for (const slot of textureSlots) {
          const texture = own(state.textures, material.maps[slot] ?? '');
          if (texture) maps[slot] = texture;
        }
        const list = Object.values(maps);
        if (list.some((t) => t.animation)) {
          skipped.set(material.name, 'its texture is animated');
          continue;
        }
        if (list.length > 0 && options.textured === 'skip') {
          skipped.set(material.name, 'has textures');
          continue;
        }
        const plain = list.length === 0 || options.textured === 'average';
        const shifts = new Map<number, [number, number]>();
        let area: AtlasEntry['area'] = null;
        if (!plain) {
          area = [Infinity, Infinity, -Infinity, -Infinity];
          const uvs = mesh.uvs ?? mesh.faces.map((face) => new Array<number>(face.length * 2).fill(0));
          for (const island of uvCharts({ ...mesh, uvs }, faces)) {
            const box = [Infinity, Infinity, -Infinity, -Infinity];
            for (const f of island) for (let i = 0; i < uvs[f].length; i++) [box[i % 2], box[2 + (i % 2)]] = [Math.min(box[i % 2], uvs[f][i]), Math.max(box[2 + (i % 2)], uvs[f][i])];
            // The tolerance keeps an island that ends at 1.0000001 in the first tile.
            const shift: [number, number] = [Math.floor(box[0] + 1e-5), Math.floor(box[1] + 1e-5)];
            for (const f of island) shifts.set(f, shift);
            for (let k = 0; k < 4; k++) area[k] = (k < 2 ? Math.min : Math.max)(area[k], box[k] - shift[k % 2]);
          }
          const repeats = Math.max(area[2] - area[0], area[3] - area[1]);
          if (repeats > options.maxRepeats) {
            skipped.set(material.name, `its texture repeats ${Math.round(repeats * 10) / 10} times on one piece, more than maxRepeats (${options.maxRepeats})`);
            continue;
          }
        } else for (const f of faces) shifts.set(f, [0, 0]);

        const { id: _id, name: _name, maps: _maps, ...values } = material;
        const key = JSON.stringify([withoutAlphaDefaults(values), textureSlots.map((slot) => (maps[slot] ? imageKey(maps[slot]) : -1))], (_, v) => (v && typeof v === 'object' && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : 1))) : v));
        let entry = byKey.get(key);
        if (!entry) byKey.set(key, (entry = { material, names: new Set(), maps, uses: [], area, full: [options.swatch, options.swatch], cell: [0, 0, 0, 0] }));
        else if (entry.area && area) for (let k = 0; k < 4; k++) entry.area[k] = (k < 2 ? Math.min : Math.max)(entry.area[k], area[k]);
        entry.names.add(material.name);
        entry.uses.push({ model, objectId, faces: shifts });
      }
    }
  });
  const entries = [...byKey.values()];
  for (const entry of entries) {
    if (!entry.area) continue;
    const width = Math.max(...Object.values(entry.maps).map((t) => t.width));
    const height = Math.max(...Object.values(entry.maps).map((t) => t.height));
    // Whole texels, at least one, so that at full resolution every pixel is copied exactly.
    const [x0, y0] = [Math.floor(entry.area[0] * width + 1e-3), Math.floor(entry.area[1] * height + 1e-3)];
    const [x1, y1] = [Math.max(x0 + 1, Math.ceil(entry.area[2] * width - 1e-3)), Math.max(y0 + 1, Math.ceil(entry.area[3] * height - 1e-3))];
    entry.area = [x0 / width, y0 / height, x1 / width, y1 / height];
    entry.full = [x1 - x0, y1 - y0];
  }
  const packed = pack(entries, options);
  return { entries, ...packed, skipped: [...skipped].map(([material, reason]) => ({ material, reason })) };
}

/** Rows of cells, tallest first. Returns whether they fit; sets the cells if so. */
function shelves(entries: readonly AtlasEntry[], size: number, scale: number, margin: number): boolean {
  const cells = entries.map((entry, i) => ({ i, w: entry.area ? Math.max(1, Math.round(entry.full[0] * scale)) : entry.full[0], h: entry.area ? Math.max(1, Math.round(entry.full[1] * scale)) : entry.full[1] }));
  cells.sort((a, b) => b.h - a.h || b.w - a.w || a.i - b.i);
  let [x, y, row] = [0, 0, 0];
  const placed: [number, number, number, number][] = [];
  for (const { i, w, h } of cells) {
    const [fw, fh] = [w + margin * 2, h + margin * 2];
    if (x + fw > size) [x, y, row] = [0, y + row, 0];
    if (x + fw > size || y + fh > size) return false;
    placed[i] = [x + margin, y + margin, w, h];
    x += fw;
    row = Math.max(row, fh);
  }
  entries.forEach((entry, i) => (entry.cell = placed[i]));
  return true;
}

function pack(entries: readonly AtlasEntry[], options: AtlasOptions): { size: number; scale: number } {
  if (entries.length === 0) return { size: 0, scale: 1 };
  let size = options.size ?? 16;
  if (options.size === undefined) while (size < options.maxSize && !shelves(entries, size, 1, options.margin)) size *= 2;
  if (options.size === undefined) size = Math.min(size, options.maxSize);
  if (shelves(entries, size, 1, options.margin)) return { size, scale: 1 };
  if (!shelves(entries, size, 0, options.margin)) throw new Error(`${entries.length} materials with a margin of ${options.margin} pixels do not fit into ${size} x ${size} pixels. Use a larger size or a smaller margin.`);
  let [low, high] = [0, 1];
  for (let i = 0; i < 24; i++) {
    const middle = (low + high) / 2;
    if (shelves(entries, size, middle, options.margin)) low = middle;
    else high = middle;
  }
  shelves(entries, size, low, options.margin);
  return { size, scale: low };
}

const channels = (hex: string): [number, number, number] => {
  const n = parseInt(hex.slice(1), 16);
  return [srgbToLinear((n >> 16) / 255), srgbToLinear(((n >> 8) & 255) / 255), srgbToLinear((n & 255) / 255)];
};
const luminance = (p: ArrayLike<number>) => (0.2126 * p[0] + 0.7152 * p[1] + 0.0722 * p[2]) / 255;

/** What a texel of a material shows, with its factors multiplied in. `s`: r, g, b, a (0..255) of the slot's map, white without one. */
function texel(slot: TextureSlot, m: Material, s: number[], hasMap: boolean, peak: number, out: number[]): void {
  out[3] = 255;
  if (slot === 'baseColor') {
    const color = channels(m.baseColor);
    for (let k = 0; k < 3; k++) out[k] = linearToSrgb(srgbToLinear(s[k] / 255) * color[k]) * 255;
    const alpha = materialAlpha(m);
    // Every cutout is brought to the cutoff 0.5 of the atlas.
    if (alpha.mode === 'mask') out[3] = alpha.threshold === 0 ? 255 : alpha.hidden ? 0 : Math.min(255, (s[3] / alpha.threshold) * 0.5 + 0.25);
  } else if (slot === 'emissive') {
    const color = channels(m.emissive);
    for (let k = 0; k < 3; k++) out[k] = linearToSrgb(Math.min(1, (srgbToLinear(s[k] / 255) * color[k] * m.emissiveStrength) / peak)) * 255;
  } else if (slot === 'normal') {
    if (!hasMap) [out[0], out[1], out[2]] = [128, 128, 255];
    else {
      const [x, y, z] = [((s[0] / 255) * 2 - 1) * m.normalScale, ((s[1] / 255) * 2 - 1) * m.normalScale, (s[2] / 255) * 2 - 1];
      const length = Math.hypot(x, y, z) || 1;
      for (const [k, value] of [x, y, z].entries()) out[k] = (value / length / 2 + 0.5) * 255;
    }
  } else {
    const factor = slot === 'roughness' ? m.roughness : slot === 'metallic' ? m.metallic : 1;
    out[0] = out[1] = out[2] = (hasMap ? luminance(s) : 1) * factor * 255;
  }
}

/** The strongest emission of the entries: the strength of the atlas material. */
const emissionPeak = (entries: readonly AtlasEntry[]) => Math.max(0, ...entries.map((e) => (e.material.emissive === '#000000' ? 0 : e.material.emissiveStrength)));

/** The maps the atlas needs: base colour always, the others only where a map or a difference makes them necessary. */
export function atlasSlots(entries: readonly AtlasEntry[]): TextureSlot[] {
  const differ = (value: (m: Material) => unknown) => new Set(entries.map((e) => value(e.material))).size > 1;
  const mapped = (slot: TextureSlot) => entries.some((e) => e.maps[slot]);
  return textureSlots.filter((slot) => {
    if (slot === 'baseColor') return true;
    if (mapped(slot)) return slot !== 'emissive' || emissionPeak(entries) > 0;
    if (slot === 'roughness') return differ((m) => m.roughness);
    if (slot === 'metallic') return differ((m) => m.metallic);
    if (slot === 'emissive') return emissionPeak(entries) > 0 && differ((m) => (m.emissive === '#000000' ? '' : `${m.emissive}${m.emissiveStrength}`));
    return false;
  });
}

/** Draws one map of the atlas. */
export async function drawAtlas(services: Services, plan: AtlasPlan, slot: TextureSlot, margin: number, pause: () => Promise<void> | void): Promise<Image> {
  const { size, entries } = plan;
  const image = newImage(size, size, slot === 'normal' ? [128, 128, 255, 255] : slot === 'baseColor' ? [128, 128, 128, 255] : slot === 'occlusion' ? [255, 255, 255, 255] : [0, 0, 0, 255]);
  const peak = emissionPeak(entries) || 1;
  const s = [255, 255, 255, 255];
  const one = [0, 0, 0, 0];
  const out = [0, 0, 0, 255];
  for (const entry of entries) {
    const map = entry.maps[slot];
    const source = map ? await readTexture(services, map) : null;
    const [cx, cy, w, h] = entry.cell;
    if (!entry.area || !source) {
      if (source) average(source, slot, s);
      else s.fill(255);
      texel(slot, entry.material, s, source !== null, peak, out);
      for (let y = cy - margin; y < cy + h + margin; y++) for (let x = cx - margin; x < cx + w + margin; x++) image.pixels.set(out, (y * size + x) * 4);
      continue;
    }
    const [u0, v0, u1, v1] = entry.area;
    // Samples per pixel: every source texel counts when the image is made smaller.
    const nx = Math.min(8, Math.max(1, Math.ceil(((u1 - u0) * source.width) / w - 1e-6)));
    const ny = Math.min(8, Math.max(1, Math.ceil(((v1 - v0) * source.height) / h - 1e-6)));
    // The margin repeats the edge of the cell; half a texel inside, so that the opposite edge does not mix in.
    const [hu, hv] = [Math.min((u1 - u0) / 2, 0.5 / source.width), Math.min((v1 - v0) / 2, 0.5 / source.height)];
    const across = Array.from({ length: w }, (_, x) => Array.from({ length: nx }, (_, i) => Math.min(u1 - hu, Math.max(u0 + hu, u0 + ((x + (i + 0.5) / nx) / w) * (u1 - u0)))));
    for (let y = 0; y < h; y++) {
      await pause();
      const rows = Array.from({ length: ny }, (_, i) => Math.min(v1 - hv, Math.max(v0 + hv, v1 - ((y + (i + 0.5) / ny) / h) * (v1 - v0))));
      for (let x = 0; x < w; x++) {
        s.fill(0);
        let weight = 0;
        for (const v of rows) {
          for (const u of across[x]) {
            sampleImage(source, u, v, one);
            // Colours count by their alpha, so that a transparent background does not bleed into a cutout.
            const a = slot === 'baseColor' ? one[3] + 1e-3 : 1;
            for (let k = 0; k < 3; k++) s[k] += one[k] * a;
            s[3] += one[3];
            weight += a;
          }
        }
        for (let k = 0; k < 3; k++) s[k] /= weight;
        s[3] /= nx * ny;
        texel(slot, entry.material, s, true, peak, out);
        image.pixels.set(out, ((cy + y) * size + cx + x) * 4);
      }
    }
    // The margin: the edge pixels carried outwards.
    for (let y = cy - margin; y < cy + h + margin; y++) {
      const fy = Math.min(cy + h - 1, Math.max(cy, y));
      for (let x = cx - margin; x < cx + w + margin; x++) {
        const fx = Math.min(cx + w - 1, Math.max(cx, x));
        if (fx !== x || fy !== y) image.pixels.copyWithin((y * size + x) * 4, (fy * size + fx) * 4, (fy * size + fx) * 4 + 4);
      }
    }
  }
  return image;
}

/** The average of an image: colours in linear light and by their alpha. */
function average(image: Image, slot: TextureSlot, out: number[]): void {
  const color = slot === 'baseColor' || slot === 'emissive';
  const sum = [0, 0, 0, 0];
  let weight = 0;
  for (let i = 0; i < image.pixels.length; i += 4) {
    const a = slot === 'baseColor' ? image.pixels[i + 3] : 255;
    for (let k = 0; k < 3; k++) sum[k] += (color ? srgbToLinear(image.pixels[i + k] / 255) : image.pixels[i + k] / 255) * a;
    weight += a;
    sum[3] += image.pixels[i + 3];
  }
  for (let k = 0; k < 3; k++) out[k] = weight > 0 ? (color ? linearToSrgb(sum[k] / weight) : sum[k] / weight) * 255 : 255;
  out[3] = sum[3] / (image.pixels.length / 4);
}

/** The material that shows the atlas; `maps`: its textures by slot. */
export function atlasMaterial(entries: readonly AtlasEntry[], id: string, name: string, maps: Partial<Record<TextureSlot, string>>): Material {
  const first = entries[0].material;
  const peak = emissionPeak(entries);
  const glowing = entries.find((e) => e.material.emissive !== '#000000')?.material;
  const masked = entries.some((e) => materialAlpha(e.material).mode === 'mask');
  return withoutAlphaDefaults({
    id,
    name,
    baseColor: '#ffffff',
    metallic: maps.metallic ? 1 : first.metallic,
    roughness: maps.roughness ? 1 : first.roughness,
    emissive: maps.emissive ? '#ffffff' : (glowing?.emissive ?? '#000000'),
    emissiveStrength: peak > 0 ? peak : 1,
    normalScale: 1,
    maps,
    ...(masked ? { alphaMode: 'mask' as const, alphaCutoff: 0.5 } : {}),
    doubleSided: entries.some((e) => materialAlpha(e.material).doubleSided),
  });
}

/** The cells as named regions of the atlas texture. */
export function atlasRegions(plan: AtlasPlan): TextureRegion[] {
  const taken = new Map<string, number>();
  return plan.entries.map((entry) => {
    const name = [...entry.names][0];
    const count = (taken.get(name) ?? 0) + 1;
    taken.set(name, count);
    return { name: count > 1 ? `${name} ${count}` : name, rect: entry.cell };
  });
}

/** The meshes and materials of one model's objects with the atlas on them. */
export function applyAtlas(state: DocState, plan: AtlasPlan, model: number, materialId: string): DocState {
  const objects = { ...state.objects };
  const changed = new Map<string, { uvs: Map<number, number[]>; faces: Set<number> }>();
  for (const { cell, area, uses } of plan.entries) {
    const left = cell[0] / plan.size;
    const bottom = 1 - (cell[1] + cell[3]) / plan.size;
    const [width, height] = [cell[2] / plan.size, cell[3] / plan.size];
    for (const use of uses) {
      if (use.model !== model) continue;
      const { mesh } = state.objects[use.objectId];
      const target = changed.get(use.objectId) ?? { uvs: new Map<number, number[]>(), faces: new Set<number>() };
      changed.set(use.objectId, target);
      for (const [f, shift] of use.faces) {
        target.faces.add(f);
        const old = mesh.uvs?.[f] ?? new Array<number>(mesh.faces[f].length * 2).fill(0);
        target.uvs.set(
          f,
          area
            ? old.map((x, i) => (i % 2 === 0 ? left : bottom) + ((x - shift[i % 2] - area[i % 2]) / (area[2 + (i % 2)] - area[i % 2])) * (i % 2 === 0 ? width : height))
            : old.map((_, i) => (i % 2 === 0 ? left + width / 2 : bottom + height / 2)),
        );
      }
    }
  }
  for (const [id, { uvs, faces }] of changed) {
    const object = objects[id];
    let mesh: PolyMesh = withUvs(object.mesh, uvs);
    const all = mesh.faces.every((_, f) => faces.has(f));
    if (all) mesh = withFaceMaterials(mesh, undefined);
    else mesh = withFaceMaterials(mesh, mesh.faces.map((_, f) => (faces.has(f) ? materialId : (mesh.faceMaterials?.[f] ?? null))));
    objects[id] = { ...object, mesh, materialId: all ? materialId : object.materialId };
  }
  return { ...state, objects };
}

/** Materials that nothing in the document shows any more. */
export function unusedMaterials(state: DocState, among: Iterable<string>): string[] {
  const used = new Set<string>();
  for (const o of Object.values(state.objects)) {
    if (o.materialId) used.add(o.materialId);
    for (const id of o.mesh.faceMaterials ?? []) if (id) used.add(id);
    for (const id of Object.values(o.asset?.overrides ?? {})) if (id) used.add(id);
  }
  for (const asset of Object.values(state.assets ?? {})) for (const part of asset.parts) if (part.materialId) used.add(part.materialId);
  return [...new Set(among)].filter((id) => !used.has(id));
}
