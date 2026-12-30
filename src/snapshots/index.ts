// `services.snapshots`: pictures of document states drawn off-screen with a WebGL renderer of their own. Nothing waits
// for an animation frame, so it works in a hidden window; the viewport and the open tabs are not involved.
import { AmbientLight, Color, DirectionalLight, NoToneMapping, PerspectiveCamera, PMREMGenerator, WebGLRenderer, WebGLRenderTarget, type Texture } from 'three';
import { RoomEnvironment } from 'three/examples/jsm/environments/RoomEnvironment.js';
import { unionBounds } from '../core/bounds';
import { resolveViews, type Camera } from '../core/capture/cameras';
import { dimensionLines, figurePlace } from '../core/capture/dimensions';
import { explode } from '../core/capture/explode';
import { heatmapColors } from '../core/capture/heatmap';
import { sectionCap, unitNormal } from '../core/capture/section';
import type { IdPicture, SnapshotOptions, SnapshotPicture, SnapshotResult, SnapshotService, SnapshotView } from '../core/capture/service';
import { modelSoup } from '../core/capture/soup';
import { computeClipPlanes } from '../core/clipPlanes';
import { initModifiers } from '../core/modifiers/evaluate';
import { cameraBasis } from '../core/screenshotViews';
import type { DocState, Vec3 } from '../core/types';
import { drawDimensions, drawLegend } from './overlay';
import { buildPickScene, buildScene, Disposables } from './scene';
import { applyUnityLook, withGround } from './unityLook';

const BACKGROUND = '#a9b0b4';
const MAX_SIZE = 4096;

class Renderer {
  readonly canvas = document.createElement('canvas');
  readonly gl: WebGLRenderer;
  private environment: { texture: Texture; dispose(): void } | null = null;
  private lost = false;

  constructor() {
    this.canvas.addEventListener('webglcontextlost', (event) => {
      event.preventDefault();
      this.lost = true;
    });
    this.gl = new WebGLRenderer({ canvas: this.canvas, antialias: true, preserveDrawingBuffer: true, powerPreference: 'high-performance' });
    this.gl.setPixelRatio(1);
    this.gl.toneMapping = NoToneMapping;
    this.gl.localClippingEnabled = true;
  }

  get usable(): boolean {
    return !this.lost && !this.gl.getContext().isContextLost();
  }

  /** Soft light from all sides, which metals mirror. */
  surroundings(): Texture {
    if (!this.environment) {
      const generator = new PMREMGenerator(this.gl);
      const room = new RoomEnvironment();
      this.environment = generator.fromScene(room, 0.04);
      room.dispose();
      generator.dispose();
    }
    return this.environment.texture;
  }

  dispose(): void {
    this.environment?.dispose();
    this.gl.dispose();
    this.gl.forceContextLoss();
  }
}

let renderer: Renderer | null = null;

function acquire(): Renderer {
  if (renderer && !renderer.usable) {
    renderer.dispose();
    renderer = null;
  }
  return (renderer ??= new Renderer());
}

function checkGpu(r: Renderer): void {
  if (!r.usable) throw new Error('Drawing failed: the graphics card ran out of memory or was reset. Try a smaller picture (width / height).');
}

function checkSize(width: number, height: number): void {
  for (const v of [width, height]) if (!Number.isInteger(v) || v < 16 || v > MAX_SIZE) throw new Error(`A picture is 16 to ${MAX_SIZE} pixels wide and high, not ${width} x ${height}`);
}

function place(camera: PerspectiveCamera, from: Camera, aspect: number, near: number, far: number): void {
  camera.fov = from.fov;
  camera.aspect = aspect;
  camera.near = near;
  camera.far = far;
  camera.position.set(...from.position);
  camera.lookAt(...from.target);
  camera.updateProjectionMatrix();
  camera.updateMatrixWorld();
}

// One picture after another: they share the renderer.
let queue: Promise<unknown> = Promise.resolve();
function inTurn<T>(work: () => Promise<T>): Promise<T> {
  const result = queue.then(work);
  queue = result.catch(() => undefined);
  return result;
}

