// The three.js side of a snapshot: buffers and materials for a model soup and what is laid over it.
import {
  BackSide,
  BufferAttribute,
  BufferGeometry,
  ClampToEdgeWrapping,
  Color,
  DataTexture,
  DoubleSide,
  FrontSide,
  GLSL3,
  LineBasicMaterial,
  LineSegments,
  Mesh,
  MeshBasicMaterial,
  MeshStandardMaterial,
  NearestFilter,
  NoColorSpace,
  Plane,
  RepeatWrapping,
  Scene,
  ShaderMaterial,
  SRGBColorSpace,
  Texture as ThreeTexture,
  Vector3,
  type Material as ThreeMaterial,
} from 'three';
import { figureMeshes } from '../core/capture/dimensions';
import { FACING, type HeatmapColors } from '../core/capture/heatmap';
import type { SectionCap } from '../core/capture/section';
import type { SectionPlane, SnapshotMark, SnapshotOptions } from '../core/capture/service';
import type { ModelSoup, SoupSurface } from '../core/capture/soup';
import { alphaTestFor, materialAlpha } from '../core/materials';
import { triangulate } from '../core/mesh/polymesh';
import type { Texture, TextureSlot, Vec3 } from '../core/types';
import { fromBase64 } from '../io/bytes';

const CLAY = '#b9b6ae';
const RED = '#e0201b';
const CUT = '#e39a3b';

const SLOTS: Record<TextureSlot, 'map' | 'normalMap' | 'roughnessMap' | 'metalnessMap' | 'emissiveMap' | 'aoMap'> = {
  baseColor: 'map',
  normal: 'normalMap',
  roughness: 'roughnessMap',
  metallic: 'metalnessMap',
  emissive: 'emissiveMap',
  occlusion: 'aoMap',
};

/** Everything made for one snapshot, freed together. */
export class Disposables {
  private readonly list: { dispose(): void }[] = [];
  add<T extends { dispose(): void }>(item: T): T {
    this.list.push(item);
    return item;
  }
  dispose(): void {
    for (const item of this.list.splice(0)) item.dispose();
  }
}

/** Decodes each texture of the document once per way it is used. */
export class TextureLoader {
  private readonly loaded = new Map<string, Promise<ThreeTexture | null>>();
  readonly failed = new Set<string>();

  constructor(private readonly bin: Disposables) {}

  load(source: Texture | undefined, srgb: boolean, pixelated: boolean): Promise<ThreeTexture | null> {
    if (!source) return Promise.resolve(null);
    const key = `${source.id}:${srgb}:${pixelated}`;
    let result = this.loaded.get(key);
    if (!result) {
      result = createImageBitmap(new Blob([fromBase64(source.data)], { type: source.mimeType }), { imageOrientation: 'flipY', premultiplyAlpha: 'none', colorSpaceConversion: 'none' }).then(
        (bitmap) => {
          this.bin.add({ dispose: () => bitmap.close() });
          const texture = this.bin.add(new ThreeTexture(bitmap));
          texture.flipY = false;
          texture.wrapS = texture.wrapT = pixelated ? ClampToEdgeWrapping : RepeatWrapping;
          if (pixelated) {
            texture.magFilter = texture.minFilter = NearestFilter;
            texture.generateMipmaps = false;
          } else texture.anisotropy = 8;
          texture.colorSpace = srgb ? SRGBColorSpace : NoColorSpace;
          texture.needsUpdate = true;
          return texture;
        },
        () => {
          this.failed.add(source.name);
          return null;
        },
      );
      this.loaded.set(key, result);
    }
    return result;
  }
}

interface SurfaceGroup {
  surface: number;
  /** Whether its triangles have UVs; without them no texture is shown, as in the viewport. */
  textured: boolean;
  start: number;
  count: number;
}

/** The triangles sorted by surface, one group of the geometry for each (two if only some of its triangles have UVs). */
function surfaceOrder(soup: ModelSoup): { order: Uint32Array; groups: SurfaceGroup[] } {
  const keyOf = (t: number) => soup.surface[t] * 2 + soup.hasUv[t];
  const counts = new Uint32Array(soup.surfaces.length * 2);
  for (let t = 0; t < soup.count; t++) counts[keyOf(t)]++;
  const starts = new Uint32Array(counts.length);
  const groups: SurfaceGroup[] = [];
  let at = 0;
  counts.forEach((count, key) => {
    starts[key] = at;
    if (count) groups.push({ surface: key >> 1, textured: (key & 1) === 1, start: at, count });
    at += count;
  });
  const order = new Uint32Array(soup.count);
  for (let t = 0; t < soup.count; t++) order[starts[keyOf(t)]++] = t;
  return { order, groups };
}

