// What the checks look at: the visible objects of a document (or of several models placed together) as triangles in
// world space, in typed arrays. DOM-free.
import { flattenAssets, type FlatObject } from '../assets/model';
import { triangulateFaceCorners } from '../mesh/polymesh';
import { transformMatrix } from '../modifiers/boolean';
import { posedMesh } from '../rig/skinning';
import { applyMat, determinant } from '../transformMath';
import type { DocState, Material, PolyMesh, Transform, Vec3 } from '../types';
import { Bvh } from './bvh';

/** Most triangles one check takes on; beyond it a model needs to be split. */
export const MAX_CHECK_TRIANGLES = 4_000_000;

export interface CheckObject {
  /** Id in the document (of the object that places an asset, for its parts). */
  id: string;
  name: string;
  /** Index into `CheckScene.models`. */
  model: number;
  /** The mesh the faces and vertices belong to. */
  mesh: PolyMesh;
  transform: Transform;
  /** Its first triangle, corner vertex number and how many triangles it has. */
  triangleStart: number;
  triangleCount: number;
  vertexStart: number;
}

export interface CheckMaterial {
  name: string;
  /** null for "no material". */
  id: string | null;
  color: [number, number, number];
  /** One can look through it, so it hides nothing: glass, cutouts, blended materials. */
  seeThrough: boolean;
  /** Has a base colour image. */
  textured: boolean;
}

export interface CheckScene {
  /** Names of the models, one entry for a plain check. */
  models: string[];
  objects: CheckObject[];
  materials: CheckMaterial[];
  count: number;
  /** World positions, 9 per triangle. */
  p: Float64Array;
  /** Unit normal, 3 per triangle (0, 0, 0 for a triangle without area). */
  n: Float64Array;
  area: Float64Array;
  /** Texture coordinates, 6 per triangle; NaN where the mesh has none. */
  uv: Float32Array;
  object: Uint32Array;
  /** Face of the object's mesh. */
  face: Uint32Array;
  material: Uint32Array;
  /** Vertex number (vertexStart of the object + vertex of its mesh), 3 per triangle. */
  corner: Uint32Array;
  vertexCount: number;
  min: Vec3;
  max: Vec3;
  /** All triangles with area. */
  readonly bvh: Bvh;
  /** 1 for triangles that hide nothing (see-through materials, no area). */
  readonly clear: Uint8Array;
}

const rgb = (hex: string): [number, number, number] => {
  const n = parseInt(hex.slice(1), 16) || 0;
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
};

/** Material names that mean glass: files such as .obj often do not say that a material is transparent. */
const GLASS = /glass|glas(?![a-z])|scheibe|transparent/i;

export function checkMaterial(material: Material | null): CheckMaterial {
  if (!material) return { name: '', id: null, color: [200, 200, 200], seeThrough: false, textured: false };
  const mode = material.alphaMode ?? 'opaque';
  return {
    name: material.name,
    id: material.id,
    color: rgb(material.baseColor),
    seeThrough: mode === 'mask' || mode === 'blend' || GLASS.test(material.name),
    textured: material.maps.baseColor !== undefined,
  };
}

export interface SceneModel {
  name: string;
  state: DocState;
  /** Where the model stands; default: where it is. */
  matrix?: readonly number[];
}

/** a * b for row-major 3x4 (12 or 16 numbers) matrices. */
export function multiplyMat(a: readonly number[], b: readonly number[]): number[] {
  const out: number[] = [];
  for (let r = 0; r < 3; r++) {
    for (let c = 0; c < 4; c++) out.push(a[r * 4] * b[c] + a[r * 4 + 1] * b[4 + c] + a[r * 4 + 2] * b[8 + c] + (c === 3 ? a[r * 4 + 3] : 0));
  }
  return [...out, 0, 0, 0, 1];
}

