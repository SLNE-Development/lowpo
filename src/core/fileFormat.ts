// Compact encoding of the bulky parts of project files: meshes and instance transforms as base64 typed arrays
// instead of JSON number arrays. Used by `serializeProject(doc, { compact: true })` (what file saves write);
// `parseProject` reads both forms (the plain form is what `serializeProject` writes without `compact`). DOM-free.
//
// Mesh:      { "$m": 1, "p": <float32 xyz>, "f": <uint16|uint32 indices>, "i": 16|32, "n": <uint8 corner counts> | 3 | 4, "uv"?: <float32>,
//              "se"?: <seams, vertex pairs as uint16|uint32 like "f">, "sh"?: <sharp edges, the same>, "co"?: <vertex colours> }
// Instances: { "$i": 1, "ids": [...], "t": <float32, 9 per item: position, rotation, scale>, "hidden"?: [item index], "meta"?: { index: meta }, ... }
// Floats are stored as float32 and read back rounded to 7 significant digits (0.1 stays 0.1; ~0.1 mm at 1 km).
// Values beyond the float32 range are clamped when written (NaN becomes 0), so a saved file never holds infinity.
import { repairWeights } from './rig/weights';
import type { Edge, FaceSelections, InstanceItem, MeshWeights, PolyMesh, ShapeKey } from './types';

const CHUNK = 0x8000;

/** Bytes as base64 (no data: prefix). */
export function bytesToBase64(bytes: Uint8Array): string {
  let text = '';
  for (let i = 0; i < bytes.length; i += CHUNK) text += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
  return btoa(text);
}

/** base64 as bytes; throws a readable error for text that is not base64. */
export function base64ToBytes(base64: string): Uint8Array {
  let text: string;
  try {
    text = atob(base64);
  } catch {
    throw new Error('compact data is not valid base64');
  }
  const bytes = new Uint8Array(text.length);
  for (let i = 0; i < text.length; i++) bytes[i] = text.charCodeAt(i);
  return bytes;
}

const toBase64 = (array: Float32Array | Uint16Array | Uint32Array | Uint8Array) => bytesToBase64(new Uint8Array(array.buffer, array.byteOffset, array.byteLength));

function fromBase64<T>(base64: unknown, make: (buffer: ArrayBuffer) => T, size: number, what: string): T {
  if (typeof base64 !== 'string') throw new Error(`${what} is missing`);
  const bytes = base64ToBytes(base64);
  if (bytes.length % size !== 0) throw new Error(`${what} has a length that is not a multiple of ${size} bytes`);
  // Copy into an aligned buffer of its own.
  return make(bytes.slice().buffer);
}

/** A float32 value back as the shortest decimal with 7 significant digits. */
const tidy = (v: number) => (v === 0 ? 0 : Number(v.toPrecision(7)));

/**
 * The largest magnitude written: the float32 nearest to the 7 digits `tidy` reads back, so that a value at the limit
 * survives save -> load -> save unchanged. Larger values would be stored as infinity, which no file may hold.
 */
const FLOAT_LIMIT = Math.fround(3.402823e38);

/** A value that float32 can hold: out-of-range values are clamped, NaN becomes 0. */
const finite32 = (v: number) => (Number.isNaN(v) ? 0 : Math.max(-FLOAT_LIMIT, Math.min(FLOAT_LIMIT, v)));

function floats(values: readonly number[]): string {
  return toBase64(Float32Array.from(values, finite32));
}

function readFloats(base64: unknown, what: string): number[] {
  return Array.from(fromBase64(base64, (b) => new Float32Array(b), 4, what), tidy);
}

/** True if a JSON value is a compact mesh. */
export function isCompactMesh(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && (value as Record<string, unknown>).$m === 1;
}

const packIndices = (values: readonly number[], wide: boolean) => toBase64(wide ? Uint32Array.from(values) : Uint16Array.from(values));

function readIndices(base64: unknown, wide: boolean, what: string): Uint16Array | Uint32Array {
  return wide ? fromBase64(base64, (b) => new Uint32Array(b), 4, what) : fromBase64(base64, (b) => new Uint16Array(b), 2, what);
}

