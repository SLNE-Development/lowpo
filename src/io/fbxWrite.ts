// FBX writer (binary 7.4). It has the nodes, skins and clips of the glTF export (`planExport`), so both formats hold
// the same scene: groups and empties as Null nodes, objects as Mesh nodes with one geometry and several materials,
// armatures as LimbNodes with a skin per mesh, one animation stack per clip.
//
// Conventions: Y up, +Z front, UnitScaleFactor 100 (one unit is a meter), so that Unity imports it with a scale of 1.
// Polygons stay polygons, normals are per corner, UVs have v up as in the document. Rotations are Euler angles in FBX's
// default order (Rz * Ry * Rx). What FBX cannot say goes into a user property `lowpo` (JSON) of models and materials,
// which fbxNotes.ts reads back; other applications show it as a custom property or ignore it.
import { Euler, MathUtils, Matrix4, Quaternion, Vector3 } from 'three';
import { materialAlpha } from '../core/materials';
import { shownNormals } from '../core/mesh/faceMaterials';
import { needsCornerNormals, shadingKey } from '../core/mesh/normals';
import { faceNormal } from '../core/mesh/polymesh';
import { restMatrix } from '../core/rig/pose';
import { uniqueName } from '../core/state';
import type { DocState, Material, PolyMesh, Texture, TextureSlot, Vec3 } from '../core/types';
import { fromBase64 } from './bytes';
import { FBX_VERSION, encodeFbx, fbx, type FbxRecord, type FbxValue } from './fbxBinary';
import type { LowpoNode, NodePlan } from './gltfNodes';
import { planExport, writeClips, type GltfOptions } from './gltfWrite';
import { sanitizeFileName, uniqueFileName } from './names';
import { bakeMesh, fallbackMaterial, hexToRgb, linearToSrgb, srgbToLinear, transformMatrix, type ExportItem } from './scene';

export interface FbxOptions extends GltfOptions {
  /** File name without extension: the texture images are named after it. */
  name?: string;
  /** `embed` (default): the images are in the file. `files`: next to it, returned as `files`. */
  textures?: 'embed' | 'files';
  /** Blender and three take vertex colours for sRGB (default), Unity hands the numbers to shaders as linear light. */
  vertexColors?: 'srgb' | 'linear';
}

export interface FbxFile {
  bytes: Uint8Array<ArrayBuffer>;
  /** The images to write next to the file (`textures: 'files'`). */
  files: { name: string; base64: string }[];
}

/** Ticks per second of FBX times. */
const TICKS = 46186158000;
const ticks = (seconds: number): bigint => BigInt(Math.round(seconds * TICKS));

const EXTENSIONS: Record<Texture['mimeType'], string> = { 'image/png': '.png', 'image/jpeg': '.jpg', 'image/webp': '.webp' };

/** The material property each texture slot is connected to (roughness and metallic as Blender does it). */
const SLOT_PROPERTIES: Record<TextureSlot, string> = {
  baseColor: 'DiffuseColor',
  normal: 'NormalMap',
  emissive: 'EmissiveColor',
  roughness: 'ShininessExponent',
  metallic: 'ReflectionFactor',
  occlusion: 'Maya|TEX_ao_map',
};

/** One entry of a Properties70 list. */
const property = (name: string, type: string, label: string, flags: string, ...values: (FbxValue | string)[]) => fbx.node('P', [name, type, label, flags, ...values]);
const properties = (...list: FbxRecord[]) => fbx.node('Properties70', [], list);
const vector = (v: readonly number[]) => v.map(fbx.double);
const lowpoProperty = (note: unknown) => property('lowpo', 'KString', '', 'U', JSON.stringify(note));

/** Without the noise of the conversion. */
const tidy = (v: number) => Number(v.toFixed(10)) || 0;

/** FBX does not say how colours are meant; Unity (in a linear project) and Blender read linear light. */
const linearOf = (hex: string) => hexToRgb(hex).map((c) => tidy(srgbToLinear(c)));

/** FBX Euler angles (degrees) of a rotation. */
function eulerOf(q: Quaternion): Vec3 {
  const e = new Euler().setFromQuaternion(q, 'ZYX');
  return [tidy(MathUtils.radToDeg(e.x)), tidy(MathUtils.radToDeg(e.y)), tidy(MathUtils.radToDeg(e.z))];
}

interface PlanNode {
  name: string;
  translation?: Vec3;
  rotation?: [number, number, number, number];
  scale?: Vec3;
  children?: number[];
  extras?: { lowpo?: LowpoNode };
}

const matrixOf = (node: PlanNode) =>
  new Matrix4().compose(new Vector3(...(node.translation ?? [0, 0, 0])), new Quaternion(...(node.rotation ?? [0, 0, 0, 1])), new Vector3(...(node.scale ?? [1, 1, 1])));

// --- Geometry ------------------------------------------------------------------------------------

interface Joined {
  positions: number[];
  /** Vertex indices per polygon. */
  faces: number[][];
  normals: number[];
  uvs: number[] | null;
  uvIndex: number[];
  /** Vertex colours, r, g, b, a per corner. */
  colors: number[] | null;
  /** Material slot per polygon. */
  slots: number[];
  /** Four per vertex, for a skinned mesh. */
  joints: number[];
  weights: number[];
  /** Shape keys: the offsets of all vertices per key. */
  shapes: { name: string; value: number; offsets: number[] }[];
}

