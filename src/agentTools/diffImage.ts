// The difference of two pictures of one size: what changed in magenta over the faded second picture.
import { decodePng, encodePng } from '../imaging/png';
import type { Rgba } from '../imaging/pixels';

/** Smaller steps than this in every channel are noise of the renderer (antialiased edges). */
const THRESHOLD = 12;

/** Returns the picture and the share of pixels (0..1) that differ. */
export function diffPixels(before: Uint8ClampedArray, after: Uint8ClampedArray): { pixels: Rgba; changed: number } {
  const pixels = new Uint8ClampedArray(after.length);
  let count = 0;
  for (let i = 0; i < after.length; i += 4) {
    const step = Math.max(Math.abs(before[i] - after[i]), Math.abs(before[i + 1] - after[i + 1]), Math.abs(before[i + 2] - after[i + 2]));
    const grey = 0.2126 * after[i] + 0.7152 * after[i + 1] + 0.0722 * after[i + 2];
    const faded = 40 + grey * 0.45;
    if (step > THRESHOLD) {
      count++;
      const strength = Math.min(1, 0.45 + step / 160);
      pixels[i] = faded + (255 - faded) * strength;
      pixels[i + 1] = faded * (1 - strength);
      pixels[i + 2] = faded + (200 - faded) * strength;
    } else pixels[i] = pixels[i + 1] = pixels[i + 2] = faded;
    pixels[i + 3] = 255;
  }
  return { pixels, changed: count / Math.max(1, after.length / 4) };
}

const bytesOf = (base64: string) => Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));

function toBase64(bytes: Uint8Array): string {
  let text = '';
  for (let i = 0; i < bytes.length; i += 0x8000) text += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(text);
}

export async function diffImages(before: string, after: string): Promise<{ base64: string; changed: number }> {
  const [a, b] = [await decodePng(bytesOf(before)), await decodePng(bytesOf(after))];
  if (!a || !b) throw new Error('The rendered pictures could not be read');
  if (a.width !== b.width || a.height !== b.height) throw new Error('The two pictures differ in size');
  const { pixels, changed } = diffPixels(a.pixels, b.pixels);
  return { base64: toBase64(await encodePng(pixels, b.width, b.height)), changed };
}
