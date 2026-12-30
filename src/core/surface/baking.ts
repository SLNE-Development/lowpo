// Baking what surfaces look like (colour, roughness, metal, emission) and wear into the texture of a target. DOM-free.
import { buildJob } from '../../bake/geometry';
import { DILATION, runBake } from '../../bake/bake';
import { Bvh } from '../../bake/bvh';
import { dilate } from '../../bake/dilate';
import { findSource, type SourceHit } from '../../bake/find';
import { rasterizeTriangle } from '../../bake/raster';
import { cosineDirection, hammersley, hash32 } from '../../bake/sampling';
import { partMaterial } from '../assets/model';
import { instanceWorldTransform } from '../instances/model';
import { materialAlpha, defaultMaterial } from '../materials';
import { linearToSrgb, srgbToLinear } from '../mesh/cornerColors';
import { shownFaceMaterial } from '../mesh/faceMaterials';
import { triangulate } from '../mesh/polymesh';
import { unwrap } from '../mesh/uv';
import { posedMesh } from '../rig/skinning';
import { own } from '../state';
import type { BakeRequest, DocState, Material, PolyMesh, Services, TextureSlot, Vec3 } from '../types';
import { newImage, pacer, readTexture, requirePixels, sampleImage, worldMeshOf, type Image } from './common';
import { withUvs } from './mapping';

/** World-space triangles of some objects with everything that decides how they look. */
export interface LookSoup {
  positions: Float32Array;
  /** Smooth normals per corner. */
  normals: Float32Array;
  uvs: Float32Array;
  /** Linear r, g, b, a per corner; null if nothing has vertex colours. */
  colors: Float32Array | null;
  /** Per triangle: index into `materials`. */
  material: Uint32Array;
  materials: Material[];
}

const NO_MATERIAL: Material = { ...defaultMaterial, id: '', name: '' };