/** The normals of every corner of a mesh. */
function cornerNormalsOf(item: ExportItem, mesh: PolyMesh): number[][] {
  if (item.shading.smooth) return shownNormals(mesh, item.shading, needsCornerNormals(mesh, item.shading));
  return mesh.faces.map((face) => {
    const n = faceNormal(mesh, face);
    return face.flatMap(() => n);
  });
}

/**
 * The items of one object (one per material) as one mesh. Vertices of different items at the same place with the same
 * weights become one, so a mesh that was cut apart by its materials is whole again; within an item nothing is merged.
 */
function joinParts(parts: readonly ExportItem[], slots: readonly number[], bake: Matrix4 | null, linearColors: boolean): Joined {
  const out: Joined = { positions: [], faces: [], normals: [], uvs: parts.some((part) => part.mesh.uvs) ? [] : null, uvIndex: [], colors: parts.some((part) => part.mesh.colors) ? [] : null, slots: [], joints: [], weights: [], shapes: (parts[0].mesh.shapes ?? []).map(({ name, value }) => ({ name, value, offsets: [] })) };
  const byPlace = new Map<string, number[]>();
  const uvOf = new Map<string, number>();
  parts.forEach((part, p) => {
    let mesh = part.mesh;
    if (bake) {
      mesh = bakeMesh(mesh, bake);
      // The winding of a skinned mesh is already that of the world (gltfSkin.ts), and a mirrored armature must not turn it.
      if (bake.determinant() < 0) mesh = { ...bakeMesh(mesh, new Matrix4().makeScale(-1, 1, 1)), positions: mesh.positions, shapes: mesh.shapes, normals: undefined };
    }
    const mine = new Set<number>();
    const remap: number[] = [];
    for (let v = 0; v < mesh.positions.length / 3; v++) {
      const at = mesh.positions.slice(v * 3, v * 3 + 3);
      const joints = part.skin ? [...part.skin.joints.subarray(v * 4, v * 4 + 4)] : [];
      const weights = part.skin ? [...part.skin.weights.subarray(v * 4, v * 4 + 4)] : [];
      const moves = out.shapes.map((_, s) => mesh.shapes![s].offsets.slice(v * 3, v * 3 + 3));
      const key = parts.length > 1 ? [...at, ...joints, ...weights, ...moves.flat()].join() : '';
      let index = parts.length > 1 ? byPlace.get(key)?.find((i) => !mine.has(i)) : undefined;
      if (index === undefined) {
        index = out.positions.length / 3;
        out.positions.push(...at);
        out.joints.push(...joints);
        out.weights.push(...weights);
        moves.forEach((move, s) => out.shapes[s].offsets.push(...move));
        if (parts.length > 1) byPlace.set(key, [...(byPlace.get(key) ?? []), index]);
      }
      mine.add(index);
      remap.push(index);
    }
    const normals = cornerNormalsOf(part, mesh);
    mesh.faces.forEach((face, f) => {
      out.faces.push(face.map((v) => remap[v]));
      out.slots.push(slots[p]);
      for (const n of normals[f]) out.normals.push(n);
      if (out.colors) for (const [i, value] of (mesh.colors?.[f] ?? face.flatMap(() => [1, 1, 1, 1])).entries()) out.colors.push(linearColors || i % 4 === 3 ? value : tidy(linearToSrgb(value)));
      if (!out.uvs) return;
      for (let c = 0; c < face.length; c++) {
        const [u, v] = mesh.uvs ? [mesh.uvs[f][c * 2], mesh.uvs[f][c * 2 + 1]] : [0, 0];
        const key = `${u},${v}`;
        let index = uvOf.get(key);
        if (index === undefined) {
          index = out.uvs.length / 2;
          uvOf.set(key, index);
          out.uvs.push(u, v);
        }
        out.uvIndex.push(index);
      }
    });
  });
  return out;
}

function geometryRecord(id: number, name: string, mesh: Joined): FbxRecord {
  // The last corner of a polygon is written as its complement.
  const corners = mesh.faces.flatMap((face) => face.map((v, c) => (c === face.length - 1 ? ~v : v)));
  const layer = (type: string) => fbx.node('LayerElement', [], [fbx.node('Type', [type]), fbx.node('TypedIndex', [fbx.int(0)])]);
  const element = (type: string, label: string, mapping: string, reference: string, ...data: FbxRecord[]) =>
    fbx.node(type, [fbx.int(0)], [fbx.node('Version', [fbx.int(101)]), fbx.node('Name', [label]), fbx.node('MappingInformationType', [mapping]), fbx.node('ReferenceInformationType', [reference]), ...data]);
  const several = mesh.slots.some((slot) => slot !== mesh.slots[0]);
  return fbx.node('Geometry', [fbx.long(id), fbx.className(name, 'Geometry'), 'Mesh'], [
    properties(),
    fbx.node('GeometryVersion', [fbx.int(124)]),
    fbx.node('Vertices', [fbx.doubles(mesh.positions)]),
    fbx.node('PolygonVertexIndex', [fbx.ints(corners)]),
    element('LayerElementNormal', '', 'ByPolygonVertex', 'Direct', fbx.node('Normals', [fbx.doubles(mesh.normals)])),
    ...(mesh.uvs ? [element('LayerElementUV', 'UVMap', 'ByPolygonVertex', 'IndexToDirect', fbx.node('UV', [fbx.doubles(mesh.uvs)]), fbx.node('UVIndex', [fbx.ints(mesh.uvIndex)]))] : []),
    ...(mesh.colors ? [element('LayerElementColor', 'Color', 'ByPolygonVertex', 'Direct', fbx.node('Colors', [fbx.doubles(mesh.colors)]))] : []),
    element('LayerElementMaterial', '', several ? 'ByPolygon' : 'AllSame', 'IndexToDirect', fbx.node('Materials', [fbx.ints(several ? mesh.slots : [mesh.slots[0]])])),
    fbx.node('Layer', [fbx.int(0)], [fbx.node('Version', [fbx.int(100)]), layer('LayerElementNormal'), ...(mesh.uvs ? [layer('LayerElementUV')] : []), ...(mesh.colors ? [layer('LayerElementColor')] : []), layer('LayerElementMaterial')]),
  ]);
}

