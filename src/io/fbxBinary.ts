// The container of binary FBX files (version 7.4): a tree of named records with typed properties. What the records
// mean is up to fbxWrite.ts and fbxNotes.ts.
//
//   header   "Kaydara FBX Binary  \0", 1A 00, uint32 version
//   record   uint32 end offset, uint32 property count, uint32 property bytes, uint8 name length, name, properties,
//            nested records, 13 zero bytes if there are nested ones
//   footer   fixed bytes and padding that the Autodesk SDK checks
import { unzlibSync, zlibSync } from 'three/addons/libs/fflate.module.js';
import { FileError } from './bytes';

export type FbxValue =
  | { type: 'C'; value: boolean }
  | { type: 'Y' | 'I' | 'F' | 'D' | 'L'; value: number }
  | { type: 'S'; value: string }
  | { type: 'R'; value: Uint8Array }
  | { type: 'i'; value: Int32Array }
  | { type: 'f'; value: Float32Array }
  | { type: 'd'; value: Float64Array }
  | { type: 'l'; value: BigInt64Array }
  | { type: 'b'; value: Uint8Array };

export interface FbxRecord {
  name: string;
  props: FbxValue[];
  children: FbxRecord[];
}

export const FBX_VERSION = 7400;

const HEADER = new Uint8Array([...'Kaydara FBX Binary  '].map((c) => c.charCodeAt(0)).concat(0, 0x1a, 0));
const hexBytes = (hex: string) => Uint8Array.from(hex.match(/../g)!, (pair) => parseInt(pair, 16));
const FOOTER_ID = hexBytes('fabcab09d0c8d466b176fb831cf7267e');
const FOOTER_MAGIC = hexBytes('f85a8c6adef5d97eece90ce3758f290b');
const SENTINEL = 13;
/** Arrays of at least this many bytes are compressed. */
const COMPRESS_FROM = 256;

// --- Making records ------------------------------------------------------------------------------

export const fbx = {
  /** A record; plain strings are string properties. */
  node: (name: string, props: readonly (FbxValue | string)[] = [], children: readonly FbxRecord[] = []): FbxRecord => ({
    name,
    props: props.map((p) => (typeof p === 'string' ? { type: 'S', value: p } : p)),
    children: [...children],
  }),
  int: (value: number): FbxValue => ({ type: 'I', value }),
  long: (value: number): FbxValue => ({ type: 'L', value }),
  double: (value: number): FbxValue => ({ type: 'D', value }),
  bool: (value: boolean): FbxValue => ({ type: 'C', value }),
  raw: (value: Uint8Array): FbxValue => ({ type: 'R', value }),
  ints: (value: ArrayLike<number>): FbxValue => ({ type: 'i', value: Int32Array.from(value) }),
  floats: (value: ArrayLike<number>): FbxValue => ({ type: 'f', value: Float32Array.from(value) }),
  doubles: (value: ArrayLike<number>): FbxValue => ({ type: 'd', value: Float64Array.from(value) }),
  /** 64-bit whole numbers (times). */
  longs: (value: readonly bigint[]): FbxValue => ({ type: 'l', value: BigInt64Array.from(value) }),
  /** A name with its class, as binary files write it ("Name\0\1Class"). */
  className: (name: string, cls: string): string => `${name}\u0000\u0001${cls}`,
};

// --- Writing -------------------------------------------------------------------------------------

const utf8 = new TextEncoder();

class Writer {
  private bytes = new Uint8Array(1 << 16);
  private view = new DataView(this.bytes.buffer);
  length = 0;

  private room(count: number) {
    if (this.length + count <= this.bytes.length) return;
    let size = this.bytes.length * 2;
    while (size < this.length + count) size *= 2;
    const next = new Uint8Array(size);
    next.set(this.bytes.subarray(0, this.length));
    this.bytes = next;
    this.view = new DataView(next.buffer);
  }
  u8(value: number) {
    this.room(1);
    this.bytes[this.length++] = value;
  }
  u32(value: number) {
    this.room(4);
    this.view.setUint32(this.length, value, true);
    this.length += 4;
  }
  u32At(at: number, value: number) {
    this.view.setUint32(at, value, true);
  }
  raw(data: Uint8Array) {
    this.room(data.length);
    this.bytes.set(data, this.length);
    this.length += data.length;
  }
  zeros(count: number) {
    this.raw(new Uint8Array(count));
  }
  number(size: 2 | 4 | 8, set: (view: DataView, at: number) => void) {
    this.room(size);
    set(this.view, this.length);
    this.length += size;
  }
  done(): Uint8Array<ArrayBuffer> {
    return this.bytes.slice(0, this.length);
  }
}

function writeArray(out: Writer, value: ArrayBufferView & { length: number }) {
  // Typed arrays are little-endian on every platform the app runs on, as the format wants them.
  const data = new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  const packed = data.length >= COMPRESS_FROM ? zlibSync(data) : null;
  out.u32(value.length);
  out.u32(packed ? 1 : 0);
  out.u32((packed ?? data).length);
  out.raw(packed ?? data);
}

function writeValue(out: Writer, prop: FbxValue) {
  out.u8(prop.type.charCodeAt(0));
  switch (prop.type) {
    case 'C':
      return out.u8(prop.value ? 1 : 0);
    case 'Y':
      return out.number(2, (view, at) => view.setInt16(at, prop.value, true));
    case 'I':
      return out.number(4, (view, at) => view.setInt32(at, prop.value, true));
    case 'F':
      return out.number(4, (view, at) => view.setFloat32(at, prop.value, true));
    case 'D':
      return out.number(8, (view, at) => view.setFloat64(at, prop.value, true));
    case 'L':
      return out.number(8, (view, at) => view.setBigInt64(at, BigInt(prop.value), true));
    case 'S': {
      const data = utf8.encode(prop.value);
      out.u32(data.length);
      return out.raw(data);
    }
    case 'R':
      out.u32(prop.value.length);
      return out.raw(prop.value);
    default:
      return writeArray(out, prop.value);
  }
}

