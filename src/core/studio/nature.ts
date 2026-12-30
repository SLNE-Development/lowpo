// Rocks, trees and plants from a seed: the same values always give the same mesh. Everything is made of closed bodies that
// face outwards, stands on y = 0 and has UVs (box projection). DOM-free.
import { concatMeshes } from '../mesh/attributes';
import { boundingBox } from '../mesh/polymesh';
import { createPrimitive } from '../mesh/primitives';
import { createTube } from '../mesh/tube';
import { unwrap } from '../mesh/uv';
import { hashSeed, seededRandom } from '../scatter/random';
import type { ImportedScene, PolyMesh, Vec3 } from '../types';

export type Seed = string | number;

const add = (a: Vec3, b: Vec3, f = 1): Vec3 => [a[0] + b[0] * f, a[1] + b[1] * f, a[2] + b[2] * f];
const cross = (a: Vec3, b: Vec3): Vec3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const unit = (v: Vec3): Vec3 => {
  const l = Math.hypot(...v) || 1;
  return [v[0] / l, v[1] / l, v[2] / l];
};
const between = (random: () => number, a: number, b: number) => a + (b - a) * random();
/** A direction with this angle to the Y axis (radians) and turn about it. */
const direction = (tilt: number, turn: number): Vec3 => [Math.sin(tilt) * Math.cos(turn), Math.cos(tilt), Math.sin(tilt) * Math.sin(turn)];
/** The turn of leaf and branch number i that fills the circle most evenly. */
const GOLDEN = Math.PI * (3 - Math.sqrt(5));

/** Value noise in space, about -1 to 1. */
function noiseOf(seed: Seed): (x: number, y: number, z: number) => number {
  const base = hashSeed(seed);
  const at = (x: number, y: number, z: number) => {
    let h = base ^ Math.imul(x, 0x27d4eb2d) ^ Math.imul(y, 0x165667b1) ^ Math.imul(z, 0x1b873593);
    h = Math.imul(h ^ (h >>> 15), 0x85ebca6b);
    h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35);
    return ((h ^ (h >>> 16)) >>> 0) / 2147483648 - 1;
  };
  const ease = (t: number) => t * t * (3 - 2 * t);
  return (x, y, z) => {
    const [i, j, k] = [Math.floor(x), Math.floor(y), Math.floor(z)];
    const [u, v, w] = [ease(x - i), ease(y - j), ease(z - k)];
    let sum = 0;
    for (let c = 0; c < 8; c++) {
      const [a, b, d] = [c & 1, (c >> 1) & 1, c >> 2];
      sum += at(i + a, j + b, k + d) * (a ? u : 1 - u) * (b ? v : 1 - v) * (d ? w : 1 - w);
    }
    return sum;
  };
}

/** Moved and stretched so that its box is `size`, standing on y = 0 around the Y axis. */
function fitted(mesh: PolyMesh, size: Vec3): PolyMesh {
  const { min, max } = boundingBox(mesh)!;
  const positions = mesh.positions.map((v, i) => {
    const k = i % 3;
    return ((v - (k === 1 ? min[1] : (min[k] + max[k]) / 2)) * size[k]) / (max[k] - min[k]);
  });
  return { ...mesh, positions };
}

/** Box projected charts packed into the 0-1 square. */
const withUvs = (mesh: PolyMesh): PolyMesh => unwrap(mesh, { method: 'box' }).mesh;

export interface RockOptions {
  seed: Seed;
  size: Vec3;
  /** 0-5: 20 * 4^detail triangles. */
  detail: number;
  /** 0 = round pebble, 1 = broken into flat faces. */
  angular: number;
  /** Bumps, share of the size. */
  roughness: number;
  /** Share of the height that is cut off at the bottom, so that it lies flat. */
  sunk: number;
}