/** Vertex pairs; which of them are edges is left to the project schema. */
function readPairs(base64: unknown, wide: boolean, what: string): Edge[] {
  const flat = readIndices(base64, wide, what);
  return Array.from({ length: flat.length >> 1 }, (_, i): Edge => [flat[i * 2], flat[i * 2 + 1]]);
}

/** The compact form of a mesh. */
export function encodeMesh(mesh: PolyMesh): Record<string, unknown> {
  const vertexCount = mesh.positions.length / 3;
  const wide = vertexCount > 0xffff;
  const flat: number[] = [];
  let uniform: number | null = mesh.faces.length > 0 ? mesh.faces[0].length : 3;
  for (const face of mesh.faces) {
    if (face.length !== uniform) uniform = null;
    for (const v of face) flat.push(v);
  }
  const out: Record<string, unknown> = {
    $m: 1,
    p: floats(mesh.positions),
    f: packIndices(flat, wide),
    i: wide ? 32 : 16,
    // Corner counts: one number when every face has the same, else one byte per face (faces have at most 255 corners here).
    n: uniform !== null && uniform <= 255 ? uniform : mesh.faces.every((f) => f.length <= 255) ? toBase64(Uint8Array.from(mesh.faces.map((f) => f.length))) : mesh.faces.map((f) => f.length),
  };
  if (mesh.uvs) out.uv = floats(mesh.uvs.flat());
  if (mesh.seams) out.se = packIndices(mesh.seams.flat(), wide);
  if (mesh.sharp) out.sh = packIndices(mesh.sharp.flat(), wide);
  if (mesh.weights) out.w = encodeWeights(mesh.weights);
  if (mesh.faceMaterials) out.fm = encodeFaceMaterials(mesh.faceMaterials);
  if (mesh.shapes) out.sk = mesh.shapes.map(encodeShape);
  if (mesh.selections) out.sel = encodeSelections(mesh.selections);
  if (mesh.colors) out.co = encodeColors(mesh.colors);
  return out;
}

/** A shape key: `{ "n": name, "v": value, "i": <uint32 moved vertices>, "o": <float32 xyz of each> }`. */
function encodeShape({ name, value, offsets }: ShapeKey): Record<string, unknown> {
  const moved: number[] = [];
  const values: number[] = [];
  for (let v = 0; v * 3 < offsets.length; v++) {
    const [x, y, z] = [offsets[v * 3], offsets[v * 3 + 1], offsets[v * 3 + 2]];
    if (x === 0 && y === 0 && z === 0) continue;
    moved.push(v);
    values.push(x, y, z);
  }
  return { n: name, v: value, i: packIndices(moved, true), o: floats(values) };
}

/** Whether names, values and lengths make sense is left to the mesh schema. */
function decodeShape(raw: unknown, count: number): ShapeKey {
  const s = (typeof raw === 'object' && raw !== null ? raw : {}) as Record<string, unknown>;
  const moved = readIndices(s.i, true, 'shape key vertices');
  const values = readFloats(s.o, 'shape key offsets');
  if (values.length !== moved.length * 3) throw new Error('shape key offsets do not match their vertices');
  const offsets = new Array<number>(count * 3).fill(0);
  moved.forEach((v, i) => {
    if (v >= count) throw new Error('a shape key names a vertex that does not exist');
    for (let k = 0; k < 3; k++) offsets[v * 3 + k] = values[i * 3 + k];
  });
  return { name: s.n as string, value: s.v as number, offsets };
}

/** Named selections: per name [faces left out, faces selected, faces left out, ...] in runs. */
function encodeSelections(selections: FaceSelections): Record<string, number[]> {
  return Object.fromEntries(
    Object.entries(selections).map(([name, list]) => {
      const runs: number[] = [];
      let end = 0;
      for (const f of list) {
        if (runs.length > 0 && f === end) runs[runs.length - 1]++;
        else runs.push(f - end, 1);
        end = f + 1;
      }
      return [name, runs];
    }),
  );
}

