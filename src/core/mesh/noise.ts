// Gradient noise in space: the same position and seed always give the same value. DOM-free.

function cellHash(x: number, y: number, z: number, seed: number): number {
  let h = (seed | 0) ^ 0x9e3779b9;
  h = Math.imul(h ^ x, 0x85ebca6b);
  h = Math.imul(h ^ (h >>> 13) ^ y, 0xc2b2ae35);
  h = Math.imul(h ^ (h >>> 16) ^ z, 0x27d4eb2f);
  h = Math.imul(h ^ (h >>> 15), 0x165667b1);
  return (h ^ (h >>> 16)) >>> 0;
}

/** The 12 edge directions of a cube (four of them twice), as in improved Perlin noise. */
function gradient(hash: number, x: number, y: number, z: number): number {
  const h = hash & 15;
  const u = h < 8 ? x : y;
  const v = h < 4 ? y : h === 12 || h === 14 ? x : z;
  return ((h & 1) === 0 ? u : -u) + ((h & 2) === 0 ? v : -v);
}

const fade = (t: number) => t * t * t * (t * (t * 6 - 15) + 10);
const mix = (a: number, b: number, t: number) => a + (b - a) * t;

function layer(x: number, y: number, z: number, seed: number): number {
  const [i, j, k] = [Math.floor(x), Math.floor(y), Math.floor(z)];
  const [fx, fy, fz] = [x - i, y - j, z - k];
  const at = (a: number, b: number, c: number) => gradient(cellHash(i + a, j + b, k + c, seed), fx - a, fy - b, fz - c);
  const [u, v, w] = [fade(fx), fade(fy), fade(fz)];
  return mix(mix(mix(at(0, 0, 0), at(1, 0, 0), u), mix(at(0, 1, 0), at(1, 1, 0), u), v), mix(mix(at(0, 0, 1), at(1, 0, 1), u), mix(at(0, 1, 1), at(1, 1, 1), u), v), w);
}

/** Noise within -1..1 with features of about size 1. Every further octave adds detail of half the size and half the height. */
export function noise3(x: number, y: number, z: number, seed = 0, octaves = 1): number {
  let sum = 0;
  let total = 0;
  let height = 1;
  let scale = 1;
  for (let o = 0; o < octaves; o++) {
    // Shifted per octave, because the noise is 0 on every whole number.
    const shift = 0.37 + o * 19.19;
    sum += layer(x * scale + shift, y * scale + shift, z * scale + shift, seed + o * 1013) * height;
    total += height;
    height /= 2;
    scale *= 2;
  }
  return total > 0 ? Math.max(-1, Math.min(1, sum / total)) : 0;
}
