// A small picture of a model drawn on the processor: works in every process, needs no graphics card and gives the same
// pixels every time. Flat colours of the materials, light from the camera, transparent background.
import { encodePng } from '../../imaging/png';
import { own } from '../state';
import { shownFaceMaterial } from '../mesh/faceMaterials';
import { triangulateFace } from '../mesh/polymesh';
import { transformMatrix } from '../modifiers/boolean';
import { partMaterial } from '../assets/model';
import type { DocState, PolyMesh, SceneObject } from '../types';
import { shownBounds, shownMeshes } from './measure';

const SIZE = 160;
/** Drawn larger and averaged, for smooth edges. */
const FACTOR = 2;
const NO_MATERIAL = [204, 204, 204];

function faceColors(state: DocState, object: SceneObject, mesh: PolyMesh): (face: number) => readonly number[] {
  const known = new Map<string, readonly number[]>();
  const colorOf = (id: string | null) => {
    const hex = id === null ? undefined : own(state.materials, id)?.baseColor;
    if (!hex) return NO_MATERIAL;
    let rgb = known.get(hex);
    if (!rgb) known.set(hex, (rgb = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16))));
    return rgb;
  };
  const asset = object.asset && own(state.assets ?? {}, object.asset.id);
  if (!asset) return (face) => colorOf(shownFaceMaterial(mesh, face, object.materialId));
  const parts = asset.parts.map((part) => ({ end: part.faceStart + part.faceCount, start: part.faceStart, color: colorOf(partMaterial(part, object.asset!.overrides)) }));
  return (face) => parts.find((part) => face >= part.start && face < part.end)?.color ?? NO_MATERIAL;
}

/** PNG of the model from the front right, a little above. */
export async function drawThumbnail(state: DocState): Promise<Uint8Array> {
  const bounds = shownBounds(state);
  const side = SIZE * FACTOR;
  const color = new Uint8ClampedArray(side * side * 4);
  const depth = new Float64Array(side * side).fill(-Infinity);
  // Right, up and towards the viewer, for a view turned by 35 degrees and 25 degrees above.
  const [turn, tilt] = [(35 * Math.PI) / 180, (25 * Math.PI) / 180];
  const right = [Math.cos(turn), 0, -Math.sin(turn)];
  const back = [Math.sin(turn) * Math.cos(tilt), Math.sin(tilt), Math.cos(turn) * Math.cos(tilt)];
  const up = [-Math.sin(turn) * Math.sin(tilt), Math.cos(tilt), -Math.cos(turn) * Math.sin(tilt)];
  if (bounds) {
    const middle = bounds.min.map((v, i) => (v + bounds.max[i]) / 2);
    const half = bounds.max.map((v, i) => (v - bounds.min[i]) / 2);
    const reach = (axis: number[]) => half.reduce((sum, h, i) => sum + h * Math.abs(axis[i]), 0);
    const scale = (side * 0.47) / Math.max(reach(right), reach(up), 1e-9);
    for (const { object, mesh, places } of shownMeshes(state)) {
      const faceColor = faceColors(state, object, mesh);
      const loops: number[] = [];
      const owner: number[] = [];
      mesh.faces.forEach((face, f) => {
        triangulateFace(mesh, face, loops);
        while (owner.length < loops.length / 3) owner.push(f);
      });
      const p = mesh.positions;
      for (const place of places) {
        const m = transformMatrix(place);
        const view = new Float64Array(p.length);
        for (let i = 0; i < p.length; i += 3) {
          const w = [0, 1, 2].map((r) => m[r * 4] * p[i] + m[r * 4 + 1] * p[i + 1] + m[r * 4 + 2] * p[i + 2] + m[r * 4 + 3] - middle[r]);
          view[i] = side / 2 + (w[0] * right[0] + w[1] * right[1] + w[2] * right[2]) * scale;
          view[i + 1] = side / 2 - (w[0] * up[0] + w[1] * up[1] + w[2] * up[2]) * scale;
          view[i + 2] = (w[0] * back[0] + w[1] * back[1] + w[2] * back[2]) * scale;
        }
        for (let t = 0; t < owner.length; t++) fill(view, loops[t * 3] * 3, loops[t * 3 + 1] * 3, loops[t * 3 + 2] * 3, faceColor(owner[t]), side, color, depth);
      }
    }
  }
  return encodePng(shrink(color, side), SIZE, SIZE);
}

function fill(v: Float64Array, a: number, b: number, c: number, rgb: readonly number[], side: number, color: Uint8ClampedArray, depth: Float64Array): void {
  const [ux, uy, uz] = [v[b] - v[a], v[b + 1] - v[a + 1], v[b + 2] - v[a + 2]];
  const [wx, wy, wz] = [v[c] - v[a], v[c + 1] - v[a + 1], v[c + 2] - v[a + 2]];
  const area = ux * wy - uy * wx;
  if (Math.abs(area) < 1e-12) return;
  const [nx, ny] = [uy * wz - uz * wy, uz * wx - ux * wz];
  // Both sides are drawn; the light comes from the upper left of the viewer.
  const length = Math.hypot(nx, ny, area);
  const light = 0.45 + 0.55 * Math.max(0, (0.82 * Math.abs(area) - Math.sign(area) * (0.35 * nx + 0.45 * ny)) / length);
  const [x0, x1] = [Math.max(0, Math.floor(Math.min(v[a], v[b], v[c]))), Math.min(side - 1, Math.ceil(Math.max(v[a], v[b], v[c])))];
  const [y0, y1] = [Math.max(0, Math.floor(Math.min(v[a + 1], v[b + 1], v[c + 1]))), Math.min(side - 1, Math.ceil(Math.max(v[a + 1], v[b + 1], v[c + 1])))];
  for (let y = y0; y <= y1; y++) {
    for (let x = x0; x <= x1; x++) {
      const [px, py] = [x + 0.5 - v[a], y + 0.5 - v[a + 1]];
      const s = (px * wy - py * wx) / area;
      const t = (ux * py - uy * px) / area;
      if (s < 0 || t < 0 || s + t > 1) continue;
      const z = v[a + 2] + s * uz + t * wz;
      const i = y * side + x;
      if (z <= depth[i]) continue;
      depth[i] = z;
      for (let k = 0; k < 3; k++) color[i * 4 + k] = rgb[k] * light;
      color[i * 4 + 3] = 255;
    }
  }
}

function shrink(color: Uint8ClampedArray, side: number): Uint8ClampedArray {
  const out = new Uint8ClampedArray(SIZE * SIZE * 4);
  for (let y = 0; y < SIZE; y++) {
    for (let x = 0; x < SIZE; x++) {
      const sum = [0, 0, 0, 0];
      for (let j = 0; j < FACTOR; j++) {
        for (let i = 0; i < FACTOR; i++) {
          const from = ((y * FACTOR + j) * side + x * FACTOR + i) * 4;
          if (color[from + 3] === 0) continue;
          for (let k = 0; k < 3; k++) sum[k] += color[from + k];
          sum[3]++;
        }
      }
      if (sum[3] === 0) continue;
      const to = (y * SIZE + x) * 4;
      for (let k = 0; k < 3; k++) out[to + k] = sum[k] / sum[3];
      out[to + 3] = (sum[3] * 255) / (FACTOR * FACTOR);
    }
  }
  return out;
}
