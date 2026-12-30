// Curve objects: a scene object whose `curve` holds control points in its own space. With a surface (tube or profile)
// its mesh is always derived from the curve; without one it has no faces and is just a path (only the viewport draws it).
import { cleanContour, makeShape, type Vec2 } from './mesh/outline2d';
import { joinSolids, add3, allSlots, length3, scale3, sub3, unit3, dot3 } from './mesh/solid';
import { circlePoints } from './mesh/outline2d';
import { createSweep, type Profile } from './mesh/sweep';
import type { Curve, CurvePoint, DocState, PolyMesh, SceneObject, Vec3 } from './types';

/** Most points a curve may be cut into. */
export const MAX_CURVE_SAMPLES = 20_000;

const NO_MESH: PolyMesh = { positions: [], faces: [] };

export interface CurveSamples {
  points: Vec3[];
  scales: number[];
  tilts: number[];
  /** Index of the sample at each control point. */
  controls: number[];
}

/** The handles of every point: the given ones on a Bézier curve, else smooth ones from the neighbours. Offsets from the point. */
export function curveHandles(curve: Curve): { in: Vec3; out: Vec3 }[] {
  const { points, closed } = curve;
  const n = points.length;
  const at = (i: number) => points[(i + n) % n].position;
  const auto = points.map((p, i): { in: Vec3; out: Vec3 } | null => {
    if (!closed && (i === 0 || i === n - 1)) return null;
    const [toIn, toOut] = [sub3(at(i - 1), p.position), sub3(at(i + 1), p.position)];
    // Tangent of a circle through the three points: each side weighs as much as it is short.
    const [a, b] = [length3(toIn) || 1, length3(toOut) || 1];
    const tangent = unit3(sub3(scale3(toOut, a / b), scale3(toIn, b / a)));
    // The handle length that makes a circular arc of the piece.
    const reach = (chord: number, cos: number) => (chord * 2) / (3 * (1 + Math.max(0, cos)));
    return { in: scale3(tangent, -reach(a, -dot3(toIn, tangent) / a)), out: scale3(tangent, reach(b, dot3(toOut, tangent) / b)) };
  });
  const given = curve.kind === 'bezier';
  const own = (i: number, side: 'in' | 'out'): Vec3 | undefined => (given ? points[i][side] : undefined) ?? auto[i]?.[side];
  return points.map((p, i) => {
    // The free end of an open curve bends towards the handle of its neighbour.
    const end = (k: number, side: 'in' | 'out'): Vec3 => {
      const other = own(k, side);
      return other ? scale3(sub3(add3(points[k].position, other), p.position), 0.5) : scale3(sub3(points[k].position, p.position), 1 / 3);
    };
    const zero: Vec3 = [0, 0, 0];
    return {
      in: own(i, 'in') ?? (i === 0 ? zero : end(i - 1, 'out')),
      out: own(i, 'out') ?? (i === n - 1 ? zero : end(i + 1, 'in')),
    };
  });
}

/** The curve as points in its own space; a closed curve does not repeat its first point. */
export function sampleCurve(curve: Curve): CurveSamples {
  const { points, closed, resolution } = curve;
  const n = points.length;
  const out: CurveSamples = { points: [], scales: [], tilts: [], controls: [] };
  const push = (p: Vec3, a: CurvePoint, b: CurvePoint, t: number) => {
    out.points.push(p);
    out.scales.push((a.scale ?? 1) * (1 - t) + (b.scale ?? 1) * t);
    out.tilts.push((a.tilt ?? 0) * (1 - t) + (b.tilt ?? 0) * t);
  };
  const handles = curve.kind === 'poly' ? null : curveHandles(curve);
  const pieces = closed ? n : n - 1;
  for (let i = 0; i < n; i++) {
    const [a, b] = [points[i], points[(i + 1) % n]];
    out.controls.push(out.points.length);
    push([...a.position], a, b, 0);
    if (!handles || i >= pieces) continue;
    const [p0, p3] = [a.position, b.position];
    const [p1, p2] = [add3(p0, handles[i].out), add3(p3, handles[(i + 1) % n].in)];
    const chord = sub3(p3, p0);
    const length = length3(chord);
    // A straight piece needs no points in between.
    const off = (p: Vec3) => {
      const d = sub3(p, p0);
      const along = length > 0 ? dot3(d, chord) / length : 0;
      return along < -1e-9 || along > length + 1e-9 || Math.sqrt(Math.max(0, dot3(d, d) - along * along)) > 1e-7 * Math.max(1, length);
    };
    if (!off(p1) && !off(p2)) continue;
    for (let k = 1; k < resolution; k++) {
      const t = k / resolution;
      const s = 1 - t;
      push(add3(add3(scale3(p0, s * s * s), scale3(p1, 3 * s * s * t)), add3(scale3(p2, 3 * s * t * t), scale3(p3, t * t * t))), a, b, t);
    }
  }
  return out;
}