async function render(state: DocState, views: readonly SnapshotView[], options: SnapshotOptions): Promise<SnapshotResult> {
  const { width, height } = options;
  checkSize(width, height);
  await initModifiers();
  const whole = modelSoup(state, { hideIds: options.hideIds, onlyIds: options.onlyIds, edges: options.edges || options.shading === 'wireframe' });
  const warnings: string[] = [];
  let soup = whole;
  if (options.explode) {
    const exploded = explode(whole, options.explode.distance, options.explode.by);
    soup = exploded.soup;
    if (exploded.moved === 0 && whole.count > 0) warnings.push(`explode: nothing moved apart, the model has ${exploded.parts} part${exploded.parts === 1 ? '' : 's'} by "${options.explode.by}"${options.explode.by === 'pieces' ? '' : '; try by: "pieces"'}.`);
  }
  if (!soup.bounds) warnings.push('The model has no visible faces.');
  const heatmap = options.heatmap ? heatmapColors(whole, options.heatmap, options.heatmapRange) : null;
  const cap = options.section ? sectionCap(soup, options.section) : null;
  if (cap && cap.lines.length === 0) warnings.push('section: the plane does not cut the model.');
  if (cap && cap.openLines > 0) warnings.push(`section: ${cap.openLines} cut lines are not filled, the mesh is open there.`);

  const model = options.frame ?? soup.bounds ?? { min: [-1, -1, -1] as Vec3, max: [1, 1, 1] as Vec3 };
  const figure = options.figure ? figurePlace(soup.bounds ?? model) : null;
  const everything = unionBounds([soup.bounds, figure?.bounds ?? null, options.unity?.ground ? withGround(soup.bounds ?? model) : null]) ?? model;
  let frame = figure && !options.frame ? unionBounds([model, figure.bounds])! : model;
  if (options.dimensions) {
    // Room for the lines beside the model.
    const pad = Math.max(...frame.max.map((v, i) => v - frame.min[i])) * 0.05;
    frame = { min: frame.min.map((v) => v - pad) as Vec3, max: frame.max.map((v) => v + pad) as Vec3 };
  }
  // Rooms are looked for in the model as it stands, not in its pulled apart pieces.
  const { cameras, warnings: missing } = resolveViews(views, whole, { bounds: frame, aspect: width / height, fov: options.fov, eyeHeight: options.eyeHeight, insideViews: options.insideViews });
  warnings.push(...missing);
  if (options.section && cap?.lines.length) {
    const n = unitNormal(options.section.normal);
    const point = options.section.point;
    const hidden = cameras.filter(({ camera }) => camera.position.reduce((sum, v, i) => sum + (v - point[i]) * n[i], 0) <= 0);
    if (hidden.length) warnings.push(`section: ${hidden.map((c) => c.name).join(', ')} look${hidden.length === 1 ? 's' : ''} from the half that is kept, so the cut surface is not seen; turn the normal round or choose a view on its side.`);
  }

  const bin = new Disposables();
  const pictures: SnapshotPicture[] = [];
  let unity: ReturnType<typeof applyUnityLook> | null = null;
  try {
    const { scene, failedTextures } = await buildScene({ soup, options, heatmap, cap, figure: figure?.position ?? null }, bin);
    if (failedTextures.length) warnings.push(`Textures that could not be decoded: ${failedTextures.slice(0, 5).join(', ')}${failedTextures.length > 5 ? `, + ${failedTextures.length - 5} more` : ''}`);
    const r = acquire();
    // The main light comes over the photographer's left shoulder, so no view looks at an unlit side.
    const sun = new DirectionalLight('#ffffff', 1.35);
    if (options.unity) unity = applyUnityLook(r.gl, scene, soup.bounds ?? model, options.unity, options.background, bin);
    else {
      scene.background = new Color(options.background ?? BACKGROUND);
      scene.environment = r.surroundings();
      scene.environmentIntensity = 0.5;
      scene.add(new AmbientLight('#ffffff', 0.25), sun, sun.target);
    }
    r.gl.setSize(width, height, false);
    const sheet = document.createElement('canvas');
    sheet.width = width;
    sheet.height = height;
    const context = sheet.getContext('2d', { willReadFrequently: options.output === 'pixels' });
    if (!context) throw new Error('Could not create a canvas for the picture');
    const camera = new PerspectiveCamera();
    for (const { name, camera: view } of cameras) {
      const { back, right, up } = cameraBasis(view.position, view.target);
      const planes = computeClipPlanes({ position: view.position, forward: back.map((v) => -v) as Vec3, bounds: everything, focusDistance: Math.hypot(...view.position.map((v, i) => v - view.target[i])), reversed: false });
      place(camera, view, width / height, planes.near, planes.far);
      sun.position.set(...(back.map((v, i) => view.target[i] + v - right[i] * 0.55 + up[i] * 0.75) as Vec3));
      sun.target.position.set(...view.target);
      unity?.aim(camera);
      r.gl.render(scene, camera);
      checkGpu(r);
      context.drawImage(r.canvas, 0, 0);
      if (options.dimensions && soup.bounds) drawDimensions(context, dimensionLines(soup.bounds, view, width, height), height);
      if (heatmap) drawLegend(context, heatmap.legend, width, height);
      pictures.push(
        options.output === 'pixels'
          ? { name, camera: view, base64: '', pixels: context.getImageData(0, 0, width, height).data }
          : { name, camera: view, base64: sheet.toDataURL('image/png').slice('data:image/png;base64,'.length) },
      );
    }
    sun.dispose();
  } finally {
    unity?.restore();
    bin.dispose();
    // The large buffers go back between pictures.
    if (renderer?.usable) {
      renderer.gl.renderLists.dispose();
      renderer.gl.setSize(1, 1, false);
    }
  }
  return {
    pictures,
    width,
    height,
    bounds: whole.bounds,
    triangles: whole.count,
    objects: new Set(whole.objects.map((o) => o.id)).size,
    ...(cap ? { section: { area: cap.area, openLines: cap.openLines, closedGaps: cap.closedGaps } } : {}),
    ...(heatmap ? { legend: heatmap.legend } : {}),
    warnings,
  };
}

