// UVs measured in metres: projecting from world space, texel density, turning the texture on a face, fitting images. DOM-free.
import type { PolyMesh, SceneObject, Vec3 } from '../types';
import { addScaled, cornerTriangles, cross, dot, pointOf, sub, unit, worldMeshOf, type WorldMesh } from './common';

const uvStep = (x: number): number => {
  const r = Math.round(x * 1e6) / 1e6;
  return r === 0 ? 0 : r;
};

/** `mesh` with new UVs for some faces; faces without any get zeros. */
export function withUvs(mesh: PolyMesh, uvs: ReadonlyMap<number, readonly number[]>): PolyMesh {
  const old = mesh.uvs ?? mesh.faces.map((face) => new Array<number>(face.length * 2).fill(0));
  return { ...mesh, uvs: old.map((uv, f) => uvs.get(f)?.map(uvStep) ?? uv) };
}

/** Two directions in the plane of a face: right and up as someone in front of it sees them (right x up = normal). */
export interface Axes {
  right: Vec3;
  up: Vec3;
}

/** The axes of a plane whose up is as close to `up` as it can be; a plane that lies flat takes -z (seen from above, z towards the viewer). */
export function uprightAxes(n: Vec3, up: Vec3 = [0, 1, 0]): Axes {
  let v = addScaled(up, n, -dot(up, n));
  if (Math.hypot(...v) < 1e-3) {
    const flat: Vec3 = n[1] >= 0 ? [0, 0, -1] : [0, 0, 1];
    v = addScaled(flat, n, -dot(flat, n));
    if (Math.hypot(...v) < 1e-3) v = addScaled([0, 1, 0], n, -n[1]);
  }
  v = unit(v);
  return { right: cross(v, n), up: v };
}

export const projectionAxes = ['box', 'face', 'x', 'y', 'z'] as const;
export type ProjectionAxis = (typeof projectionAxes)[number];

const signed = (axis: number, sign: number): Vec3 => [0, 1, 2].map((k) => (k === axis ? sign : 0)) as unknown as Vec3;

/** The plane a face with normal n is projected onto. */
function projectionAxesOf(n: Vec3, axis: ProjectionAxis): Axes {
  if (axis === 'face') return uprightAxes(n);
  let a = 'xyz'.indexOf(axis);
  if (axis === 'box') {
    // Ties (45 degrees) go to the earlier axis; the tolerance keeps rounding noise from splitting a surface.
    a = 0;
    for (const k of [1, 2]) if (Math.abs(n[k]) > Math.abs(n[a]) + 1e-4) a = k;
  }
  return uprightAxes(signed(a, n[a] < 0 ? -1 : 1));
}

export interface ProjectOptions {
  axis: ProjectionAxis;
  /** Meters one repetition of the texture covers, across and up. */
  metersPerTile: readonly [number, number];
  /** Moves the texture on the surface, in meters. */
  offset: readonly [number, number];
  /** Turns the texture, degrees counter-clockwise. */
  rotation: number;
}

/**
 * UVs of `faces` from their positions in `w` (world space, or the object's own space with its scale). Surfaces in one
 * plane continue each other, also across objects. The result is moved by whole tiles close to 0, which changes nothing
 * visible and keeps the numbers exact. `slanted`: faces the projection stretches by more than a third.
 */
export function projectUvs(w: WorldMesh, faces: readonly number[], options: ProjectOptions): { uvs: Map<number, number[]>; slanted: number[] } {
  const angle = (options.rotation * Math.PI) / 180;
  const [cos, sin] = [Math.cos(angle), Math.sin(angle)];
  const uvs = new Map<number, number[]>();
  const slanted: number[] = [];
  const low = [Infinity, Infinity];
  for (const f of faces) {
    const n = w.normals[f];
    const { right, up } = projectionAxesOf(n, options.axis);
    if (w.areas[f] > 0 && Math.abs(dot(cross(right, up), n)) < 0.75) slanted.push(f);
    const uv: number[] = [];
    for (const v of w.mesh.faces[f]) {
      const p = pointOf(w, v);
      const [x, y] = [dot(p, right) - options.offset[0], dot(p, up) - options.offset[1]];
      const [u, t] = [(x * cos + y * sin) / options.metersPerTile[0], (y * cos - x * sin) / options.metersPerTile[1]];
      uv.push(u, t);
      low[0] = Math.min(low[0], u);
      low[1] = Math.min(low[1], t);
    }
    uvs.set(f, uv);
  }
  const shift = low.map((x) => Math.floor(x + 1e-6));
  for (const uv of uvs.values()) for (let i = 0; i < uv.length; i++) uv[i] -= shift[i % 2];
  return { uvs, slanted };
}

