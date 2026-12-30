// What Lowpo notes in its own FBX files (fbxWrite.ts): the user property `lowpo` of models and materials. With it an
// import gets parents, empties, anchors and the exact material values back; three's FBXLoader reads the rest.
import { childOf, decodeFbx, isBinaryFbx, type FbxRecord, type FbxValue } from './fbxBinary';

/* eslint-disable @typescript-eslint/no-explicit-any */
type Json = Record<string, any>;

export interface FbxNotes {
  /** The nodes in the shape of a glTF file, for `walkObjects`; bones are joints. */
  json: Json;
  /** Index in `json.nodes` by the id of the model. */
  nodeOf: ReadonlyMap<number, number>;
  /** By the (unique) name of the material in the file. */
  materials: ReadonlyMap<string, Json>;
  /** By the id that `maps` of a material note uses. `bytes` is null for an image next to the file. */
  images: ReadonlyMap<number, { name: string; file: string; bytes: Uint8Array | null }>;
  bones: number;
  clips: number;
  /** Some vertex colour is not opaque; three's loader reads r, g and b only. */
  colorAlpha: boolean;
  /** The vertex colours are linear, not sRGB. */
  linearColors: boolean;
  /** The values of the shape keys by the id of the model, in the order of the file; the loader leaves them out. */
  shapeValues: ReadonlyMap<number, readonly number[]>;
}

const stringOf = (value: FbxValue | undefined): string => (value?.type === 'S' ? value.value : '');
/** The name of an object, without its class. */
const nameOf = (record: FbxRecord): string => stringOf(record.props[1]).split('\u0000')[0];

/** The JSON object in the property `lowpo`; undefined if there is none or it is not one. */
function noteOf(record: FbxRecord | undefined): Json | undefined {
  const entry = childOf(record, 'Properties70')?.children.find((p) => p.name === 'P' && stringOf(p.props[0]) === 'lowpo');
  if (!entry) return undefined;
  try {
    const note = JSON.parse(stringOf(entry.props[4])) as unknown;
    return typeof note === 'object' && note !== null && !Array.isArray(note) ? note : undefined;
  } catch {
    return undefined;
  }
}

/** The notes of a binary file that Lowpo wrote, null for any other file. */
export function readFbxNotes(bytes: Uint8Array): FbxNotes | null {
  // The name of the application stands at the start, so files of others are not parsed twice.
  if (!isBinaryFbx(bytes) || !new TextDecoder('latin1').decode(bytes.subarray(0, 4096)).includes('Lowpo')) return null;
  const records = decodeFbx(bytes);
  const header = records.find((record) => record.name === 'FBXHeaderExtension');
  if (stringOf(childOf(header, 'Creator')?.props[0]) !== 'Lowpo') return null;
  const file = noteOf(childOf(header, 'SceneInfo'));

  const nodes: Json[] = [];
  const nodeOf = new Map<number, number>();
  const materials = new Map<string, Json>();
  const images = new Map<number, { name: string; file: string; bytes: Uint8Array | null }>();
  const joints: number[] = [];
  let clips = 0;
  let colorAlpha = false;
  const shapeValues = new Map<number, number[]>();
  const parents = new Map<number, number>();
  for (const { props } of records.find((r) => r.name === 'Connections')?.children ?? []) {
    if (stringOf(props[0]) === 'OO' && props[1]?.type === 'L' && props[2]?.type === 'L') parents.set(props[1].value, props[2].value);
  }
  for (const record of records.find((r) => r.name === 'Objects')?.children ?? []) {
    const id = record.props[0];
    if (id?.type !== 'L') continue;
    const note = noteOf(record);
    if (record.name === 'Model') {
      const index = nodes.push({ name: nameOf(record), ...(note ? { extras: { lowpo: note } } : {}) }) - 1;
      nodeOf.set(id.value, index);
      if (stringOf(record.props[2]) === 'LimbNode') joints.push(index);
    } else if (record.name === 'Material' && note) {
      materials.set(nameOf(record), note);
    } else if (record.name === 'Video') {
      const content = childOf(record, 'Content')?.props[0];
      images.set(id.value, { name: nameOf(record), file: stringOf(childOf(record, 'RelativeFilename')?.props[0]), bytes: content?.type === 'R' && content.value.length > 0 ? content.value : null });
    } else if (record.name === 'Geometry') {
      const colors = childOf(childOf(record, 'LayerElementColor'), 'Colors')?.props[0]?.value;
      if (colors instanceof Float64Array) for (let i = 3; i < colors.length; i += 4) colorAlpha ||= colors[i] < 1;
    } else if (record.name === 'Deformer' && stringOf(record.props[2]) === 'BlendShapeChannel') {
      // Channel, deformer, geometry, model.
      const model = parents.get(parents.get(parents.get(id.value) ?? -1) ?? -1);
      const percent = childOf(record, 'DeformPercent')?.props[0]?.value;
      if (model !== undefined) shapeValues.set(model, [...(shapeValues.get(model) ?? []), typeof percent === 'number' ? percent / 100 : 0]);
    } else if (record.name === 'AnimationStack') {
      clips++;
    }
  }
  const json: Json = { asset: { extras: { lowpo: { hierarchy: file?.hierarchy === true } } }, nodes, ...(joints.length > 0 ? { skins: [{ joints }] } : {}) };
  return { json, nodeOf, materials, images, bones: joints.length, clips, colorAlpha, linearColors: file?.linearColors === true, shapeValues };
}