function arranged(source: Float32Array, size: number, order: Uint32Array): Float32Array {
  const out = new Float32Array(order.length * size);
  order.forEach((t, i) => out.set(source.subarray(t * size, (t + 1) * size), i * size));
  return out;
}

const lineGeometry = (positions: Float32Array) => new BufferGeometry().setAttribute('position', new BufferAttribute(positions, 3));

/** Light on a colour of a legend: enough to see the shape, not enough to change which colour it is. */
function shade(normals: Float32Array, i: number): number {
  return 0.86 + 0.14 * (normals[i] * 0.36 + normals[i + 1] * 0.8 + normals[i + 2] * 0.48);
}

export interface SnapshotLayers {
  soup: ModelSoup;
  options: SnapshotOptions;
  heatmap: HeatmapColors | null;
  cap: SectionCap | null;
  figure: Vec3 | null;
}

/** The scene without its lights. */
export async function buildScene({ soup, options, heatmap, cap, figure }: SnapshotLayers, bin: Disposables): Promise<{ scene: Scene; failedTextures: string[] }> {
  const scene = new Scene();
  const clip = options.section ? [clippingPlane(options.section)] : null;
  const culling = options.culling ?? 'none';
  // Red back faces are drawn apart.
  const side = culling === 'none' ? DoubleSide : FrontSide;
  // Pushed back a little where edges lie on top. Only then: at an outline it lets a back face shine through by a hair.
  const push = options.edges ? 1 : 0;
  const surfaceBase = { side, clippingPlanes: clip, polygonOffset: true, polygonOffsetFactor: push, polygonOffsetUnits: push } as const;
  // Backs a little further than the surfaces: a front face at the same place wins, as on a sheet with two sides.
  const backBase = { ...surfaceBase, side: BackSide, polygonOffsetFactor: push * 1.5, polygonOffsetUnits: 4 } as const;
  const textures = new TextureLoader(bin);

  if (options.shading !== 'wireframe' && soup.count > 0) {
    const { order, groups } = surfaceOrder(soup);
    const geometry = bin.add(new BufferGeometry());
    geometry.setAttribute('position', new BufferAttribute(arranged(soup.positions, 9, order), 3));
    const normals = arranged(soup.normals, 9, order);
    geometry.setAttribute('normal', new BufferAttribute(normals, 3));
    let materials: ThreeMaterial | ThreeMaterial[];
    if (heatmap) {
      const colors = new Uint8Array(order.length * 9);
      order.forEach((t, i) => {
        for (let c = 0; c < 9; c += 3) {
          const light = shade(normals, i * 9 + c);
          for (let k = 0; k < 3; k++) colors[i * 9 + c + k] = heatmap.colors[t * 3 + k] * light;
        }
      });
      // Vertex colours are taken as they are and written as they are: the legend shows the same values.
      geometry.setAttribute('color', new BufferAttribute(srgbToLinear(colors), 3));
      if (options.heatmap === 'facing') {
        materials = bin.add(new MeshBasicMaterial({ ...surfaceBase, vertexColors: true, color: FACING.front, side: FrontSide }));
        if (culling !== 'back') scene.add(new Mesh(geometry, bin.add(new MeshBasicMaterial({ ...backBase, vertexColors: true, color: FACING.back }))));
      } else materials = bin.add(new MeshBasicMaterial({ ...surfaceBase, vertexColors: true }));
    } else {
      geometry.setAttribute('uv', new BufferAttribute(arranged(soup.uvs, 6, order), 2));
      if (options.shading === 'solid') materials = bin.add(new MeshStandardMaterial({ ...surfaceBase, color: CLAY, roughness: 0.85 }));
      else {
        materials = [];
        for (const [index, group] of groups.entries()) {
          materials.push(bin.add(await surfaceMaterial(soup, soup.surfaces[group.surface], group.textured, surfaceBase, textures)));
          geometry.addGroup(group.start * 3, group.count * 3, index);
        }
      }
    }
    scene.add(new Mesh(geometry, materials));
    if (culling === 'red' && options.heatmap !== 'facing') {
      const backs = new Mesh(geometry, bin.add(new MeshStandardMaterial({ ...backBase, color: RED, emissive: RED, emissiveIntensity: 0.45, roughness: 1 })));
      scene.add(backs);
      // One material for all: groups would look for a list.
      if (geometry.groups.length) backs.material = geometry.groups.map(() => backs.material) as never;
    }
  }

  if ((options.edges || options.shading === 'wireframe') && soup.edges.length) {
    const alone = options.shading === 'wireframe';
    const material = bin.add(new LineBasicMaterial({ color: '#12171a', transparent: !alone, opacity: alone ? 1 : 0.75, clippingPlanes: clip }));
    scene.add(new LineSegments(bin.add(lineGeometry(soup.edges)), material));
  }

  if (cap) {
    if (cap.triangles.length) {
      const geometry = bin.add(new BufferGeometry().setAttribute('position', new BufferAttribute(cap.triangles, 3)));
      scene.add(new Mesh(geometry, bin.add(new MeshBasicMaterial({ color: CUT, side: DoubleSide, polygonOffset: true, polygonOffsetFactor: 1, polygonOffsetUnits: 1 }))));
    }
    if (cap.lines.length) scene.add(new LineSegments(bin.add(lineGeometry(cap.lines)), bin.add(new LineBasicMaterial({ color: '#5a2c06' }))));
  }

  for (const mark of options.marks ?? []) addMark(scene, mark, clip, bin);

  if (figure) {
    const material = bin.add(new MeshStandardMaterial({ color: '#d9822b', roughness: 0.9 }));
    for (const mesh of figureMeshes()) {
      const triangles = triangulate(mesh, true);
      const geometry = bin.add(new BufferGeometry());
      geometry.setAttribute('position', new BufferAttribute(new Float32Array(triangles.positions), 3));
      geometry.setAttribute('normal', new BufferAttribute(new Float32Array(triangles.normals), 3));
      const part = new Mesh(geometry, material);
      part.position.set(...figure);
      scene.add(part);
    }
  }
  return { scene, failedTextures: [...textures.failed] };
}