/** Points along a polyline: `count` evenly spaced ones (both ends included on an open line). */
export function resample(points: readonly Vec3[], closed: boolean, count: number): Vec3[] {
  const line = closed ? [...points, points[0]] : points;
  const along = [0];
  for (let i = 1; i < line.length; i++) along.push(along[i - 1] + length3(sub3(line[i], line[i - 1])));
  const total = along[along.length - 1];
  let k = 0;
  return Array.from({ length: count }, (_, i): Vec3 => {
    if (!closed && i === count - 1) return [...line[line.length - 1]];
    const d = (total * i) / (closed ? count : count - 1);
    while (k < line.length - 2 && along[k + 1] < d) k++;
    const span = along[k + 1] - along[k];
    const t = span > 0 ? (d - along[k]) / span : 0;
    return add3(line[k], scale3(sub3(line[k + 1], line[k]), t));
  });
}

export function polylineLength(points: readonly Vec3[], closed: boolean): number {
  let sum = 0;
  for (let i = 0; i < points.length - (closed ? 0 : 1); i++) sum += length3(sub3(points[(i + 1) % points.length], points[i]));
  return sum;
}

/** What makes a curve impossible, in words, or null. */
export function curveProblem(curve: Curve): string | null {
  const { points, closed } = curve;
  if (points.length < 2) return 'A curve needs at least 2 points';
  if (closed && points.length < 3) return 'A closed curve needs at least 3 points';
  if (points.length * (curve.kind === 'poly' ? 1 : curve.resolution) > MAX_CURVE_SAMPLES) return `The curve would be cut into more than ${MAX_CURVE_SAMPLES} pieces; use a lower resolution`;
  for (let i = 0; i < points.length - (closed ? 0 : 1); i++) {
    if (length3(sub3(points[(i + 1) % points.length].position, points[i].position)) < 1e-9) return `Points ${i} and ${(i + 1) % points.length} of the curve lie on the same spot`;
  }
  return null;
}

const profilesOf = (curve: Curve): Profile[] => {
  const s = curve.surface!;
  if (s.type === 'tube') return [{ shape: { outer: circlePoints(s.radius, s.segments), holes: [] } }];
  if (s.line) return [{ line: cleanContour(s.line as Vec2[], false) }];
  return (s.shapes ?? []).map((shape) => ({ shape: makeShape(shape.outer as Vec2[], shape.holes as Vec2[][], 'The profile') }));
};

export interface CurveMeshResult {
  mesh: PolyMesh;
  length: number;
  folds: number;
}

/** The mesh of a curve. Throws a readable error for one that cannot be built. */
export function curveMesh(curve: Curve): CurveMeshResult {
  const problem = curveProblem(curve);
  if (problem) throw new Error(problem);
  const samples = sampleCurve(curve);
  const length = polylineLength(samples.points, curve.closed);
  const s = curve.surface;
  if (!s) return { mesh: NO_MESH, length, folds: 0 };
  const parts = profilesOf(curve).map((profile) =>
    createSweep(
      profile,
      { points: samples.points, closed: curve.closed, scales: samples.scales.map((v): Vec2 => [v, v]), twists: samples.tilts },
      { frame: s.type === 'tube' ? 'minimal' : 'auto', caps: s.caps !== false, uv: s.uv ?? 'meters' },
    ),
  );
  const mesh = parts.length === 1 ? parts[0].mesh : joinSolids(parts.map((p) => allSlots(p.mesh, ''))).mesh;
  if (s.uv === 'none') return { mesh: { positions: mesh.positions, faces: mesh.faces }, length, folds: parts.reduce((n, p) => n + p.folds.length, 0) };
  return { mesh, length, folds: parts.reduce((n, p) => n + p.folds.length, 0) };
}

/** Whether both meshes have the same corners and faces (UVs, materials and marks may differ). */
export function sameGeometry(a: PolyMesh, b: PolyMesh): boolean {
  if (a === b || (a.positions === b.positions && a.faces === b.faces)) return true;
  if (a.positions.length !== b.positions.length || a.faces.length !== b.faces.length) return false;
  if (a.positions !== b.positions && a.positions.some((v, i) => Math.abs(v - b.positions[i]) > 1e-6)) return false;
  return a.faces === b.faces || a.faces.every((face, f) => face.length === b.faces[f].length && face.every((v, i) => v === b.faces[f][i]));
}