/** The objects as displayed (modifiers, pose, visible instances), triangles counter-clockwise from the front. */
export function lookSoup(state: DocState, ids: readonly string[]): LookSoup {
  const materials: Material[] = [];
  const indexOf = new Map<string | null, number>();
  const parts: { positions: Float32Array; normals: Float32Array; uvs?: Float32Array; colors?: Float32Array; material: Uint32Array }[] = [];
  for (const id of ids) {
    const object = state.objects[id];
    const mesh = posedMesh(state, id);
    const soup = triangulate(mesh, true);
    const count = soup.triToFace.length;
    const asset = object.asset && own(state.assets ?? {}, object.asset.id);
    const materialOf = (f: number): string | null => {
      if (!asset) return shownFaceMaterial(mesh, f, object.materialId);
      const part = asset.parts.find((x) => f >= x.faceStart && f < x.faceStart + x.faceCount);
      return part ? partMaterial(part, object.asset?.overrides) : (object.asset?.overrides?.['*'] ?? null);
    };
    const material = new Uint32Array(count);
    for (let t = 0; t < count; t++) {
      const key = materialOf(soup.triToFace[t]);
      let index = indexOf.get(key);
      if (index === undefined) {
        index = materials.length;
        indexOf.set(key, index);
        materials.push((key !== null && own(state.materials, key)) || NO_MATERIAL);
      }
      material[t] = index;
    }
    const transforms = object.instances ? object.instances.items.filter((item) => item.visible !== false).map((item) => instanceWorldTransform(object, item)) : [object.transform];
    for (const transform of transforms) {
      const { matrix, mirrored } = worldMeshOf({ transform }, { positions: [], faces: [] });
      const positions = new Float32Array(soup.positions.length);
      const normals = new Float32Array(positions.length);
      const uvs = soup.uvs?.slice();
      const colors = soup.colors?.slice();
      const m = matrix;
      // Normals turn with the cofactors of the matrix.
      const c = [m[5] * m[10] - m[6] * m[9], m[6] * m[8] - m[4] * m[10], m[4] * m[9] - m[5] * m[8], m[2] * m[9] - m[1] * m[10], m[0] * m[10] - m[2] * m[8], m[1] * m[8] - m[0] * m[9], m[1] * m[6] - m[2] * m[5], m[2] * m[4] - m[0] * m[6], m[0] * m[5] - m[1] * m[4]];
      const s = mirrored ? -1 : 1;
      for (let i = 0; i < positions.length; i += 3) {
        const [x, y, z] = [soup.positions[i], soup.positions[i + 1], soup.positions[i + 2]];
        const [a, b, d] = [soup.normals[i], soup.normals[i + 1], soup.normals[i + 2]];
        const n = [0, 3, 6].map((r) => (c[r] * a + c[r + 1] * b + c[r + 2] * d) * s);
        const length = Math.hypot(n[0], n[1], n[2]) || 1;
        for (let k = 0; k < 3; k++) {
          positions[i + k] = m[k * 4] * x + m[k * 4 + 1] * y + m[k * 4 + 2] * z + m[k * 4 + 3];
          normals[i + k] = n[k] / length;
        }
      }
      if (mirrored) {
        // Corners 1 and 2 change places, so that the winding stays outward.
        const swap = (data: Float32Array | undefined, width: number) => {
          if (data) for (let o = 0; o < data.length; o += width * 3) for (let k = 0; k < width; k++) [data[o + width + k], data[o + width * 2 + k]] = [data[o + width * 2 + k], data[o + width + k]];
        };
        swap(positions, 3);
        swap(normals, 3);
        swap(uvs, 2);
        swap(colors, 4);
      }
      parts.push({ positions, normals, uvs, colors, material });
    }
  }
  const triangles = parts.reduce((n, p) => n + p.material.length, 0);
  const out: LookSoup = {
    positions: new Float32Array(triangles * 9),
    normals: new Float32Array(triangles * 9),
    uvs: new Float32Array(triangles * 6),
    colors: parts.some((p) => p.colors) ? new Float32Array(triangles * 12).fill(1) : null,
    material: new Uint32Array(triangles),
    materials,
  };
  let at = 0;
  for (const part of parts) {
    out.positions.set(part.positions, at * 9);
    out.normals.set(part.normals, at * 9);
    if (part.uvs) out.uvs.set(part.uvs, at * 6);
    if (part.colors) out.colors!.set(part.colors, at * 12);
    out.material.set(part.material, at);
    at += part.material.length;
  }
  return out;
}

/** How a surface point looks. Colours are linear. */
export interface Look {
  color: [number, number, number];
  /** Opacity as the material uses it: 1 for opaque ones, 0 or 1 for cutouts. */
  alpha: number;
  roughness: number;
  metallic: number;
  /** Emission including its strength. */
  emission: [number, number, number];
}

const luminance = (p: ArrayLike<number>) => (0.2126 * p[0] + 0.7152 * p[1] + 0.0722 * p[2]) / 255;