/** The object's own space with its scale but not its place and rotation: a door measures the same however it stands. */
export function scaledMesh(object: SceneObject): WorldMesh {
  return worldMeshOf({ transform: { position: [0, 0, 0], rotation: [0, 0, 0], scale: object.transform.scale } }, object.mesh);
}

export interface FaceDensity {
  /** Repetitions of the texture per meter (the root of UV area / area). */
  tiles: number;
  /** How much further one direction is stretched than the other; 1 = undistorted. */
  stretch: number;
  /** The texture is seen as in a mirror. */
  mirrored: boolean;
}

/** World directions in which u and v grow, per meter: the average over the face's triangles. Null where the UVs have no area. */
export function uvGradients(w: WorldMesh, uvs: NonNullable<PolyMesh['uvs']>, faces: readonly number[]): { u: Vec3; v: Vec3; uvArea: number; area: number } | null {
  const u: Vec3 = [0, 0, 0];
  const v: Vec3 = [0, 0, 0];
  let total = 0;
  let uvArea = 0;
  for (const f of faces) {
    const corners = cornerTriangles(w.mesh, f);
    const uv = uvs[f];
    for (let t = 0; t < corners.length; t += 3) {
      const [a, b, c] = [corners[t], corners[t + 1], corners[t + 2]];
      const [pa, pb, pc] = [a, b, c].map((k) => pointOf(w, w.mesh.faces[f][k]));
      const e1 = sub(pb, pa);
      const e2 = sub(pc, pa);
      const n = cross(e1, e2);
      const double = Math.hypot(n[0], n[1], n[2]);
      if (!(double > 1e-14)) continue;
      const m: Vec3 = [n[0] / double, n[1] / double, n[2] / double];
      // The gradient of a value linear on the triangle: (dv1 * (e2 x n) + dv2 * (n x e1)) / (2 * area).
      const g1 = cross(e2, m);
      const g2 = cross(m, e1);
      const du = [uv[b * 2] - uv[a * 2], uv[c * 2] - uv[a * 2]];
      const dv = [uv[b * 2 + 1] - uv[a * 2 + 1], uv[c * 2 + 1] - uv[a * 2 + 1]];
      for (let k = 0; k < 3; k++) {
        // Weighted by the area (double / 2), which cancels the division.
        u[k] += (du[0] * g1[k] + du[1] * g2[k]) / 2;
        v[k] += (dv[0] * g1[k] + dv[1] * g2[k]) / 2;
      }
      total += double / 2;
      uvArea += (du[0] * dv[1] - du[1] * dv[0]) / 2;
    }
  }
  if (!(total > 0) || !(Math.abs(uvArea) > 1e-14)) return null;
  const scale = (g: Vec3): Vec3 => [g[0] / total, g[1] / total, g[2] / total];
  return { u: scale(u), v: scale(v), uvArea: Math.abs(uvArea), area: total };
}

export function faceDensity(w: WorldMesh, uvs: NonNullable<PolyMesh['uvs']>, f: number): FaceDensity | null {
  const g = uvGradients(w, uvs, [f]);
  if (!g) return null;
  // Singular values of the 2x2 map from the plane to the UVs.
  const uu = dot(g.u, g.u);
  const vv = dot(g.v, g.v);
  const uv = dot(g.u, g.v);
  const mean = (uu + vv) / 2;
  const spread = Math.hypot((uu - vv) / 2, uv);
  const small = Math.sqrt(Math.max(0, mean - spread));
  return { tiles: Math.sqrt(g.uvArea / g.area), stretch: small > 0 ? Math.sqrt(mean + spread) / small : Infinity, mirrored: dot(cross(g.u, g.v), w.normals[f]) < 0 };
}