/** `ids`: only these objects of the documents. Hidden objects are left out unless named. */
export function buildScene(models: readonly SceneModel[], ids?: readonly string[]): CheckScene {
  const only = ids ? new Set(ids) : null;
  const objects: CheckObject[] = [];
  const materials: CheckMaterial[] = [];
  const parts: { mesh: PolyMesh; matrix: readonly number[]; own: string | null; slots: Map<string | null, number> }[] = [];
  let count = 0;
  let vertexCount = 0;
  models.forEach((model, m) => {
    const flat = flattenAssets(model.state);
    const slots = new Map<string | null, number>();
    for (const id of flat.order) {
      const obj = flat.objects[id] as FlatObject;
      const source = obj.sourceId ?? id;
      if (only ? !only.has(source) : !obj.visible) continue;
      const mesh = posedMesh(flat, id);
      if (mesh.faces.length === 0) continue;
      let triangles = 0;
      for (const face of mesh.faces) triangles += Math.max(0, face.length - 2);
      const own = transformMatrix(obj.transform);
      objects.push({ id: source, name: obj.name, model: m, mesh, transform: obj.transform, triangleStart: count, triangleCount: triangles, vertexStart: vertexCount });
      parts.push({ mesh, matrix: model.matrix ? multiplyMat(model.matrix, own) : own, own: obj.materialId, slots });
      count += triangles;
      vertexCount += mesh.positions.length / 3;
      if (count > MAX_CHECK_TRIANGLES) throw new Error(`The model has more than ${MAX_CHECK_TRIANGLES} triangles, which is too large to check at once`);
      for (const material of [obj.materialId, ...new Set(mesh.faceMaterials ?? [])]) {
        if (slots.has(material)) continue;
        slots.set(material, materials.push(checkMaterial((material !== null && flat.materials[material]) || null)) - 1);
      }
    }
  });

  const p = new Float64Array(count * 9);
  const n = new Float64Array(count * 3);
  const area = new Float64Array(count);
  const uv = new Float32Array(count * 6);
  const object = new Uint32Array(count);
  const faceOf = new Uint32Array(count);
  const material = new Uint32Array(count);
  const corner = new Uint32Array(count * 3);
  const min: Vec3 = [Infinity, Infinity, Infinity];
  const max: Vec3 = [-Infinity, -Infinity, -Infinity];
  let t = 0;
  const local: number[] = [];
  parts.forEach(({ mesh, matrix, own, slots }, o) => {
    const { vertexStart } = objects[o];
    const world = new Float64Array(mesh.positions.length);
    for (let i = 0; i < world.length; i += 3) {
      const [x, y, z] = applyMat(matrix, mesh.positions[i], mesh.positions[i + 1], mesh.positions[i + 2]);
      world[i] = x;
      world[i + 1] = y;
      world[i + 2] = z;
    }
    // A mirroring transform turns the faces round.
    const [second, third] = determinant(matrix) < 0 ? [2, 1] : [1, 2];
    mesh.faces.forEach((face, f) => {
      local.length = 0;
      triangulateFaceCorners(mesh, face, local);
      const slot = slots.get(mesh.faceMaterials?.[f] ?? own)!;
      const uvs = mesh.uvs?.[f];
      for (let c = 0; c + 2 < local.length; c += 3) {
        const order = [local[c], local[c + second], local[c + third]];
        for (let k = 0; k < 3; k++) {
          const v = face[order[k]];
          corner[t * 3 + k] = vertexStart + v;
          uv[t * 6 + k * 2] = uvs ? uvs[order[k] * 2] : NaN;
          uv[t * 6 + k * 2 + 1] = uvs ? uvs[order[k] * 2 + 1] : NaN;
          for (let a = 0; a < 3; a++) {
            const value = world[v * 3 + a];
            p[t * 9 + k * 3 + a] = value;
            if (value < min[a]) min[a] = value;
            if (value > max[a]) max[a] = value;
          }
        }
        object[t] = o;
        faceOf[t] = f;
        material[t] = slot;
        t++;
      }
    });
  });
  const used: number[] = [];
  for (let i = 0; i < count; i++) {
    const k = i * 9;
    const ux = p[k + 3] - p[k];
    const uy = p[k + 4] - p[k + 1];
    const uz = p[k + 5] - p[k + 2];
    const vx = p[k + 6] - p[k];
    const vy = p[k + 7] - p[k + 1];
    const vz = p[k + 8] - p[k + 2];
    const x = uy * vz - uz * vy;
    const y = uz * vx - ux * vz;
    const z = ux * vy - uy * vx;
    const length = Math.sqrt(x * x + y * y + z * z);
    area[i] = length / 2;
    if (length < 1e-12) continue;
    n[i * 3] = x / length;
    n[i * 3 + 1] = y / length;
    n[i * 3 + 2] = z / length;
    used.push(i);
  }
  let bvh: Bvh | undefined;
  let clear: Uint8Array | undefined;
  return {
    models: models.map((m) => m.name),
    objects,
    materials,
    count,
    p,
    n,
    area,
    uv,
    object,
    face: faceOf,
    material,
    corner,
    vertexCount,
    min: count > 0 ? min : [0, 0, 0],
    max: count > 0 ? max : [0, 0, 0],
    get bvh() {
      return (bvh ??= new Bvh(p, Uint32Array.from(used)));
    },
    get clear() {
      return (clear ??= Uint8Array.from({ length: count }, (_, i) => (materials[material[i]].seeThrough || area[i] < 1e-12 ? 1 : 0)));
    },
  };
}

export const centroid = (s: CheckScene, t: number): Vec3 => [
  (s.p[t * 9] + s.p[t * 9 + 3] + s.p[t * 9 + 6]) / 3,
  (s.p[t * 9 + 1] + s.p[t * 9 + 4] + s.p[t * 9 + 7]) / 3,
  (s.p[t * 9 + 2] + s.p[t * 9 + 5] + s.p[t * 9 + 8]) / 3,
];