/** The object with a new curve and the mesh that belongs to it. Marks, face materials and foreign UVs stay while the faces stay the same. */
export function withCurve(obj: SceneObject, curve: Curve): SceneObject {
  const { mesh } = curveMesh(curve);
  const old = obj.mesh;
  const same = old.positions.length === mesh.positions.length && old.faces.length === mesh.faces.length && old.faces.every((f, i) => f.length === mesh.faces[i].length && f.every((v, k) => v === mesh.faces[i][k]));
  if (!same || mesh.faces.length === 0) {
    // Skin weights go by vertex, so new vertices are not bound to an armature any more.
    const { skin: _skin, ...rest } = obj;
    return { ...rest, curve, mesh };
  }
  return { ...obj, curve, mesh: { ...old, positions: mesh.positions, faces: mesh.faces, ...(mesh.uvs ? { uvs: mesh.uvs } : {}) } };
}

/**
 * For commands that move the vertices of an object (baking its transform, mirroring): a curve that is only a path has
 * none, so its points take the move. `move` is affine. One with a surface is left to `syncCurves`.
 */
export function movedPath(curve: Curve | undefined, move: (p: Vec3) => Vec3): { curve?: Curve } {
  if (!curve || curve.surface) return {};
  // Smooth handles follow the points only through turns and even scaling; a distorted curve needs them written down.
  const zero = move([0, 0, 0]);
  const [x, y, z] = ([[1, 0, 0], [0, 1, 0], [0, 0, 1]] as Vec3[]).map((v) => sub3(move(v), zero));
  const size = length3(x);
  const even = [length3(y) - size, length3(z) - size, dot3(x, y) / size, dot3(y, z) / size, dot3(z, x) / size].every((v) => Math.abs(v) < 1e-6 * size);
  const handles = even || curve.kind === 'poly' ? null : curveHandles(curve);
  return {
    curve: {
      ...curve,
      ...(handles ? { kind: 'bezier' as const } : {}),
      points: curve.points.map((q, i) => (handles ? { ...q, ...handles[i] } : q)).map((p): CurvePoint => {
        const position = move(p.position);
        const handle = (h: Vec3) => sub3(move(add3(p.position, h)), position);
        return { ...p, position, ...(p.in ? { in: handle(p.in) } : {}), ...(p.out ? { out: handle(p.out) } : {}) };
      }),
    },
  };
}

export function withoutCurve(obj: SceneObject): SceneObject {
  const { curve: _curve, ...rest } = obj;
  return rest;
}

/**
 * Keeps curves honest after any command: an object whose mesh was edited by other means is an ordinary mesh from then
 * on, since the next change of the curve would throw that edit away.
 */
export function syncCurves(before: DocState, after: DocState): { state: DocState; warnings: string[] } {
  if (before.objects === after.objects) return { state: after, warnings: [] };
  let objects: Record<string, SceneObject> | null = null;
  const warnings: string[] = [];
  let known: SceneObject[] | null = null;
  for (const obj of Object.values(after.objects)) {
    if (!obj.curve) continue;
    const old = Object.hasOwn(before.objects, obj.id) ? before.objects[obj.id] : undefined;
    if (old === obj || (old?.curve === obj.curve && old?.mesh === obj.mesh)) continue;
    let fits: boolean;
    if (old?.curve === obj.curve) fits = sameGeometry(old!.mesh, obj.mesh);
    else if (!obj.curve.surface) fits = obj.mesh.faces.length === 0;
    else {
      // A new object or a new curve: a copy of one that was there, or freshly built.
      known ??= Object.values(before.objects).filter((o) => o.curve);
      fits = known.some((o) => o.curve === obj.curve && sameGeometry(o.mesh, obj.mesh)) || sameGeometry(curveMesh(obj.curve).mesh, obj.mesh);
    }
    if (fits) continue;
    objects ??= { ...after.objects };
    objects[obj.id] = withoutCurve(obj);
    warnings.push(old ? `"${obj.name}" is an ordinary mesh now: its geometry was changed directly, so its curve was dropped (undo brings it back)` : `"${obj.name}" is an ordinary mesh: it does not have the curve of the object it was made from`);
  }
  return objects ? { state: { ...after, objects }, warnings } : { state: after, warnings: [] };
}