/** Reads the images of the materials once; the function gives the look at a point of a triangle. */
export async function lookReader(services: Services, state: DocState, soup: LookSoup): Promise<(triangle: number, u: number, v: number, out: Look) => void> {
  const images = new Map<string, Image>();
  const load = async (id: string | undefined) => {
    const texture = id === undefined ? undefined : own(state.textures, id);
    if (!texture) return null;
    if (!images.has(texture.id)) images.set(texture.id, await readTexture(services, texture));
    return images.get(texture.id)!;
  };
  const linear = (hex: string): Vec3 => {
    const n = parseInt(hex.slice(1), 16);
    return [srgbToLinear((n >> 16) / 255), srgbToLinear(((n >> 8) & 255) / 255), srgbToLinear((n & 255) / 255)];
  };
  const ready = await Promise.all(
    soup.materials.map(async (m) => ({
      m,
      alpha: materialAlpha(m),
      color: linear(m.baseColor),
      emissive: linear(m.emissive),
      maps: { baseColor: await load(m.maps.baseColor), roughness: await load(m.maps.roughness), metallic: await load(m.maps.metallic), emissive: await load(m.maps.emissive) },
    })),
  );
  const s = [255, 255, 255, 255];
  return (t, b1, b2, out) => {
    const { m, alpha, color, emissive, maps } = ready[soup.material[t]];
    const b0 = 1 - b1 - b2;
    const u = soup.uvs[t * 6] * b0 + soup.uvs[t * 6 + 2] * b1 + soup.uvs[t * 6 + 4] * b2;
    const v = soup.uvs[t * 6 + 1] * b0 + soup.uvs[t * 6 + 3] * b1 + soup.uvs[t * 6 + 5] * b2;
    if (maps.baseColor) sampleImage(maps.baseColor, u, v, s);
    else s.fill(255);
    out.alpha = alpha.mode === 'opaque' ? 1 : alpha.mode === 'mask' ? (s[3] / 255 >= alpha.threshold ? 1 : 0) : (s[3] / 255) * alpha.opacity;
    for (let k = 0; k < 3; k++) {
      let value = srgbToLinear(s[k] / 255) * color[k];
      if (soup.colors) value *= soup.colors[t * 12 + k] * b0 + soup.colors[t * 12 + 4 + k] * b1 + soup.colors[t * 12 + 8 + k] * b2;
      out.color[k] = value;
    }
    const scalar = (image: Image | null, factor: number) => {
      if (!image) return factor;
      sampleImage(image, u, v, s);
      return luminance(s) * factor;
    };
    out.roughness = scalar(maps.roughness, m.roughness);
    out.metallic = scalar(maps.metallic, m.metallic);
    if (maps.emissive) sampleImage(maps.emissive, u, v, s);
    else s.fill(255);
    for (let k = 0; k < 3; k++) out.emission[k] = srgbToLinear(s[k] / 255) * emissive[k] * m.emissiveStrength;
  };
}

/** Which point of which triangle every texel shows; row 0 at the top. */
export interface TexelMap {
  size: number;
  /** -1 = empty. */
  triangle: Int32Array;
  b1: Float32Array;
  b2: Float32Array;
  covered: number;
  /** Share of the covered texels that more than one triangle claims. */
  overlap: number;
}

export function texelMap(uvs: Float32Array, size: number): TexelMap {
  const map: TexelMap = { size, triangle: new Int32Array(size * size).fill(-1), b1: new Float32Array(size * size), b2: new Float32Array(size * size), covered: 0, overlap: 0 };
  const twice = new Uint8Array(size * size);
  let overlaps = 0;
  for (let t = 0; t * 6 < uvs.length; t++) {
    const o = t * 6;
    rasterizeTriangle(uvs[o], uvs[o + 1], uvs[o + 2], uvs[o + 3], uvs[o + 4], uvs[o + 5], size, (x, y, b0, b1, b2) => {
      const i = (size - 1 - y) * size + x;
      if (map.triangle[i] !== -1) {
        // A texel exactly on the edge between two triangles belongs to both; that is no overlap.
        if (!twice[i] && Math.min(b0, b1, b2) > 1e-4) {
          twice[i] = 1;
          overlaps++;
        }
        return;
      }
      map.triangle[i] = t;
      map.b1[i] = b1;
      map.b2[i] = b2;
      map.covered++;
    });
  }
  map.overlap = map.covered > 0 ? overlaps / map.covered : 0;
  return map;
}

export type UnwrapMode = 'auto' | 'always' | 'never';

/** More than this share of doubly used texels means that a layout cannot take a baked texture. */
const OVERLAP = 0.02;

/**
 * The document with a target whose UVs can take a baked texture. 'auto' makes new UVs only where there are none, or
 * where faces share texels (tiling or stacked layouts).
 */