function decodeSelections(value: unknown, faceCount: number): Record<string, number[]> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error('mesh selections are malformed');
  return Object.fromEntries(
    Object.entries(value).map(([name, runs]) => {
      if (!Array.isArray(runs) || runs.some((n) => !Number.isInteger(n) || n < 0)) throw new Error('mesh selections are malformed');
      const list: number[] = [];
      let at = 0;
      for (let i = 0; i + 1 < runs.length; i += 2) {
        at += runs[i];
        const end = Math.min(faceCount, at + runs[i + 1]);
        for (; at < end; at++) list.push(at);
      }
      return [name, list];
    }),
  );
}

// Skin weights: { "b": [bone ids], "n": <uint8 influences per vertex>, "i": <uint16 bone indices>, "w": <float32 weights> }.
// Read leniently and outside the strict mesh schema (see `readWeights`): bad weights never reject a file.

/** The compact form of skin weights: bone ids, the number of influences per vertex (uint8), their bone indices (uint16) and weights (float32). */
export function encodeWeights(weights: MeshWeights): Record<string, unknown> {
  const counts: number[] = [];
  const bones: number[] = [];
  const values: number[] = [];
  for (const list of weights.vertices) {
    counts.push(list.length >> 1);
    for (let k = 0; k + 1 < list.length; k += 2) {
      bones.push(list[k]);
      values.push(list[k + 1]);
    }
  }
  return { b: [...weights.bones], n: toBase64(Uint8Array.from(counts)), i: toBase64(Uint16Array.from(bones)), w: floats(values) };
}

/** The weights of an untrusted object of a project file: the compact `w` of its mesh, or the plain `weights`. Nothing else is looked at. */
export function rawWeights(object: unknown): unknown {
  const mesh = typeof object === 'object' && object !== null ? (object as Record<string, unknown>).mesh : undefined;
  if (typeof mesh !== 'object' || mesh === null) return undefined;
  const m = mesh as Record<string, unknown>;
  return m.w !== undefined ? { compact: m.w } : m.weights !== undefined ? { plain: m.weights } : undefined;
}

/**
 * The weights of a mesh with `vertexCount` vertices from an untrusted file (`rawWeights`). Never throws: data of the wrong
 * length is dropped (undefined), influences with a bone index out of range are removed and the vertex is normalised again.
 */
export function readWeights(raw: unknown, vertexCount: number): MeshWeights | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined;
  const { compact, plain } = raw as { compact?: unknown; plain?: unknown };
  try {
    if (compact !== undefined) {
      if (typeof compact !== 'object' || compact === null) return undefined;
      const c = compact as Record<string, unknown>;
      const counts = fromBase64(c.n, (b) => new Uint8Array(b), 1, 'weight counts');
      const indices = fromBase64(c.i, (b) => new Uint16Array(b), 2, 'weight bones');
      const values = fromBase64(c.w, (b) => new Float32Array(b), 4, 'weights');
      if (counts.length !== vertexCount) return undefined;
      const total = counts.reduce((sum, n) => sum + n, 0);
      if (indices.length !== total || values.length !== total) return undefined;
      const lists: number[][] = [];
      let at = 0;
      for (const n of counts) {
        const list: number[] = [];
        for (let k = 0; k < n; k++, at++) list.push(indices[at], tidy(values[at]));
        lists.push(list);
      }
      return repairWeights(c.b, lists, vertexCount);
    }
    if (typeof plain !== 'object' || plain === null) return undefined;
    const p = plain as Record<string, unknown>;
    return Array.isArray(p.vertices) ? repairWeights(p.bones, p.vertices, vertexCount) : undefined;
  } catch {
    return undefined;
  }
}

/** Vertex colours: `{ "n": 3 | 4, "c": <uint16 per channel, linear> }` per corner; 3 = every alpha is 1. */
function encodeColors(colors: readonly (readonly number[])[]): Record<string, unknown> {
  const opaque = colors.every((face) => face.every((x, i) => i % 4 !== 3 || x === 1));
  const flat = colors.flatMap((face) => (opaque ? face.filter((_, i) => i % 4 !== 3) : [...face]));
  return { n: opaque ? 3 : 4, c: toBase64(Uint16Array.from(flat, (x) => Math.round(x * 65535))) };
}