function clippingPlane(section: SectionPlane): Plane {
  // three keeps the side the plane's normal points to.
  return new Plane().setFromNormalAndCoplanarPoint(new Vector3(...section.normal).normalize().negate(), new Vector3(...section.point));
}

function addMark(scene: Scene, mark: SnapshotMark, clip: Plane[] | null, bin: Disposables): void {
  const count = Math.floor(mark.triangles.length / 9) * 9;
  if (count === 0) return;
  const geometry = bin.add(new BufferGeometry().setAttribute('position', new BufferAttribute(new Float32Array(mark.triangles.slice(0, count)), 3)));
  const color = mark.color ?? RED;
  // First as a hint through everything, then solid where it can be seen.
  const hint = new Mesh(geometry, bin.add(new MeshBasicMaterial({ color, side: DoubleSide, transparent: true, opacity: 0.28, depthTest: false, depthWrite: false, clippingPlanes: clip })));
  const seen = new Mesh(geometry, bin.add(new MeshBasicMaterial({ color, side: DoubleSide, transparent: true, opacity: 0.85, depthWrite: false, polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -4, clippingPlanes: clip })));
  hint.renderOrder = 10;
  seen.renderOrder = 11;
  scene.add(hint, seen);
}

async function surfaceMaterial(soup: ModelSoup, surface: SoupSurface, textured: boolean, base: object, textures: TextureLoader): Promise<MeshStandardMaterial> {
  if (surface.texture) return new MeshStandardMaterial({ ...base, map: await textures.load(surface.texture, true, true), alphaTest: 0.1, roughness: 1 });
  const source = surface.material;
  if (!source) return new MeshStandardMaterial({ ...base, color: CLAY, roughness: 0.85 });
  const alpha = materialAlpha(source);
  const material = new MeshStandardMaterial({
    ...base,
    color: new Color(source.baseColor),
    metalness: source.metallic,
    roughness: source.roughness,
    emissive: new Color(source.emissive),
    emissiveIntensity: source.emissiveStrength,
    alphaTest: alpha.mode === 'mask' ? alphaTestFor(alpha.threshold) : 0,
    transparent: alpha.mode === 'blend',
    depthWrite: alpha.mode !== 'blend',
    opacity: alpha.mode === 'blend' ? alpha.opacity : 1,
    visible: !alpha.hidden,
  });
  material.normalScale.set(source.normalScale, source.normalScale);
  for (const slot of Object.keys(SLOTS) as TextureSlot[]) {
    const id = source.maps[slot];
    if (id === undefined || !textured) continue;
    material[SLOTS[slot]] = await textures.load(soup.textures[id], slot === 'baseColor' || slot === 'emissive', false);
  }
  return material;
}

