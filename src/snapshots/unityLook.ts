// `look: 'unity'`: a model as Unity's URP shows it in a new scene of its template - warm sun of intensity 2 with
// shadows, the default skybox as ambient light and reflection, tonemapping "Neutral". The numbers were read out of
// Unity 6000.7 (URP 17.7) in linear light. three's standard material is close to URP's Lit: the same diffuse term and
// GGX highlights; URP leaves out the 1/pi of the light, hence the factor pi here.
import {
  BackSide,
  BufferAttribute,
  Color,
  CustomToneMapping,
  DirectionalLight,
  FrontSide,
  CircleGeometry,
  Mesh,
  MeshBasicMaterial,
  MeshStandardMaterial,
  PCFShadowMap,
  PMREMGenerator,
  Scene,
  ShaderChunk,
  SphereGeometry,
  type Material,
  type PerspectiveCamera,
  type WebGLRenderer,
} from 'three';
import type { Bounds } from '../core/bounds';
import type { Vec3 } from '../core/types';
import type { Disposables } from './scene';

/** NeutralTonemap of the render pipeline core package (ShaderLibrary/Color.hlsl). Only `CustomToneMapping` uses it. */
const NEUTRAL = `
vec3 unityNeutralCurve( vec3 x ) {
  const float a = 0.2, b = 0.29, c = 0.24, d = 0.272, e = 0.02, f = 0.3;
  return ( x * ( a * x + c * b ) + d * e ) / ( x * ( a * x + b ) + d * f ) - e / f;
}
vec3 CustomToneMapping( vec3 color ) {
  vec3 whiteScale = 1.0 / unityNeutralCurve( vec3( 5.3 ) );
  return clamp( unityNeutralCurve( max( color, 0.0 ) * whiteScale ) * whiteScale, 0.0, 1.0 );
}`;
const EMPTY = 'vec3 CustomToneMapping( vec3 color ) { return color; }';

function installNeutral(): void {
  if (ShaderChunk.tonemapping_pars_fragment.includes('unityNeutralCurve')) return;
  if (!ShaderChunk.tonemapping_pars_fragment.includes(EMPTY)) throw new Error('This version of three has no place for a tone curve of our own');
  ShaderChunk.tonemapping_pars_fragment = ShaderChunk.tonemapping_pars_fragment.replace(EMPTY, NEUTRAL);
}

/** Colour temperature 5000 K, linear. */
const SUN_COLOR = [1, 0.78, 0.62] as const;

/** The default skybox by elevation: opposite to the sun and below it, linear; the disc of the sun left out. */
const SKY: readonly (readonly [number, Vec3, Vec3])[] = [
  [-90, [0.1383, 0.1191, 0.104], [0.1383, 0.1191, 0.104]],
  [-30, [0.1391, 0.1205, 0.1065], [0.1392, 0.1205, 0.1065]],
  [-10, [0.1421, 0.1251, 0.115], [0.1421, 0.1251, 0.1151]],
  [-4, [0.1498, 0.1373, 0.1375], [0.1498, 0.1373, 0.1376]],
  [-3, [0.1675, 0.1616, 0.165], [0.1676, 0.1618, 0.1655]],
  [-2, [0.4215, 0.5036, 0.5105], [0.423, 0.5066, 0.5168]],
  [0, [0.9613, 1.2326, 1.2516], [0.9659, 1.2422, 1.2712]],
  [2, [0.7389, 0.9882, 1.1224], [0.7735, 1.038, 1.1894]],
  [4, [0.5665, 0.7921, 1.0043], [0.6231, 0.8732, 1.1138]],
  [6, [0.4451, 0.6457, 0.898], [0.5156, 0.7489, 1.0447]],
  [10, [0.3104, 0.4685, 0.7222], [0.3934, 0.5943, 0.9186]],
  [14, [0.2348, 0.3621, 0.591], [0.3226, 0.4981, 0.8155]],
  [20, [0.1627, 0.2567, 0.444], [0.2533, 0.3998, 0.6928]],
  [30, [0.1126, 0.1802, 0.3233], [0.1982, 0.3172, 0.5703]],
  [40, [0.0817, 0.1322, 0.2443], [0.1595, 0.258, 0.4769]],
  [60, [0.0687, 0.112, 0.2115], [0.1202, 0.1961, 0.3705]],
  [90, [0.0841, 0.1376, 0.2618], [0.0841, 0.1376, 0.2618]],
];

/** Towards the sun of a light with this rotation in Unity (pitch, yaw), in our coordinates (x is mirrored). */
export function toSun([pitch, yaw]: readonly [number, number]): Vec3 {
  const [p, y] = [(pitch * Math.PI) / 180, (yaw * Math.PI) / 180];
  return [Math.sin(y) * Math.cos(p), Math.sin(p), -Math.cos(y) * Math.cos(p)];
}

/** The sky in a direction (unit vector). */
export function skyColor(direction: Vec3, sun: Vec3): Vec3 {
  const elevation = (Math.asin(Math.min(1, Math.max(-1, direction[1]))) * 180) / Math.PI;
  const at = Math.max(1, SKY.findIndex(([e]) => e >= elevation - 1e-9));
  const [low, high] = [SKY[at - 1], SKY[at]];
  const t = Math.min(1, Math.max(0, (elevation - low[0]) / (high[0] - low[0])));
  const flat = Math.hypot(direction[0], direction[2]) * Math.hypot(sun[0], sun[2]);
  const towards = flat < 1e-6 ? 0.5 : 0.5 + (0.5 * (direction[0] * sun[0] + direction[2] * sun[2])) / flat;
  return [0, 1, 2].map((i) => {
    const away = low[1][i] + (high[1][i] - low[1][i]) * t;
    const near = low[2][i] + (high[2][i] - low[2][i]) * t;
    return away + (near - away) * towards;
  }) as Vec3;
}