function decodeColors(value: unknown, faces: readonly (readonly number[])[]): number[][] {
  const { n, c } = (typeof value === 'object' && value !== null ? value : {}) as { n?: unknown; c?: unknown };
  if (n !== 3 && n !== 4) throw new Error('mesh colours are malformed');
  const flat = fromBase64(c, (b) => new Uint16Array(b), 2, 'mesh colours');
  if (flat.length !== faces.reduce((sum, face) => sum + face.length, 0) * n) throw new Error('mesh colours do not match the faces');
  let at = 0;
  return faces.map((face) => {
    const out: number[] = [];
    for (let i = 0; i < face.length; i++, at += n) out.push(flat[at] / 65535, flat[at + 1] / 65535, flat[at + 2] / 65535, n === 4 ? flat[at + 3] / 65535 : 1);
    return out;
  });
}

/** Face materials: `{ "m": [material ids], "r": [slot, faces, slot, faces, ...] }` in runs; slot 0 is the object's own, n is m[n - 1]. */
function encodeFaceMaterials(list: readonly (string | null)[]): Record<string, unknown> {
  const ids: string[] = [];
  const runs: number[] = [];
  for (const id of list) {
    let slot = id === null ? 0 : ids.indexOf(id) + 1;
    if (id !== null && slot === 0) slot = ids.push(id);
    if (runs.length > 0 && runs[runs.length - 2] === slot) runs[runs.length - 1]++;
    else runs.push(slot, 1);
  }
  return { m: ids, r: runs };
}

function decodeFaceMaterials(value: unknown, faceCount: number): (string | null)[] {
  const { m, r } = (typeof value === 'object' && value !== null ? value : {}) as { m?: unknown; r?: unknown };
  if (!Array.isArray(m) || !Array.isArray(r) || r.length % 2 !== 0) throw new Error('mesh face materials are malformed');
  const out: (string | null)[] = [];
  for (let i = 0; i < r.length; i += 2) {
    const [slot, count] = [r[i], r[i + 1]] as [unknown, unknown];
    if (!Number.isInteger(slot) || !Number.isInteger(count) || (count as number) < 0 || out.length + (count as number) > faceCount) throw new Error('mesh face materials do not match the faces');
    const id: unknown = slot === 0 ? null : m[(slot as number) - 1];
    if (id !== null && typeof id !== 'string') throw new Error('mesh face materials name no material');
    for (let k = 0; k < (count as number); k++) out.push(id);
  }
  if (out.length !== faceCount) throw new Error('mesh face materials do not match the faces');
  return out;
}

/** A compact mesh as a plain mesh (still to be validated by the project schema). Throws for malformed data. */
export function decodeMesh(value: Record<string, unknown>): PolyMesh {
  const positions = readFloats(value.p, 'mesh positions');
  const wide = value.i === 32;
  const indices = readIndices(value.f, wide, 'mesh faces');
  const counts: number[] | number =
    typeof value.n === 'number'
      ? value.n
      : Array.isArray(value.n)
        ? (value.n as number[])
        : Array.from(fromBase64(value.n, (b) => new Uint8Array(b), 1, 'mesh face sizes'));
  const faces: number[][] = [];
  if (typeof counts === 'number') {
    if (!(counts >= 3) || indices.length % counts !== 0) throw new Error('mesh faces do not match their size');
    for (let i = 0; i < indices.length; i += counts) faces.push(Array.from(indices.subarray(i, i + counts)));
  } else {
    let at = 0;
    for (const n of counts) {
      faces.push(Array.from(indices.subarray(at, at + n)));
      at += n;
    }
    if (at !== indices.length) throw new Error('mesh face sizes do not add up to the number of indices');
  }
  const marks = {
    ...(value.se !== undefined ? { seams: readPairs(value.se, wide, 'mesh seams') } : {}),
    ...(value.sh !== undefined ? { sharp: readPairs(value.sh, wide, 'mesh sharp edges') } : {}),
    ...(value.fm !== undefined ? { faceMaterials: decodeFaceMaterials(value.fm, faces.length) } : {}),
    ...(Array.isArray(value.sk) ? { shapes: value.sk.map((s) => decodeShape(s, positions.length / 3)) } : {}),
    ...(value.sel !== undefined ? { selections: decodeSelections(value.sel, faces.length) } : {}),
    ...(value.co !== undefined ? { colors: decodeColors(value.co, faces) } : {}),
  };
  if (value.uv === undefined) return { positions, faces, ...marks };
  const flat = readFloats(value.uv, 'mesh uvs');
  const uvs: number[][] = [];
  let at = 0;
  for (const face of faces) {
    uvs.push(flat.slice(at, at + face.length * 2));
    at += face.length * 2;
  }
  if (at !== flat.length) throw new Error('mesh uvs do not match the faces');
  return { positions, faces, uvs, ...marks };
}

