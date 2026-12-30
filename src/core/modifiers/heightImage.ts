// The brightness of a texture for the displace modifier. Modifiers are evaluated in one go, so the image is decoded here
// without waiting: PNG, the format the app paints and bakes in. (src/imaging reads every format, but only asynchronously.)
import { unzlibSync } from 'three/examples/jsm/libs/fflate.module.js';
import { base64ToBytes } from '../fileFormat';
import type { Texture } from '../types';

export interface HeightImage {
  /** Brightness 0..1 at the texture coordinate (v up), between pixels interpolated, repeated beyond 0..1. */
  sample(u: number, v: number): number;
}

const MAX_PIXELS = 8192 * 8192;
const CHANNELS: Record<number, number> = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

/** Brightness 0..1 per pixel, row by row from the top. 8 and 16 bits per channel, or a palette; not interlaced. */
function decodeBrightness(bytes: Uint8Array): { width: number; height: number; values: Float32Array } {
  const damaged = () => new Error('The PNG image of the texture is damaged');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (bytes.length < 33 || view.getUint32(0) !== 0x89504e47) throw new Error('Displacement reads PNG textures only');
  const [width, height, depth, type] = [view.getUint32(16), view.getUint32(20), bytes[24], bytes[25]];
  const channels = CHANNELS[type];
  if (!channels || (depth !== 8 && !(depth === 16 && type !== 3)) || bytes[28] !== 0) throw new Error('Displacement reads PNG textures with 8 or 16 bits per channel that are not interlaced');
  if (width * height > MAX_PIXELS) throw new Error('The texture is too large for a displacement');
  const parts: Uint8Array[] = [];
  let palette: Uint8Array | null = null;
  for (let p = 8; p + 12 <= bytes.length; ) {
    const length = view.getUint32(p);
    const name = String.fromCharCode(...bytes.subarray(p + 4, p + 8));
    if (p + 12 + length > bytes.length) throw damaged();
    if (name === 'IDAT') parts.push(bytes.subarray(p + 8, p + 8 + length));
    if (name === 'PLTE') palette = bytes.subarray(p + 8, p + 8 + length);
    if (name === 'IEND') break;
    p += 12 + length;
  }
  const packed = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let at = 0;
  for (const part of parts) {
    packed.set(part, at);
    at += part.length;
  }
  const step = (channels * depth) / 8;
  const stride = width * step;
  let raw: Uint8Array;
  try {
    raw = unzlibSync(packed, { out: new Uint8Array((stride + 1) * height) });
  } catch {
    throw damaged();
  }
  if (raw.length !== (stride + 1) * height) throw damaged();
  const values = new Float32Array(width * height);
  const sample = (i: number) => (depth === 16 ? (raw[i] * 256 + raw[i + 1]) / 65535 : raw[i] / 255);
  for (let y = 0; y < height; y++) {
    const start = y * (stride + 1) + 1;
    const filter = raw[start - 1];
    for (let i = 0; i < stride; i++) {
      const left = i >= step ? raw[start + i - step] : 0;
      const up = y > 0 ? raw[start + i - stride - 1] : 0;
      const corner = y > 0 && i >= step ? raw[start + i - stride - 1 - step] : 0;
      let add = 0;
      if (filter === 1) add = left;
      else if (filter === 2) add = up;
      else if (filter === 3) add = (left + up) >> 1;
      else if (filter === 4) {
        const estimate = left + up - corner;
        const [a, b, c] = [Math.abs(estimate - left), Math.abs(estimate - up), Math.abs(estimate - corner)];
        add = a <= b && a <= c ? left : b <= c ? up : corner;
      } else if (filter !== 0) throw damaged();
      raw[start + i] = (raw[start + i] + add) & 255;
    }
    for (let x = 0; x < width; x++) {
      const i = start + x * step;
      let rgb: [number, number, number];
      if (type === 3) {
        const c = raw[i] * 3;
        if (!palette || c + 2 >= palette.length) throw damaged();
        rgb = [palette[c] / 255, palette[c + 1] / 255, palette[c + 2] / 255];
      } else if (channels < 3) rgb = [sample(i), sample(i), sample(i)];
      else rgb = [sample(i), sample(i + step / channels), sample(i + (2 * step) / channels)];
      values[y * width + x] = channels < 3 && type !== 3 ? rgb[0] : 0.2126 * rgb[0] + 0.7152 * rgb[1] + 0.0722 * rgb[2];
    }
  }
  return { width, height, values };
}

const cache = new WeakMap<Texture, HeightImage>();

/** The texture as a height image. Kept as long as the texture object lives. */
export function heightImage(texture: Texture): HeightImage {
  let image = cache.get(texture);
  if (!image) {
    if (texture.mimeType !== 'image/png') throw new Error(`"${texture.name}" is a ${texture.mimeType.slice(6).toUpperCase()} image: displacement reads PNG textures only`);
    const { width, height, values } = decodeBrightness(base64ToBytes(texture.data));
    const pixel = (x: number, y: number) => values[(((y % height) + height) % height) * width + (((x % width) + width) % width)];
    image = {
      sample(u, v) {
        const x = u * width - 0.5;
        const y = (1 - v) * height - 0.5;
        const [i, j] = [Math.floor(x), Math.floor(y)];
        const [s, t] = [x - i, y - j];
        return (pixel(i, j) * (1 - s) + pixel(i + 1, j) * s) * (1 - t) + (pixel(i, j + 1) * (1 - s) + pixel(i + 1, j + 1) * s) * t;
      },
    };
    cache.set(texture, image);
  }
  return image;
}