export function bakeableTarget(state: DocState, id: string, mode: UnwrapMode, size: number): { state: DocState; unwrapped: boolean; overlap: number } {
  const object = state.objects[id];
  const shownUvs = posedMesh(state, id).uvs;
  const overlap = shownUvs ? texelMap(lookSoup(state, [id]).uvs, 256).overlap : 0;
  const usable = shownUvs !== undefined && overlap <= OVERLAP;
  if (mode === 'never' && !shownUvs) throw new Error(`"${object.name}" has no UVs. Unwrap it first (uv.unwrap), or allow it with unwrap "auto".`);
  if (mode === 'never' || (mode === 'auto' && usable)) return { state, unwrapped: false, overlap };
  const { uvs } = unwrap(object.mesh, { method: 'smart', margin: Math.min(0.02, 8 / size) }).mesh;
  const mesh: PolyMesh = withUvs(object.mesh, new Map(uvs!.map((uv, f) => [f, uv])));
  return { state: { ...state, objects: { ...state.objects, [id]: { ...object, mesh } } }, unwrapped: true, overlap: 0 };
}

export interface LookLayers {
  size: number;
  /** Weight per texel: how many samples found something. */
  weight: Float32Array;
  /** Samples of a texel inside the charts. */
  inside: Float32Array;
  color: Float32Array;
  alpha: Float32Array;
  surface: Float32Array;
  emission: Float32Array;
}

/**
 * Computes the look of every texel of a target. `shade` writes the look at a texel of the big map and returns false where
 * there is nothing. The result is `antialias` times smaller than the map.
 */
export async function bakeLook(map: TexelMap, antialias: number, shade: (index: number, triangle: number, b1: number, b2: number, out: Look) => boolean, pause: () => Promise<void> | void): Promise<LookLayers> {
  const size = map.size / antialias;
  const layer = (channels: number) => new Float32Array(size * size * channels);
  const layers: LookLayers = { size, weight: layer(1), inside: layer(1), color: layer(3), alpha: layer(1), surface: layer(2), emission: layer(3) };
  const look: Look = { color: [0, 0, 0], alpha: 1, roughness: 1, metallic: 0, emission: [0, 0, 0] };
  for (let y = 0; y < map.size; y++) {
    for (let x = 0; x < map.size; x++) {
      const i = y * map.size + x;
      if ((i & 255) === 0) await pause();
      const t = map.triangle[i];
      if (t === -1) continue;
      const j = Math.floor(y / antialias) * size + Math.floor(x / antialias);
      layers.inside[j]++;
      if (!shade(i, t, map.b1[i], map.b2[i], look)) continue;
      layers.weight[j]++;
      layers.alpha[j] += look.alpha;
      layers.surface[j * 2] += look.roughness;
      layers.surface[j * 2 + 1] += look.metallic;
      for (let k = 0; k < 3; k++) {
        layers.color[j * 3 + k] += look.color[k];
        layers.emission[j * 3 + k] += look.emission[k];
      }
    }
  }
  for (let j = 0; j < layers.weight.length; j++) {
    const w = layers.weight[j];
    if (w === 0) continue;
    layers.alpha[j] /= w;
    for (let k = 0; k < 2; k++) layers.surface[j * 2 + k] /= w;
    for (let k = 0; k < 3; k++) {
      layers.color[j * 3 + k] /= w;
      layers.emission[j * 3 + k] /= w;
    }
  }
  return layers;
}

export const lookSlots = ['baseColor', 'roughness', 'metallic', 'emissive'] as const;
export type LookSlot = (typeof lookSlots)[number];

export interface BakedLook {
  images: Partial<Record<LookSlot, Image>>;
  /** What the material needs: factors, neutral where there is a map. */
  values: { baseColor?: string; roughness?: number; metallic?: number; emissive?: string; emissiveStrength?: number };
  /** Share of the texels inside the charts that found something. */
  coverage: number;
}

