// Exploded views: every part moves away from the centre of the model, in proportion to how far from it it is. DOM-free.
import type { Vec3 } from '../types';
import type { ExplodeBy } from './service';
import { boundsOf, type ModelSoup } from './soup';

/** Part number per triangle, numbered from 0 in the order they appear. */
export function partsOf(soup: ModelSoup, by: ExplodeBy): { part: Uint32Array; count: number } {
  const part = new Uint32Array(soup.count);
  const numbers = new Map<string | number, number>();
  const numberOf = (key: string | number) => {
    let n = numbers.get(key);
    if (n === undefined) numbers.set(key, (n = numbers.size));
    return n;
  };
  if (by !== 'pieces') {
    for (let t = 0; t < soup.count; t++) {
      const object = soup.object[t];
      const group = by === 'groups' ? soup.objects[object].group : null;
      part[t] = numberOf(group !== null ? `g:${group}` : object);
    }
    return { part, count: numbers.size };
  }
  // Triangles of an object that share a corner position hang together.
  const parent = new Uint32Array(soup.count).map((_, i) => i);
  const find = (i: number) => {
    while (parent[i] !== i) i = parent[i] = parent[parent[i]];
    return i;
  };
  let corners = new Map<string, number>();
  let object = -1;
  for (let t = 0; t < soup.count; t++) {
    if (soup.object[t] !== object) {
      object = soup.object[t];
      corners = new Map();
    }
    for (let c = 0; c < 3; c++) {
      const i = t * 9 + c * 3;
      const key = `${Math.round(soup.positions[i] * 1e4)},${Math.round(soup.positions[i + 1] * 1e4)},${Math.round(soup.positions[i + 2] * 1e4)}`;
      const other = corners.get(key);
      if (other === undefined) corners.set(key, t);
      else {
        const [a, b] = [find(t), find(other)];
        if (a !== b) parent[Math.max(a, b)] = Math.min(a, b);
      }
    }
  }
  for (let t = 0; t < soup.count; t++) part[t] = numberOf(find(t));
  return { part, count: numbers.size };
}

/** The soup with its parts moved apart (new positions, edges and bounds; everything else is shared) and how many parts moved. */
export function explode(soup: ModelSoup, distance: number, by: ExplodeBy): { soup: ModelSoup; parts: number; moved: number } {
  if (!soup.bounds) return { soup, parts: 0, moved: 0 };
  const { part, count } = partsOf(soup, by);
  const min = new Float64Array(count * 3).fill(Infinity);
  const max = new Float64Array(count * 3).fill(-Infinity);
  for (let i = 0; i < soup.positions.length; i++) {
    const k = part[Math.floor(i / 9)] * 3 + (i % 3);
    if (soup.positions[i] < min[k]) min[k] = soup.positions[i];
    if (soup.positions[i] > max[k]) max[k] = soup.positions[i];
  }
  const centre = soup.bounds.min.map((v, a) => (v + soup.bounds!.max[a]) / 2) as Vec3;
  const offset = min.map((v, k) => ((v + max[k]) / 2 - centre[k % 3]) * distance);
  let moved = 0;
  for (let p = 0; p < count; p++) if (Math.hypot(offset[p * 3], offset[p * 3 + 1], offset[p * 3 + 2]) > 1e-4) moved++;
  const positions = soup.positions.map((v, i) => v + offset[part[Math.floor(i / 9)] * 3 + (i % 3)]);
  const edges = soup.edges.map((v, i) => v + offset[part[soup.edgeTriangle[Math.floor(i / 6)]] * 3 + (i % 3)]);
  return { soup: { ...soup, positions, edges, bounds: boundsOf(positions) }, parts: count, moved };
}