export function rockMesh(o: RockOptions): PolyMesh {
  const random = seededRandom(`rock:${o.seed}`);
  const noise = noiseOf(`rock:${o.seed}`);
  // A ball cut by planes: the distance to the nearest plane along each direction gives flat, broken faces.
  const planes = Array.from({ length: 14 }, (_, i) => {
    const y = 1 - (2 * (i + between(random, 0.2, 0.8))) / 14;
    const turn = i * GOLDEN + between(random, -0.5, 0.5);
    const r = Math.sqrt(1 - y * y);
    return { normal: [Math.cos(turn) * r, y, Math.sin(turn) * r] as Vec3, distance: between(random, 0.62, 0.95) };
  });
  const ball = createPrimitive('ico_sphere', { subdivisions: o.detail });
  const positions: number[] = [];
  for (let i = 0; i < ball.positions.length; i += 3) {
    const d = unit([ball.positions[i], ball.positions[i + 1], ball.positions[i + 2]]);
    let cut = 1;
    for (const { normal, distance } of planes) {
      const along = d[0] * normal[0] + d[1] * normal[1] + d[2] * normal[2];
      if (along > 0) cut = Math.min(cut, distance / along);
    }
    const bumps = noise(d[0] * 1.7 + 9, d[1] * 1.7, d[2] * 1.7) * 0.6 + noise(d[0] * 4, d[1] * 4 + 5, d[2] * 4) * 0.3 + noise(d[0] * 9, d[1] * 9, d[2] * 9 + 3) * 0.1;
    // Always positive, so the surface stays a star around the middle and never folds over.
    const r = Math.max(0.2, 1 + (cut - 1) * o.angular + bumps * o.roughness * 0.8);
    positions.push(d[0] * r, d[1] * r, d[2] * r);
  }
  const { uvs: _uvs, ...bare } = ball;
  let mesh: PolyMesh = { ...bare, positions };
  if (o.sunk > 0) {
    const { min, max } = boundingBox(mesh)!;
    // Pressed almost flat, not quite: the faces underneath keep an area and their direction.
    const floor = Math.min(-0.05, min[1] + (max[1] - min[1]) * o.sunk);
    mesh = { ...mesh, positions: positions.map((v, i) => (i % 3 === 1 && v < floor ? floor + (v - floor) * 0.02 : v)) };
  }
  return withUvs(fitted(mesh, o.size));
}

/** A lumpy ball of leaves. */
function clump(center: Vec3, radius: Vec3, detail: number, seed: string): PolyMesh {
  const noise = noiseOf(seed);
  const { uvs: _uvs, ...ball } = createPrimitive('ico_sphere', { subdivisions: detail });
  const positions: number[] = [];
  for (let i = 0; i < ball.positions.length; i += 3) {
    const d = unit([ball.positions[i], ball.positions[i + 1], ball.positions[i + 2]]);
    const r = 1 + noise(d[0] * 2.2, d[1] * 2.2, d[2] * 2.2) * 0.28 + noise(d[0] * 5, d[1] * 5, d[2] * 5) * 0.1;
    for (let k = 0; k < 3; k++) positions.push(center[k] + d[k] * radius[k] * r);
  }
  return { ...ball, positions };
}

/** A flat leaf along a path: two edges and the rib underneath, closed, pointed at the tip. */
function leaf(path: readonly Vec3[], widths: readonly number[], side: Vec3): PolyMesh {
  const positions: number[] = [];
  const faces: number[][] = [];
  const n = path.length - 1;
  if (cross(add(path[1], path[0], -1), side)[1] > 0) side = [-side[0], -side[1], -side[2]];
  for (let i = 0; i < n; i++) {
    const forward = unit(add(path[i + 1], path[Math.max(0, i - 1)], -1));
    const across = unit(add(side, forward, -(side[0] * forward[0] + side[1] * forward[1] + side[2] * forward[2])));
    const up = cross(forward, across);
    const w = widths[i] / 2;
    positions.push(...add(path[i], across, -w), ...add(path[i], across, w), ...add(path[i], up, w * 0.35));
  }
  const tip = n * 3;
  positions.push(...path[n]);
  faces.push([2, 1, 0]);
  for (let i = 0; i < n; i++) {
    for (let k = 0; k < 3; k++) {
      const [a, b] = [i * 3 + k, i * 3 + ((k + 1) % 3)];
      faces.push(i === n - 1 ? [a, b, tip] : [a, b, b + 3, a + 3]);
    }
  }
  return { positions, faces };
}

/** Points of a stalk that starts in `from` direction and bends down by `bend` radians on its way. */
function bow(start: Vec3, turn: number, tilt: number, bend: number, length: number, pieces: number): Vec3[] {
  const out: Vec3[] = [start];
  for (let i = 0; i < pieces; i++) out.push(add(out[i], direction(tilt + (bend * (i + 0.5)) / pieces, turn), length / pieces));
  return out;
}

export const treeKinds = ['broadleaf', 'conifer', 'bare'] as const;
export type TreeKind = (typeof treeKinds)[number];

