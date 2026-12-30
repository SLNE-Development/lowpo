// Faces in one plane that look the same way and cover each other: they flicker. The overlap is measured triangle against
// triangle, also within one object. DOM-free.
import type { Vec3 } from '../types';
import type { Finding, Severity } from './finding';
import { intersectPolygons, polygonArea, polygonCentroid, PolygonUnion, type Polygon } from './polygon';
import type { CheckContext } from './context';
import type { CheckScene } from './scene';
import { cameraFor, planeBasis, round3, type View } from './visibility';

/** Cosine of the angle (about 1 degree) up to which two planes count as one. */
const SAME_WAY = 0.99985;
/** An overlap narrower than this (metres) is two neighbours sharing an edge. */
const LEAST_WIDTH = 1e-4;

export interface CoplanarPair {
  a: number;
  b: number;
  /** What the two triangles share, in the plane of `a` (`planeBasis` of its normal, coordinates of the world). */
  polygon: Polygon;
  area: number;
  /** How far b lies in front of a (metres), negative behind it. */
  distance: number;
}

/** The smallest box around the polygon, as [length, width] roughly: area over the longest extent. */
function widthOf(polygon: readonly number[], area: number): number {
  let longest = 0;
  for (let i = 0; i < polygon.length; i += 2) {
    for (let j = i + 2; j < polygon.length; j += 2) longest = Math.max(longest, (polygon[i] - polygon[j]) ** 2 + (polygon[i + 1] - polygon[j + 1]) ** 2);
  }
  return area / Math.sqrt(longest || 1);
}

/** Calls `found` for every pair of triangles (a < b) that cover each other in one plane, at most `gap` metres apart. */
export function coplanarPairs(s: CheckScene, gap: number, found: (pair: CoplanarPair) => void, options: { accept?: (a: number, b: number) => boolean; stop?: () => boolean } = {}): boolean {
  const { p, n, area, bvh } = s;
  const { accept, stop } = options;
  // Files keep about six digits, so a distance of exactly the limit comes out a little above it.
  gap += 2e-6;
  const ta: number[] = [0, 0, 0, 0, 0, 0];
  const tb: number[] = [0, 0, 0, 0, 0, 0];
  const near: number[] = [];
  for (let a = 0; a < s.count; a++) {
    if ((a & 255) === 0 && stop?.()) return false;
    if (area[a] < 1e-8) continue;
    const k = a * 9;
    const nx = n[a * 3], ny = n[a * 3 + 1], nz = n[a * 3 + 2];
    near.length = 0;
    const m = gap + 1e-6;
    bvh.query(
      Math.min(p[k], p[k + 3], p[k + 6]) - m, Math.min(p[k + 1], p[k + 4], p[k + 7]) - m, Math.min(p[k + 2], p[k + 5], p[k + 8]) - m,
      Math.max(p[k], p[k + 3], p[k + 6]) + m, Math.max(p[k + 1], p[k + 4], p[k + 7]) + m, Math.max(p[k + 2], p[k + 5], p[k + 8]) + m,
      (b) => {
        if (b > a && area[b] >= 1e-8 && nx * n[b * 3] + ny * n[b * 3 + 1] + nz * n[b * 3 + 2] > SAME_WAY) near.push(b);
      },
    );
    if (near.length === 0) continue;
    near.sort((x, y) => x - y);
    const { u, w } = planeBasis([nx, ny, nz]);
    for (let c = 0; c < 3; c++) {
      const x = p[k + c * 3], y = p[k + c * 3 + 1], z = p[k + c * 3 + 2];
      ta[c * 2] = x * u[0] + y * u[1] + z * u[2];
      ta[c * 2 + 1] = x * w[0] + y * w[1] + z * w[2];
    }
    const da = p[k] * nx + p[k + 1] * ny + p[k + 2] * nz;
    for (const b of near) {
      if (accept && !accept(a, b)) continue;
      const q = b * 9;
      let low = Infinity;
      let high = -Infinity;
      for (let c = 0; c < 3; c++) {
        const x = p[q + c * 3], y = p[q + c * 3 + 1], z = p[q + c * 3 + 2];
        tb[c * 2] = x * u[0] + y * u[1] + z * u[2];
        tb[c * 2 + 1] = x * w[0] + y * w[1] + z * w[2];
        const d = x * nx + y * ny + z * nz - da;
        if (d < low) low = d;
        if (d > high) high = d;
      }
      if (low > gap || high < -gap) continue;
      const polygon = intersectPolygons(ta, tb);
      if (polygon.length < 6) continue;
      const shared = polygonArea(polygon);
      if (shared < 1e-7 || widthOf(polygon, shared) < LEAST_WIDTH) continue;
      // The distance where they overlap, not at some far corner.
      const [cx, cy] = polygonCentroid(polygon);
      const bx = n[b * 3], by = n[b * 3 + 1], bz = n[b * 3 + 2];
      const px = cx * u[0] + cy * w[0] + da * nx;
      const py = cx * u[1] + cy * w[1] + da * ny;
      const pz = cx * u[2] + cy * w[2] + da * nz;
      const distance = ((p[q] - px) * bx + (p[q + 1] - py) * by + (p[q + 2] - pz) * bz) / (bx * nx + by * ny + bz * nz);
      if (Math.abs(distance) > gap) continue;
      found({ a, b, polygon: polygon === ta ? [...ta] : polygon, area: shared, distance });
    }
  }
  return true;
}