/** The shape keys of a mesh as blend shapes (weights in percent). Returns the ids of their channels. */
function writeShapes(scene: Scene, geometry: number, name: string, shapes: Joined['shapes']): number[] {
  if (shapes.length === 0) return [];
  const deformer = scene.id();
  scene.add(fbx.node('Deformer', [fbx.long(deformer), fbx.className(name, 'Deformer'), 'BlendShape'], [fbx.node('Version', [fbx.int(100)])]));
  scene.connect(deformer, geometry);
  return shapes.map((shape) => {
    const moved = Array.from({ length: shape.offsets.length / 3 }, (_, v) => v).filter((v) => [0, 1, 2].some((k) => shape.offsets[v * 3 + k] !== 0));
    // An empty shape is no shape to some readers.
    const indexes = moved.length > 0 ? moved : [0];
    const offsets = indexes.flatMap((v) => shape.offsets.slice(v * 3, v * 3 + 3));
    const target = scene.id();
    scene.add(
      fbx.node('Geometry', [fbx.long(target), fbx.className(shape.name, 'Geometry'), 'Shape'], [
        fbx.node('Version', [fbx.int(100)]),
        fbx.node('Indexes', [fbx.ints(indexes)]),
        fbx.node('Vertices', [fbx.doubles(offsets)]),
        // No change of the normals: they are not part of a shape key.
        fbx.node('Normals', [fbx.doubles(offsets.map(() => 0))]),
      ]),
    );
    const channel = scene.id();
    const percent = tidy(shape.value * 100);
    scene.add(
      fbx.node('Deformer', [fbx.long(channel), fbx.className(shape.name, 'SubDeformer'), 'BlendShapeChannel'], [
        fbx.node('Version', [fbx.int(100)]),
        fbx.node('DeformPercent', [fbx.double(percent)]),
        fbx.node('FullWeights', [fbx.doubles([100])]),
        properties(property('DeformPercent', 'Number', '', 'A', fbx.double(percent))),
      ]),
    );
    scene.connect(channel, deformer);
    scene.connect(target, channel);
    return channel;
  });
}

// --- Animation -----------------------------------------------------------------------------------

interface Sampler {
  times: Float32Array;
  values: Float32Array;
  interpolation: 'LINEAR' | 'STEP' | 'CUBICSPLINE';
}

/** How long before a step the old value ends, in frames. */
const STEP_GAP = 0.01;

/** The keys of a channel for linear curves: [frame, value]; rotations as quaternions. */
function linearKeys({ times, values, interpolation }: Sampler, size: 3 | 4, fps: number): [number, number[]][] {
  const frames = [...times].map((t) => Math.round(t * fps * 1000) / 1000);
  const cubic = interpolation === 'CUBICSPLINE';
  const stride = cubic ? size * 3 : size;
  const at = (key: number, part = cubic ? 1 : 0) => [...values.subarray(key * stride + part * size, key * stride + (part + 1) * size)];
  const out: [number, number[]][] = [];
  frames.forEach((frame, i) => {
    if (i > 0) {
      const from = frames[i - 1];
      const [a, b] = [at(i - 1), at(i)];
      const same = a.every((v, k) => v === b[k]);
      if (interpolation === 'STEP') {
        if (!same) out.push([frame - Math.min(STEP_GAP, (frame - from) / 2), a]);
      } else if (cubic || (size === 4 && !same)) {
        // Curves between Euler angles are not the way of a rotation, and a cubic has no linear keys: one key per frame.
        const seconds = times[i] - times[i - 1];
        for (let f = Math.floor(from) + 1; f < frame; f++) {
          const t = (f - from) / (frame - from);
          if (cubic) {
            const [out0, in1] = [at(i - 1, 2), at(i, 0)];
            const [t2, t3] = [t * t, t * t * t];
            out.push([f, a.map((v, k) => (2 * t3 - 3 * t2 + 1) * v + (t3 - 2 * t2 + t) * seconds * out0[k] + (3 * t2 - 2 * t3) * b[k] + (t3 - t2) * seconds * in1[k])]);
          } else {
            const q = new Quaternion(...(a as [number, number, number, number])).slerp(new Quaternion(...(b as [number, number, number, number])), t);
            out.push([f, [q.x, q.y, q.z, q.w]]);
          }
        }
      }
    }
    out.push([frame, at(i)]);
  });
  return out;
}

const near = (value: number, to: number) => value + Math.round((to - value) / 360) * 360;