/** Records that end with the empty record even without nested ones (the SDK expects it there). */
const ALWAYS_NESTED = new Set(['AnimationStack', 'AnimationLayer']);

function writeRecord(out: Writer, record: FbxRecord, last: boolean) {
  const start = out.length;
  const name = utf8.encode(record.name);
  out.zeros(12);
  out.u8(name.length);
  out.raw(name);
  const from = out.length;
  for (const prop of record.props) writeValue(out, prop);
  const propBytes = out.length - from;
  record.children.forEach((child, i) => writeRecord(out, child, i === record.children.length - 1));
  if (record.children.length > 0 || (record.props.length === 0 && !last) || ALWAYS_NESTED.has(record.name)) out.zeros(SENTINEL);
  out.u32At(start, out.length);
  out.u32At(start + 4, record.props.length);
  out.u32At(start + 8, propBytes);
}

/** The file with these top-level records. */
export function encodeFbx(records: readonly FbxRecord[]): Uint8Array<ArrayBuffer> {
  const out = new Writer();
  out.raw(HEADER);
  out.u32(FBX_VERSION);
  records.forEach((record, i) => writeRecord(out, record, i === records.length - 1));
  out.zeros(SENTINEL);
  out.raw(FOOTER_ID);
  out.zeros(4);
  out.zeros(16 - (out.length % 16));
  out.u32(FBX_VERSION);
  out.zeros(120);
  out.raw(FOOTER_MAGIC);
  return out.done();
}

// --- Reading -------------------------------------------------------------------------------------

export const isBinaryFbx = (bytes: Uint8Array): boolean => bytes.length > HEADER.length + 4 && HEADER.every((byte, i) => bytes[i] === byte);

/** The top-level records of a binary file, or a `FileError` if it is damaged. */
export function decodeFbx(bytes: Uint8Array): FbxRecord[] {
  if (!isBinaryFbx(bytes)) throw new FileError('This is not a binary FBX file');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const text = new TextDecoder();
  let at = HEADER.length;
  const damaged = () => new FileError('The FBX file is damaged: a record goes beyond the end of the file');
  const take = (count: number) => {
    const from = at;
    if (!(count >= 0) || from + count > bytes.length) throw damaged();
    at += count;
    return from;
  };
  const u32 = () => view.getUint32(take(4), true);
  const wide = u32() >= 7500;
  const offset = () => (wide ? Number(view.getBigUint64(take(8), true)) : u32());

  const readArray = (type: 'i' | 'f' | 'd' | 'l' | 'b'): FbxValue => {
    const length = u32();
    const encoding = u32();
    const size = u32();
    const from = take(size);
    const stored = bytes.subarray(from, from + size);
    const width = type === 'd' || type === 'l' ? 8 : type === 'b' ? 1 : 4;
    const data = encoding === 1 ? unzlibSync(stored) : stored;
    if (data.length < length * width) throw damaged();
    // A copy, because the typed arrays need an aligned start.
    const buffer = data.slice(0, length * width).buffer as ArrayBuffer;
    switch (type) {
      case 'i':
        return { type, value: new Int32Array(buffer) };
      case 'f':
        return { type, value: new Float32Array(buffer) };
      case 'd':
        return { type, value: new Float64Array(buffer) };
      case 'l':
        return { type, value: new BigInt64Array(buffer) };
      case 'b':
        return { type, value: new Uint8Array(buffer) };
    }
  };
  const readValue = (): FbxValue => {
    const type = String.fromCharCode(bytes[take(1)]);
    switch (type) {
      case 'C':
        return { type, value: (bytes[take(1)] & 1) === 1 };
      case 'Y':
        return { type, value: view.getInt16(take(2), true) };
      case 'I':
        return { type, value: view.getInt32(take(4), true) };
      case 'F':
        return { type, value: view.getFloat32(take(4), true) };
      case 'D':
        return { type, value: view.getFloat64(take(8), true) };
      case 'L':
        return { type, value: Number(view.getBigInt64(take(8), true)) };
      case 'S':
      case 'R': {
        const size = u32();
        const from = take(size);
        const data = bytes.subarray(from, from + size);
        return type === 'S' ? { type, value: text.decode(data) } : { type, value: data };
      }
      case 'i':
      case 'f':
      case 'd':
      case 'l':
      case 'b':
        return readArray(type);
      default:
        throw new FileError(`The FBX file is damaged: unknown property type "${type}"`);
    }
  };
  const readRecord = (depth: number): FbxRecord | null => {
    const end = offset();
    const count = offset();
    offset();
    const nameLength = bytes[take(1)];
    if (end === 0) return null;
    if (end > bytes.length || end < at || depth > 64) throw damaged();
    const from = take(nameLength);
    const record: FbxRecord = { name: text.decode(bytes.subarray(from, from + nameLength)), props: [], children: [] };
    for (let i = 0; i < count; i++) record.props.push(readValue());
    while (at < end) {
      const child = readRecord(depth + 1);
      if (!child) break;
      record.children.push(child);
    }
    at = end;
    return record;
  };

  const records: FbxRecord[] = [];
  while (at < bytes.length) {
    const record = readRecord(0);
    if (!record) break;
    records.push(record);
  }
  return records;
}

export const childOf = (record: FbxRecord | undefined, name: string): FbxRecord | undefined => record?.children.find((child) => child.name === name);