const LINEAR = Float32Array.from({ length: 256 }, (_, i) => new Color().setRGB(i / 255, 0, 0, SRGBColorSpace).r);
const srgbToLinear = (bytes: Uint8Array) => Float32Array.from(bytes, (v) => LINEAR[v]);

/** Writes the number of the triangle and its plain colour at the same time, so both belong to the same fragment. */
function pickMaterial(map: ThreeTexture, color: Color, alphaTest: number, culled: boolean): ShaderMaterial {
  return new ShaderMaterial({
    glslVersion: GLSL3,
    side: culled ? FrontSide : DoubleSide,
    uniforms: { map: { value: map }, color: { value: color }, alphaTest: { value: alphaTest } },
    vertexShader: `
      in vec3 triangle;
      flat out vec3 vTriangle;
      out vec2 vUv;
      void main() {
        vTriangle = triangle;
        vUv = uv;
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
      }`,
    fragmentShader: `
      uniform sampler2D map;
      uniform vec3 color;
      uniform float alphaTest;
      flat in vec3 vTriangle;
      in vec2 vUv;
      layout(location = 0) out vec4 outTriangle;
      layout(location = 1) out vec4 outColor;
      void main() {
        vec4 texel = texture(map, vUv);
        if (alphaTest > 0.0 && texel.a <= alphaTest) discard;
        outTriangle = vec4(vTriangle, 1.0);
        outColor = vec4(texel.rgb * color, 1.0);
      }`,
  });
}

/** The scene of `pick`: see-through (blended) surfaces are left out, they do not write depth in a game either. */
export async function buildPickScene(soup: ModelSoup, culled: boolean, bin: Disposables): Promise<Scene> {
  const scene = new Scene();
  if (soup.count === 0) return scene;
  const { order, groups } = surfaceOrder(soup);
  const geometry = bin.add(new BufferGeometry());
  geometry.setAttribute('position', new BufferAttribute(arranged(soup.positions, 9, order), 3));
  geometry.setAttribute('uv', new BufferAttribute(arranged(soup.uvs, 6, order), 2));
  const triangle = new Uint8Array(order.length * 9);
  order.forEach((t, i) => {
    const id = t + 1;
    for (let c = 0; c < 9; c += 3) triangle.set([id & 255, (id >> 8) & 255, (id >> 16) & 255], i * 9 + c);
  });
  geometry.setAttribute('triangle', new BufferAttribute(triangle, 3, true));
  const white = bin.add(new DataTexture(new Uint8Array([255, 255, 255, 255]), 1, 1));
  white.needsUpdate = true;
  const textures = new TextureLoader(bin);
  const materials: ThreeMaterial[] = [];
  for (const [index, group] of groups.entries()) {
    const { material, texture } = soup.surfaces[group.surface];
    const alpha = material ? materialAlpha(material) : null;
    const image = texture ?? (group.textured && material?.maps.baseColor !== undefined ? soup.textures[material.maps.baseColor] : undefined);
    // The colours stay as they are stored: neither the image nor the tint is converted to linear light.
    const map = (await textures.load(image, false, texture !== undefined)) ?? white;
    const tint = texture ? new Color(1, 1, 1) : new Color().setStyle(material?.baseColor ?? CLAY, 'srgb-linear');
    const shader = bin.add(pickMaterial(map, tint, texture ? 0.1 : alpha?.mode === 'mask' ? alphaTestFor(alpha.threshold) : 0, culled));
    shader.visible = alpha?.mode !== 'blend' && !alpha?.hidden;
    materials.push(shader);
    geometry.addGroup(group.start * 3, group.count * 3, index);
  }
  const mesh = new Mesh(geometry, materials);
  mesh.frustumCulled = false;
  scene.add(mesh);
  return scene;
}
