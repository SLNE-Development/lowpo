// How the triangles of a check scene hang together. Files hold one object per material with every flat face on corners of
// its own, so corners at the same place count as one, across objects of a model. DOM-free.
import type { Vec3 } from '../types';
import type { CheckScene } from './scene';

/** Corners closer than this (metres) are the same place. */
export const WELD = 2e-5;

export interface Topology {
  /** Place number per corner, 3 per triangle. */
  place: Uint32Array;
  placeCount: number;
  /** World position per place. */
  places: Float64Array;
  /** Place number per vertex number of the scene. */
  placeOf: Uint32Array;
  /**
   * The half-edge (triangle * 3 + corner it starts at) on the other side, or -1 at an open edge. Where more than two
   * triangles meet, those that belong together are paired: the same object, closest in its list.
   */
  twin: Int32Array;
  /** Triangles meeting at the edge of each half-edge. */
  valence: Uint16Array;
  /** Half-edges whose only neighbour runs the same way round: one of the two triangles is turned over. */
  against: Int32Array;
  /** Part number per triangle: what hangs together over paired edges. */
  part: Uint32Array;
  parts: Part[];
}

export interface Part {
  /** Its triangles. */
  triangles: Uint32Array;
  /** Every edge is paired. */
  closed: boolean;
  /** Signed volume (m³), positive with outward faces. Only means something for closed parts. */
  volume: number;
  area: number;
  min: Vec3;
  max: Vec3;
  /** Of the first triangle. */
  object: number;
  model: number;
}

export class UnionFind {
  readonly parent: Uint32Array;
  constructor(count: number) {
    this.parent = Uint32Array.from({ length: count }, (_, i) => i);
  }
  find(i: number): number {
    const { parent } = this;
    while (parent[i] !== i) {
      parent[i] = parent[parent[i]];
      i = parent[i];
    }
    return i;
  }
  /** False when they were joined already. The lower number stays the name. */
  join(a: number, b: number): boolean {
    a = this.find(a);
    b = this.find(b);
    if (a === b) return false;
    if (a < b) this.parent[b] = a;
    else this.parent[a] = b;
    return true;
  }
}

/** Numbers the vertices so that vertices of one model at the same place share a number. */
function weld(s: CheckScene): { placeOf: Uint32Array; places: Float64Array; placeCount: number } {
  const placeOf = new Uint32Array(s.vertexCount);
  const seen = new Uint8Array(s.vertexCount);
  const places: number[] = [];
  const owner: number[] = [];
  let bits = 1;
  while (bits < s.vertexCount * 2) bits *= 2;
  const head = new Int32Array(bits).fill(-1);
  const next: number[] = [];
  const cell = WELD * 8;
  const hash = (x: number, y: number, z: number) => ((Math.imul(x, 73856093) ^ Math.imul(y, 19349663) ^ Math.imul(z, 83492791)) >>> 0) & (bits - 1);
  for (let c = 0; c < s.count * 3; c++) {
    const v = s.corner[c];
    if (seen[v]) continue;
    seen[v] = 1;
    const model = s.objects[s.object[(c / 3) | 0]].model;
    const x = s.p[c * 3];
    const y = s.p[c * 3 + 1];
    const z = s.p[c * 3 + 2];
    const ax = Math.floor((x - WELD) / cell), bx = Math.floor((x + WELD) / cell);
    const ay = Math.floor((y - WELD) / cell), by = Math.floor((y + WELD) / cell);
    const az = Math.floor((z - WELD) / cell), bz = Math.floor((z + WELD) / cell);
    let found = -1;
    for (let i = ax; i <= bx && found < 0; i++)
      for (let j = ay; j <= by && found < 0; j++)
        for (let k = az; k <= bz && found < 0; k++)
          for (let q = head[hash(i, j, k)]; q >= 0; q = next[q]) {
            if (owner[q] === model && Math.abs(places[q * 3] - x) <= WELD && Math.abs(places[q * 3 + 1] - y) <= WELD && Math.abs(places[q * 3 + 2] - z) <= WELD) {
              found = q;
              break;
            }
          }
    if (found < 0) {
      found = owner.length;
      owner.push(model);
      places.push(x, y, z);
      const h = hash(Math.floor(x / cell), Math.floor(y / cell), Math.floor(z / cell));
      next.push(head[h]);
      head[h] = found;
    }
    placeOf[v] = found;
  }
  return { placeOf, places: Float64Array.from(places), placeCount: owner.length };
}

