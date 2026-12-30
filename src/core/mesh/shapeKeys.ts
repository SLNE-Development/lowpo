// Shape keys (morph targets) of a mesh: named offsets per vertex, each with a value. `positions` stays the shape with
// every value at 0, so everything that edits a mesh works on that; what is shown is `shapedMesh`. DOM-free.
import type { PolyMesh, ShapeKey } from '../types';

/** Values may overshoot a little, as in other tools. */
export const MAX_SHAPE_VALUE = 10;
/** Offsets below this are noise of a file. */
export const NO_OFFSET = 1e-7;

/** `mesh` with these shape keys; the field is left out without any. */
export function withShapes(mesh: PolyMesh, shapes: readonly ShapeKey[] | undefined): PolyMesh {
  const { shapes: old, ...bare } = mesh;
  if (!shapes || shapes.length === 0) return old ? bare : mesh;
  return { ...bare, shapes };
}

/** The positions with every shape key added at its value. */
export function shapedPositions(positions: readonly number[], shapes: readonly ShapeKey[]): number[] {
  const out = [...positions];
  for (const { value, offsets } of shapes) {
    if (value === 0 || offsets.length !== out.length) continue;
    for (let i = 0; i < out.length; i++) out[i] += offsets[i] * value;
  }
  return out;
}

const shaped = new WeakMap<PolyMesh, PolyMesh>();

/** The mesh as its shape keys show it, without the keys. The same mesh when it has none. Cached. */
export function shapedMesh(mesh: PolyMesh): PolyMesh {
  if (!mesh.shapes) return mesh;
  let out = shaped.get(mesh);
  if (!out) {
    const bare = withShapes(mesh, undefined);
    out = mesh.shapes.some((s) => s.value !== 0) ? { ...bare, positions: shapedPositions(mesh.positions, mesh.shapes) } : bare;
    shaped.set(mesh, out);
  }
  return out;
}

/** The mesh with values set by name; names it does not have are ignored. */
export function withShapeValues(mesh: PolyMesh, values: Readonly<Record<string, number>>): PolyMesh {
  if (!mesh.shapes?.some((s) => Object.hasOwn(values, s.name) && values[s.name] !== s.value)) return mesh;
  return { ...mesh, shapes: mesh.shapes.map((s) => (Object.hasOwn(values, s.name) ? { ...s, value: values[s.name] } : s)) };
}

/**
 * `{ shapes }` for a mesh whose vertices are taken through a matrix (its rotation and scale, 3 x 3 row by row), to be
 * spread into the result; nothing without shape keys.
 */
export function turnedShapes(mesh: PolyMesh, m: ArrayLike<number>): { shapes?: ShapeKey[] } {
  if (!mesh.shapes) return {};
  return {
    shapes: mesh.shapes.map((s) => {
      const offsets = new Array<number>(s.offsets.length);
      for (let i = 0; i < offsets.length; i += 3) for (let r = 0; r < 3; r++) offsets[i + r] = m[r * 3] * s.offsets[i] + m[r * 3 + 1] * s.offsets[i + 1] + m[r * 3 + 2] * s.offsets[i + 2];
      return { ...s, offsets };
    }),
  };
}

/** The rotation and scale of a row-major 3 x 4 matrix, for `turnedShapes`. */
export const linearPart = (m: ArrayLike<number>): number[] => [m[0], m[1], m[2], m[4], m[5], m[6], m[8], m[9], m[10]];

const sameFaces = (a: PolyMesh, b: PolyMesh) =>
  a.positions.length === b.positions.length && a.faces.length === b.faces.length && a.faces.every((face, f) => face.length === b.faces[f].length && face.every((v, c) => v === b.faces[f][c]));

/**
 * An operation on a mesh with its shape keys: it is run once for the shape without values and once per key, and the
 * differences are the new keys. A key that changes the faces of the result cannot be kept (`dropped`). `carried`: the
 * operation chooses its vertices by the shape (decimation), so it runs once and brings the keys along itself.
 */
export function applyToShapes(mesh: PolyMesh, operation: (mesh: PolyMesh) => PolyMesh, carried = false): { mesh: PolyMesh; dropped: string[] } {
  if (!mesh.shapes || carried) return { mesh: operation(mesh), dropped: [] };
  const bare = withShapes(mesh, undefined);
  const base = operation(bare);
  const shapes: ShapeKey[] = [];
  const dropped: string[] = [];
  for (const key of mesh.shapes) {
    let moved: PolyMesh | null = null;
    try {
      moved = operation({ ...bare, positions: shapedPositions(mesh.positions, [{ ...key, value: 1 }]) });
    } catch {
      // Reported as dropped below.
    }
    if (moved && sameFaces(base, moved)) shapes.push({ ...key, offsets: moved.positions.map((v, i) => v - base.positions[i]) });
    else dropped.push(key.name);
  }
  return { mesh: withShapes(base, shapes), dropped };
}

/** Shape keys of untrusted data for a mesh with `count` vertices: what fits, names unique, or undefined. */
export function repairShapes(raw: unknown, count: number): ShapeKey[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const names = new Set<string>();
  const out: ShapeKey[] = [];
  for (const entry of raw as unknown[]) {
    const { name, value, offsets } = (typeof entry === 'object' && entry !== null ? entry : {}) as Record<string, unknown>;
    if (typeof name !== 'string' || name === '' || names.has(name)) continue;
    if (!Array.isArray(offsets) || offsets.length !== count * 3 || !offsets.every((v) => typeof v === 'number' && Number.isFinite(v))) continue;
    names.add(name);
    out.push({ name, value: typeof value === 'number' && Number.isFinite(value) ? Math.max(-MAX_SHAPE_VALUE, Math.min(MAX_SHAPE_VALUE, value)) : 0, offsets: offsets as number[] });
  }
  return out.length > 0 ? out : undefined;
}
