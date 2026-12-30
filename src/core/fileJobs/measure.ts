// What a model is like, in numbers: size, triangles, area, and two fingerprints of its shape - one that is only equal
// for the same faces, one that is close for similar shapes. DOM-free and deterministic.
import { combine, shownMaterials } from '../assets/model';
import { triangulateFace } from '../mesh/polymesh';
import { transformMatrix } from '../modifiers/boolean';
import { posedMesh } from '../rig/skinning';
import { own } from '../state';
import type { DocState, PolyMesh, SceneObject, Transform, Vec3 } from '../types';

/** The visible objects that have faces, as they are exported: evaluated mesh and every place it is drawn at. */
export function* shownMeshes(state: DocState): Generator<{ object: SceneObject; mesh: PolyMesh; places: readonly Transform[] }> {
  for (const id of state.order) {
    const object = state.objects[id];
    if (!object?.visible) continue;
    const mesh = posedMesh(state, id);
    if (mesh.faces.length === 0) continue;
    const places = object.instances ? object.instances.items.filter((item) => item.visible !== false).map((item) => combine(object.transform, item)) : [object.transform];
    if (places.length > 0) yield { object, mesh, places };
  }
}

const meshTriangles = (mesh: PolyMesh): number => mesh.faces.reduce((sum, face) => sum + face.length - 2, 0);

/** Triangles of everything visible, copies of instance sets counted one by one. */
export function triangleCount(state: DocState): number {
  let count = 0;
  for (const { mesh, places } of shownMeshes(state)) count += meshTriangles(mesh) * places.length;
  return count;
}

/** Names of the materials that are seen, sorted. */
export function shownMaterialNames(state: DocState): string[] {
  const names = new Set<string>();
  for (const { object } of shownMeshes(state)) {
    for (const id of shownMaterials(state, object)) if (id !== null && own(state.materials, id)) names.add(state.materials[id].name);
  }
  return [...names].sort();
}

/** World bounding box of everything visible, copies of instance sets included. */
export function shownBounds(state: DocState): { min: Vec3; max: Vec3 } | null {
  const min = [Infinity, Infinity, Infinity];
  const max = [-Infinity, -Infinity, -Infinity];
  for (const { mesh, places } of shownMeshes(state)) {
    const p = mesh.positions;
    for (const place of places) {
      const m = transformMatrix(place);
      for (let i = 0; i < p.length; i += 3) {
        for (let r = 0; r < 3; r++) {
          const v = m[r * 4] * p[i] + m[r * 4 + 1] * p[i + 1] + m[r * 4 + 2] * p[i + 2] + m[r * 4 + 3];
          if (v < min[r]) min[r] = v;
          if (v > max[r]) max[r] = v;
        }
      }
    }
  }
  return min[0] <= max[0] ? { min: min as Vec3, max: max as Vec3 } : null;
}

export interface ShapeMeasure {
  /** World bounding box in metres; [0, 0, 0] for an empty model. */
  size: Vec3;
  objects: number;
  triangles: number;
  /** m². */
  area: number;
  /** Equal exactly for models with the same faces (to 1 mm), wherever they stand and whatever objects they are cut into. */
  hash: string;
  /** Form features (see `shapeDistance`); empty without area. */
  shape: number[];
  /** Root mean square distance of the surface from its middle in metres: the size `shape` leaves out. */
  radius: number;
}

const GRID = 1000;
/** Moves round coordinates away from the border between two steps of the grid. */
const OFFSET = 0.000317;
const SAMPLES = 2048;
const BINS = 24;
/** Levels between the lowest and the highest point, rings around the upright axis, steps from level to upright. */
const LEVELS = 8;
const RINGS = 4;
const TILTS = 3;
/** Distances are taken between sample i and i + k for these k. */
const STEPS = [1, 7, 31, 101, 257, 389, 503];

/** Base 2 and 3 van der Corput sequences: evenly spread and the same every time. */
function halton(index: number, base: number): number {
  let value = 0;
  for (let f = 1 / base, i = index; i > 0; f /= base, i = Math.floor(i / base)) value += f * (i % base);
  return value;
}

