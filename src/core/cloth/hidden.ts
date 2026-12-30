// Skin nobody can see because clothes cover it. A face is hidden when from several places on it no direction leads out:
// every ray over the skin ends at a garment or at the body itself. DOM-free, deterministic.
import type { PolyMesh, Vec3 } from '../types';
import { add, cross, madd, mix, mulS, perpendicular } from '../rig/rotation';
import type { Surface } from './surface';

/** `count` directions spread evenly over the half sphere around +Z, down to `lowest` degrees above the skin. */
function directions(count: number, lowest: number): Vec3[] {
  const bottom = Math.sin((lowest * Math.PI) / 180);
  const golden = Math.PI * (3 - Math.sqrt(5));
  return [
    [0, 0, 1],
    ...Array.from({ length: count - 1 }, (_, i): Vec3 => {
      const z = 1 - ((i + 1) / (count - 1)) * (1 - bottom);
      const r = Math.sqrt(1 - z * z);
      return [r * Math.cos(golden * i), r * Math.sin(golden * i), z];
    }),
  ];
}

export interface HiddenOptions {
  /** Rays per place. */
  rays: number;
  /** Lowest angle of a ray over the skin, degrees. */
  lowest: number;
  /** The garment must be within this many meters straight above the skin. */
  reach: number;
}

/**
 * Per face of `mesh` (its vertices in the world: `points`, starting at `first`) whether it is hidden under `cloth`.
 * `candidates` limits the faces looked at (those hidden in the poses before).
 */
export function hiddenFaces(mesh: PolyMesh, points: Float64Array, first: number, body: Surface, cloth: Surface, options: HiddenOptions, candidates?: readonly boolean[]): boolean[] {
  const rays = directions(options.rays, options.lowest);
  const at = (v: number): Vec3 => [points[(first + v) * 3], points[(first + v) * 3 + 1], points[(first + v) * 3 + 2]];
  // A garment lies on the skin or a little in it: start a bit under the skin for the ray straight up only.
  const lift = 1e-5;
  // A ray that meets an edge or corner exactly can slip through between the triangles (symmetric models): a second one
  // right beside it does not.
  const blocks = (surface: Surface, origin: Vec3, d: Vec3, from: number, to: number): boolean =>
    surface.cast(origin, d, from, to) !== null || surface.cast(origin, [d[0] + 1.3e-4, d[1] - 0.7e-4, d[2] + 0.9e-4], from, to) !== null || surface.cast(origin, [d[0] - 0.8e-4, d[1] + 1.1e-4, d[2] - 1.7e-4], from, to) !== null;
  const covered = (p: Vec3, normal: Vec3): boolean => {
    if (!blocks(cloth, madd(p, normal, -0.003), normal, 0, options.reach)) return false;
    const x = perpendicular(normal);
    const y = cross(normal, x);
    const start = madd(p, normal, lift);
    return rays.every((d) => {
      const dir = add(add(mulS(x, d[0]), mulS(y, d[1])), mulS(normal, d[2]));
      return blocks(cloth, start, dir, 0, Infinity) || cloth.cast(madd(p, normal, -0.003), dir, 0, 0.01) !== null || body.cast(start, dir, 1e-4, Infinity) !== null;
    });
  };
  // A vertex is shared by many faces: look once.
  const known = new Map<number, boolean>();
  const vertexCovered = (v: number): boolean => {
    const w = body.welded[first + v];
    let c = known.get(w);
    if (c === undefined) known.set(w, (c = covered(at(v), body.normalAt(first + v))));
    return c;
  };
  return mesh.faces.map((face, f) => {
    if (candidates && !candidates[f]) return false;
    if (!face.every(vertexCovered)) return false;
    const middle = face.reduce<Vec3>((a, v) => madd(a, at(v), 1 / face.length), [0, 0, 0]);
    // Newell's normal, for faces with any number of corners.
    const n: Vec3 = [0, 0, 0];
    face.forEach((v, i) => {
      const [p, q] = [at(v), at(face[(i + 1) % face.length])];
      n[0] += (p[1] - q[1]) * (p[2] + q[2]);
      n[1] += (p[2] - q[2]) * (p[0] + q[0]);
      n[2] += (p[0] - q[0]) * (p[1] + q[1]);
    });
    const l = Math.hypot(...n);
    if (l < 1e-18) return true;
    const normal = mulS(n, 1 / l);
    return covered(middle, normal) && face.every((v) => covered(mix(at(v), middle, 0.4), normal));
  });
}

