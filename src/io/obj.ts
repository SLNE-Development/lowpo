// Wavefront OBJ (+ MTL). Hand-written: polygons stay polygons and UVs stay per face corner, which
// three's OBJ classes would turn into triangle soup.
import { ANCHOR_META, anchorsOf } from '../core/anchors';
import { parentOf } from '../core/hierarchy';
import { defaultMaterial, materialAlpha } from '../core/materials';
import { cornerNormals, needsCornerNormals, vertexNormals } from '../core/mesh/normals';
import { faceNormal } from '../core/mesh/polymesh';
import { libraryNames, parseMtl, type SideFile } from '../core/mtl';
import type { DocState, ExportResult, ImportedScene, Material, PolyMesh, Texture, TextureSlot, Vec3 } from '../core/types';
import { FileError, fromBase64 } from './bytes';
import { imageSize, sniffImage } from './imageInfo';
import type { ImageOps } from './imageOps';
import { sanitizeFileName, uniqueFileName } from './names';
import { fallbackMaterial, hexToRgb, worldMesh, type ExportItem } from './scene';

/** Up to six decimals (a micrometre), without trailing zeros or "-0". */
const num = (x: number) => String(Number(x.toFixed(6)) || 0);

const oneLine = (text: string) => text.replace(/\s+/g, ' ').trim();

const EXTENSIONS: Record<Texture['mimeType'], string> = { 'image/png': '.png', 'image/jpeg': '.jpg', 'image/webp': '.webp' };

/** MTL statement per texture slot. `map_Pr` / `map_Pm` are the PBR extension Blender and others read. */
const MAP_STATEMENTS: Record<TextureSlot, string> = {
  baseColor: 'map_Kd',
  roughness: 'map_Pr',
  metallic: 'map_Pm',
  emissive: 'map_Ke',
  occlusion: 'map_Ka',
  normal: 'map_Bump',
};

/** An anchor in world space, as it is noted in a comment: `# lowpo:anchor {"name":…,"object":…,"position":…,"rotation":…,"size":…}`. */
export interface ObjAnchor {
  name: string;
  /** The object it belongs to. */
  object?: string;
  position: Vec3;
  /** Euler XYZ in degrees. */
  rotation: Vec3;
  size: number;
}

/** The visible anchors of a document (limited to those with an id in `ids` or on such an object). */
export function objAnchors(source: DocState, ids?: readonly string[]): ObjAnchor[] {
  const only = ids ? new Set(ids) : null;
  return anchorsOf(source).flatMap((anchor) => {
    const parent = parentOf(source, anchor.id);
    if (!anchor.visible || (only && !only.has(anchor.id) && !(parent && only.has(parent.id)))) return [];
    const { position, rotation } = anchor.transform;
    const rounded = (v: Vec3) => v.map((x) => Number(num(x))) as unknown as Vec3;
    return [{ name: anchor.name, ...(parent ? { object: parent.name } : {}), position: rounded(position), rotation: rounded(rotation), size: anchor.empty!.size }];
  });
}

/** An anchor comment read back, or null if it is not a usable one. */
function readAnchor(text: string): ObjAnchor | null {
  const isVec3 = (v: unknown): v is Vec3 => Array.isArray(v) && v.length === 3 && v.every(Number.isFinite);
  try {
    const { name, object, position, rotation, size } = JSON.parse(text) as Record<string, unknown>;
    if (typeof name !== 'string' || name === '' || !isVec3(position) || !isVec3(rotation)) return null;
    return { name, ...(typeof object === 'string' ? { object } : {}), position, rotation, size: typeof size === 'number' && size > 0 && Number.isFinite(size) ? size : 0.1 };
  } catch {
    return null;
  }
}

/**
 * Writes all items into one OBJ in world space (OBJ has no transforms). `name` is the file name without
 * extension; the material library and the texture images are named after it. Anchors have no counterpart; they are
 * noted in comments.
 */