/** Layers as images. A channel that is the same everywhere becomes a plain value (base colour is always an image). */
export function lookImages(layers: LookLayers, slots: readonly LookSlot[]): BakedLook {
  const { size, weight } = layers;
  const found: number[] = [];
  let inside = 0;
  for (let j = 0; j < weight.length; j++) {
    if (layers.inside[j] > 0) inside++;
    if (weight[j] > 0) found.push(j);
  }
  const mask = Uint8Array.from(weight, (w) => (w > 0 ? 1 : 0));
  const paint = (write: (j: number, out: number[]) => void): Image => {
    const image = newImage(size, size);
    const out = [0, 0, 0, 255];
    const sum = [0, 0, 0, 0];
    for (const j of found) {
      write(j, out);
      image.pixels.set(out, j * 4);
      for (let k = 0; k < 4; k++) sum[k] += out[k];
    }
    // Everything else gets the average, so that small mipmaps do not show a foreign background.
    const mean = sum.map((x) => Math.round(x / Math.max(1, found.length)));
    for (let j = 0; j < mask.length; j++) if (!mask[j]) image.pixels.set(mean, j * 4);
    dilate(image.pixels, mask, size, DILATION);
    return image;
  };
  const images: BakedLook['images'] = {};
  const values: BakedLook['values'] = {};
  for (const slot of slots) {
    if (slot === 'baseColor') {
      images.baseColor = paint((j, out) => {
        for (let k = 0; k < 3; k++) out[k] = linearToSrgb(Math.min(1, layers.color[j * 3 + k])) * 255;
        out[3] = layers.alpha[j] * 255;
      });
      values.baseColor = '#ffffff';
    } else if (slot === 'emissive') {
      const peak = found.reduce((n, j) => Math.max(n, layers.emission[j * 3], layers.emission[j * 3 + 1], layers.emission[j * 3 + 2]), 0);
      if (peak <= 0) {
        values.emissive = '#000000';
        values.emissiveStrength = 1;
        continue;
      }
      images.emissive = paint((j, out) => {
        for (let k = 0; k < 3; k++) out[k] = linearToSrgb(layers.emission[j * 3 + k] / peak) * 255;
        out[3] = 255;
      });
      values.emissive = '#ffffff';
      values.emissiveStrength = Math.min(100, peak);
    } else {
      const c = slot === 'roughness' ? 0 : 1;
      let [low, high] = [Infinity, -Infinity];
      for (const j of found) [low, high] = [Math.min(low, layers.surface[j * 2 + c]), Math.max(high, layers.surface[j * 2 + c])];
      if (!(high - low > 1 / 255)) {
        values[slot] = found.length > 0 ? Math.round(((low + high) / 2) * 1e4) / 1e4 : slot === 'roughness' ? 0.6 : 0;
        continue;
      }
      images[slot] = paint((j, out) => {
        out[0] = out[1] = out[2] = layers.surface[j * 2 + c] * 255;
        out[3] = 255;
      });
      values[slot] = 1;
    }
  }
  return { images, values, coverage: inside > 0 ? found.length / inside : 0 };
}

/** The shader of bake.transfer: the look of the source surface that belongs to each point of the target. */
export async function transferShader(services: Services, state: DocState, target: LookSoup, sourceIds: readonly string[], maxDistance: number) {
  const sources = lookSoup(state, sourceIds);
  if (sources.material.length === 0) throw new Error('The source objects have no faces');
  const bvh = new Bvh(sources.positions);
  const read = await lookReader(services, state, sources);
  const hit: SourceHit = { triangle: -1, u: 0, v: 0, along: 0 };
  const { positions: p, normals: n } = target;
  return (_index: number, t: number, b1: number, b2: number, out: Look): boolean => {
    const b0 = 1 - b1 - b2;
    const o = t * 9;
    const at = (list: Float32Array, k: number) => list[o + k] * b0 + list[o + 3 + k] * b1 + list[o + 6 + k] * b2;
    let [nx, ny, nz] = [at(n, 0), at(n, 1), at(n, 2)];
    const length = Math.hypot(nx, ny, nz);
    if (!(length > 1e-12)) return false;
    [nx, ny, nz] = [nx / length, ny / length, nz / length];
    const [px, py, pz] = [at(p, 0), at(p, 1), at(p, 2)];
    if (!findSource(bvh, sources.positions, px, py, pz, nx, ny, nz, maxDistance, hit)) return false;
    read(hit.triangle, hit.u, hit.v, out);
    // Through the holes of a cutout one sees what lies behind.
    let { along } = hit;
    for (let step = 0; step < 16 && out.alpha === 0; step++) {
      if (!bvh.closest(px + nx * along, py + ny * along, pz + nz * along, -nx, -ny, -nz, 1e-5 * maxDistance, maxDistance + along, true, nx, ny, nz)) return false;
      along -= bvh.hitT;
      read(bvh.hitTriangle, bvh.hitU, bvh.hitV, out);
    }
    if (out.alpha === 0) return false;
    out.alpha = 1;
    return true;
  };
}

