// What a picture is made of: every visible object of a document as one list of triangles in world space, with the object
// and the surface of each. Sections, exploded views, heatmaps and the renderer of src/snapshots all start from it. DOM-free.
import { flattenAssets } from '../assets/model';
import type { Bounds } from '../bounds';
import { shownFaceMaterial } from '../mesh/faceMaterials';
import { shadingOf } from '../mesh/normals';
import { triangulate } from '../mesh/polymesh';
import { frameCount } from '../minecraft/paintRegions';
import { transformMatrix } from '../modifiers/boolean';
import { isMarker } from '../rig/model';
import { posedMesh } from '../rig/skinning';
import { applyMat, determinant } from '../transformMath';
import { cuboidFaces, type DocState, type Material, type Texture, type Vec3 } from '../types';

/** What a triangle shows: a material, the texture of a cuboid element's face, or neither (clay). */
export interface SoupSurface {
  material: Material | null;
  /** Pixel art of cuboid elements: nearest neighbour, transparent pixels cut out. */
  texture?: Texture;
}

export interface SoupObject {
  /** Id in the document (of the set or placed asset for its copies). */
  id: string;
  name: string;
  /** Outermost group, null at top level. */
  group: string | null;
}

export interface ModelSoup {
  count: number;
  /** 9 numbers per triangle, wound counter-clockwise seen from the front. */
  positions: Float32Array;
  normals: Float32Array;
  /** 6 numbers per triangle; zero where `hasUv` is 0. */
  uvs: Float32Array;
  hasUv: Uint8Array;
  /** Index into `objects` per triangle. */
  object: Uint32Array;
  /** Index into `surfaces` per triangle. */
  surface: Uint32Array;
  objects: SoupObject[];
  surfaces: SoupSurface[];
  /** The textures the materials refer to (those of placed assets included). */
  textures: DocState['textures'];
  /** Edges of the polygons (6 numbers each) and a triangle each belongs to. Only if asked for. */
  edges: Float32Array;
  edgeTriangle: Uint32Array;
  bounds: Bounds | null;
}

export interface SoupOptions {
  hideIds?: readonly string[];
  onlyIds?: readonly string[];
  edges?: boolean;
}

/** The box around `positions` (xyz triples), or null for none. */
export function boundsOf(positions: ArrayLike<number>): Bounds | null {
  if (positions.length < 3) return null;
  const min: Vec3 = [Infinity, Infinity, Infinity];
  const max: Vec3 = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < positions.length; i++) {
    const a = i % 3;
    if (positions[i] < min[a]) min[a] = positions[i];
    if (positions[i] > max[a]) max[a] = positions[i];
  }
  return { min, max };
}

function topGroup(state: DocState, id: string | null): string | null {
  let at = id;
  for (let depth = 0; at !== null && depth < 1000; depth++) {
    const parent: string | null = state.groups[at]?.parentId ?? null;
    if (parent === null) return at;
    at = parent;
  }
  return at;
}