export interface TreeOptions {
  seed: Seed;
  kind: TreeKind;
  height: number;
  /** Diameter of the crown in meters. */
  crownWidth: number;
  /** Radius of the trunk at the ground. */
  trunkRadius: number;
  /** Share of the height below the crown. */
  trunkHeight: number;
  branches: number;
  /** 0 = coarse (far away), 1 = normal, 2 = fine. */
  detail: number;
}

export function treeMeshes(o: TreeOptions): { wood: PolyMesh; leaves: PolyMesh | null } {
  const random = seededRandom(`tree:${o.seed}`);
  const sides = [5, 8, 12][o.detail];
  const { height, trunkRadius } = o;
  const crownBase = height * o.trunkHeight;
  const crown = o.crownWidth / 2;
  const top = o.kind === 'bare' ? height : height * (o.kind === 'conifer' ? 0.94 : 0.86);

  // The trunk wanders a little; branches start on it.
  const steps = [3, 5, 8][o.detail];
  const sway = o.kind === 'conifer' ? 0.006 : 0.025;
  const trunk: Vec3[] = [[0, 0, 0]];
  for (let i = 1; i <= steps; i++) trunk.push([trunk[i - 1][0] + between(random, -sway, sway) * height, (top * i) / steps, trunk[i - 1][2] + between(random, -sway, sway) * height]);
  const thickness = (y: number) => trunkRadius * Math.max(0.12, 1 - 0.85 * (y / top));
  const onTrunk = (y: number): Vec3 => {
    const t = Math.min(steps - 1e-9, Math.max(0, (y / top) * steps));
    const i = Math.floor(t);
    return add(trunk[i], add(trunk[i + 1], trunk[i], -1), t - i);
  };
  const wood: PolyMesh[] = [createTube(trunk, { radii: trunk.map((q, i) => thickness(q[1]) * (i === 0 ? 1.25 : 1)), segments: sides })];
  const leaves: PolyMesh[] = [];

  if (o.kind === 'conifer') {
    const tiers = Math.max(3, o.branches);
    for (let i = 0; i < tiers; i++) {
      const t = i / tiers;
      const y0 = crownBase + (height - crownBase) * t * 0.92;
      const y1 = i === tiers - 1 ? height : Math.min(height, y0 + ((height - crownBase) / tiers) * 1.75);
      const r = crown * (1 - t * 0.86);
      const spikes = [8, 12, 18][o.detail];
      const [bx, , bz] = onTrunk(y0);
      const [tx, , tz] = onTrunk(Math.min(top, y1));
      const ring: number[] = [];
      const inner: number[] = [];
      const turn = random() * Math.PI;
      for (let k = 0; k < spikes; k++) {
        const a = turn - (k / spikes) * 2 * Math.PI;
        // Every other corner of the rim sits back and higher: hanging twigs.
        const back = k % 2 === 0 ? between(random, 0.92, 1) : between(random, 0.68, 0.8);
        ring.push(bx + Math.cos(a) * r * back, y0 - (k % 2 === 0 ? r * 0.12 : 0), bz + Math.sin(a) * r * back);
        inner.push(bx + Math.cos(a) * r * 0.25, y0 + r * 0.1, bz + Math.sin(a) * r * 0.25);
      }
      const positions = [...ring, ...inner, tx, y1, tz];
      const faces: number[][] = [];
      for (let k = 0; k < spikes; k++) {
        const next = (k + 1) % spikes;
        faces.push([k, next, spikes * 2], [next, k, k + spikes, next + spikes]);
      }
      faces.push(Array.from({ length: spikes }, (_, k) => spikes * 2 - 1 - k));
      leaves.push({ positions, faces });
    }
  } else {
    const middle = (crownBase + height) / 2;
    const half = (height - crownBase) / 2;
    for (let i = 0; i < o.branches; i++) {
      const t = (i + 0.5) / o.branches;
      const y = crownBase * 0.9 + (top - crownBase * 0.9) * t * 0.85;
      const start = onTrunk(y);
      const turn = i * GOLDEN + between(random, -0.3, 0.3);
      const tilt = between(random, 0.75, 1.15) * (1 - t * 0.55);
      // As long as the crown is wide at that height.
      const reach = crown * Math.sqrt(Math.max(0.15, 1 - ((y + half * 0.35 - middle) / (half * 1.15)) ** 2));
      const length = (reach * (o.kind === 'bare' ? 0.95 : 0.7) * between(random, 0.8, 1)) / Math.max(0.5, Math.sin(tilt));
      const path = bow(start, turn, tilt, -0.35, length, [2, 3, 5][o.detail]);
      const r = thickness(y) * 0.5;
      wood.push(createTube(path, { radii: path.map((_, k) => r * (1 - (0.75 * k) / (path.length - 1))), segments: Math.max(4, sides - 3) }));
      const end = path.at(-1)!;
      if (o.kind === 'bare') {
        for (let k = 0; k < 2 + o.detail; k++) {
          const at = path[Math.max(1, path.length - 1 - (k % 2))];
          const twig = bow(at, turn + (k % 2 === 0 ? 1 : -1) * between(random, 0.5, 1.1), tilt * between(random, 0.5, 1), -0.2, length * between(random, 0.3, 0.5), 2);
          wood.push(createTube(twig, { radii: [r * 0.3, r * 0.2, r * 0.07], segments: 4 }));
        }
      } else {
        const size = crown * between(random, 0.42, 0.56);
        leaves.push(clump([end[0], Math.min(end[1], height - size * 0.8), end[2]], [size, size * 0.8, size], Math.min(3, o.detail + 1), `${o.seed}:${i}`));
      }
    }
    if (o.kind === 'broadleaf') {
      const peak = onTrunk(top);
      leaves.push(clump([peak[0], height - half * 0.62, peak[2]], [crown * 0.62, half * 0.62, crown * 0.62], Math.min(3, o.detail + 1), `${o.seed}:top`));
    }
  }

  // Exactly as high and wide as asked, whatever the dice said.
  const all = concatMeshes([...wood, ...leaves]);
  const { min, max } = boundingBox(all)!;
  const wide = Math.max(max[0], -min[0], max[2], -min[2]);
  const factors = [crown / wide, height / (max[1] - min[1]), crown / wide];
  // The trunk keeps its thickness: it is only as wide as asked where the crown is.
  const place = (mesh: PolyMesh): PolyMesh => ({ ...mesh, positions: mesh.positions.map((v, i) => (i % 3 === 1 ? v - min[1] : v) * factors[i % 3]) });
  return { wood: withUvs(place(concatMeshes(wood))), leaves: leaves.length > 0 ? withUvs(place(concatMeshes(leaves))) : null };
}