async function pick(state: DocState, cameras: readonly Camera[], options: Parameters<SnapshotService['pick']>[2]): Promise<IdPicture[]> {
  const { width, height } = options;
  checkSize(width, height);
  await initModifiers();
  const soup = modelSoup(state, { hideIds: options.hideIds, onlyIds: options.onlyIds });
  if (soup.count >= 1 << 24) throw new Error(`The model has ${soup.count} triangles; the flicker test takes at most ${(1 << 24) - 1}`);
  const bin = new Disposables();
  try {
    const scene = await buildPickScene(soup, options.culling === 'back', bin);
    const r = acquire();
    // The same depth buffer as most games: 24 bits, not reversed, no anti-aliasing.
    const target = bin.add(new WebGLRenderTarget(width, height, { count: 2, depthBuffer: true, samples: 0 }));
    const camera = new PerspectiveCamera();
    const out: IdPicture[] = [];
    r.gl.setClearColor(0x000000, 0);
    for (const view of cameras) {
      place(camera, view, width / height, options.near, options.far);
      r.gl.setRenderTarget(target);
      r.gl.clear();
      r.gl.render(scene, camera);
      const read = (index: number) => {
        const bytes = new Uint8Array(width * height * 4);
        r.gl.readRenderTargetPixels(target, 0, 0, width, height, bytes, undefined, index);
        return bytes;
      };
      const [numbers, rows] = [read(0), read(1)];
      r.gl.setRenderTarget(null);
      checkGpu(r);
      const ids = new Uint32Array(width * height);
      const colors = new Uint8ClampedArray(width * height * 4);
      // WebGL gives the bottom row first.
      for (let y = 0; y < height; y++) {
        const from = (height - 1 - y) * width;
        colors.set(rows.subarray(from * 4, (from + width) * 4), y * width * 4);
        for (let x = 0; x < width; x++) {
          const i = (from + x) * 4;
          ids[y * width + x] = numbers[i] | (numbers[i + 1] << 8) | (numbers[i + 2] << 16);
        }
      }
      out.push({ ids, colors });
    }
    return out;
  } finally {
    if (renderer?.usable) renderer.gl.setRenderTarget(null);
    bin.dispose();
  }
}

export function createSnapshotService(): SnapshotService {
  return {
    render: (state, views, options) => inTurn(() => render(state, views, options)),
    pick: (state, cameras, options) => inTurn(() => pick(state, cameras, options)),
  };
}