/** Euler angles without jumps: of the two ways to write a rotation, and full turns more or less, the one closest to the key before. */
function unrolled(rotations: readonly number[][]): Vec3[] {
  let last: Vec3 | null = null;
  return rotations.map((r) => {
    const e = eulerOf(new Quaternion(r[0], r[1], r[2], r[3]).normalize());
    if (!last) return (last = e);
    const before = last;
    const ways = [e, [e[0] + 180, 180 - e[1], e[2] + 180] as Vec3].map((way) => way.map((v, k) => near(v, before[k])) as unknown as Vec3);
    const distance = (way: Vec3) => way.reduce((sum, v, k) => sum + Math.abs(v - before[k]), 0);
    return (last = distance(ways[1]) < distance(ways[0]) - 1e-9 ? ways[1] : ways[0]);
  });
}

// --- The file ------------------------------------------------------------------------------------

/** FBX's number for a frame rate; 14 = custom. */
const TIME_MODES: Readonly<Record<number, number>> = { 120: 1, 100: 2, 60: 3, 50: 4, 48: 5, 30: 6, 25: 10, 24: 11 };

/** Everything the file refers to by id, and the connections between it. */
class Scene {
  private nextId = 1_000_000;
  readonly objects: FbxRecord[] = [];
  readonly connections: FbxRecord[] = [];
  id(): number {
    return this.nextId++;
  }
  add(record: FbxRecord) {
    this.objects.push(record);
  }
  /** `child` belongs to `parent` (0 = the scene), or to one of its properties. */
  connect(child: number, parent: number, prop?: string) {
    this.connections.push(fbx.node('C', [prop === undefined ? 'OO' : 'OP', fbx.long(child), fbx.long(parent), ...(prop === undefined ? [] : [prop])]));
  }
}