/** The visible objects of `state` (hidden ones, empties and armatures left out) as triangles. */
export function modelSoup(source: DocState, options: SoupOptions = {}): ModelSoup {
  const hide = new Set(options.hideIds);
  const only = options.onlyIds ? new Set(options.onlyIds) : null;
  const state = flattenAssets(source);
  const objects: SoupObject[] = [];
  const surfaces: SoupSurface[] = [];
  const surfaceIndex = new Map<string, number>();
  const surfaceOf = (key: string, make: () => SoupSurface): number => {
    let index = surfaceIndex.get(key);
    if (index === undefined) {
      surfaceIndex.set(key, (index = surfaces.length));
      surfaces.push(make());
    }
    return index;
  };
  const materialSurface = (id: string | null) => {
    const material = id !== null ? (state.materials[id] ?? null) : null;
    return surfaceOf(material ? `m:${id}` : '-', () => ({ material }));
  };

  interface Piece {
    positions: Float32Array;
    normals: Float32Array;
    uvs: Float32Array | null;
    surface: Uint32Array;
    edges: Float32Array;
    edgeTriangle: Uint32Array;
    count: number;
  }
  const pieces: Piece[] = [];
  let total = 0;
  let edgeTotal = 0;

  for (const id of state.order) {
    const obj = state.objects[id];
    const sourceId = (obj as { sourceId?: string } | undefined)?.sourceId ?? id;
    if (!obj?.visible || isMarker(obj) || hide.has(sourceId) || (only && !only.has(sourceId))) continue;
    const mesh = posedMesh(state, id);
    if (mesh.faces.length === 0) continue;
    const soup = triangulate(mesh, shadingOf(obj.cuboid ? { smooth: false } : obj));
    const m = transformMatrix(obj.transform);
    const mirrored = determinant(m) < 0;
    // Normals turn with the cofactors of the matrix (its inverse transposed, but for the length).
    const sign = mirrored ? -1 : 1;
    const n = [
      sign * (m[5] * m[10] - m[6] * m[9]), sign * (m[6] * m[8] - m[4] * m[10]), sign * (m[4] * m[9] - m[5] * m[8]),
      sign * (m[2] * m[9] - m[1] * m[10]), sign * (m[0] * m[10] - m[2] * m[8]), sign * (m[1] * m[8] - m[0] * m[9]),
      sign * (m[1] * m[6] - m[2] * m[5]), sign * (m[2] * m[4] - m[0] * m[6]), sign * (m[0] * m[5] - m[1] * m[4]),
    ];
    const faceSurface = new Map<number, { index: number; frames: number } | null>();
    const lookOf = (face: number) => {
      let look = faceSurface.get(face);
      if (look !== undefined) return look;
      if (obj.cuboid) {
        const side = obj.cuboid.faces[cuboidFaces[face]];
        const texture = side?.texture ? state.textures[side.texture] : undefined;
        look = !side?.enabled ? null : texture ? { index: surfaceOf(`t:${texture.id}`, () => ({ material: null, texture })), frames: texture.animation ? frameCount(texture) : 1 } : { index: materialSurface(null), frames: 1 };
      } else look = { index: materialSurface(shownFaceMaterial(mesh, face, obj.materialId)), frames: 1 };
      faceSurface.set(face, look);
      return look;
    };

    const all = soup.triToFace.length;
    const piece: Piece = { positions: new Float32Array(all * 9), normals: new Float32Array(all * 9), uvs: soup.uvs ? new Float32Array(all * 6) : null, surface: new Uint32Array(all), edges: new Float32Array(0), edgeTriangle: new Uint32Array(0), count: 0 };
    const firstTriangle = new Map<number, number>();
    for (let t = 0; t < all; t++) {
      const face = soup.triToFace[t];
      const look = lookOf(face);
      if (!look) continue;
      const to = piece.count++;
      if (!firstTriangle.has(face)) firstTriangle.set(face, to);
      piece.surface[to] = look.index;
      for (let c = 0; c < 3; c++) {
        // A mirrored object turns its triangles round: two corners swap to keep the front in front.
        const s = t * 9 + (mirrored && c > 0 ? 3 - c : c) * 3;
        const d = to * 9 + c * 3;
        const p = applyMat(m, soup.positions[s], soup.positions[s + 1], soup.positions[s + 2]);
        piece.positions.set(p, d);
        const [x, y, z] = [soup.normals[s], soup.normals[s + 1], soup.normals[s + 2]];
        const nx = n[0] * x + n[1] * y + n[2] * z;
        const ny = n[3] * x + n[4] * y + n[5] * z;
        const nz = n[6] * x + n[7] * y + n[8] * z;
        const length = Math.hypot(nx, ny, nz) || 1;
        piece.normals[d] = nx / length;
        piece.normals[d + 1] = ny / length;
        piece.normals[d + 2] = nz / length;
        if (piece.uvs && soup.uvs) {
          const uv = t * 6 + (mirrored && c > 0 ? 3 - c : c) * 2;
          piece.uvs[to * 6 + c * 2] = soup.uvs[uv];
          // The first frame of an animated texture is the top one of its image.
          piece.uvs[to * 6 + c * 2 + 1] = (look.frames - 1 + soup.uvs[uv + 1]) / look.frames;
        }
      }
    }
    if (piece.count === 0) continue;
    if (options.edges) {
      const seen = new Set<number>();
      const vertices = mesh.positions.length / 3;
      const lines: number[] = [];
      const owners: number[] = [];
      mesh.faces.forEach((face, f) => {
        const owner = firstTriangle.get(f);
        if (owner === undefined) return;
        for (let i = 0; i < face.length; i++) {
          const a = Math.min(face[i], face[(i + 1) % face.length]);
          const b = Math.max(face[i], face[(i + 1) % face.length]);
          const key = a * vertices + b;
          if (seen.has(key)) continue;
          seen.add(key);
          for (const v of [a, b]) lines.push(...applyMat(m, mesh.positions[v * 3], mesh.positions[v * 3 + 1], mesh.positions[v * 3 + 2]));
          owners.push(owner + total);
        }
      });
      piece.edges = new Float32Array(lines);
      piece.edgeTriangle = new Uint32Array(owners);
      edgeTotal += owners.length;
    }
    pieces.push(piece);
    objects.push({ id: sourceId, name: obj.name, group: topGroup(state, obj.groupId) });
    total += piece.count;
  }

  const soup: ModelSoup = {
    count: total,
    positions: new Float32Array(total * 9),
    normals: new Float32Array(total * 9),
    uvs: new Float32Array(total * 6),
    hasUv: new Uint8Array(total),
    object: new Uint32Array(total),
    surface: new Uint32Array(total),
    objects,
    surfaces,
    textures: state.textures,
    edges: new Float32Array(edgeTotal * 6),
    edgeTriangle: new Uint32Array(edgeTotal),
    bounds: null,
  };
  let at = 0;
  let edgeAt = 0;
  pieces.forEach((piece, index) => {
    soup.positions.set(piece.positions.subarray(0, piece.count * 9), at * 9);
    soup.normals.set(piece.normals.subarray(0, piece.count * 9), at * 9);
    soup.surface.set(piece.surface.subarray(0, piece.count), at);
    soup.object.fill(index, at, at + piece.count);
    if (piece.uvs) {
      soup.uvs.set(piece.uvs.subarray(0, piece.count * 6), at * 6);
      soup.hasUv.fill(1, at, at + piece.count);
    }
    soup.edges.set(piece.edges, edgeAt * 6);
    soup.edgeTriangle.set(piece.edgeTriangle, edgeAt);
    at += piece.count;
    edgeAt += piece.edgeTriangle.length;
  });
  soup.bounds = boundsOf(soup.positions);
  return soup;
}

/** Twice the area vector of triangle `t`: its direction is the geometric normal, its length twice the area. */
export function areaVector(positions: ArrayLike<number>, t: number): Vec3 {
  const i = t * 9;
  const ux = positions[i + 3] - positions[i];
  const uy = positions[i + 4] - positions[i + 1];
  const uz = positions[i + 5] - positions[i + 2];
  const vx = positions[i + 6] - positions[i];
  const vy = positions[i + 7] - positions[i + 1];
  const vz = positions[i + 8] - positions[i + 2];
  return [uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx];
}

export const triangleArea = (positions: ArrayLike<number>, t: number): number => Math.hypot(...areaVector(positions, t)) / 2;
