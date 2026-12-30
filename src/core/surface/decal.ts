// Decals: the part of a surface under a rectangle, cut out of it, lifted off and mapped flat. DOM-free.
import type { PolyMesh, Vec3 } from '../types';
import { addScaled, cornerTriangles, cross, dot, pointOf, sub, unit, type WorldMesh } from './common';
import type { Axes } from './mapping';

/** The point of the mesh closest to `p`, and its face. */
export function nearestPoint(w: WorldMesh, p: Vec3): { point: Vec3; face: number; distance: number } | null {
  let best: { point: Vec3; face: number; distance: number } | null = null;
  w.mesh.faces.forEach((face, f) => {
    if (w.areas[f] === 0) return;
    const corners = cornerTriangles(w.mesh, f);
    for (let t = 0; t < corners.length; t += 3) {
      const point = closestOnTriangle(p, pointOf(w, face[corners[t]]), pointOf(w, face[corners[t + 1]]), pointOf(w, face[corners[t + 2]]));
      const distance = Math.hypot(...sub(point, p));
      if (!best || distance < best.distance - 1e-12) best = { point, face: f, distance };
    }
  });
  return best;
}

/** The first face a ray hits from its front. */
export function firstHit(w: WorldMesh, origin: Vec3, direction: Vec3): { point: Vec3; face: number; distance: number } | null {
  const d = unit(direction);
  let best: { point: Vec3; face: number; distance: number } | null = null;
  w.mesh.faces.forEach((face, f) => {
    const n = w.normals[f];
    if (dot(n, d) >= -1e-9) return;
    const corners = cornerTriangles(w.mesh, f);
    for (let t = 0; t < corners.length; t += 3) {
      const [a, b, c] = [0, 1, 2].map((k) => pointOf(w, face[corners[t + k]]));
      const distance = dot(sub(a, origin), n) / dot(d, n);
      if (distance < -1e-9 || (best && distance >= best.distance)) continue;
      const point = addScaled(origin, d, distance);
      const sides = [dot(cross(sub(b, a), sub(point, a)), n), dot(cross(sub(c, b), sub(point, b)), n), dot(cross(sub(a, c), sub(point, c)), n)];
      if (sides.every((s) => s >= -1e-9) || sides.every((s) => s <= 1e-9)) best = { point, face: f, distance };
    }
  });
  return best;
}

function closestOnTriangle(p: Vec3, a: Vec3, b: Vec3, c: Vec3): Vec3 {
  const ab = sub(b, a);
  const ac = sub(c, a);
  const ap = sub(p, a);
  const d1 = dot(ab, ap);
  const d2 = dot(ac, ap);
  if (d1 <= 0 && d2 <= 0) return a;
  const bp = sub(p, b);
  const d3 = dot(ab, bp);
  const d4 = dot(ac, bp);
  if (d3 >= 0 && d4 <= d3) return b;
  const vc = d1 * d4 - d3 * d2;
  if (vc <= 0 && d1 >= 0 && d3 <= 0) return addScaled(a, ab, d1 / (d1 - d3));
  const cp = sub(p, c);
  const d5 = dot(ab, cp);
  const d6 = dot(ac, cp);
  if (d6 >= 0 && d5 <= d6) return c;
  const vb = d5 * d2 - d1 * d6;
  if (vb <= 0 && d2 >= 0 && d6 <= 0) return addScaled(a, ac, d2 / (d2 - d6));
  const va = d3 * d6 - d5 * d4;
  if (va <= 0 && d4 - d3 >= 0 && d5 - d6 >= 0) return addScaled(b, sub(c, b), (d4 - d3) / (d4 - d3 + (d5 - d6)));
  const denom = 1 / (va + vb + vc);
  return addScaled(addScaled(a, ab, vb * denom), ac, vc * denom);
}

/** Cuts a convex polygon at x = limit (`axis` 0..2), keeping what lies on the side of `sign`. */
function clip(polygon: readonly Vec3[], axis: number, sign: number, limit: number): Vec3[] {
  const out: Vec3[] = [];
  const inside = (p: Vec3) => (p[axis] - limit) * sign <= 1e-9;
  polygon.forEach((p, i) => {
    const q = polygon[(i + 1) % polygon.length];
    if (inside(p)) out.push(p);
    if (inside(p) !== inside(q)) {
      const t = (limit - p[axis]) / (q[axis] - p[axis]);
      const cut: Vec3 = [p[0] + (q[0] - p[0]) * t, p[1] + (q[1] - p[1]) * t, p[2] + (q[2] - p[2]) * t];
      cut[axis] = limit;
      out.push(cut);
    }
  });
  return out;
}

/** Whether a face can be cut as a whole: flat and convex. */
function flatConvex(points: readonly Vec3[], n: Vec3, size: number): boolean {
  return points.every((p, i) => {
    const q = points[(i + 1) % points.length];
    const r = points[(i + 2) % points.length];
    return Math.abs(dot(sub(p, points[0]), n)) < 1e-5 * size && dot(cross(sub(q, p), sub(r, q)), n) >= -1e-9;
  });
}

export interface DecalOptions {
  center: Vec3;
  normal: Vec3;
  axes: Axes;
  width: number;
  height: number;
  /** Lift off the surface in meters. */
  distance: number;
  /** How far the surface may bend away from the plane of the decal. */
  depth: number;
  /** u0, v0, u1, v1 of the picture. */
  rect: readonly [number, number, number, number];
  startFace: number;
}