export function writeFbx(state: DocState, items: readonly ExportItem[], options: FbxOptions = {}): FbxFile {
  const warnings = options.warnings ?? [];
  const source = options.source ?? state;
  const { plan, animate } = planExport(state, items, { ...options, warnings });
  const nodes = plan.nodes as unknown as PlanNode[];
  const scene = new Scene();
  const nodeIds = nodes.map(() => scene.id());
  const meshOfNode = new Map(plan.meshes.map((mesh) => [mesh.node as unknown as PlanNode, mesh]));

  // --- Textures ----------------------------------------------------------------------------------
  const embed = options.textures !== 'files';
  const stem = sanitizeFileName(options.name ?? 'model', 'model');
  const files: FbxFile['files'] = [];
  const takenFiles = new Set<string>([`${stem}.fbx`.toLowerCase()]);
  const videos = new Map<string, { id: number; file: string }>();
  const textureIds = new Map<string, number>();
  const pixelArt = new Set<string>();
  const videoOf = (texture: Texture) => {
    let video = videos.get(texture.id);
    if (!video) {
      const file = uniqueFileName(takenFiles, `${stem}_${sanitizeFileName(texture.name.replace(/\.(png|jpe?g|webp)$/i, ''), 'texture')}`, EXTENSIONS[texture.mimeType]);
      video = { id: scene.id(), file };
      videos.set(texture.id, video);
      if (!embed) files.push({ name: file, base64: texture.data });
      scene.add(
        fbx.node('Video', [fbx.long(video.id), fbx.className(texture.name, 'Video'), 'Clip'], [
          fbx.node('Type', ['Clip']),
          properties(property('Path', 'KString', 'XRefUrl', '', file)),
          fbx.node('UseMipMap', [fbx.int(0)]),
          fbx.node('Filename', [file]),
          fbx.node('RelativeFilename', [file]),
          ...(embed ? [fbx.node('Content', [fbx.raw(fromBase64(texture.data))])] : []),
        ]),
      );
    }
    return video;
  };
  const textureOf = (texture: Texture, pixelated: boolean): number => {
    const key = `${texture.id}:${pixelated}`;
    let id = textureIds.get(key);
    if (id === undefined) {
      const video = videoOf(texture);
      id = scene.id();
      textureIds.set(key, id);
      if (pixelated) pixelArt.add(texture.name);
      const wrap = fbx.int(pixelated ? 1 : 0);
      scene.add(
        fbx.node('Texture', [fbx.long(id), fbx.className(texture.name, 'Texture'), ''], [
          fbx.node('Type', ['TextureVideoClip']),
          fbx.node('Version', [fbx.int(202)]),
          fbx.node('TextureName', [fbx.className(texture.name, 'Texture')]),
          properties(property('UVSet', 'KString', '', '', 'UVMap'), property('UseMaterial', 'bool', '', '', fbx.int(1)), property('WrapModeU', 'enum', '', '', wrap), property('WrapModeV', 'enum', '', '', wrap)),
          fbx.node('Media', [fbx.className(texture.name, 'Video')]),
          fbx.node('FileName', [video.file]),
          fbx.node('RelativeFilename', [video.file]),
          fbx.node('ModelUVTranslation', [fbx.double(0), fbx.double(0)]),
          fbx.node('ModelUVScaling', [fbx.double(1), fbx.double(1)]),
          fbx.node('Texture_Alpha_Source', ['Alpha_Black']),
          fbx.node('Cropping', [fbx.int(0), fbx.int(0), fbx.int(0), fbx.int(0)]),
        ]),
      );
      scene.connect(video.id, id);
    }
    return id;
  };

  // --- Materials: Phong, with the exact values as a note -------------------------------------------
  const materialIds = new Map<Material, number>();
  const materialNames: string[] = [];
  const materialOf = (material: Material, pixelated: boolean): number => {
    const known = materialIds.get(material);
    if (known !== undefined) return known;
    const id = scene.id();
    materialIds.set(material, id);
    const name = uniqueName(materialNames, material.name);
    materialNames.push(name);
    const alpha = materialAlpha(material);
    const opacity = alpha.mode === 'blend' ? alpha.opacity : 1;
    const maps: Partial<Record<TextureSlot, number>> = {};
    const links: [number, string][] = [];
    for (const slot of Object.keys(SLOT_PROPERTIES) as TextureSlot[]) {
      const textureId = material.maps[slot];
      const texture = textureId === undefined ? undefined : state.textures[textureId];
      if (!texture) continue;
      maps[slot] = videoOf(texture).id;
      links.push([textureOf(texture, pixelated && slot === 'baseColor'), SLOT_PROPERTIES[slot]]);
    }
    const { id: _id, maps: _maps, name: _name, ...values } = material;
    const note = material === fallbackMaterial ? { noMaterial: true } : { name: material.name, ...values, maps };
    const color = (key: string, value: readonly number[]) => property(key, 'Color', '', 'A', ...vector(value));
    const number = (key: string, value: number) => property(key, 'Number', '', 'A', fbx.double(value));
    scene.add(
      fbx.node('Material', [fbx.long(id), fbx.className(name, 'Material'), ''], [
        fbx.node('Version', [fbx.int(102)]),
        fbx.node('ShadingModel', ['Phong']),
        fbx.node('MultiLayer', [fbx.int(0)]),
        properties(
          color('EmissiveColor', linearOf(material.emissive)),
          number('EmissiveFactor', material.emissiveStrength),
          color('AmbientColor', [0, 0, 0]),
          color('DiffuseColor', linearOf(material.baseColor)),
          number('DiffuseFactor', 1),
          color('TransparentColor', [1, 1, 1]),
          number('TransparencyFactor', 1 - opacity),
          number('Opacity', opacity),
          property('NormalMap', 'Vector3D', 'Vector', '', ...vector([0, 0, 0])),
          property('BumpFactor', 'double', 'Number', '', fbx.double(material.normalScale)),
          color('SpecularColor', [1, 1, 1]),
          number('SpecularFactor', 0.25),
          // Smoothness squared, as Blender writes and Unity reads it.
          number('Shininess', tidy((1 - material.roughness) ** 2 * 100)),
          number('ShininessExponent', tidy((1 - material.roughness) ** 2 * 100)),
          color('ReflectionColor', [1, 1, 1]),
          number('ReflectionFactor', material.metallic),
          ...(maps.occlusion === undefined ? [] : [property('Maya', 'Compound', '', ''), property('Maya|TEX_ao_map', 'Vector3D', 'Vector', '', ...vector([0, 0, 0]))]),
          lowpoProperty(note),
        ),
      ]),
    );
    for (const [texture, prop] of links) scene.connect(texture, id, prop);
    return id;
  };

  // --- Nodes -------------------------------------------------------------------------------------
  const parentOfNode = new Map<number, number>();
  nodes.forEach((node, i) => node.children?.forEach((child) => parentOfNode.set(child, i)));
  const boneLengths = new Map<number, number>();
  for (const [armatureId, bones] of plan.boneNodes) {
    for (const bone of source.objects[armatureId].armature!.bones) boneLengths.set(bones.get(bone.id)!, bone.length);
  }
  nodes.forEach((node, i) => {
    const id = nodeIds[i];
    const mesh = meshOfNode.get(node);
    const bone = boneLengths.get(i);
    const kind = mesh ? 'Mesh' : bone !== undefined ? 'LimbNode' : 'Null';
    const note = node.extras?.lowpo;
    scene.add(
      fbx.node('Model', [fbx.long(id), fbx.className(node.name, 'Model'), kind], [
        fbx.node('Version', [fbx.int(232)]),
        properties(
          // Children take the whole matrix of their parent, as in the document.
          property('InheritType', 'enum', '', '', fbx.int(1)),
          property('DefaultAttributeIndex', 'int', 'Integer', '', fbx.int(0)),
          property('Lcl Translation', 'Lcl Translation', '', 'A', ...vector(node.translation ?? [0, 0, 0])),
          property('Lcl Rotation', 'Lcl Rotation', '', 'A', ...vector(eulerOf(new Quaternion(...(node.rotation ?? [0, 0, 0, 1]))))),
          property('Lcl Scaling', 'Lcl Scaling', '', 'A', ...vector(node.scale ?? [1, 1, 1])),
          ...(note ? [lowpoProperty(note)] : []),
        ),
        fbx.node('Shading', [fbx.bool(true)]),
        fbx.node('Culling', ['CullingOff']),
      ]),
    );
    const parent = parentOfNode.get(i);
    scene.connect(id, parent === undefined ? 0 : nodeIds[parent]);
    if (!mesh) {
      const attribute = scene.id();
      scene.add(
        fbx.node('NodeAttribute', [fbx.long(attribute), fbx.className(node.name, 'NodeAttribute'), kind], [
          ...(bone !== undefined ? [properties(property('Size', 'double', 'Number', '', fbx.double(bone)))] : []),
          fbx.node('TypeFlags', [bone !== undefined ? 'Skeleton' : 'Null']),
        ]),
      );
      scene.connect(attribute, id);
    }
  });

  // --- Meshes and skins ----------------------------------------------------------------------------
  const worlds = new Map<number, Matrix4>();
  const worldOf = (i: number): Matrix4 => {
    let world = worlds.get(i);
    if (!world) {
      const parent = parentOfNode.get(i);
      world = matrixOf(nodes[i]);
      if (parent !== undefined) world.premultiply(worldOf(parent));
      worlds.set(i, world);
    }
    return world;
  };
  const poses = new Map<number, Matrix4>();
  /** The blend shape channels by the index of the node. */
  const channelsOf = new Map<number, number[]>();
  // Objects that share a mesh, shading and the way their materials are spread share one geometry, unless a skin or
  // blend shapes, which every object moves for itself, hang on it.
  const geometries = new Map<string, number>();
  const meshNumbers = new Map<object, number>();
  const numberOf = (key: object) => meshNumbers.get(key) ?? (meshNumbers.set(key, meshNumbers.size), meshNumbers.size - 1);
  for (const { node, parts, name, skin } of plan.meshes) {
    const index = nodes.indexOf(node as unknown as PlanNode);
    const used: number[] = [];
    const slots = parts.map((part) => {
      const material = materialOf(part.material, part.pixelated === true);
      if (!used.includes(material)) used.push(material);
      return used.indexOf(material);
    });
    const rig = skin === undefined ? null : plan.skins[skin];
    const armature = rig ? source.objects[rig.armatureId] : null;
    const key = parts.map((part, i) => `${numberOf(part.mesh)}:${shadingKey(part.shading)}:${slots[i]}`).join();
    const alone = rig !== null || parts[0].mesh.shapes !== undefined;
    let geometry = alone ? undefined : geometries.get(key);
    if (geometry === undefined) {
      geometry = scene.id();
      if (!alone) geometries.set(key, geometry);
      // A skinned mesh is written where it is in the world at rest; its node has no transform.
      const frame = armature ? transformMatrix(armature.transform) : null;
      const joined = joinParts(parts, slots, frame, options.vertexColors === 'linear');
      scene.add(geometryRecord(geometry, name, joined));
      channelsOf.set(index, writeShapes(scene, geometry, name, joined.shapes));
      if (rig && armature && frame) {
        const skinId = scene.id();
        scene.add(fbx.node('Deformer', [fbx.long(skinId), fbx.className(name, 'Deformer'), 'Skin'], [fbx.node('Version', [fbx.int(101)]), fbx.node('Link_DeformAcuracy', [fbx.double(50)])]));
        scene.connect(skinId, geometry);
        const links = armature
          .armature!.bones.filter((b) => b.deform !== false)
          .map((b) => {
            const m = restMatrix(b);
            return frame.clone().multiply(new Matrix4().set(m[0], m[1], m[2], m[3], m[4], m[5], m[6], m[7], m[8], m[9], m[10], m[11], 0, 0, 0, 1));
          });
        rig.joints.forEach((joint, j) => {
          const indexes: number[] = [];
          const weights: number[] = [];
          for (let k = 0; k < joined.joints.length; k++) {
            if (joined.joints[k] !== j || !(joined.weights[k] > 0)) continue;
            indexes.push(k >> 2);
            weights.push(joined.weights[k]);
          }
          const link = j === rig.extra ? frame : links[j];
          poses.set(joint, link);
          // A bone that moves nothing stays in the skin only if that would otherwise be empty.
          if (indexes.length === 0 && rig.joints.length > 1) return;
          const cluster = scene.id();
          scene.add(
            fbx.node('Deformer', [fbx.long(cluster), fbx.className(nodes[joint].name, 'SubDeformer'), 'Cluster'], [
              fbx.node('Version', [fbx.int(100)]),
              fbx.node('UserData', ['', '']),
              ...(indexes.length > 0 ? [fbx.node('Indexes', [fbx.ints(indexes)]), fbx.node('Weights', [fbx.doubles(weights)])] : []),
              fbx.node('Transform', [fbx.doubles(link.clone().invert().elements)]),
              fbx.node('TransformLink', [fbx.doubles(link.elements)]),
            ]),
          );
          scene.connect(cluster, skinId);
          scene.connect(nodeIds[joint], cluster);
        });
        poses.set(index, new Matrix4());
        // What is above the bones belongs to a complete bind pose too.
        for (let at: number | undefined = rig.node; at !== undefined; at = parentOfNode.get(at)) if (!poses.has(at)) poses.set(at, worldOf(at));
      }
    }
    scene.connect(geometry, nodeIds[index]);
    for (const material of used) scene.connect(material, nodeIds[index]);
  }
  if (poses.size > 0) {
    scene.add(
      fbx.node('Pose', [fbx.long(scene.id()), fbx.className('BindPose', 'Pose'), 'BindPose'], [
        fbx.node('Type', ['BindPose']),
        fbx.node('Version', [fbx.int(100)]),
        fbx.node('NbPoseNodes', [fbx.int(poses.size)]),
        ...[...poses].map(([i, matrix]) => fbx.node('PoseNode', [], [fbx.node('Node', [fbx.long(nodeIds[i])]), fbx.node('Matrix', [fbx.doubles(matrix.elements)])])),
      ]),
    );
  }

  // --- Clips ---------------------------------------------------------------------------------------
  const fps = animate?.animations[0]?.fps ?? 30;
  const takes = writeAnimations(scene, plan, nodes, nodeIds, channelsOf, animate);

  if (pixelArt.size > 0) warnings.push(`FBX has no nearest-pixel filtering: set the filter of the pixel art texture(s) ${[...pixelArt].slice(0, 5).map((n) => `"${n}"`).join(', ')} to Point in the other application.`);
  const webp = [...videos.keys()].filter((id) => state.textures[id].mimeType === 'image/webp').map((id) => `"${state.textures[id].name}"`);
  if (webp.length > 0) warnings.push(`Many applications that read FBX, Unity among them, cannot read WebP images: ${webp.slice(0, 5).join(', ')}.`);

  return { bytes: encodeFbx(fileRecords(scene, fps, takes, { hierarchy: plan.hierarchy, ...(options.vertexColors === 'linear' ? { linearColors: true } : {}) })), files };
}