/** Groups faces that lie in one plane and hang together over shared edges: the pieces a texture is turned or fitted on as a whole. */
export function flatPieces(w: WorldMesh, faces: readonly number[]): number[][] {
  const chosen = new Set(faces);
  const byEdge = new Map<string, number[]>();
  const edgesOf = (f: number) => w.mesh.faces[f].map((v, i, face) => {
    const next = face[(i + 1) % face.length];
    return v < next ? `${v},${next}` : `${next},${v}`;
  });
  for (const f of faces) for (const key of edgesOf(f)) (byEdge.get(key) ?? byEdge.set(key, []).get(key)!).push(f);
  const pieces: number[][] = [];
  for (const first of faces) {
    if (!chosen.delete(first)) continue;
    const piece = [first];
    for (let i = 0; i < piece.length; i++) {
      for (const key of edgesOf(piece[i])) {
        for (const g of byEdge.get(key)!) {
          if (chosen.has(g) && dot(w.normals[first], w.normals[g]) > 0.99995) {
            chosen.delete(g);
            piece.push(g);
          }
        }
      }
    }
    pieces.push(piece.sort((a, b) => a - b));
  }
  return pieces;
}

/** The area-weighted normal of a flat piece. */
export function pieceNormal(w: WorldMesh, piece: readonly number[]): Vec3 {
  let n: Vec3 = [0, 0, 0];
  for (const f of piece) n = addScaled(n, w.normals[f], w.areas[f]);
  return unit(n);
}

/** Extent of a piece along two directions: [min right, max right, min up, max up]. */
export function pieceExtent(w: WorldMesh, piece: readonly number[], axes: Axes): [number, number, number, number] {
  const out: [number, number, number, number] = [Infinity, -Infinity, Infinity, -Infinity];
  for (const f of piece) {
    for (const v of w.mesh.faces[f]) {
      const p = pointOf(w, v);
      const [x, y] = [dot(p, axes.right), dot(p, axes.up)];
      out[0] = Math.min(out[0], x);
      out[1] = Math.max(out[1], x);
      out[2] = Math.min(out[2], y);
      out[3] = Math.max(out[3], y);
    }
  }
  return out;
}

export const faceDirections = ['longest', 'shortest', 'x', 'y', 'z'] as const;
export type FaceDirection = (typeof faceDirections)[number] | Vec3;

/** The direction within the plane of a piece that `direction` means, or null if it stands upright on the plane. */
export function pieceDirection(w: WorldMesh, piece: readonly number[], n: Vec3, direction: FaceDirection): Vec3 | null {
  if (direction === 'longest' || direction === 'shortest') {
    // The sides of the smallest rectangle around the piece, which has a side along one of its edges.
    let best: { area: number; along: Vec3; across: Vec3; length: number; width: number } | null = null;
    for (const f of piece) {
      const face = w.mesh.faces[f];
      for (let i = 0; i < face.length; i++) {
        const right = unit(addScaledOut(sub(pointOf(w, face[(i + 1) % face.length]), pointOf(w, face[i])), n));
        if (Math.hypot(...right) === 0) continue;
        const up = cross(n, right);
        const [x0, x1, y0, y1] = pieceExtent(w, piece, { right, up });
        const area = (x1 - x0) * (y1 - y0);
        if (best && area >= best.area - 1e-9 * best.area) continue;
        best = x1 - x0 >= y1 - y0 ? { area, along: right, across: up, length: x1 - x0, width: y1 - y0 } : { area, along: up, across: right, length: y1 - y0, width: x1 - x0 };
      }
    }
    if (!best) return null;
    return direction === 'longest' ? best.along : best.across;
  }
  const wanted: Vec3 = typeof direction === 'string' ? signed('xyz'.indexOf(direction), 1) : unit(direction);
  const flat = addScaledOut(wanted, n);
  return Math.hypot(...flat) < 1e-3 ? null : unit(flat);
}

const addScaledOut = (a: Vec3, n: Vec3): Vec3 => addScaled(a, n, -dot(a, n));

/** Axes of a piece with the texture's u (or v) along `along`, not mirrored; of the two ways round the one closer to `near`. */
export function alignedAxes(n: Vec3, along: Vec3, grain: 'u' | 'v', near: Vec3 | null): Axes {
  let d = along;
  if (near && dot(near, d) < -1e-9) d = [-d[0], -d[1], -d[2]];
  return grain === 'u' ? { right: d, up: cross(n, d) } : { right: cross(d, n), up: d };
}