/**
 * The decal as a mesh in its own space (x right, y up, z off the surface, origin at the centre). It follows the surface
 * that hangs together with the start face and faces its way; what the rectangle covers beyond its edge is cut off.
 * `coverage`: the area it has, seen from the front, as a share of the rectangle.
 */
export function buildDecal(w: WorldMesh, o: DecalOptions): { mesh: PolyMesh; coverage: number } {
  const { right, up } = o.axes;
  const local = (p: Vec3): Vec3 => {
    const d = sub(p, o.center);
    return [dot(d, right), dot(d, up), dot(d, o.normal)];
  };
  // Pieces of faces under the rectangle, by the face they come from.
  const pieces = new Map<number, Vec3[][]>();
  w.mesh.faces.forEach((face, f) => {
    const n = w.normals[f];
    if (w.areas[f] === 0 || dot(n, o.normal) < 0.17) return;
    const points = face.map((v) => local(pointOf(w, v)));
    for (let axis = 0; axis < 2; axis++) {
      const half = (axis === 0 ? o.width : o.height) / 2;
      if (points.every((p) => p[axis] > half) || points.every((p) => p[axis] < -half)) return;
    }
    const m: Vec3 = [dot(n, right), dot(n, up), dot(n, o.normal)];
    const size = Math.sqrt(w.areas[f]);
    const loop = w.mirrored ? [...points].reverse() : points;
    const whole = flatConvex(loop, m, size);
    const corners = whole ? [] : cornerTriangles(w.mesh, f);
    const polygons: Vec3[][] = whole ? [loop] : [];
    for (let t = 0; t < corners.length; t += 3) {
      const triangle = [points[corners[t]], points[corners[t + 1]], points[corners[t + 2]]];
      polygons.push(w.mirrored ? triangle.reverse() : triangle);
    }
    const cut = polygons.flatMap((polygon) => {
      let p: Vec3[] = polygon;
      p = clip(p, 0, 1, o.width / 2);
      p = clip(p, 0, -1, -o.width / 2);
      p = clip(p, 1, 1, o.height / 2);
      p = clip(p, 1, -1, -o.height / 2);
      p = clip(p, 2, 1, o.depth);
      p = clip(p, 2, -1, -o.depth);
      // Neighbours that ended up in one place.
      p = p.filter((q, i) => Math.hypot(...sub(q, p[(i + 1) % p.length])) > 1e-6);
      return p.length >= 3 && flatArea(p) > 1e-10 ? [p] : [];
    });
    if (cut.length > 0) pieces.set(f, cut);
  });

  // Only what hangs together with the start face within the rectangle: not the wall behind the sign post.
  const key = (p: Vec3) => p.map((x) => Math.round(x * 1e5)).join(',');
  const at = new Map<string, number[]>();
  for (const [f, polygons] of pieces) for (const polygon of polygons) for (const p of polygon) (at.get(key(p)) ?? at.set(key(p), []).get(key(p))!).push(f);
  const reached = new Set<number>([o.startFace]);
  const queue = pieces.has(o.startFace) ? [o.startFace] : [];
  for (let i = 0; i < queue.length; i++) {
    for (const polygon of pieces.get(queue[i])!) {
      for (const p of polygon) {
        for (const f of at.get(key(p))!) {
          if (reached.has(f)) continue;
          reached.add(f);
          queue.push(f);
        }
      }
    }
  }

  const positions: number[] = [];
  const index = new Map<string, number>();
  const normals: Vec3[][] = [];
  const faces: number[][] = [];
  const uvs: number[][] = [];
  let area = 0;
  for (const f of queue.sort((a, b) => a - b)) {
    const n = w.normals[f];
    const m: Vec3 = [dot(n, right), dot(n, up), dot(n, o.normal)];
    for (const polygon of pieces.get(f)!) {
      const face: number[] = [];
      const uv: number[] = [];
      for (const p of polygon) {
        let v = index.get(key(p));
        if (v === undefined) {
          v = positions.length / 3;
          index.set(key(p), v);
          positions.push(...p);
          normals.push([]);
        }
        if (face.includes(v)) continue;
        if (!normals[v].some((x) => dot(x, m) > 0.9999)) normals[v].push(m);
        face.push(v);
        uv.push(o.rect[0] + (p[0] / o.width + 0.5) * (o.rect[2] - o.rect[0]), o.rect[1] + (p[1] / o.height + 0.5) * (o.rect[3] - o.rect[1]));
      }
      if (face.length < 3) continue;
      faces.push(face);
      uvs.push(uv);
      area += flatArea(polygon);
    }
  }
  // Every vertex goes out so far that each of its faces is lifted by the distance.
  normals.forEach((list, v) => {
    const sum = unit(list.reduce<Vec3>((a, b) => addScaled(a, b, 1), [0, 0, 0]));
    const reach = o.distance / Math.max(0.3, Math.min(...list.map((m) => dot(sum, m))));
    for (let k = 0; k < 3; k++) positions[v * 3 + k] += sum[k] * reach;
  });
  return { mesh: { positions, faces, uvs }, coverage: area / (o.width * o.height) };
}

/** Area of a polygon seen along z. */
function flatArea(polygon: readonly Vec3[]): number {
  let sum = 0;
  polygon.forEach((p, i) => {
    const q = polygon[(i + 1) % polygon.length];
    sum += p[0] * q[1] - q[0] * p[1];
  });
  return Math.abs(sum) / 2;
}