export async function writeObj(
  state: DocState,
  items: readonly ExportItem[],
  name: string,
  ops: ImageOps,
  anchors: readonly ObjAnchor[] = [],
): Promise<Required<Pick<ExportResult, 'text' | 'mtl' | 'mtlName' | 'files'>>> {
  const stem = sanitizeFileName(name, 'model');
  const mtlName = `${stem}.mtl`;
  const out: string[] = ['# Lowpo OBJ export. Y up, meters.', `mtllib ${mtlName}`, ...anchors.map((anchor) => `# lowpo:anchor ${JSON.stringify(anchor)}`)];

  const materialNames = new Map<Material, string>();
  const noted = new Set<Material>();
  const takenMaterials = new Set<string>();
  const nameOf = (material: Material) => {
    let known = materialNames.get(material);
    if (!known) {
      known = uniqueFileName(takenMaterials, sanitizeFileName(material.name, 'material'));
      materialNames.set(material, known);
    }
    return known;
  };

  // OBJ indices count through the whole file, starting at 1.
  let vBase = 1;
  let vtBase = 1;
  let vnBase = 1;
  for (const [n, item] of items.entries()) {
    const mesh = worldMesh(item);
    // An object with several materials is several items in a row (see `collectItems`).
    if (item.id !== items[n - 1]?.id) out.push(`o ${oneLine(item.name) || 'object'}`);
    const p = mesh.positions;
    for (let i = 0; i < p.length; i += 3) out.push(`v ${num(p[i])} ${num(p[i + 1])} ${num(p[i + 2])}`);

    // Texture coordinates and normals are shared where their written values are equal.
    const vtIndex = new Map<string, number>();
    const vnIndex = new Map<string, number>();
    const vtLines: string[] = [];
    const vnLines: string[] = [];
    const intern = (index: Map<string, number>, lines: string[], line: string) => {
      let i = index.get(line);
      if (i === undefined) {
        i = lines.length;
        index.set(line, i);
        lines.push(line);
      }
      return i;
    };
    // Smooth normals are per vertex, or per corner group where sharp edges or an angle split them (the
    // angle is tested on the world-space mesh here, the viewport uses the local one: they differ under
    // non-uniform scale, as plain smooth normals already do).
    const grouped = needsCornerNormals(mesh, item.shading) ? cornerNormals(mesh, item.shading) : null;
    const smoothNormals = item.shading.smooth && !grouped ? vertexNormals(mesh) : null;
    let cornerStart = 0;
    const faceLines = mesh.faces.map((face, f) => {
      const flat = smoothNormals || grouped ? null : faceNormal(mesh, face);
      const flatIndex = flat && intern(vnIndex, vnLines, `vn ${num(flat[0])} ${num(flat[1])} ${num(flat[2])}`);
      const uv = mesh.uvs?.[f];
      const start = cornerStart;
      cornerStart += face.length;
      const corners = face.map((v, c) => {
        const vt = uv ? String(vtBase + intern(vtIndex, vtLines, `vt ${num(uv[c * 2])} ${num(uv[c * 2 + 1])}`)) : '';
        let vn = flatIndex;
        if (vn === null) {
          const [x, y, z] = grouped
            ? [grouped.normals[grouped.corner[start + c] * 3], grouped.normals[grouped.corner[start + c] * 3 + 1], grouped.normals[grouped.corner[start + c] * 3 + 2]]
            : [smoothNormals![v * 3], smoothNormals![v * 3 + 1], smoothNormals![v * 3 + 2]];
          vn = intern(vnIndex, vnLines, `vn ${num(x)} ${num(y)} ${num(z)}`);
        }
        return `${vBase + v}/${vt}/${vnBase + vn}`;
      });
      return `f ${corners.join(' ')}`;
    });
    // No spreads: a large mesh has more lines than a call can take arguments.
    for (const line of vtLines) out.push(line);
    for (const line of vnLines) out.push(line);
    // Material names lose their spaces in OBJ; this comment keeps the real name for Lowpo's importer.
    // Likewise the stand-in for "no material" is marked, so that it does not come back as a material.
    if (!noted.has(item.material) && (item.material === fallbackMaterial || nameOf(item.material) !== item.material.name)) {
      noted.add(item.material);
      out.push(item.material === fallbackMaterial ? `# lowpo:no-material ${nameOf(item.material)}` : `# lowpo:material ${nameOf(item.material)} ${oneLine(item.material.name)}`);
    }
    out.push(`usemtl ${nameOf(item.material)}`, `s ${item.shading.smooth ? '1' : 'off'}`);
    for (const line of faceLines) out.push(line);
    vBase += p.length / 3;
    vtBase += vtLines.length;
    vnBase += vnLines.length;
  }

  // --- Material library and the images it refers to ----------------------------------------------
  const files: { name: string; base64: string }[] = [];
  const takenFiles = new Set<string>([`${stem}.obj`.toLowerCase(), mtlName.toLowerCase()]);
  const fileOf = new Map<string, string>();
  const imageStem = (texture: Texture) => `${stem}_${sanitizeFileName(texture.name.replace(/\.(png|jpe?g|webp)$/i, ''), 'texture')}`;
  const imageFile = (texture: Texture) => {
    let file = fileOf.get(texture.id);
    if (!file) {
      file = uniqueFileName(takenFiles, imageStem(texture), EXTENSIONS[texture.mimeType]);
      fileOf.set(texture.id, file);
      files.push({ name: file, base64: texture.data });
    }
    return file;
  };
  // One image per texture and threshold (null: the alpha as it is): a cutout bakes its cutoff into it.
  const alphaFileOf = new Map<string, string | null>();
  const alphaFile = async (texture: Texture, threshold: number | null) => {
    // JPEG has no alpha.
    if (texture.mimeType === 'image/jpeg') return null;
    const key = `${texture.id}:${threshold}`;
    let file = alphaFileOf.get(key);
    if (file === undefined) {
      const image = await ops.alphaMap(texture, threshold);
      file = image && uniqueFileName(takenFiles, `${imageStem(texture)}_alpha`, '.png');
      if (image) files.push({ name: file!, base64: image.data });
      alphaFileOf.set(key, file);
    }
    return file;
  };
  const mtl: string[] = ['# Lowpo MTL export. Colours are sRGB; Pr / Pm / map_Pr / map_Pm are the PBR extension.'];
  for (const [material, mtlMaterial] of materialNames) {
    const emissive = hexToRgb(material.emissive).map((c) => num(c * material.emissiveStrength));
    // OBJ knows no cutoff: a cutout is baked into its alpha image and is otherwise all there or gone.
    const alpha = materialAlpha(material);
    const opacity = alpha.mode === 'blend' ? alpha.opacity : alpha.hidden ? 0 : 1;
    mtl.push(
      '',
      `newmtl ${mtlMaterial}`,
      `Kd ${hexToRgb(material.baseColor).map(num).join(' ')}`,
      'Ks 0.5 0.5 0.5',
      // The classic specular exponent, for readers that do not know Pr.
      `Ns ${num((1 - material.roughness) ** 2 * 1000)}`,
      `Ke ${emissive.join(' ')}`,
      `d ${num(opacity)}`,
      `illum ${material.metallic > 0 ? 3 : 2}`,
      `Pr ${num(material.roughness)}`,
      `Pm ${num(material.metallic)}`,
    );
    for (const slot of Object.keys(MAP_STATEMENTS) as TextureSlot[]) {
      const id = material.maps[slot];
      const texture = id !== undefined ? state.textures[id] : undefined;
      if (!texture) continue;
      const options = slot === 'normal' ? `-bm ${num(material.normalScale)} ` : '';
      mtl.push(`${MAP_STATEMENTS[slot]} ${options}${imageFile(texture)}`);
    }
    const baseColorId = material.maps.baseColor;
    const baseColor = baseColorId !== undefined ? state.textures[baseColorId] : undefined;
    // A threshold of 0 shows everything, and nothing is left of a hidden cutout.
    if (baseColor && (alpha.mode === 'blend' || (alpha.threshold > 0 && !alpha.hidden))) {
      // Readers take the luminance of `map_d`, not an alpha channel, hence an image of its own.
      const file = await alphaFile(baseColor, alpha.mode === 'blend' ? null : alpha.threshold);
      if (file) mtl.push(`map_d ${file}`);
    }
  }

  return { text: out.join('\n') + '\n', mtl: mtl.join('\n') + '\n', mtlName, files };
}