interface Take {
  name: string;
  start: bigint;
  end: bigint;
}

/** One animation stack with one layer per clip. */
function writeAnimations(scene: Scene, plan: NodePlan, nodes: readonly PlanNode[], nodeIds: readonly number[], channelsOf: ReadonlyMap<number, readonly number[]>, animate:ReturnType<typeof planExport>['animate']): Take[] {
  if (!animate) return [];
  const arrays: Float32Array[] = [];
  const clips = writeClips(animate, plan, (data) => arrays.push(data) - 1);
  return clips.map((clip) => {
    const { name, samplers, channels } = clip as unknown as {
      name: string;
      samplers: { input: number; output: number; interpolation: Sampler['interpolation'] }[];
      channels: { sampler: number; target: { node: number; path: 'translation' | 'rotation' | 'scale' | 'weights' } }[];
    };
    const { fps } = animate.animations[animate.names.indexOf(name)];
    const stack = scene.id();
    const layer = scene.id();
    let last = 0;
    const curves: FbxRecord[] = [];
    const links: [number, number, string?][] = [];
    /** A curve with linear keys on one value of a curve node. */
    const addCurve = (curveNode: number, prop: string, still: number, times: bigint[], values: number[]) => {
      const curve = scene.id();
      curves.push(
        fbx.node('AnimationCurve', [fbx.long(curve), fbx.className('', 'AnimCurve'), ''], [
          fbx.node('Default', [fbx.double(still)]),
          fbx.node('KeyVer', [fbx.int(4008)]),
          fbx.node('KeyTime', [fbx.longs(times)]),
          fbx.node('KeyValueFloat', [fbx.floats(values)]),
          // One set of attributes for all keys: linear.
          fbx.node('KeyAttrFlags', [fbx.ints([0x6104])]),
          fbx.node('KeyAttrDataFloat', [fbx.floats([0, 0, 9.419963346924634e-30, 0])]),
          fbx.node('KeyAttrRefCount', [fbx.ints([times.length])]),
        ]),
      );
      links.push([curve, curveNode, prop]);
    };
    for (const { sampler, target } of channels) {
      const { input, output, interpolation } = samplers[sampler];
      if (target.path === 'weights') {
        // Always linear (gltfAnimation.ts); per key one value for every shape.
        const seconds = [...arrays[input]];
        const shapes = channelsOf.get(target.node)!;
        last = Math.max(last, ...seconds);
        shapes.forEach((channel, s) => {
          const values = seconds.map((_, i) => arrays[output][i * shapes.length + s] * 100);
          const curveNode = scene.id();
          curves.push(fbx.node('AnimationCurveNode', [fbx.long(curveNode), fbx.className('DeformPercent', 'AnimCurveNode'), ''], [properties(property('d|DeformPercent', 'Number', '', 'A', fbx.double(values[0])))]));
          links.push([curveNode, layer], [curveNode, channel, 'DeformPercent']);
          addCurve(curveNode, 'd|DeformPercent', values[0], seconds.map(ticks), values);
        });
        continue;
      }
      const rotation = target.path === 'rotation';
      const keys = linearKeys({ times: arrays[input], values: arrays[output], interpolation }, rotation ? 4 : 3, fps);
      const values = rotation ? unrolled(keys.map(([, value]) => value)) : keys.map(([, value]) => value);
      last = Math.max(last, ...keys.map(([frame]) => frame / fps));
      const node = nodes[target.node];
      const still = rotation ? eulerOf(new Quaternion(...(node.rotation ?? [0, 0, 0, 1]))) : (node[target.path as 'translation' | 'scale'] ?? (target.path === 'scale' ? [1, 1, 1] : [0, 0, 0]));
      const [short, long] = rotation ? ['R', 'Lcl Rotation'] : target.path === 'scale' ? ['S', 'Lcl Scaling'] : ['T', 'Lcl Translation'];
      const curveNode = scene.id();
      curves.push(
        fbx.node('AnimationCurveNode', [fbx.long(curveNode), fbx.className(short, 'AnimCurveNode'), ''], [properties(...['X', 'Y', 'Z'].map((axis, k) => property(`d|${axis}`, 'Number', '', 'A', fbx.double(still[k]))))]),
      );
      links.push([curveNode, layer], [curveNode, nodeIds[target.node], long]);
      const times = keys.map(([frame]) => ticks(frame / fps));
      ['X', 'Y', 'Z'].forEach((axis, k) => addCurve(curveNode, `d|${axis}`, still[k], times, values.map((v) => v[k])));
    }
    const end = ticks(last);
    const time = (key: string, value: bigint) => property(key, 'KTime', 'Time', '', fbx.long(Number(value)));
    scene.add(fbx.node('AnimationStack', [fbx.long(stack), fbx.className(name, 'AnimStack'), ''], [properties(time('LocalStart', 0n), time('LocalStop', end), time('ReferenceStart', 0n), time('ReferenceStop', end))]));
    scene.add(fbx.node('AnimationLayer', [fbx.long(layer), fbx.className(name, 'AnimLayer'), '']));
    scene.connect(layer, stack);
    curves.forEach((curve) => scene.add(curve));
    for (const [child, parent, prop] of links) scene.connect(child, parent, prop);
    return { name, start: 0n, end };
  });
}