/** Maps a piece by its axes: a point p gets (p . right * scale u + shift u, p . up * scale v + shift v). */
export function mapPiece(w: WorldMesh, piece: readonly number[], axes: Axes, scale: readonly [number, number], shift: readonly [number, number]): Map<number, number[]> {
  const out = new Map<number, number[]>();
  for (const f of piece) {
    out.set(
      f,
      w.mesh.faces[f].flatMap((v) => {
        const p = pointOf(w, v);
        return [dot(p, axes.right) * scale[0] + shift[0], dot(p, axes.up) * scale[1] + shift[1]];
      }),
    );
  }
  return out;
}

/** Axes turned by `degrees` counter-clockwise as seen from the front. */
export function turnedAxes(axes: Axes, degrees: number): Axes {
  if (degrees === 0) return axes;
  const angle = (degrees * Math.PI) / 180;
  const [c, s] = [Math.cos(angle), Math.sin(angle)];
  const mix = (a: Vec3, x: number, b: Vec3, y: number): Vec3 => [a[0] * x + b[0] * y, a[1] * x + b[1] * y, a[2] * x + b[2] * y];
  return { right: mix(axes.right, c, axes.up, s), up: mix(axes.up, c, axes.right, -s) };
}

export interface FitResult {
  uvs: Map<number, number[]>;
  /** Size of the surface in meters, and of the whole image on it. */
  face: [number, number];
  image: [number, number];
  /** Share of the image that is not visible, 0..1. */
  cropped: number;
  /** Share of the surface that shows something outside the image, 0..1. */
  outside: number;
}

/**
 * Fits a rectangle of a texture onto a piece, upright and undistorted. `rect`: u0, v0, u1, v1; `aspect`: width / height
 * of what the rectangle shows, in pixels. cover fills the surface and crops the image, contain shows all of it.
 */
export function fitImage(w: WorldMesh, piece: readonly number[], axes: Axes, rect: readonly [number, number, number, number], aspect: number, fit: 'cover' | 'contain'): FitResult {
  const [x0, x1, y0, y1] = pieceExtent(w, piece, axes);
  const [width, height] = [x1 - x0, y1 - y0];
  const byWidth = fit === 'cover' ? width / height > aspect : width / height < aspect;
  const image: [number, number] = byWidth ? [width, width / aspect] : [height * aspect, height];
  const scale: [number, number] = [(rect[2] - rect[0]) / image[0], (rect[3] - rect[1]) / image[1]];
  const centre: [number, number] = [(rect[0] + rect[2]) / 2, (rect[1] + rect[3]) / 2];
  const uvs = mapPiece(w, piece, axes, scale, [centre[0] - ((x0 + x1) / 2) * scale[0], centre[1] - ((y0 + y1) / 2) * scale[1]]);
  const shown = Math.min(width, image[0]) * Math.min(height, image[1]);
  return { uvs, face: [width, height], image, cropped: 1 - shown / (image[0] * image[1]), outside: 1 - shown / (width * height) };
}

export interface Reading {
  mirrored: boolean;
  /** Which way the top of the image points: up, down, left or right as seen from the front; flat for faces that lie on the ground or under a ceiling. */
  top: 'up' | 'down' | 'left' | 'right' | 'flat';
}

/** How someone in front of a piece sees its image. Null without UV area. */
export function readingOf(w: WorldMesh, uvs: NonNullable<PolyMesh['uvs']>, piece: readonly number[]): Reading | null {
  const g = uvGradients(w, uvs, piece);
  if (!g) return null;
  const n = pieceNormal(w, piece);
  const mirrored = dot(cross(g.u, g.v), n) < 0;
  if (Math.abs(n[1]) > 0.9) return { mirrored, top: 'flat' };
  const { right, up } = uprightAxes(n);
  const [x, y] = [dot(g.v, right), dot(g.v, up)];
  return { mirrored, top: Math.abs(y) >= Math.abs(x) ? (y > 0 ? 'up' : 'down') : x > 0 ? 'right' : 'left' };
}