/** Diagonal of the bounding box of world-space positions. */
export function diagonalOf(positions: ArrayLike<number>): number {
  const min = [Infinity, Infinity, Infinity];
  const max = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < positions.length; i++) [min[i % 3], max[i % 3]] = [Math.min(min[i % 3], positions[i]), Math.max(max[i % 3], positions[i])];
  return positions.length > 0 ? Math.hypot(max[0] - min[0], max[1] - min[1], max[2] - min[2]) : 0;
}

/** Smooth noise in space, -1..1, the same for the same seed. */
export function noise3(x: number, y: number, z: number, seed: number): number {
  const [ix, iy, iz] = [Math.floor(x), Math.floor(y), Math.floor(z)];
  const fade = (t: number) => t * t * t * (t * (t * 6 - 15) + 10);
  const [fx, fy, fz] = [fade(x - ix), fade(y - iy), fade(z - iz)];
  let sum = 0;
  for (let c = 0; c < 8; c++) {
    const [a, b, d] = [c & 1, (c >> 1) & 1, c >> 2];
    const value = hash32(hash32(hash32(hash32(seed) ^ (ix + a)) ^ (iy + b)) ^ (iz + d)) / 2147483648 - 1;
    sum += value * (a ? fx : 1 - fx) * (b ? fy : 1 - fy) * (d ? fz : 1 - fz);
  }
  return sum;
}

export interface WearOptions {
  samples: number;
  /** Width of worn edges, reach of dirt, size of the irregularities, in meters. */
  edgeWidth: number;
  dirtDistance: number;
  noiseSize: number;
  seed: number;
}

/**
 * Wear at points of a surface: how close a convex edge is (`edge`) and how hidden the point is (`dirt`), both 0..1,
 * with irregular borders. `scene`: everything that hides (the target included).
 */
