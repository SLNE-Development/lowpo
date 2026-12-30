// How empties look: an empty has no geometry of its own, so the viewport draws a marker made of thin bars. It goes
// through the same path as every mesh (geometry store, selection colours) and its faces are what a click hits.
import { sampleCurve } from '../core/curve';
import type { Curve, EmptyDisplay, PolyMesh, Vec3 } from '../core/types';

/** Half the thickness of a bar, as a share of the size: wide enough to click on. */
const BAR = 0.015;
const CIRCLE_SEGMENTS = 24;

class Bars {
  readonly positions: number[] = [];
  readonly faces: number[][] = [];

  /** A bar with a square section from `a` to `b`. */
  bar(a: Vec3, b: Vec3, half: number): void {
    const d = [b[0] - a[0], b[1] - a[1], b[2] - a[2]];
    const length = Math.hypot(...d);
    // Two directions across the bar; the first is square to the axis the bar points along least.
    const least = [0, 1, 2].reduce((best, i) => (Math.abs(d[i]) < Math.abs(d[best]) ? i : best), 0);
    const e = [0, 1, 2].map((i) => (i === least ? 1 : 0));
    const cross = (p: readonly number[], q: readonly number[]) => [p[1] * q[2] - p[2] * q[1], p[2] * q[0] - p[0] * q[2], p[0] * q[1] - p[1] * q[0]];
    const scaled = (v: readonly number[]) => v.map((c) => (c / Math.hypot(...v)) * half);
    const u = scaled(cross(d, e));
    const v = scaled(cross(d.map((c) => c / length), u));
    const base = this.positions.length / 3;
    for (const end of [a, b]) for (const [s, t] of [[-1, -1], [1, -1], [1, 1], [-1, 1]]) this.positions.push(...end.map((c, i) => c + s * u[i] + t * v[i]));
    for (const face of [[0, 3, 2, 1], [4, 5, 6, 7], [0, 1, 5, 4], [1, 2, 6, 5], [2, 3, 7, 6], [3, 0, 4, 7]]) this.faces.push(face.map((i) => base + i));
  }

  mesh(points: readonly Vec3[], faces: readonly (readonly number[])[]): void {
    const base = this.positions.length / 3;
    for (const p of points) this.positions.push(...p);
    for (const face of faces) this.faces.push(face.map((i) => base + i));
  }
}

function build({ display, size }: EmptyDisplay): PolyMesh {
  const out = new Bars();
  const half = size * BAR;
  if (display === 'axes') {
    out.bar([-size, 0, 0], [size, 0, 0], half);
    out.bar([0, -size, 0], [0, size, 0], half);
    out.bar([0, 0, -size], [0, 0, size], half);
    // A small body at the origin, where one aims.
    const r = size * 0.12;
    out.mesh(
      [[r, 0, 0], [-r, 0, 0], [0, r, 0], [0, -r, 0], [0, 0, r], [0, 0, -r]],
      [[2, 4, 0], [2, 0, 5], [2, 5, 1], [2, 1, 4], [3, 0, 4], [3, 5, 0], [3, 1, 5], [3, 4, 1]],
    );
  } else if (display === 'cube') {
    for (const p of [-size, size]) {
      for (const q of [-size, size]) {
        out.bar([-size, p, q], [size, p, q], half);
        out.bar([p, -size, q], [p, size, q], half);
        out.bar([p, q, -size], [p, q, size], half);
      }
    }
  } else if (display === 'sphere') {
    const point = (axis: number, i: number): Vec3 => {
      const a = (i / CIRCLE_SEGMENTS) * 2 * Math.PI;
      const p: Vec3 = [0, 0, 0];
      p[(axis + 1) % 3] = Math.cos(a) * size;
      p[(axis + 2) % 3] = Math.sin(a) * size;
      return p;
    };
    for (let axis = 0; axis < 3; axis++) for (let i = 0; i < CIRCLE_SEGMENTS; i++) out.bar(point(axis, i), point(axis, i + 1), half);
  } else {
    // Points up (+Y).
    const [neck, w] = [size * 0.75, size * 0.1];
    out.bar([0, 0, 0], [0, neck, 0], half);
    out.mesh([[-w, neck, -w], [w, neck, -w], [w, neck, w], [-w, neck, w], [0, size, 0]], [[0, 1, 2, 3], [0, 4, 1], [1, 4, 2], [2, 4, 3], [3, 4, 0]]);
  }
  return { positions: out.positions, faces: out.faces };
}

const built = new WeakMap<EmptyDisplay, PolyMesh>();

const paths = new WeakMap<Curve, PolyMesh>();

/** The marker of a curve that is only a path: thin bars along it and a small cube at every control point. */
export function curveMarker(curve: Curve): PolyMesh {
  let mesh = paths.get(curve);
  if (mesh) return mesh;
  const { points } = sampleCurve(curve);
  const [min, max] = [0, 1].map((side) => [0, 1, 2].map((axis) => Math[side === 0 ? 'min' : 'max'](...points.map((p) => p[axis]))));
  const half = (Math.hypot(max[0] - min[0], max[1] - min[1], max[2] - min[2]) || 1) * 0.004;
  const out = new Bars();
  for (let i = 0; i < points.length - (curve.closed ? 0 : 1); i++) {
    const next = points[(i + 1) % points.length];
    if (Math.hypot(next[0] - points[i][0], next[1] - points[i][1], next[2] - points[i][2]) > 0) out.bar(points[i], next, half);
  }
  for (const { position: [x, y, z] } of curve.points) out.bar([x, y - 2.5 * half, z], [x, y + 2.5 * half, z], 2.5 * half);
  paths.set(curve, (mesh = { positions: out.positions, faces: out.faces }));
  return mesh;
}

/** The marker of an empty (the same mesh object as long as its display does not change). */
export function emptyMarker(empty: EmptyDisplay): PolyMesh {
  let mesh = built.get(empty);
  if (!mesh) built.set(empty, (mesh = build(empty)));
  return mesh;
}