/** The texture coordinates triangle t has at a point of its plane. */
export function uvAt(s: CheckScene, t: number, x: number, y: number, z: number): [number, number] {
  const { p, uv } = s;
  const k = t * 9;
  const ux = p[k + 3] - p[k], uy = p[k + 4] - p[k + 1], uz = p[k + 5] - p[k + 2];
  const vx = p[k + 6] - p[k], vy = p[k + 7] - p[k + 1], vz = p[k + 8] - p[k + 2];
  const wx = x - p[k], wy = y - p[k + 1], wz = z - p[k + 2];
  const uu = ux * ux + uy * uy + uz * uz;
  const uw = ux * vx + uy * vy + uz * vz;
  const vv = vx * vx + vy * vy + vz * vz;
  const det = uu * vv - uw * uw || 1;
  const a = wx * ux + wy * uy + wz * uz;
  const b = wx * vx + wy * vy + wz * vz;
  const f = (vv * a - uw * b) / det;
  const g = (uu * b - uw * a) / det;
  const i = t * 6;
  return [uv[i] + f * (uv[i + 2] - uv[i]) + g * (uv[i + 4] - uv[i]), uv[i + 1] + f * (uv[i + 3] - uv[i + 1]) + g * (uv[i + 5] - uv[i + 1])];
}

/** How different two triangles look at a place: another material, another spot of the same texture, or the same. */
export function lookDifference(s: CheckScene, a: number, b: number, at: readonly number[]): 'material' | 'texture' | 'none' {
  const ma = s.materials[s.material[a]];
  const mb = s.materials[s.material[b]];
  if (ma !== mb && ma.name !== mb.name) return 'material';
  const [ua, va] = uvAt(s, a, at[0], at[1], at[2]);
  const [ub, vb] = uvAt(s, b, at[0], at[1], at[2]);
  // Whole repeats show the same spot. NaN (no coordinates) compares as equal.
  const shift = (d: number) => Math.abs(d - Math.round(d));
  return shift(ua - ub) > 0.004 || shift(va - vb) > 0.004 ? 'texture' : 'none';
}

interface Plane {
  normal: Vec3;
  u: Vec3;
  w: Vec3;
  d: number;
  union: PolygonUnion;
  /** Of every piece: how far in front of the plane the upper face is, the look difference, the triangle the plane is from. */
  front: number[];
  look: ('material' | 'texture' | 'none')[];
}

interface Bundle {
  /** Object and material of the two sides. */
  sides: [number, number][];
  planes: Map<string, Plane>;
  /** Area on which the second side is in front, minus that on which the first is. */
  ahead: number;
  triangles: [Set<number>, Set<number>];
}

const PIECES_WITH_RAYS = 1500;