export function wearReader(target: LookSoup, scene: Float32Array, o: WearOptions, variation: number) {
  const self = new Bvh(target.positions);
  const all = scene === target.positions ? self : new Bvh(scene);
  const points = hammersley(o.samples);
  const bias = diagonalOf(target.positions) * 1e-5;
  const local = new Float64Array(3);
  const { positions: p, normals } = target;
  return (index: number, t: number, b1: number, b2: number): { edge: number; dirt: number } => {
    const b0 = 1 - b1 - b2;
    const q = t * 9;
    const at = (list: Float32Array, k: number) => list[q + k] * b0 + list[q + 3 + k] * b1 + list[q + 6 + k] * b2;
    const [e1x, e1y, e1z, e2x, e2y, e2z] = [p[q + 3] - p[q], p[q + 4] - p[q + 1], p[q + 5] - p[q + 2], p[q + 6] - p[q], p[q + 7] - p[q + 1], p[q + 8] - p[q + 2]];
    // The face itself, not the smooth normal: an edge is one whatever the shading.
    let [nx, ny, nz] = [e1y * e2z - e1z * e2y, e1z * e2x - e1x * e2z, e1x * e2y - e1y * e2x];
    const length = Math.hypot(nx, ny, nz);
    if (!(length > 0)) [nx, ny, nz] = [normals[q], normals[q + 1], normals[q + 2]];
    else [nx, ny, nz] = [nx / length, ny / length, nz / length];
    const [px, py, pz] = [at(p, 0), at(p, 1), at(p, 2)];
    const axis = Math.abs(nx) > 0.9 ? [-nz, 0, nx] : [0, nz, -ny];
    const al = Math.hypot(axis[0], axis[1], axis[2]);
    const [tx, ty, tz] = [axis[0] / al, axis[1] / al, axis[2] / al];
    const [bx, by, bz] = [ny * tz - nz * ty, nz * tx - nx * tz, nx * ty - ny * tx];
    const h = hash32(index);
    const [shift1, shift2] = [h / 4294967296, hash32(h) / 4294967296];
    let near = 0;
    let hidden = 0;
    for (let i = 0; i < o.samples; i++) {
      cosineDirection((points[i * 2] + shift1) % 1, (points[i * 2 + 1] + shift2) % 1, local);
      const [dx, dy, dz] = [tx * local[0] + bx * local[1], ty * local[0] + by * local[1], tz * local[0] + bz * local[1]];
      const [ux, uy, uz] = [nx * local[2], ny * local[2], nz * local[2]];
      if (all.occluded(px + nx * bias, py + ny * bias, pz + nz * bias, dx + ux, dy + uy, dz + uz, 0, o.dirtDistance)) hidden++;
      // Into the solid: a ray that soon leaves it through a face that looks elsewhere passes a convex edge.
      // Leaving through the opposite side only means that the part is thin.
      if (self.closest(px - nx * bias, py - ny * bias, pz - nz * bias, dx - ux, dy - uy, dz - uz, 0, o.edgeWidth)) {
        const g = self.hitTriangle * 9;
        const a = [p[g + 3] - p[g], p[g + 4] - p[g + 1], p[g + 5] - p[g + 2]];
        const b = [p[g + 6] - p[g], p[g + 7] - p[g + 1], p[g + 8] - p[g + 2]];
        const m = [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
        const facing = (m[0] * nx + m[1] * ny + m[2] * nz) / (Math.hypot(m[0], m[1], m[2]) || 1);
        if (facing > -0.7 && facing < 0.97) near++;
      }
    }
    const s = 1 / o.noiseSize;
    const grain = noise3(px * s, py * s, pz * s, o.seed) * 0.65 + noise3(px * s * 3.1, py * s * 3.1, pz * s * 3.1, o.seed + 1) * 0.35;
    // Next to a right-angled edge about half of the rays leave: that counts as fully worn.
    const shape = (value: number) => {
      if (value <= 0) return 0;
      const x = Math.min(1, Math.max(0, value * (1 + grain * variation) + grain * variation * 0.35 * Math.min(1, value * 4)));
      return x * x * (3 - 2 * x);
    };
    return { edge: shape((near / o.samples) * 2), dirt: shape((hidden / o.samples) * 1.5) };
  };
}

/** A normal or occlusion bake through the worker, or in the call where there is none (scripts without a window, tests). */
export async function bakeGeometry(services: Services, state: DocState, request: BakeRequest): Promise<{ image: Image; coverage: number }> {
  const pixels = requirePixels(services);
  if (services.baker) {
    const output = await services.baker.bake(state, request);
    return { image: await pixels.pixels({ id: '', name: 'bake', mimeType: 'image/png', data: output.data, width: request.size, height: request.size }), coverage: output.coverage };
  }
  const result = runBake(buildJob(state, request));
  return { image: { width: request.size, height: request.size, pixels: result.pixels }, coverage: result.covered > 0 ? result.hits / result.covered : 0 };
}

/** Pauses for long work that shows up in the activity list and can be cancelled there. */
export function watchedWork(services: Services, title: string, total: number | null = null) {
  let stopped = false;
  const job = services.jobs?.start({ kind: 'other', title, total, cancel: () => (stopped = true) });
  const wait = pacer();
  return {
    pause: (): Promise<void> | void => {
      if (stopped) throw new Error(`${title} was cancelled`);
      return wait();
    },
    step: (done: number, current?: string) => job?.progress(done, total, current),
    async finish<T>(work: () => Promise<T>): Promise<T> {
      try {
        const result = await work();
        job?.finish();
        return result;
      } catch (error) {
        if (stopped) job?.cancelled();
        else job?.fail(error);
        throw error;
      }
    },
  };
}

export const slotNames: Record<TextureSlot, string> = { baseColor: 'Color', normal: 'Normal', roughness: 'Roughness', metallic: 'Metallic', emissive: 'Emissive', occlusion: 'Occlusion' };