interface Part {
  name: string;
  material: string | null;
  smooth: boolean;
  positions: number[];
  /** Vertex index in the file → index in `positions` / 3. */
  local: Map<number, number>;
  faces: number[][];
  uvs: number[][];
  /** False as soon as one face has a corner without a texture coordinate. */
  hasUvs: boolean;
}

/**
 * Reads an OBJ file: one object per `o` / `g` section and material. Polygons and per-corner UVs are kept.
 * The material library and its images are separate files (`files`, see core/mtl.ts); a material that is in none
 * of them comes in by name only (default values), which keeps the assignment.
 */
export function parseObj(text: string, fallbackName: string, files: readonly SideFile[] = []): ImportedScene {
  const v: number[] = [];
  const vt: number[] = [];
  const parts = new Map<string, Part>();
  const realNames = new Map<string, string>();
  const noMaterial = new Set<string>();
  const anchors: ObjAnchor[] = [];
  const warnings: string[] = [];
  let objectName = fallbackName;
  let materialName: string | null = null;
  let smooth = false;
  let part: Part | null = null;
  let faceLines = 0;

  const currentPart = () => {
    if (part) return part;
    const key = `${objectName}\u0000${materialName ?? ''}`;
    part = parts.get(key) ?? null;
    if (!part) {
      part = { name: objectName, material: materialName, smooth: false, positions: [], local: new Map(), faces: [], uvs: [], hasUvs: true };
      parts.set(key, part);
    }
    return part;
  };

  let lineStart = 0;
  let linesRead = 0;
  const readLine = () => {
    let lineEnd = text.indexOf('\n', lineStart);
    if (lineEnd === -1) lineEnd = text.length;
    const line = text.slice(lineStart, lineEnd).trim();
    lineStart = lineEnd + 1;
    linesRead++;
    return line;
  };
  while (lineStart < text.length) {
    let line = readLine();
    // The line the statement starts on, for error messages.
    const lineNumber = linesRead;
    // A trailing backslash continues the statement. Comments and names may just end in one.
    if (!/^(#|(o|g|usemtl)\s)/.test(line)) {
      if (line.endsWith('\\')) {
        // Joined once at the end: appending line by line takes quadratic time.
        const pieces: string[] = [];
        while (line.endsWith('\\')) {
          pieces.push(line.slice(0, -1));
          line = lineStart < text.length ? readLine() : '';
        }
        pieces.push(line);
        line = pieces.join(' ').trim();
      }
    }
    if (line.startsWith('# lowpo:material ')) {
      // Written by Lowpo's exporter: the material's real name for the space-free one in `usemtl`.
      const [written, ...real] = line.slice('# lowpo:material '.length).trim().split(/\s+/);
      if (written && real.length > 0) realNames.set(written, real.join(' '));
      continue;
    }
    if (line.startsWith('# lowpo:no-material ')) {
      noMaterial.add(line.slice('# lowpo:no-material '.length).trim());
      continue;
    }
    if (line.startsWith('# lowpo:anchor ')) {
      const anchor = readAnchor(line.slice('# lowpo:anchor '.length));
      if (anchor) anchors.push(anchor);
      continue;
    }
    if (line === '' || line[0] === '#') continue;
    const space = line.search(/\s/);
    const keyword = space === -1 ? line : line.slice(0, space);
    const rest = space === -1 ? '' : line.slice(space + 1).trim();
    switch (keyword) {
      case 'v':
      case 'vt': {
        const values = rest.split(/\s+/).map(Number);
        const count = keyword === 'v' ? 3 : 2;
        // A texture coordinate may have only u.
        if (keyword === 'vt' && values.length === 1) values.push(0);
        if (values.length < count || values.slice(0, count).some((n) => !Number.isFinite(n))) {
          throw new FileError(`Invalid OBJ file: line ${lineNumber} is not a valid "${keyword}" statement`);
        }
        (keyword === 'v' ? v : vt).push(...values.slice(0, count));
        break;
      }
      case 'f': {
        faceLines++;
        const target = currentPart();
        const face: number[] = [];
        const uv: number[] = [];
        let cornerHasUv = true;
        for (const corner of rest.split(/\s+/)) {
          const [vText, vtText] = corner.split('/');
          let vi = parseInt(vText, 10);
          // Negative indices count back from the last vertex read so far.
          vi = vi < 0 ? v.length / 3 + vi : vi - 1;
          if (!Number.isInteger(vi) || vi < 0 || vi >= v.length / 3) {
            throw new FileError(`Invalid OBJ file: the face in line ${lineNumber} refers to a vertex that does not exist`);
          }
          let index = target.local.get(vi);
          if (index === undefined) {
            index = target.positions.length / 3;
            target.local.set(vi, index);
            target.positions.push(v[vi * 3], v[vi * 3 + 1], v[vi * 3 + 2]);
          }
          // Skip a corner that repeats the previous vertex.
          if (face[face.length - 1] === index) continue;
          face.push(index);
          let ti = vtText ? parseInt(vtText, 10) : NaN;
          ti = ti < 0 ? vt.length / 2 + ti : ti - 1;
          if (Number.isInteger(ti) && ti >= 0 && ti < vt.length / 2) uv.push(vt[ti * 2], vt[ti * 2 + 1]);
          else cornerHasUv = false;
        }
        if (face.length > 1 && face[0] === face[face.length - 1]) {
          face.pop();
          uv.length = Math.min(uv.length, face.length * 2);
        }
        if (face.length < 3 || new Set(face).size !== face.length) break;
        target.faces.push(face);
        target.uvs.push(uv);
        if (!cornerHasUv) target.hasUvs = false;
        if (smooth) target.smooth = true;
        break;
      }
      case 'o':
      case 'g':
        objectName = rest || fallbackName;
        part = null;
        break;
      case 'usemtl':
        materialName = rest || null;
        part = null;
        break;
      case 's':
        smooth = rest !== 'off' && rest !== '0' && rest !== '';
        break;
      case 'mtllib':
        for (const library of libraryNames(`mtllib ${rest}`)) {
          if (files.some((file) => file.name === library)) continue;
          warnings.push(`The materials of this OBJ are in the separate file "${library}", which was not found or not given. Materials were created by name with default values; textures were not imported.`);
        }
        break;
      default:
        break;
    }
  }
  if (v.length === 0) throw new FileError('Invalid OBJ file: it contains no vertices');
  if (faceLines === 0) throw new FileError('The OBJ file contains no faces (only points or lines), so there is nothing to import');

  const scene: ImportedScene = { objects: [], groups: [], materials: [], textures: [], warnings };
  const materialIndex = new Map<string, number>();
  const objectIndex = new Map<string, number>();
  const library = new Map(files.filter((file) => /\.mtl$/i.test(file.name)).flatMap((file) => parseMtl(new TextDecoder().decode(fromBase64(file.base64)))).map((m) => [m.name, m]));
  const textureIndex = new Map<string, number | null>();
  /** The image as a texture of the scene, once per file; null if it cannot be used. */
  const textureOf = (name: string): number | null => {
    let index = textureIndex.get(name);
    if (index === undefined) {
      const file = files.find((f) => f.name === name);
      const bytes = file && fromBase64(file.base64);
      const mimeType = bytes && sniffImage(bytes);
      const size = bytes && imageSize(bytes);
      index = file && mimeType && size ? scene.textures.push({ name: name.replace(/^.*[\\/]/, ''), mimeType, data: file.base64, ...size }) - 1 : null;
      if (index === null) warnings.push(`The image "${name}" was ${file ? 'not imported: it is not a PNG, JPEG or WebP file' : 'not found or is not a PNG, JPEG or WebP file'}`);
      textureIndex.set(name, index);
    }
    return index;
  };
  const materialNamed = (written: string): ImportedScene['materials'][number] => {
    const name = realNames.get(written) ?? written;
    const known = library.get(written);
    if (!known) return { ...defaultMaterial, name, maps: {}, nameOnly: true };
    const maps: Partial<Record<TextureSlot, number>> = {};
    for (const [slot, file] of Object.entries(known.maps) as [TextureSlot, string][]) {
      const index = textureOf(file);
      if (index !== null) maps[slot] = index;
    }
    // Lowpo writes the alpha of an image a second time, for readers that take no alpha channel; the image itself has it.
    if (known.alphaImage && (maps.baseColor === undefined || scene.textures[maps.baseColor].mimeType === 'image/jpeg')) {
      warnings.push(`The transparency image "${known.alphaImage}" of the material "${name}" was not merged into its base colour image, which has no alpha channel`);
    }
    return { ...known.values, name, maps };
  };
  for (const p of parts.values()) {
    if (p.faces.length === 0) continue;
    let material: number | null = null;
    if (p.material !== null && !noMaterial.has(p.material)) {
      material = materialIndex.get(p.material) ?? scene.materials.push(materialNamed(p.material)) - 1;
      materialIndex.set(p.material, material);
    }
    const mesh: PolyMesh = p.hasUvs ? { positions: p.positions, faces: p.faces, uvs: p.uvs } : { positions: p.positions, faces: p.faces };
    if (!objectIndex.has(p.name)) objectIndex.set(p.name, objectIndex.size);
    scene.objects.push({
      name: p.name,
      part: objectIndex.get(p.name)!,
      mesh,
      transform: { position: [0, 0, 0], rotation: [0, 0, 0], scale: [1, 1, 1] },
      smooth: p.smooth,
      material,
      group: null,
    });
  }
  for (const { name, object, position, rotation, size } of anchors) {
    // Without its object (renamed, or left out by another application) it is an anchor of its own.
    const index = object === undefined ? -1 : scene.objects.findIndex((o) => !o.empty && o.name === oneLine(object));
    if (index >= 0) scene.objects[index].key ??= `object${index}`;
    scene.objects.push({
      name,
      mesh: { positions: [], faces: [] },
      transform: { position, rotation, scale: [1, 1, 1] },
      smooth: false,
      material: null,
      group: null,
      empty: { display: 'axes', size },
      meta: { [ANCHOR_META]: true },
      ...(index >= 0 ? { parentKey: scene.objects[index].key } : {}),
    });
  }
  return scene;
}
