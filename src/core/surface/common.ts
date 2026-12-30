// What the surface commands (UVs in metres, vertex colours, baking, atlases) share: which objects and faces they work
// on, their geometry in world space, images as pixels. DOM-free.
import { z } from 'zod';
import { assertOwnMesh } from '../assets/refs';
import { shownFaceMaterial } from '../mesh/faceMaterials';
import { newell } from '../mesh/normals';
import { triangulateFaceCorners } from '../mesh/polymesh';
import { transformMatrix, type Mat } from '../modifiers/boolean';
import { REFS_HINT, resolveMaterialId, resolveObjectIds } from '../refs';
import { newId, uniqueName } from '../state';
import { applyMat, determinant } from '../transformMath';
import type { DocState, ImagingService, PolyMesh, SceneObject, Services, Texture, Vec3 } from '../types';

export const idsParam = z.array(z.string()).min(1).describe(`The objects: ${REFS_HINT}.`);
export const facesParam = z
  .array(z.number().int().min(0))
  .min(1)
  .optional()
  .describe('Only these faces (indices into the object\'s own mesh, as mesh_get returns them); needs exactly one object. Default: every face.');
export const materialParam = z.string().optional().describe('Only faces that show this material (id or name).');
export const dryRunParam = z.boolean().default(false).describe('Only report what would change; nothing is changed.');

/** An object whose own mesh a command works on, and the faces it is limited to. */
export interface FaceTarget {
  object: SceneObject;
  faces: readonly number[];
}

/** `ids` / `faces` / `materialId` of a command as targets. Refuses placed assets, cuboid elements and objects without faces. */
export function faceTargets(state: DocState, p: { ids: readonly string[]; faces?: readonly number[]; materialId?: string }): FaceTarget[] {
  const ids = resolveObjectIds(state, p.ids);
  if (p.faces && ids.length !== 1) throw new Error(`"faces" needs exactly one object, but "ids" names ${ids.length}`);
  const materialId = p.materialId === undefined ? undefined : resolveMaterialId(state, p.materialId);
  const targets = ids.map((id): FaceTarget => {
    const object = state.objects[id];
    assertOwnMesh(state, object);
    if (object.cuboid) throw new Error(`"${object.name}" is a cuboid element: its mesh follows from its faces and cannot be changed here`);
    const count = object.mesh.faces.length;
    if (count === 0) throw new Error(`"${object.name}" has no faces`);
    const wrong = p.faces?.find((f) => f >= count);
    if (wrong !== undefined) throw new Error(`Face ${wrong} does not exist: "${object.name}" has the faces 0 to ${count - 1}`);
    let faces: readonly number[] = p.faces ? [...new Set(p.faces)].sort((a, b) => a - b) : object.mesh.faces.map((_, f) => f);
    if (materialId !== undefined) faces = faces.filter((f) => shownFaceMaterial(object.mesh, f, object.materialId) === materialId);
    return { object, faces };
  });
  if (materialId !== undefined && targets.every((t) => t.faces.length === 0)) throw new Error('No face of these objects shows that material');
  return targets.filter((t) => t.faces.length > 0);
}

/** The state with new meshes for some objects. */
export function withMeshes(state: DocState, meshes: ReadonlyMap<string, PolyMesh>): DocState {
  const objects = { ...state.objects };
  let changed = false;
  for (const [id, mesh] of meshes) {
    if (!objects[id] || objects[id].mesh === mesh) continue;
    objects[id] = { ...objects[id], mesh };
    changed = true;
  }
  return changed ? { ...state, objects } : state;
}

/** A mesh in world space: positions as three numbers per vertex, and per face the outward normal, the area in square metres and the centre. */
export interface WorldMesh {
  mesh: PolyMesh;
  matrix: Mat;
  mirrored: boolean;
  positions: Float64Array;
  normals: Vec3[];
  areas: number[];
}

export function worldMeshOf(object: Pick<SceneObject, 'transform'>, mesh: PolyMesh): WorldMesh {
  const matrix = transformMatrix(object.transform);
  const mirrored = determinant(matrix) < 0;
  const positions = new Float64Array(mesh.positions.length);
  for (let i = 0; i < positions.length; i += 3) positions.set(applyMat(matrix, mesh.positions[i], mesh.positions[i + 1], mesh.positions[i + 2]), i);
  const normals: Vec3[] = [];
  const areas: number[] = [];
  for (const face of mesh.faces) {
    const n = newell(positions as unknown as readonly number[], face);
    const length = Math.hypot(n[0], n[1], n[2]);
    const s = length > 0 ? (mirrored ? -1 : 1) / length : 0;
    normals.push([n[0] * s, n[1] * s, n[2] * s]);
    areas.push(length / 2);
  }
  return { mesh, matrix, mirrored, positions, normals, areas };
}