/** The records around the objects. Nothing in them depends on the time of the export: the same scene gives the same bytes. */
function fileRecords(scene: Scene, fps: number, takes: readonly Take[], note: { hierarchy: boolean; linearColors?: boolean }): FbxRecord[] {
  const text = (key: string, value: string) => property(key, 'KString', '', '', value);
  const whole = (key: string, value: number) => property(key, 'int', 'Integer', '', fbx.int(value));
  const mode = TIME_MODES[fps] ?? 14;
  const end = takes.reduce((max, take) => (take.end > max ? take.end : max), 0n);
  const counts = new Map<string, number>([['GlobalSettings', 1]]);
  for (const object of scene.objects) counts.set(object.name, (counts.get(object.name) ?? 0) + 1);
  // Objects of one kind follow each other, as other writers have it.
  const kinds = [...counts.keys()];
  const objects = [...scene.objects].sort((a, b) => kinds.indexOf(a.name) - kinds.indexOf(b.name));
  return [
    fbx.node('FBXHeaderExtension', [], [
      fbx.node('FBXHeaderVersion', [fbx.int(1003)]),
      fbx.node('FBXVersion', [fbx.int(FBX_VERSION)]),
      fbx.node('EncryptionType', [fbx.int(0)]),
      fbx.node('CreationTimeStamp', [], ([['Version', 1000], ['Year', 1970], ['Month', 1], ['Day', 1], ['Hour', 10], ['Minute', 0], ['Second', 0], ['Millisecond', 0]] as const).map(([key, value]) => fbx.node(key, [fbx.int(value)]))),
      fbx.node('Creator', ['Lowpo']),
      fbx.node('SceneInfo', [fbx.className('GlobalInfo', 'SceneInfo'), 'UserData'], [
        fbx.node('Type', ['UserData']),
        fbx.node('Version', [fbx.int(100)]),
        fbx.node('MetaData', [], [fbx.node('Version', [fbx.int(100)]), ...['Title', 'Subject', 'Author', 'Keywords', 'Revision', 'Comment'].map((key) => fbx.node(key, ['']))]),
        properties(property('Original', 'Compound', '', ''), text('Original|ApplicationVendor', 'Lowpo'), text('Original|ApplicationName', 'Lowpo'), lowpoProperty(note)),
      ]),
    ]),
    // The id and the time belong to the bytes at the end of the file, which the SDK checks.
    fbx.node('FileId', [fbx.raw(Uint8Array.from([0x28, 0xb3, 0x2a, 0xeb, 0xb6, 0x24, 0xcc, 0xc2, 0xbf, 0xc8, 0xb0, 0x2a, 0xa9, 0x2b, 0xfc, 0xf1]))]),
    fbx.node('CreationTime', ['1970-01-01 10:00:00:000']),
    fbx.node('Creator', ['Lowpo']),
    fbx.node('GlobalSettings', [], [
      fbx.node('Version', [fbx.int(1000)]),
      properties(
        whole('UpAxis', 1),
        whole('UpAxisSign', 1),
        whole('FrontAxis', 2),
        whole('FrontAxisSign', 1),
        whole('CoordAxis', 0),
        whole('CoordAxisSign', 1),
        whole('OriginalUpAxis', 1),
        whole('OriginalUpAxisSign', 1),
        property('UnitScaleFactor', 'double', 'Number', '', fbx.double(100)),
        property('OriginalUnitScaleFactor', 'double', 'Number', '', fbx.double(100)),
        property('AmbientColor', 'ColorRGB', 'Color', '', ...vector([0, 0, 0])),
        text('DefaultCamera', 'Producer Perspective'),
        property('TimeMode', 'enum', '', '', fbx.int(mode)),
        property('TimeSpanStart', 'KTime', 'Time', '', fbx.long(0)),
        property('TimeSpanStop', 'KTime', 'Time', '', fbx.long(Number(end > 0n ? end : ticks(1)))),
        property('CustomFrameRate', 'double', 'Number', '', fbx.double(mode === 14 ? fps : -1)),
      ),
    ]),
    fbx.node('Documents', [], [
      fbx.node('Count', [fbx.int(1)]),
      fbx.node('Document', [fbx.long(999_999), '', 'Scene'], [properties(property('SourceObject', 'object', '', ''), text('ActiveAnimStackName', takes[0]?.name ?? '')), fbx.node('RootNode', [fbx.long(0)])]),
    ]),
    fbx.node('References'),
    fbx.node('Definitions', [], [
      fbx.node('Version', [fbx.int(100)]),
      fbx.node('Count', [fbx.int([...counts.values()].reduce((a, b) => a + b, 0))]),
      ...[...counts].map(([type, count]) => fbx.node('ObjectType', [type], [fbx.node('Count', [fbx.int(count)])])),
    ]),
    fbx.node('Objects', [], objects),
    fbx.node('Connections', [], scene.connections),
    fbx.node('Takes', [], [
      fbx.node('Current', [takes[0]?.name ?? '']),
      ...takes.map((take) =>
        fbx.node('Take', [take.name], [
          fbx.node('FileName', [`${sanitizeFileName(take.name, 'take')}.tak`]),
          fbx.node('LocalTime', [fbx.long(Number(take.start)), fbx.long(Number(take.end))]),
          fbx.node('ReferenceTime', [fbx.long(Number(take.start)), fbx.long(Number(take.end))]),
        ]),
      ),
    ]),
  ];
}