export function measureShape(state: DocState): ShapeMeasure {
  const bounds = shownBounds(state);
  const min: Vec3 = bounds?.min ?? [0, 0, 0];
  const corners: number[] = [];
  /** Sum of the triangles' areas up to and with each one. */
  const areas: number[] = [];
  let objects = 0;
  let triangles = 0;
  let area = 0;
  // Two sums of 32 bits over the faces: their order does not matter.
  let low = 0;
  let high = 0;
  for (const { mesh, places } of shownMeshes(state)) {
    objects++;
    triangles += meshTriangles(mesh) * places.length;
    const p = mesh.positions;
    const loops: number[] = [];
    for (const face of mesh.faces) triangulateFace(mesh, face, loops);
    for (const place of places) {
      const m = transformMatrix(place);
      const world = new Float64Array(p.length);
      const cell = new Int32Array(p.length);
      for (let i = 0; i < p.length; i += 3) {
        for (let r = 0; r < 3; r++) {
          world[i + r] = m[r * 4] * p[i] + m[r * 4 + 1] * p[i + 1] + m[r * 4 + 2] * p[i + 2] + m[r * 4 + 3];
          cell[i + r] = Math.floor((world[i + r] - min[r] + OFFSET) * GRID);
        }
      }
      for (const face of mesh.faces) {
        // A vertex's hash does not depend on where in the face it is.
        let sum = 0;
        for (const v of face) {
          let h = Math.imul(cell[v * 3] + 0x9e3779b9, 0x85ebca6b);
          h = Math.imul((h ^ (h >>> 15)) + cell[v * 3 + 1], 0xc2b2ae35);
          h = Math.imul((h ^ (h >>> 13)) + cell[v * 3 + 2], 0x27d4eb2f);
          sum = (sum + (h ^ (h >>> 16))) | 0;
        }
        const mixed = Math.imul(sum ^ (sum >>> 15), 0x2c1b3c6d);
        low = (low + mixed) | 0;
        high = (high + Math.imul(mixed ^ (mixed >>> 12), 0x297a2d39) + face.length) | 0;
      }
      for (let t = 0; t < loops.length; t += 3) {
        const [a, b, c] = [loops[t] * 3, loops[t + 1] * 3, loops[t + 2] * 3];
        const u = [world[b] - world[a], world[b + 1] - world[a + 1], world[b + 2] - world[a + 2]];
        const v = [world[c] - world[a], world[c + 1] - world[a + 1], world[c + 2] - world[a + 2]];
        const size = Math.hypot(u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]) / 2;
        if (!(size > 0)) continue;
        area += size;
        areas.push(area);
        corners.push(world[a], world[a + 1], world[a + 2], ...u, ...v);
      }
    }
  }
  const hex = (n: number) => (n >>> 0).toString(16).padStart(8, '0');
  const size = bounds ? (bounds.max.map((v, i) => round(v - bounds.min[i], 1e4)) as Vec3) : ([0, 0, 0] as Vec3);
  return { size, objects, triangles, area: round(area, 1e4), hash: hex(low) + hex(high), ...describe(corners, areas, area) };
}

const round = (value: number, steps: number) => Math.round(value * steps) / steps;