export function buildTopology(s: CheckScene): Topology {
  const { placeOf, places, placeCount } = weld(s);
  const halves = s.count * 3;
  const place = new Uint32Array(halves);
  for (let c = 0; c < halves; c++) place[c] = placeOf[s.corner[c]];
  const twin = new Int32Array(halves).fill(-1);
  const against = new Int32Array(halves).fill(-1);
  const valence = new Uint16Array(halves);

  // Half-edges by their lower place, then by the other one.
  const start = new Uint32Array(placeCount + 1);
  const ends = (h: number): [number, number] => {
    const t = (h / 3) | 0;
    return [place[h], place[t * 3 + ((h - t * 3 + 1) % 3)]];
  };
  const collapsed = (h: number) => {
    const [a, b] = ends(h);
    return a === b;
  };
  for (let h = 0; h < halves; h++) if (!collapsed(h)) start[Math.min(...ends(h)) + 1]++;
  for (let i = 0; i < placeCount; i++) start[i + 1] += start[i];
  const at = start.slice();
  const list = new Uint32Array(start[placeCount]);
  for (let h = 0; h < halves; h++) if (!collapsed(h)) list[at[Math.min(...ends(h))]++] = h;

  const union = new UnionFind(s.count);
  const group: number[] = [];
  for (let v = 0; v < placeCount; v++) {
    const from = start[v];
    const to = start[v + 1];
    const slice = Array.from(list.subarray(from, to));
    const other = (h: number) => Math.max(...ends(h));
    if (slice.length > 1) slice.sort((a, b) => other(a) - other(b) || a - b);
    for (let i = 0; i < slice.length; ) {
      const far = other(slice[i]);
      group.length = 0;
      while (i < slice.length && other(slice[i]) === far) group.push(slice[i++]);
      for (const h of group) valence[h] = group.length;
      const up = group.filter((h) => place[h] === v);
      const down = group.filter((h) => place[h] !== v);
      if (group.length === 2) {
        const [g, h] = group;
        if (up.length === 1) {
          twin[g] = h;
          twin[h] = g;
          union.join((g / 3) | 0, (h / 3) | 0);
        } else {
          against[g] = h;
          against[h] = g;
        }
        continue;
      }
      if (up.length === 0 || down.length === 0) continue;
      // Pairs by closeness in the file: builders write one solid after the other.
      const pairs: [number, number, number][] = [];
      for (const a of up) {
        const ta = (a / 3) | 0;
        for (const b of down) {
          const tb = (b / 3) | 0;
          if (ta === tb) continue;
          pairs.push([(s.object[ta] === s.object[tb] ? 0 : 1e9) + Math.abs(ta - tb), a, b]);
        }
        if (pairs.length > 4096) break;
      }
      pairs.sort((a, b) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2]);
      for (const [, a, b] of pairs) {
        if (twin[a] >= 0 || twin[b] >= 0) continue;
        twin[a] = b;
        twin[b] = a;
        union.join((a / 3) | 0, (b / 3) | 0);
      }
    }
  }

  // Triangles without a paired edge still belong to the rest of their face.
  for (let t = 1; t < s.count; t++) if (s.object[t] === s.object[t - 1] && s.face[t] === s.face[t - 1]) union.join(t, t - 1);

  const part = new Uint32Array(s.count);
  const number = new Int32Array(s.count).fill(-1);
  const sizes: number[] = [];
  for (let t = 0; t < s.count; t++) {
    const root = union.find(t);
    if (number[root] < 0) number[root] = sizes.push(0) - 1;
    part[t] = number[root];
    sizes[part[t]]++;
  }
  const parts: Part[] = sizes.map((size) => ({
    triangles: new Uint32Array(size),
    closed: true,
    volume: 0,
    area: 0,
    min: [Infinity, Infinity, Infinity],
    max: [-Infinity, -Infinity, -Infinity],
    object: 0,
    model: 0,
  }));
  sizes.fill(0);
  const { p } = s;
  for (let t = 0; t < s.count; t++) {
    const q = parts[part[t]];
    if (sizes[part[t]] === 0) {
      q.object = s.object[t];
      q.model = s.objects[q.object].model;
    }
    q.triangles[sizes[part[t]]++] = t;
    q.area += s.area[t];
    for (let c = 0; c < 3; c++) {
      if (twin[t * 3 + c] < 0 && !collapsed(t * 3 + c)) q.closed = false;
      for (let a = 0; a < 3; a++) {
        const value = p[t * 9 + c * 3 + a];
        if (value < q.min[a]) q.min[a] = value;
        if (value > q.max[a]) q.max[a] = value;
      }
    }
  }
  // Volumes about a corner of the part, which keeps them exact far from the origin.
  for (const q of parts) {
    if (!q.closed) continue;
    const [ox, oy, oz] = q.min;
    let volume = 0;
    for (const t of q.triangles) {
      const k = t * 9;
      const ax = p[k] - ox, ay = p[k + 1] - oy, az = p[k + 2] - oz;
      const bx = p[k + 3] - ox, by = p[k + 4] - oy, bz = p[k + 5] - oz;
      const cx = p[k + 6] - ox, cy = p[k + 7] - oy, cz = p[k + 8] - oz;
      volume += ax * (by * cz - bz * cy) + ay * (bz * cx - bx * cz) + az * (bx * cy - by * cx);
    }
    q.volume = volume / 6;
  }
  return { place, placeCount, places, placeOf, twin, valence, against, part, parts };
}