function skyDome(sun: Vec3, bin: Disposables): Mesh {
  const geometry = bin.add(new SphereGeometry(1, 48, 180));
  const p = geometry.attributes.position;
  const colors = new Float32Array(p.count * 3);
  for (let i = 0; i < p.count; i++) colors.set(skyColor([p.getX(i), p.getY(i), p.getZ(i)], sun), i * 3);
  geometry.setAttribute('color', new BufferAttribute(colors, 3));
  const dome = new Mesh(geometry, bin.add(new MeshBasicMaterial({ vertexColors: true, side: BackSide, depthTest: false, depthWrite: false })));
  dome.frustumCulled = false;
  dome.renderOrder = -1;
  return dome;
}

export interface UnityLook {
  /** Rotation of the directional light in Unity: pitch and yaw in degrees. */
  sun: readonly [number, number];
  /** Of the directional light, as in Unity's inspector. */
  intensity: number;
  /** A grey floor under the model, which takes its shadow. */
  ground: boolean;
}

/** Radius of the floor, in radii of the model. */
const GROUND = 3;

/** What the floor adds to the box that the camera has to see to its end. */
export function withGround(bounds: Bounds): Bounds {
  const { center, radius } = sphereOf(bounds);
  const r = radius * GROUND;
  return { min: [center[0] - r, bounds.min[1], center[2] - r], max: [center[0] + r, bounds.max[1], center[2] + r] };
}

function sphereOf({ min, max }: Bounds): { center: Vec3; radius: number } {
  return { center: min.map((v, i) => (v + max[i]) / 2) as Vec3, radius: Math.max(0.01, Math.hypot(...max.map((v, i) => v - min[i])) / 2) };
}

/**
 * Lights `scene` like URP and sets the renderer up for it. `restore` puts the renderer back; `aim` moves the sky with the
 * camera, call it before each picture.
 */
export function applyUnityLook(gl: WebGLRenderer, scene: Scene, bounds: Bounds, look: UnityLook, background: string | undefined, bin: Disposables): { aim(camera: PerspectiveCamera): void; restore(): void } {
  installNeutral();
  const sun = toSun(look.sun);
  const { center, radius } = sphereOf(bounds);

  const surroundings = new Scene();
  surroundings.add(skyDome(sun, bin));
  const generator = new PMREMGenerator(gl);
  scene.environment = bin.add(generator.fromScene(surroundings, 0, 0.1, 10)).texture;
  scene.environmentIntensity = 1;
  generator.dispose();

  let dome: Mesh | null = null;
  if (background) scene.background = new Color(background);
  else {
    scene.background = null;
    scene.add((dome = skyDome(sun, bin)));
  }

  const light = bin.add(new DirectionalLight(new Color().setRGB(...SUN_COLOR), Math.PI * look.intensity));
  light.position.set(...(center.map((v, i) => v + sun[i] * radius * 2) as Vec3));
  light.target.position.set(...center);
  light.castShadow = true;
  const { shadow } = light;
  shadow.mapSize.set(4096, 4096);
  Object.assign(shadow.camera, { left: -radius, right: radius, top: radius, bottom: -radius, near: radius * 0.5, far: radius * (2 + 2 * GROUND) });
  shadow.camera.updateProjectionMatrix();
  // About two texels: enough against stripes, too little to lift a shadow off its object.
  shadow.normalBias = (radius * 2 * 2) / 4096;
  shadow.radius = 1.5;
  scene.add(light, light.target);

  scene.traverse((node) => {
    const mesh = node as Mesh;
    if (!mesh.isMesh) return;
    const materials: Material[] = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
    if (!materials.some((m) => m instanceof MeshStandardMaterial)) return;
    mesh.receiveShadow = true;
    // URP lets transparent surfaces cast a shadow too; the exporter's materials do so in Unity.
    mesh.castShadow = true;
  });

  if (look.ground) {
    const floor = new Mesh(bin.add(new CircleGeometry(radius * GROUND, 96)), bin.add(new MeshStandardMaterial({ color: '#808080', roughness: 1, side: FrontSide, polygonOffset: true, polygonOffsetFactor: 1, polygonOffsetUnits: 4 })));
    floor.rotation.x = -Math.PI / 2;
    floor.position.set(center[0], bounds.min[1], center[2]);
    floor.receiveShadow = true;
    scene.add(floor);
  }

  const before = { toneMapping: gl.toneMapping, exposure: gl.toneMappingExposure, enabled: gl.shadowMap.enabled, type: gl.shadowMap.type };
  gl.toneMapping = CustomToneMapping;
  gl.toneMappingExposure = 1;
  gl.shadowMap.enabled = true;
  gl.shadowMap.type = PCFShadowMap;
  return {
    aim(camera) {
      if (!dome) return;
      dome.position.copy(camera.position);
      dome.scale.setScalar((camera.near + camera.far) / 2);
    },
    restore() {
      gl.toneMapping = before.toneMapping;
      gl.toneMappingExposure = before.exposure;
      gl.shadowMap.enabled = before.enabled;
      gl.shadowMap.type = before.type;
    },
  };
}