export const plantKinds = ['grass', 'fern', 'bush', 'flower'] as const;
export type PlantKind = (typeof plantKinds)[number];

export interface PlantOptions {
  seed: Seed;
  kind: PlantKind;
  height: number;
  width: number;
  /** Blades, fronds, clumps or stalks. */
  count: number;
}

/** Meshes of a plant by material: green, stem and blossom. */
export function plantMeshes(o: PlantOptions): Partial<Record<'green' | 'stem' | 'blossom', PolyMesh>> {
  const random = seededRandom(`plant:${o.seed}`);
  const parts: Record<'green' | 'stem' | 'blossom', PolyMesh[]> = { green: [], stem: [], blossom: [] };
  const radius = o.width / 2;
  const sideOf = (turn: number): Vec3 => [-Math.sin(turn), 0, Math.cos(turn)];
  for (let i = 0; i < o.count; i++) {
    const turn = i * GOLDEN + between(random, -0.4, 0.4);
    // Evenly over the disc.
    const out = Math.sqrt((i + 0.5) / o.count);
    if (o.kind === 'grass') {
      const foot: Vec3 = [Math.cos(turn) * out * radius * 0.35, 0, Math.sin(turn) * out * radius * 0.35];
      const length = o.height * between(random, 0.7, 1.05);
      const path = bow(foot, turn + between(random, -0.4, 0.4), out * 0.35, between(random, 0.3, 1), length, 4);
      const w = o.height * between(random, 0.035, 0.05);
      parts.green.push(leaf(path, [w, w * 0.95, w * 0.75, w * 0.45, 0], sideOf(turn)));
    } else if (o.kind === 'fern') {
      const length = Math.hypot(radius, o.height) * between(random, 0.85, 1.05);
      const pieces = 9;
      const path = bow([0, 0, 0], turn, 0.35, between(random, 1.1, 1.5), length, pieces);
      parts.stem.push(createTube(path, { radii: path.map((_, k) => length * 0.012 * (1 - (0.8 * k) / pieces)), segments: 4 }));
      for (let k = 1; k < pieces; k++) {
        const forward = unit(add(path[k + 1], path[k - 1], -1));
        const size = length * 0.3 * Math.sin((Math.PI * (k + 0.6)) / (pieces + 0.6));
        for (const s of [1, -1]) {
          const away = unit(add(sideOf(turn).map((v) => v * s) as Vec3, forward, 0.45));
          const end = add(path[k], away, size);
          end[1] -= size * 0.15;
          parts.green.push(leaf([path[k], add(path[k], away, size * 0.5), end], [length * 0.035, length * 0.05, 0], forward));
        }
      }
    } else if (o.kind === 'bush') {
      const size = radius * between(random, 0.42, 0.6);
      const at = out * (radius - size * 0.9);
      const y = Math.max(size * 0.6, (o.height - size) * between(random, 0.35, 1) * (1 - out * 0.45));
      const center: Vec3 = [Math.cos(turn) * at, y, Math.sin(turn) * at];
      parts.green.push(clump(center, [size, size * 0.9, size], 2, `${o.seed}:${i}`));
      parts.stem.push(createTube([[center[0] * 0.15, 0, center[2] * 0.15], [center[0] * 0.6, y * 0.55, center[2] * 0.6], center], { radii: [radius * 0.05, radius * 0.035, radius * 0.02], segments: 5 }));
    } else {
      const foot: Vec3 = [Math.cos(turn) * out * radius * 0.5, 0, Math.sin(turn) * out * radius * 0.5];
      const length = o.height * between(random, 0.75, 1);
      const path = bow(foot, turn, out * 0.2, between(random, 0, 0.3), length, 4);
      const r = o.height * 0.012;
      parts.stem.push(createTube(path, { radius: r, segments: 5 }));
      for (const [k, s] of [[1, 0.6], [2, 3.4]]) {
        const a = turn + s + between(random, -0.3, 0.3);
        const blade = bow(path[k], a, 0.7, 0.8, length * 0.28, 3);
        parts.green.push(leaf(blade, [length * 0.03, length * 0.07, length * 0.05, 0], sideOf(a)));
      }
      const head = path.at(-1)!;
      const size = o.height * 0.11;
      const petals = 5 + Math.floor(random() * 4);
      for (let k = 0; k < petals; k++) {
        const a = (k / petals) * 2 * Math.PI;
        parts.blossom.push(leaf(bow(head, a, 1.05, 0.5, size, 3), [size * 0.25, size * 0.6, size * 0.55, 0], sideOf(a)));
      }
      parts.stem.push(clump(add(head, [0, size * 0.08, 0]), [size * 0.24, size * 0.16, size * 0.24], 1, `${o.seed}:head${i}`));
    }
  }
  const lists = Object.entries(parts).filter(([, list]) => list.length > 0) as ['green' | 'stem' | 'blossom', PolyMesh[]][];
  const { min, max } = boundingBox(concatMeshes(lists.flatMap(([, list]) => list)))!;
  const wide = Math.max(max[0], -min[0], max[2], -min[2]);
  const factors = [radius / wide, o.height / (max[1] - min[1]), radius / wide];
  return Object.fromEntries(
    lists.map(([name, list]) => {
      const mesh = concatMeshes(list);
      return [name, withUvs({ ...mesh, positions: mesh.positions.map((v, i) => (i % 3 === 1 ? v - min[1] : v) * factors[i % 3]) })];
    }),
  );
}

export interface NaturePart {
  name: string;
  mesh: PolyMesh;
  smooth: boolean;
  material: string;
  color: string;
}

/** The parts as something `addImported` takes; more than one part makes a group. */
export function natureScene(name: string, parts: readonly NaturePart[]): ImportedScene {
  const grouped = parts.length > 1;
  return {
    objects: parts.map((part, i) => ({
      name: grouped ? `${name} ${part.name}` : name,
      mesh: part.mesh,
      transform: { position: [0, 0, 0], rotation: [0, 0, 0], scale: [1, 1, 1] },
      smooth: part.smooth,
      material: i,
      group: grouped ? 0 : null,
    })),
    groups: grouped ? [{ name, parent: null }] : [],
    materials: parts.map((part) => ({ name: part.material, baseColor: part.color, metallic: 0, roughness: 0.9, emissive: '#000000', emissiveStrength: 0, normalScale: 1, maps: {} })),
    textures: [],
    warnings: [],
  };
}