export const pointOf = (w: Pick<WorldMesh, 'positions'>, v: number): Vec3 => [w.positions[v * 3], w.positions[v * 3 + 1], w.positions[v * 3 + 2]];

export const dot = (a: Vec3, b: Vec3): number => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
export const cross = (a: Vec3, b: Vec3): Vec3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
export const sub = (a: Vec3, b: Vec3): Vec3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
export const addScaled = (a: Vec3, b: Vec3, s: number): Vec3 => [a[0] + b[0] * s, a[1] + b[1] * s, a[2] + b[2] * s];
export function unit(a: Vec3): Vec3 {
  const length = Math.hypot(a[0], a[1], a[2]);
  return length > 0 ? [a[0] / length, a[1] / length, a[2] / length] : [0, 0, 0];
}

/** Corner numbers of a face's triangles. */
export function cornerTriangles(mesh: PolyMesh, f: number): number[] {
  const out: number[] = [];
  triangulateFaceCorners(mesh, mesh.faces[f], out);
  return out;
}

export const round = (x: number, digits = 4): number => {
  const k = 10 ** digits;
  const r = Math.round(x * k) / k;
  return r === 0 ? 0 : r;
};

/** A list for a result: the first `limit` entries, and how many there are if that is more. */
export function shortList<T>(list: readonly T[], limit = 50): { items: T[]; total: number; truncated?: true } {
  return { items: list.slice(0, limit), total: list.length, ...(list.length > limit ? { truncated: true as const } : {}) };
}

/** RGBA pixels, row 0 at the TOP. */
export interface Image {
  width: number;
  height: number;
  pixels: Uint8ClampedArray<ArrayBuffer>;
}

export function newImage(width: number, height: number, color: readonly number[] = [0, 0, 0, 0]): Image {
  const pixels = new Uint8ClampedArray(width * height * 4);
  if (color.some((x) => x !== 0)) for (let i = 0; i < pixels.length; i += 4) pixels.set(color, i);
  return { width, height, pixels };
}

type PixelService = ImagingService & Required<Pick<ImagingService, 'pixels' | 'encode'>>;

export function requirePixels(services: Services): PixelService {
  const { imaging } = services;
  if (!imaging?.pixels || !imaging.encode) throw new Error('The image service is not ready yet');
  return imaging as PixelService;
}

export const readTexture = (services: Services, texture: Texture): Promise<Image> => requirePixels(services).pixels(texture);

/** A new texture with these pixels; its name is made unique against `taken` (which gets it). */
export async function makeTexture(services: Services, image: Image, name: string, taken: string[]): Promise<Texture> {
  const data = await requirePixels(services).encode(image.pixels, image.width, image.height);
  const unique = uniqueName(taken, name);
  taken.push(unique);
  return { id: newId(), name: unique, mimeType: 'image/png', data, width: image.width, height: image.height };
}

/**
 * Bilinear sample at u, v (v up, wrapping around) into `out` as r, g, b, a in 0..255. `nearest` takes the texel as it is.
 */
export function sampleImage(image: Image, u: number, v: number, out: Float64Array | number[], nearest = false): void {
  const { width, height, pixels } = image;
  const x = (u - Math.floor(u)) * width - 0.5;
  const y = (1 - (v - Math.floor(v))) * height - 0.5;
  if (nearest) {
    const ix = Math.min(width - 1, Math.max(0, Math.round(x)));
    const iy = Math.min(height - 1, Math.max(0, Math.round(y)));
    for (let k = 0; k < 4; k++) out[k] = pixels[(iy * width + ix) * 4 + k];
    return;
  }
  const x0 = Math.floor(x);
  const y0 = Math.floor(y);
  const fx = x - x0;
  const fy = y - y0;
  const xa = (x0 + width) % width;
  const xb = (x0 + 1) % width;
  const ya = (y0 + height) % height;
  const yb = (y0 + 1) % height;
  for (let k = 0; k < 4; k++) {
    const top = pixels[(ya * width + xa) * 4 + k] * (1 - fx) + pixels[(ya * width + xb) * 4 + k] * fx;
    const bottom = pixels[(yb * width + xa) * 4 + k] * (1 - fx) + pixels[(yb * width + xb) * 4 + k] * fx;
    out[k] = top * (1 - fy) + bottom * fy;
  }
}

/**
 * Lets long work on the main thread stay out of the way: `await pause()` in a loop gives the event loop a turn every
 * few milliseconds. A message, not a timer: timers of a window in the background run once a second.
 */
export function pacer(sliceMs = 24): () => Promise<void> | void {
  let last = Date.now();
  return () => {
    if (Date.now() - last < sliceMs) return;
    return new Promise((resolve) => {
      const { port1, port2 } = new MessageChannel();
      port1.onmessage = () => {
        port1.close();
        last = Date.now();
        resolve();
      };
      port2.postMessage(null);
    });
  };
}