/** `hidden` without the faces that come within `margin` meters of a visible one, so that hems have skin under them. */
export function withMargin(mesh: PolyMesh, points: Float64Array, first: number, hidden: readonly boolean[], margin: number): boolean[] {
  if (margin <= 0) return [...hidden];
  // Distances over the grid of visible vertices.
  const grid = new Map<string, number[]>();
  const key = (p: ArrayLike<number>, o: number) => `${Math.floor(p[o] / margin)},${Math.floor(p[o + 1] / margin)},${Math.floor(p[o + 2] / margin)}`;
  const seen = new Set<number>();
  mesh.faces.forEach((face, f) => {
    if (hidden[f]) return;
    for (const v of face) {
      if (seen.has(v)) continue;
      seen.add(v);
      const k = key(points, (first + v) * 3);
      const list = grid.get(k);
      if (list) list.push(v);
      else grid.set(k, [v]);
    }
  });
  const close = new Map<number, boolean>();
  const nearVisible = (v: number): boolean => {
    let c = close.get(v);
    if (c !== undefined) return c;
    c = false;
    const o = (first + v) * 3;
    const cell = [0, 1, 2].map((a) => Math.floor(points[o + a] / margin));
    for (let x = -1; x <= 1 && !c; x++) for (let y = -1; y <= 1 && !c; y++) for (let z = -1; z <= 1 && !c; z++) {
      for (const w of grid.get(`${cell[0] + x},${cell[1] + y},${cell[2] + z}`) ?? []) {
        const q = (first + w) * 3;
        if (Math.hypot(points[o] - points[q], points[o + 1] - points[q + 1], points[o + 2] - points[q + 2]) < margin) {
          c = true;
          break;
        }
      }
    }
    close.set(v, c);
    return c;
  };
  return mesh.faces.map((face, f) => hidden[f] && !face.some(nearVisible));
}

/** Pixels of the UV faces, one bit each (rows from the top, most significant bit first): what the pixel selection takes. */
export function uvMask(mesh: PolyMesh, faces: readonly boolean[], size: number, triangles: (face: number) => readonly number[]): { bits: Uint8Array; pixels: number } {
  const stride = Math.ceil(size / 8);
  const bits = new Uint8Array(stride * size);
  let pixels = 0;
  faces.forEach((on, f) => {
    const uv = mesh.uvs?.[f];
    if (!on || !uv) return;
    const list = triangles(f);
    for (let t = 0; t + 2 < list.length; t += 3) {
      const p = [0, 1, 2].map((k) => [uv[list[t + k] * 2] * size, (1 - uv[list[t + k] * 2 + 1]) * size]);
      const area = (p[1][0] - p[0][0]) * (p[2][1] - p[0][1]) - (p[1][1] - p[0][1]) * (p[2][0] - p[0][0]);
      if (Math.abs(area) < 1e-12) continue;
      const [x0, x1] = [Math.max(0, Math.floor(Math.min(p[0][0], p[1][0], p[2][0]))), Math.min(size - 1, Math.ceil(Math.max(p[0][0], p[1][0], p[2][0])))];
      const [y0, y1] = [Math.max(0, Math.floor(Math.min(p[0][1], p[1][1], p[2][1]))), Math.min(size - 1, Math.ceil(Math.max(p[0][1], p[1][1], p[2][1])))];
      for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) {
        let inside = true;
        for (let k = 0; k < 3 && inside; k++) {
          const [a, b] = [p[k], p[(k + 1) % 3]];
          inside = ((b[0] - a[0]) * (y + 0.5 - a[1]) - (b[1] - a[1]) * (x + 0.5 - a[0])) * Math.sign(area) >= -1e-9;
        }
        if (!inside) continue;
        const byte = y * stride + (x >> 3);
        const bit = 0x80 >> (x & 7);
        if (!(bits[byte] & bit)) pixels++;
        bits[byte] |= bit;
      }
    }
  });
  return { bits, pixels };
}