/** True if a JSON value is a compact instance list. */
export function isCompactInstances(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && (value as Record<string, unknown>).$i === 1;
}

/** The items of an instance set in compact form. */
export function encodeItems(items: readonly InstanceItem[]): Record<string, unknown> {
  const data = new Float32Array(items.length * 9);
  const hidden: number[] = [];
  const meta: Record<string, unknown> = {};
  items.forEach((item, n) => {
    data.set(item.position.map(finite32), n * 9);
    data.set(item.rotation.map(finite32), n * 9 + 3);
    data.set(item.scale.map(finite32), n * 9 + 6);
    if (item.visible === false) hidden.push(n);
    if (item.meta) meta[n] = item.meta;
  });
  return {
    $i: 1,
    ids: items.map((item) => item.id),
    t: toBase64(data),
    ...(hidden.length > 0 ? { hidden } : {}),
    ...(Object.keys(meta).length > 0 ? { meta } : {}),
  };
}

/** Compact instance items as plain items (to be validated by the project schema). */
export function decodeItems(value: Record<string, unknown>): unknown[] {
  const ids = value.ids;
  if (!Array.isArray(ids)) throw new Error('instance ids are missing');
  const data = readFloats(value.t, 'instance transforms');
  if (data.length !== ids.length * 9) throw new Error('instance transforms do not match the number of instances');
  const hidden = new Set(Array.isArray(value.hidden) ? (value.hidden as number[]) : []);
  const meta = (typeof value.meta === 'object' && value.meta !== null ? value.meta : {}) as Record<string, unknown>;
  return ids.map((id, n) => ({
    id,
    position: data.slice(n * 9, n * 9 + 3),
    rotation: data.slice(n * 9 + 3, n * 9 + 6),
    scale: data.slice(n * 9 + 6, n * 9 + 9),
    ...(hidden.has(n) ? { visible: false } : {}),
    ...(Object.hasOwn(meta, String(n)) ? { meta: meta[n] } : {}),
  }));
}

/**
 * Turns the compact parts of a parsed project file back into the plain JSON form, in place on a copy of the
 * affected entries: meshes of objects and assets, and instance items. Malformed compact data throws.
 */
export function expandCompact(raw: unknown): unknown {
  if (typeof raw !== 'object' || raw === null) return raw;
  const project = raw as Record<string, unknown>;
  const expandObject = (obj: unknown): unknown => {
    if (typeof obj !== 'object' || obj === null) return obj;
    let o = obj as Record<string, unknown>;
    if (isCompactMesh(o.mesh)) o = { ...o, mesh: decodeMesh(o.mesh) };
    const set = o.instances as Record<string, unknown> | undefined;
    if (set && typeof set === 'object' && isCompactInstances(set.items)) o = { ...o, instances: { ...set, items: decodeItems(set.items) } };
    return o;
  };
  let out = project;
  if (Array.isArray(project.objects)) out = { ...out, objects: project.objects.map(expandObject) };
  if (Array.isArray(project.assets)) out = { ...out, assets: project.assets.map(expandObject) };
  return out;
}