/** Shape features from points spread evenly over the surface. */
function describe(corners: readonly number[], areas: readonly number[], area: number): { shape: number[]; radius: number } {
  if (areas.length === 0) return { shape: [], radius: 0 };
  const points = new Float64Array(SAMPLES * 3);
  /** How level the surface is there: 1 = a floor or a ceiling, 0 = a wall. */
  const level = new Float64Array(SAMPLES);
  const middle = [0, 0, 0];
  let t = 0;
  for (let i = 0; i < SAMPLES; i++) {
    // In order along the summed area, so one walk over the triangles is enough.
    const wanted = ((i + 0.5) / SAMPLES) * area;
    while (t < areas.length - 1 && areas[t] < wanted) t++;
    let u = halton(i + 1, 2);
    let v = halton(i + 1, 3);
    if (u + v > 1) [u, v] = [1 - u, 1 - v];
    const [ux, uy, uz, vx, vy, vz] = corners.slice(t * 9 + 3, t * 9 + 9);
    const up = uz * vx - ux * vz;
    level[i] = Math.abs(up) / Math.hypot(uy * vz - uz * vy, up, ux * vy - uy * vx);
    for (let r = 0; r < 3; r++) {
      const value = corners[t * 9 + r] + u * corners[t * 9 + 3 + r] + v * corners[t * 9 + 6 + r];
      points[i * 3 + r] = value;
      middle[r] += value / SAMPLES;
    }
  }
  // Spread upwards, and along the longest and shortest direction on the ground: the same however the model is turned about Y.
  let [xx, xz, zz, yy] = [0, 0, 0, 0];
  for (let i = 0; i < SAMPLES; i++) {
    const [x, y, z] = [points[i * 3] - middle[0], points[i * 3 + 1] - middle[1], points[i * 3 + 2] - middle[2]];
    xx += (x * x) / SAMPLES;
    xz += (x * z) / SAMPLES;
    zz += (z * z) / SAMPLES;
    yy += (y * y) / SAMPLES;
  }
  const root = Math.hypot((xx - zz) / 2, xz);
  const radius = Math.sqrt(xx + yy + zz);
  if (radius === 0) return { shape: [], radius: 0 };
  const spread = [(xx + zz) / 2 + root, Math.max(0, (xx + zz) / 2 - root), yy].map((v) => Math.sqrt(v) / radius);
  // How often which distance occurs between two points of the surface, measured in radii.
  const counts = new Array<number>(BINS).fill(0);
  let pairs = 0;
  for (const step of STEPS) {
    for (let i = 0; i + step < SAMPLES; i++) {
      const [a, b] = [i * 3, (i + step) * 3];
      const d = Math.hypot(points[a] - points[b], points[a + 1] - points[b + 1], points[a + 2] - points[b + 2]) / radius;
      counts[Math.min(BINS - 1, Math.floor((d / 3.6) * BINS))]++;
      pairs++;
    }
  }
  // Where the surface is, seen from the side, and how it lies there: a seat is level at half height, a cone never is.
  let [lowest, highest] = [Infinity, -Infinity];
  for (let i = 0; i < SAMPLES; i++) {
    lowest = Math.min(lowest, points[i * 3 + 1]);
    highest = Math.max(highest, points[i * 3 + 1]);
  }
  const rings = new Array<number>(LEVELS * RINGS).fill(0);
  const tilts = new Array<number>(LEVELS * TILTS).fill(0);
  for (let i = 0; i < SAMPLES; i++) {
    const height = highest > lowest ? (points[i * 3 + 1] - lowest) / (highest - lowest) : 0;
    const out = Math.hypot(points[i * 3] - middle[0], points[i * 3 + 2] - middle[2]) / radius;
    for (const [y, share] of between(height, LEVELS)) {
      for (const [r, part] of between(out / 1.6, RINGS)) rings[y * RINGS + r] += (share * part) / SAMPLES;
      for (const [r, part] of between(level[i], TILTS)) tilts[y * TILTS + r] += (share * part) / SAMPLES;
    }
  }
  return { shape: [...spread, ...counts.map((n) => n / pairs), ...rings, ...tilts].map((v) => round(v, 1e4)), radius: round(radius, 1e4) };
}

/** A value from 0 to 1 shared out between the two steps next to it, so that a small change is a small difference. */
function between(value: number, steps: number): [number, number][] {
  const at = Math.min(1, value) * (steps - 1);
  const below = Math.min(steps - 2, Math.floor(at));
  return [
    [below, below + 1 - at],
    [below + 1, at - below],
  ];
}

/** Where each group of features ends: proportions, distances, rings, tilts. */
const GROUPS = [3, 3 + BINS, 3 + BINS + LEVELS * RINGS, 3 + BINS + LEVELS * RINGS + LEVELS * TILTS];

/** 0 = the same shape (size and turning about Y do not count), 1 = nothing in common: the mean of what differs in each group. */
export function shapeDistance(a: readonly number[], b: readonly number[]): number {
  if (a.length !== b.length || a.length === 0) return 1;
  let sum = 0;
  let i = 0;
  for (const end of GROUPS) for (; i < end; i++) sum += Math.abs(a[i] - b[i]) / 2;
  return Math.min(1, sum / GROUPS.length);
}