export function checkCoplanar(ctx: CheckContext): Finding[] {
  const { s, limits } = ctx;
  const gap = limits.coplanarGap / 1000;
  const bundles = new Map<string, Bundle>();
  const complete = coplanarPairs(
    s,
    gap,
    ({ a, b, polygon, area, distance }) => {
      const sa: [number, number] = [s.object[a], s.material[a]];
      const sb: [number, number] = [s.object[b], s.material[b]];
      const swap = sa[0] !== sb[0] ? sa[0] > sb[0] : sa[1] > sb[1];
      const [first, second] = swap ? [sb, sa] : [sa, sb];
      const key = `${first}|${second}`;
      let bundle = bundles.get(key);
      if (!bundle) bundles.set(key, (bundle = { sides: [first, second], planes: new Map(), ahead: 0, triangles: [new Set(), new Set()] }));
      if (Math.abs(distance) > 1e-5) bundle.ahead += Math.sign(swap ? -distance : distance) * area;
      bundle.triangles[swap ? 1 : 0].add(a);
      bundle.triangles[swap ? 0 : 1].add(b);
      const n: Vec3 = [s.n[a * 3], s.n[a * 3 + 1], s.n[a * 3 + 2]];
      const d = s.p[a * 9] * n[0] + s.p[a * 9 + 1] * n[1] + s.p[a * 9 + 2] * n[2];
      const planeKey = `${Math.round(n[0] * 200)},${Math.round(n[1] * 200)},${Math.round(n[2] * 200)},${Math.round(d / 0.005)}`;
      let plane = bundle.planes.get(planeKey);
      if (!plane) bundle.planes.set(planeKey, (plane = { normal: n, ...planeBasis(n), d, union: new PolygonUnion(), front: [], look: [] }));
      // Into the axes of the group's plane, which may differ a little.
      const flat = planeBasis(n);
      const moved: Polygon = [];
      for (let i = 0; i < polygon.length; i += 2) {
        const x = polygon[i] * flat.u[0] + polygon[i + 1] * flat.w[0] + d * n[0];
        const y = polygon[i] * flat.u[1] + polygon[i + 1] * flat.w[1] + d * n[1];
        const z = polygon[i] * flat.u[2] + polygon[i + 1] * flat.w[2] + d * n[2];
        moved.push(x * plane.u[0] + y * plane.u[1] + z * plane.u[2], x * plane.w[0] + y * plane.w[1] + z * plane.w[2]);
      }
      const before = plane.union.pieces.length;
      plane.union.add(moved);
      const [cx, cy] = polygonCentroid(polygon);
      const at = [0, 1, 2].map((i) => cx * flat.u[i] + cy * flat.w[i] + d * n[i]);
      const look = lookDifference(s, a, b, at);
      for (let i = before; i < plane.union.pieces.length; i++) {
        plane.front.push(d - plane.d + Math.max(0, distance));
        plane.look.push(look);
      }
    },
    { accept: ctx.between ? (a, b) => ctx.modelOf(a) !== ctx.modelOf(b) : undefined, stop: ctx.stop },
  );
  if (!complete) ctx.incomplete.add('coplanar');

  const findings: Finding[] = [];
  for (const bundle of bundles.values()) {
    let area = 0;
    let places = 0;
    for (const plane of bundle.planes.values()) {
      area += plane.union.area;
      places++;
    }
    if (area < limits.coplanarArea) continue;
    const pieces: { plane: Plane; index: number; area: number }[] = [];
    for (const plane of bundle.planes.values()) plane.union.pieces.forEach((piece, index) => pieces.push({ plane, index, area: polygonArea(piece) }));
    pieces.sort((x, y) => y.area - x.area);
    // How much of it can be seen, by how much the two sides differ there.
    const seen = { material: 0, texture: 0, none: 0 };
    let looked = 0;
    let best: { score: number; at: Vec3; view: View; normal: Vec3; piece: Polygon } | null = null;
    const list = pieces.slice(0, PIECES_WITH_RAYS);
    for (const { plane, index, area: size } of list) {
      const piece = plane.union.pieces[index];
      const points = samplePoints(piece, size);
      looked += size;
      let visible = 0;
      const width = widthOf(piece, size);
      for (const [x, y] of points) {
        const d = plane.d + plane.front[index];
        const at: Vec3 = [0, 1, 2].map((i) => x * plane.u[i] + y * plane.w[i] + d * plane.normal[i]) as Vec3;
        const view = ctx.visibility.view(at[0], at[1], at[2], plane.normal, 3e-4);
        if (view.open < 0.2) continue;
        visible++;
        const score = Math.min(size, 4) * (plane.look[index] === 'material' ? 3 : plane.look[index] === 'texture' ? 1 : 0.3) * (0.3 + view.open);
        if (!best || score > best.score) best = { score, at, view, normal: plane.normal, piece };
      }
      // A line of a millimetre or two does not catch the eye.
      if (width >= 0.004) seen[plane.look[index]] += (size * visible) / points.length;
      if (ctx.stop()) {
        ctx.incomplete.add('coplanar');
        break;
      }
    }
    const scale = looked > 0 ? area / looked : 0;
    const material = seen.material * scale;
    const texture = seen.texture * scale;
    const severity: Severity = material >= limits.highArea ? 'high' : material >= limits.highArea / 10 || texture >= limits.highArea * 5 ? 'medium' : 'low';
    if (!best) {
      const { plane, index } = pieces[0];
      const [x, y] = polygonCentroid(plane.union.pieces[index]);
      best = { score: 0, at: [0, 1, 2].map((i) => x * plane.u[i] + y * plane.w[i] + plane.d * plane.normal[i]) as Vec3, view: { open: 0, direction: plane.normal, distance: 1000 }, normal: plane.normal, piece: plane.union.pieces[index] };
    }
    // `a` is the side in front; at the same height the smaller one, which lies on the other like a panel on a wall.
    const sizes = bundle.triangles.map((set) => [...set].reduce((sum, t) => sum + s.area[t], 0));
    const secondUp = Math.abs(bundle.ahead) > area * 0.05 ? bundle.ahead > 0 : sizes[1] < sizes[0] - 1e-9;
    const [front, back] = secondUp ? [bundle.sides[1], bundle.sides[0]] : bundle.sides;
    const visible = material + texture + seen.none * scale;
    const triangles: number[] = [];
    // The part in the picture first, then the biggest ones.
    const cap = ctx.triangleCap(severity) * 9;
    for (const { plane, index } of pieces) {
      if (triangles.length >= cap) break;
      const piece = plane.union.pieces[index];
      const world = (i: number) => [0, 1, 2].map((a) => piece[i * 2] * plane.u[a] + piece[i * 2 + 1] * plane.w[a] + (plane.d + plane.front[index]) * plane.normal[a]);
      for (let i = 1; i + 1 < piece.length / 2 && triangles.length < cap; i++) for (const c of [0, i, i + 1]) triangles.push(...world(c).map(ctx.round));
    }
    let radius = 0;
    for (let i = 0; i < best.piece.length; i += 2) {
      const { u, w } = planeBasis(best.normal);
      // The piece is given in its plane's axes, which `planeBasis` gives again for the same normal.
      const [cx, cy] = [best.at[0] * u[0] + best.at[1] * u[1] + best.at[2] * u[2], best.at[0] * w[0] + best.at[1] * w[1] + best.at[2] * w[2]];
      radius = Math.max(radius, Math.hypot(best.piece[i] - cx, best.piece[i + 1] - cy));
    }
    const a = ctx.part(front[0], front[1]);
    const b = ctx.part(back[0], back[1]);
    const same = a.object === b.object && a.material === b.material && a.model === b.model;
    findings.push({
      file: ctx.file,
      rule: 'coplanar',
      severity,
      area: ctx.roundArea(area),
      visibleArea: ctx.roundArea(Math.min(area, visible)),
      count: places,
      position: round3(best.at),
      a,
      b,
      camera: cameraFor(best.at, Math.min(3, Math.max(0.15, radius)), best.view, best.normal),
      triangles,
      message: `${ctx.square(area)} of ${same ? `"${a.object}" lie twice in one plane` : `"${a.object}" and "${b.object}" lie in one plane`}${visible < area * 0.01 ? ', out of sight' : material + texture < area * 0.01 ? ', both sides look the same' : ''}`,
      fix: same ? 'remove one of the two layers' : 'lift a by 3 mm',
    });
  }
  return findings;
}

/** Places on a convex piece to look at it from: its middle, and points towards the corners of larger ones. */
function samplePoints(piece: readonly number[], area: number): [number, number][] {
  const c = polygonCentroid(piece);
  if (area < 0.02) return [c];
  const out: [number, number][] = [c];
  for (let i = 0; i < piece.length && out.length < 9; i += 2) out.push([c[0] + (piece[i] - c[0]) * 0.7, c[1] + (piece[i + 1] - c[1]) * 0.7]);
  return out;
}
