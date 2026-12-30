// Baking looks: from model to model (bake.transfer), wear (bake.wear), onto a simple mesh (bake.proxy), and many at once
// (bake.batch).
import { z } from 'zod';
import { assertOwnMesh } from '../assets/refs';
import { headlessDocument, type HeadlessDocument } from '../batch/headless';
import { colorSchema, defaultMaterial, materialAlpha, withoutAlphaDefaults } from '../materials';
import { isWhite, linearColor, srgbToLinear } from '../mesh/cornerColors';
import { mapFaceMaterials, meshMaterials, withFaceMaterials } from '../mesh/faceMaterials';
import { unwrap } from '../mesh/uv';
import { initManifold, manifoldModule } from '../modifiers/boolean';
import { globMatcher, REFS_HINT, resolveObjectId,resolveObjectIds } from '../refs';
import { posedMesh } from '../rig/skinning';
import { newId, uniqueName } from '../state';
import {
  bakeableTarget,
  bakeGeometry,
  bakeLook,
  diagonalOf,
  lookImages,
  lookReader,
  lookSlots,
  lookSoup,
  slotNames,
  texelMap,
  transferShader,
  watchedWork,
  wearReader,
  type BakedLook,
  type Look,
  type LookSlot,
  type UnwrapMode,
} from '../surface/baking';
import { dryRunParam, makeTexture, round, shortList, type Image } from '../surface/common';
import { assertNotOpen, FILES_HINT, lowpoFiles, openFile, saveFile } from '../surface/modelFiles';
import type { DocState, Material, PolyMesh, SceneObject, Services, Texture, TextureSlot, Vec3 } from '../types';
import { bakeCommands } from './bake';
import { defineCommand, docState, updateDocState, withWarnings, type AnyCommand, type CommandContext } from './registry';

const bakeChannels = ['baseColor', 'roughness', 'metallic', 'emissive', 'normal', 'occlusion'] as const;
type BakeChannel = (typeof bakeChannels)[number];
const isLook = (channel: BakeChannel): channel is LookSlot => (lookSlots as readonly string[]).includes(channel);

const sizeParam = z.number().int().min(16).max(4096).default(1024).describe('Width and height of the textures in pixels.');
const antialiasParam = z.number().int().min(1).max(4).default(2).describe('Samples per texel along each side: 2 = four samples. size x antialias may be at most 8192.');
const unwrapParam = z.enum(['auto', 'always', 'never']).default('auto').describe("New UVs for the target: 'auto' only if it has none or faces share texels, 'always', or 'never'.");

/** An object that a baked texture can be put on. */
function requireBakeTarget(state: DocState, ref: string): SceneObject {
  const target = state.objects[resolveObjectId(state, ref)];
  assertOwnMesh(state, target);
  if (target.cuboid) throw new Error(`"${target.name}" is a cuboid element and cannot get a baked texture`);
  if (target.instances) throw new Error(`"${target.name}" is an instance set; bake onto the original object`);
  if (target.mesh.faces.length === 0) throw new Error(`The target object "${target.name}" has no faces`);
  return target;
}

function checkSize(size: number, antialias: number): void {
  if (size * antialias > 8192) throw new Error(`size x antialias is ${size * antialias}, but at most 8192 is possible`);
}

interface Work {
  pause(): Promise<void> | void;
  step(done: number, current?: string): void;
}

/** Adds textures for the images of a bake; returns them with their slots. */
async function storeImages(services: Services, state: DocState, images: Partial<Record<TextureSlot, Image>>, name: string): Promise<{ textures: Record<string, Texture>; maps: Partial<Record<TextureSlot, string>> }> {
  const taken = Object.values(state.textures).map((t) => t.name);
  const textures = { ...state.textures };
  const maps: Partial<Record<TextureSlot, string>> = {};
  for (const [slot, image] of Object.entries(images) as [TextureSlot, Image][]) {
    const texture = await makeTexture(services, image, `${name} ${slotNames[slot]}`, taken);
    textures[texture.id] = texture;
    maps[slot] = texture.id;
  }
  return { textures, maps };
}

/** The target with one material of its own that shows the baked maps on every face. */
function withBakedMaterial(state: DocState, targetId: string, name: string, values: BakedLook['values'], maps: Material['maps'], extra: Partial<Material> = {}): { state: DocState; material: Material } {
  const material = withoutAlphaDefaults<Material>({ ...defaultMaterial, ...values, ...extra, id: newId(), name: uniqueName(Object.values(state.materials).map((m) => m.name), name), maps });
  const object = state.objects[targetId];
  return {
    material,
    state: {
      ...state,
      materials: { ...state.materials, [material.id]: material },
      objects: { ...state.objects, [targetId]: { ...object, materialId: material.id, mesh: withFaceMaterials(object.mesh, undefined) } },
    },
  };
}

interface TransferParams {
  channels: readonly BakeChannel[];
  size: number;
  antialias: number;
  maxDistance?: number;
  unwrap: UnwrapMode;
  name?: string;
  dryRun: boolean;
}

/** Bakes the look of the sources onto a target of `before`. The new state is not stored anywhere yet. */
async function transfer(services: Services, before: DocState, targetId: string, sourceIds: readonly string[], p: TransferParams, work: Work) {
  const target = before.objects[targetId];
  const size = p.dryRun ? Math.min(64, p.size) : p.size;
  const antialias = p.dryRun ? 1 : p.antialias;
  const ready = bakeableTarget(before, targetId, p.unwrap, p.size);
  let { state } = ready;
  const soup = lookSoup(state, [targetId]);
  const maxDistance = p.maxDistance ?? diagonalOf(soup.positions) * 0.05;
  if (!(maxDistance > 0)) throw new Error('The target object has no size, so there is nothing to bake onto');
  const map = texelMap(soup.uvs, size * antialias);
  const shade = await transferShader(services, state, soup, sourceIds, maxDistance);
  const baked = lookImages(await bakeLook(map, antialias, shade, work.pause), p.channels.filter(isLook));
  work.step(1);
  const images: Partial<Record<TextureSlot, Image>> = { ...baked.images };
  const warnings: string[] = [];
  if (baked.coverage < 0.95) warnings.push(`Only ${Math.round(baked.coverage * 100)} % of the target found a source within ${round(maxDistance)} m; the rest shows the average colour. Raise maxDistance, or check that both stand in the same place.`);
  if (ready.overlap > 0.02) warnings.push(`${Math.round(ready.overlap * 100)} % of the texels of "${target.name}" are used by several faces, which then show the same. Allow new UVs with unwrap "auto".`);
  if (target.mesh.colors && !isWhite(target.mesh.colors)) warnings.push(`"${target.name}" has vertex colours, which tint the baked texture; colors.clear removes them`);
  if (!p.dryRun) {
    if (p.channels.includes('normal')) images.normal = (await bakeGeometry(services, state, { type: 'normal', targetId, sourceIds, size, maxDistance })).image;
    if (p.channels.includes('occlusion')) images.occlusion = (await bakeGeometry(services, state, { type: 'ao', targetId, includeIds: [], size, samples: 64 })).image;
  }
  const summary = { coverage: round(baked.coverage, 3), maxDistance: round(maxDistance), unwrapped: ready.unwrapped, maps: Object.keys(images), values: baked.values };
  if (p.dryRun) return { state: before, result: { dryRun: true, ...summary }, warnings };
  const name = p.name ?? `${target.name} Baked`;
  const { textures, maps } = await storeImages(services, state, images, name);
  state = { ...state, textures };
  const done = withBakedMaterial(state, targetId, name, baked.values, maps);
  return { state: done.state, result: { targetId, materialId: done.material.id, textureIds: maps, ...summary }, warnings };
}

function storeUnchanged(ctx: CommandContext, before: DocState, next: DocState): void {
  if (docState(ctx) !== before) throw new Error('The document was changed while it was baked, so nothing was stored. Run the command again.');
  updateDocState(ctx, () => next);
}

const channelsParam = z
  .array(z.enum(bakeChannels))
  .min(1)
  .default(['baseColor', 'roughness', 'metallic', 'emissive'])
  .describe("What is baked. Look: baseColor, roughness, metallic, emissive (each only becomes a texture if it varies, else a value of the material). Shape: normal (the geometry of the sources, not their normal maps), occlusion (of the target itself).");

/** A closed hull of the points with at most about `maxTriangles` triangles, as polygons wound outwards. */
function hullMesh(points: Float32Array, maxTriangles: number): PolyMesh {
  const { Manifold } = manifoldModule();
  const make = (list: Vec3[]): PolyMesh => {
    const hull = Manifold.hull(list);
    try {
      const out = hull.getMesh();
      const positions: number[] = [];
      for (let i = 0; i < out.vertProperties.length; i += out.numProp) positions.push(out.vertProperties[i], out.vertProperties[i + 1], out.vertProperties[i + 2]);
      const faces: number[][] = [];
      for (let i = 0; i < out.triVerts.length; i += 3) faces.push([out.triVerts[i], out.triVerts[i + 1], out.triVerts[i + 2]]);
      return { positions, faces };
    } finally {
      hull.delete();
    }
  };
  const all = new Map<string, Vec3>();
  for (let i = 0; i < points.length; i += 3) all.set(`${points[i]},${points[i + 1]},${points[i + 2]}`, [points[i], points[i + 1], points[i + 2]]);
  const list = [...all.values()];
  let hull = make(list);
  // Too fine: only the outermost points in evenly spread directions.
  for (let count = Math.floor(maxTriangles / 2) + 2; hull.faces.length > maxTriangles && count >= 4; count = Math.floor(count * 0.8)) {
    const kept = new Set<Vec3>();
    for (let i = 0; i < count; i++) {
      const y = 1 - (2 * (i + 0.5)) / count;
      const r = Math.sqrt(1 - y * y);
      const phi = i * Math.PI * (3 - Math.sqrt(5));
      const d = [r * Math.cos(phi), y, r * Math.sin(phi)];
      let [best, value] = [list[0], -Infinity];
      for (const p of list) {
        const x = p[0] * d[0] + p[1] * d[1] + p[2] * d[2];
        if (x > value) [best, value] = [p, x];
      }
      kept.add(best);
    }
    if (kept.size < 4) break;
    const smaller = make([...kept]);
    if (smaller.faces.length < 4) break;
    hull = smaller;
  }
  return hull;
}

const boxMesh = (min: readonly number[], max: readonly number[]): PolyMesh => {
  const [a, b, c] = min;
  const [x, y, z] = max;
  return {
    positions: [a, b, c, x, b, c, x, y, c, a, y, c, a, b, z, x, b, z, x, y, z, a, y, z],
    faces: [[0, 3, 2, 1], [4, 5, 6, 7], [0, 1, 5, 4], [3, 7, 6, 2], [0, 4, 7, 3], [1, 2, 6, 5]],
  };
};

const STANDS = 'The sources must stand where the target is. Geometry counts as displayed, after modifiers.';

export const lookBakeCommands: readonly AnyCommand[] = [
  defineCommand({
    id: 'bake.transfer',
    title: 'Aussehen übertragen',
    description:
      'Bake how source objects look onto the texture of a target object: colour, roughness, metal and emission (materials, images, tiling, vertex colours, cutouts, several objects and materials at once), optionally also normals and occlusion. For a low-poly version, a simplified copy, or to turn many tiling materials into one texture. For every texel the nearest source surface along the normal of the target is taken, up to maxDistance on both sides. ' +
      `${STANDS} The target gets a new material "<name> Baked" with the maps on all faces; its old materials stay in the document. New UVs are made if it has none or they overlap. For surfaces that shine through (blend) the colour of the first surface counts. One undo step. dryRun measures coverage with a small bake and stores nothing. Placed assets, instance sets and cuboid elements cannot be targets. ` +
      'Returns { targetId, materialId, textureIds, coverage (share of the target that found a source), maxDistance, unwrapped, maps, values }.',
    params: z.object({
      targetId: z.string(),
      sourceIds: z.array(z.string()).min(1).describe(`Objects whose look is baked: ${REFS_HINT}.`),
      channels: channelsParam,
      size: sizeParam,
      antialias: antialiasParam,
      maxDistance: z.number().positive().optional().describe('Meters. Default: 5 % of the diagonal of the target.'),
      unwrap: unwrapParam,
      name: z.string().min(1).optional().describe('Name of the material and textures.'),
      dryRun: dryRunParam,
    }),
    async run(ctx, p) {
      checkSize(p.size, p.antialias);
      const before = docState(ctx);
      const target = requireBakeTarget(before, p.targetId);
      const sourceIds = resolveObjectIds(before, p.sourceIds).filter((id) => id !== target.id);
      if (sourceIds.length === 0) throw new Error('The target cannot be its own source');
      const work = watchedWork(ctx.services, 'Bake transfer', 1);
      return work.finish(async () => {
        const { state, result, warnings } = await transfer(ctx.services, before, target.id, sourceIds, p, work);
        if (!p.dryRun) storeUnchanged(ctx, before, state);
        return { ...result, ...withWarnings(warnings) };
      });
    },
  }),

  defineCommand({
    id: 'bake.proxy',
    title: 'Fernversion backen',
    description:
      'Make a version of a whole model for the distance: one simple mesh with one texture that shows the model from all sides. The mesh is `targetId` (e.g. a simplified copy), or a new one around all sources: a convex hull of at most maxTriangles triangles, or a box. Colour, roughness, metal and emission of all objects are baked onto it as in bake.transfer; with channels "normal" the relief too. ' +
      'Hollows and gaps are drawn onto the surface, not kept as shape: good for far away. The sources stay (`sources: "hide"` hides them). A single source passes its position on as pivot, several get the middle of the ground area. One undo step. Returns { id, name, triangles, position, materialId, textureIds, coverage, ... }.',
    params: z.object({
      ids: z.array(z.string()).min(1).describe(`The objects of the model: ${REFS_HINT}.`),
      targetId: z.string().optional().describe('An existing simple mesh to bake onto instead of making one.'),
      shape: z.enum(['hull', 'box']).default('hull'),
      maxTriangles: z.number().int().min(8).max(5000).default(100),
      channels: channelsParam,
      size: sizeParam.default(512),
      antialias: antialiasParam,
      maxDistance: z.number().positive().optional().describe('How deep below (and above) the simple mesh the model is searched, meters. Default: half the diagonal of the model.'),
      name: z.string().min(1).optional(),
      sources: z.enum(['keep', 'hide']).default('keep'),
      dryRun: dryRunParam,
    }),
    async run(ctx, p) {
      checkSize(p.size, p.antialias);
      const before = docState(ctx);
      const given = p.targetId === undefined ? null : requireBakeTarget(before, p.targetId);
      const sourceIds = resolveObjectIds(before, p.ids).filter((id) => id !== given?.id && posedMesh(before, id).faces.length > 0);
      if (sourceIds.length === 0) throw new Error('These objects have no faces to bake');
      const { positions } = lookSoup(before, sourceIds);
      const diagonal = diagonalOf(positions);
      let state = before;
      let target: SceneObject;
      if (given) target = given;
      else {
        await initManifold();
        const min = [Infinity, Infinity, Infinity];
        const max = [-Infinity, -Infinity, -Infinity];
        for (let i = 0; i < positions.length; i++) [min[i % 3], max[i % 3]] = [Math.min(min[i % 3], positions[i]), Math.max(max[i % 3], positions[i])];
        const flat = max.some((x, k) => x - min[k] < 1e-6 * diagonal);
        if (flat) throw new Error('The objects lie in one plane, so no closed mesh fits around them. Pass a targetId, e.g. a plane.');
        const shape = p.shape === 'box' ? boxMesh(min, max) : hullMesh(positions, p.maxTriangles);
        if (shape.faces.length === 0) throw new Error('No hull could be made around these objects; use shape "box" or a targetId');
        const first = before.objects[sourceIds[0]];
        const pivot: Vec3 = sourceIds.length === 1 ? first.transform.position : [round((min[0] + max[0]) / 2), round(min[1]), round((min[2] + max[2]) / 2)];
        const local: PolyMesh = { positions: shape.positions.map((x, i) => x - pivot[i % 3]), faces: shape.faces };
        const name = p.name ?? `${sourceIds.length === 1 ? first.name : ((first.groupId && before.groups[first.groupId]?.name) || 'Model')} Proxy`;
        target = {
          id: newId(),
          name: uniqueName(Object.values(before.objects).map((o) => o.name), name),
          visible: true,
          transform: { position: pivot, rotation: [0, 0, 0], scale: [1, 1, 1] },
          mesh: { ...local, uvs: unwrap(local, { method: 'smart', margin: Math.min(0.02, 8 / p.size) }).mesh.uvs },
          modifiers: [],
          smooth: false,
          groupId: first.groupId,
          materialId: null,
        };
        state = { ...before, objects: { ...before.objects, [target.id]: target }, order: [...before.order, target.id] };
      }
      const work = watchedWork(ctx.services, 'Bake proxy', 1);
      return work.finish(async () => {
        const done = await transfer(ctx.services, state, target.id, sourceIds, { ...p, unwrap: 'auto', maxDistance: p.maxDistance ?? diagonal / 2, name: p.name ?? target.name }, work);
        if (!p.dryRun) {
          const objects = { ...done.state.objects };
          if (p.sources === 'hide') for (const id of sourceIds) objects[id] = { ...objects[id], visible: false };
          storeUnchanged(ctx, before, { ...done.state, objects });
        }
        const { targetId: _targetId, ...result } = done.result as typeof done.result & { targetId?: string };
        return {
          id: p.dryRun && !given ? null : target.id,
          name: target.name,
          triangles: target.mesh.faces.reduce((n, face) => n + face.length - 2, 0),
          position: target.transform.position,
          sources: sourceIds.length,
          ...result,
          ...withWarnings(done.warnings),
        };
      });
    },
  }),

  defineCommand({
    id: 'bake.wear',
    title: 'Abnutzung backen',
    description:
      'Bake wear into the texture of an object: worn, bare edges (where the shape is convex) and dirt in corners and gaps (where it is hidden, also by the objects in includeIds), with irregular borders from a seed. ' +
      "`output`: 'apply' (default) paints it over the look the object has now (its colours, images, roughness, metal) and gives it new textures for that; its other maps (normal, occlusion, emission) stay unless new UVs were needed. 'mask' only makes a texture with the edges in red and the dirt in green, without assigning it. " +
      'Needs UVs without overlaps: with unwrap "auto" an object with none, or with tiling UVs, gets new ones and its present look is carried over into them (a normal or occlusion map cannot be carried over and is dropped with a warning). Works on the geometry as displayed. Same seed = same result. One undo step. dryRun measures with a small bake. Returns { targetId, materialIds, textureIds, edges, dirt (average strength 0..1), unwrapped }.',
    params: z.object({
      targetId: z.string(),
      edges: z.number().min(0).max(1).default(0.8).describe('Strength of the worn edges, 0 = none.'),
      edgeWidth: z.number().positive().optional().describe('Meters. Default: 2 % of the diagonal of the object.'),
      edgeColor: colorSchema('edgeColor').optional().describe('Default: the colour below it, brightened.'),
      edgeRoughness: z.number().min(0).max(1).optional(),
      edgeMetallic: z.number().min(0).max(1).optional().describe('1 for paint that comes off metal.'),
      dirt: z.number().min(0).max(1).default(0.6).describe('Strength of the dirt, 0 = none.'),
      dirtDistance: z.number().positive().optional().describe('How far surfaces hide each other, meters. Default: 10 % of the diagonal.'),
      dirtColor: colorSchema('dirtColor').default('#2b2218'),
      dirtRoughness: z.number().min(0).max(1).default(0.95),
      variation: z.number().min(0).max(1).default(0.6).describe('Irregularity: 0 = even, 1 = very patchy.'),
      noiseSize: z.number().positive().optional().describe('Size of the irregularities, meters. Default: 6 % of the diagonal.'),
      seed: z.number().int().default(1),
      includeIds: z.array(z.string()).default([]).describe('Other objects that hide the surface, e.g. the floor.'),
      output: z.enum(['apply', 'mask']).default('apply'),
      size: sizeParam,
      samples: z.number().int().min(4).max(256).default(24).describe('Rays per sample for each of the two effects.'),
      antialias: antialiasParam.default(1),
      unwrap: unwrapParam,
      name: z.string().min(1).optional(),
      dryRun: dryRunParam,
    }),
    async run(ctx, p) {
      checkSize(p.size, p.antialias);
      const { services } = ctx;
      const before = docState(ctx);
      const target = requireBakeTarget(before, p.targetId);
      const { state, unwrapped, overlap } = bakeableTarget(before, target.id, p.unwrap, p.size);
      const includeIds = p.includeIds.length > 0 ? resolveObjectIds(before, p.includeIds).filter((id) => id !== target.id) : [];
      const size = p.dryRun ? Math.min(64, p.size) : p.size;
      const antialias = p.dryRun ? 1 : p.antialias;
      // The look now, read with the UVs it has now; vertex colours stay on the object and are not baked in.
      const look = { ...lookSoup(before, [target.id]), colors: null };
      const { uvs } = lookSoup(state, [target.id]);
      const diagonal = diagonalOf(look.positions);
      if (!(diagonal > 0)) throw new Error(`"${target.name}" has no size`);
      let scene = look.positions;
      if (includeIds.length > 0) {
        const others = lookSoup(before, includeIds).positions;
        scene = new Float32Array(look.positions.length + others.length);
        scene.set(look.positions);
        scene.set(others, look.positions.length);
      }
      const wear = wearReader(look, scene, { samples: p.samples, edgeWidth: p.edgeWidth ?? diagonal * 0.02, dirtDistance: p.dirtDistance ?? diagonal * 0.1, noiseSize: p.noiseSize ?? diagonal * 0.06, seed: p.seed }, p.variation);
      const read = await lookReader(services, before, look);
      const edgeColor = p.edgeColor === undefined ? null : linearColor(p.edgeColor);
      const dirtColor = linearColor(p.dirtColor);
      const sum = { edge: 0, dirt: 0, count: 0 };
      const shade = (index: number, t: number, b1: number, b2: number, out: Look): boolean => {
        const w = wear(index, t, b1, b2);
        const edge = w.edge * p.edges;
        const dirt = w.dirt * p.dirt;
        sum.edge += edge;
        sum.dirt += dirt;
        sum.count++;
        if (p.output === 'mask') {
          // Stored as sRGB: undone here, so that the bytes are the strength itself.
          out.color = [srgbToLinear(edge), srgbToLinear(dirt), 0];
          out.alpha = 1;
          return true;
        }
        read(t, b1, b2, out);
        const mix = (a: number, b: number, k: number) => a + (b - a) * k;
        // Dirt first: a worn edge is bare again.
        for (let k = 0; k < 3; k++) {
          const dirty = mix(out.color[k], dirtColor[k], dirt);
          out.color[k] = mix(dirty, edgeColor ? edgeColor[k] : Math.min(1, out.color[k] * 1.8 + 0.06), edge);
        }
        out.roughness = mix(mix(out.roughness, p.dirtRoughness, dirt), p.edgeRoughness ?? out.roughness, edge);
        out.metallic = mix(mix(out.metallic, 0, dirt), p.edgeMetallic ?? out.metallic, edge);
        return true;
      };
      const work = watchedWork(services, 'Bake wear', 1);
      return work.finish(async () => {
        const layers = await bakeLook(texelMap(uvs, size * antialias), antialias, shade, work.pause);
        const measured = { edges: round(sum.edge / Math.max(1, sum.count), 4), dirt: round(sum.dirt / Math.max(1, sum.count), 4), unwrapped };
        const warnings = overlap > 0.02 ? [`${Math.round(overlap * 100)} % of the texels of "${target.name}" are used by several faces, which then show the same wear. Allow new UVs with unwrap "auto".`] : [];
        if (p.dryRun) return { dryRun: true, targetId: target.id, ...measured, ...withWarnings(warnings) };
        const name = p.name ?? `${target.name} ${p.output === 'mask' ? 'Wear Mask' : 'Worn'}`;
        if (p.output === 'mask') {
          const image = lookImages(layers, ['baseColor']).images.baseColor!;
          const texture = await makeTexture(services, image, name, Object.values(state.textures).map((t) => t.name));
          storeUnchanged(ctx, before, { ...state, textures: { ...state.textures, [texture.id]: texture } });
          return { targetId: target.id, materialIds: [], textureIds: { mask: texture.id }, ...measured, ...withWarnings(warnings) };
        }
        const shown = look.materials;
        const alphas = shown.map((m) => materialAlpha(m).mode);
        const baked = lookImages(layers, unwrapped ? lookSlots : ['baseColor', 'roughness', 'metallic']);
        const { textures, maps } = await storeImages(services, state, baked.images, name);
        const stored = { ...state, textures };
        const mode = alphas.includes('blend') ? ('blend' as const) : alphas.includes('mask') ? ('mask' as const) : undefined;
        if (unwrapped) {
          const lost = shown.some((m) => m.maps.normal || m.maps.occlusion);
          const done = withBakedMaterial(stored, target.id, name, baked.values, maps, mode ? { alphaMode: mode } : {});
          storeUnchanged(ctx, before, done.state);
          return { targetId: target.id, materialIds: [done.material.id], textureIds: maps, ...measured, ...withWarnings([...warnings, ...(lost ? ['The normal and occlusion maps belong to the old UVs and were dropped; bake them again (bake.normal, bake.ao)'] : [])]) };
        }
        // Each material the object shows as a copy with the new maps; what else it has stays.
        const names = Object.values(state.materials).map((m) => m.name);
        const copies = new Map<string | null, Material>();
        for (const id of meshMaterials(target.mesh, target.materialId)) {
          const { roughness: _roughness, metallic: _metallic, ...kept } = (id !== null && state.materials[id]?.maps) || {};
          const base = (id !== null && state.materials[id]) || { ...defaultMaterial, name: target.name };
          const copy = withoutAlphaDefaults<Material>({ ...base, ...baked.values, id: newId(), name: uniqueName(names, copies.size === 0 ? name : `${name} ${copies.size + 1}`), maps: { ...kept, ...maps }, opacity: 1, alphaCutoff: undefined });
          names.push(copy.name);
          copies.set(id, copy);
        }
        const own = copies.get(target.materialId)?.id ?? target.materialId;
        const mesh = mapFaceMaterials(target.mesh, (id) => copies.get(id)?.id ?? id);
        storeUnchanged(ctx, before, {
          ...stored,
          materials: { ...stored.materials, ...Object.fromEntries([...copies.values()].map((m) => [m.id, m])) },
          objects: { ...stored.objects, [target.id]: { ...target, mesh, materialId: own } },
        });
        return { targetId: target.id, materialIds: [...copies.values()].map((m) => m.id), textureIds: maps, ...measured, ...withWarnings(warnings) };
      });
    },
  }),
];

const single = new Map<string, AnyCommand>([...lookBakeCommands, ...bakeCommands].map((c) => [c.id, c as AnyCommand]));
const batchKinds = { wear: 'bake.wear', transfer: 'bake.transfer', normal: 'bake.normal', ao: 'bake.ao' } as const;

export const bakeBatchCommand = defineCommand({
  id: 'bake.batch',
  title: 'Viele Objekte backen',
  description:
    'Run the same bake on many objects, or on the objects of many model files. `bake`: wear, transfer, normal or ao, i.e. bake.wear, bake.transfer, bake.normal, bake.ao; `settings` are the parameters of that tool without targetId and sourceIds, the same for all. Objects without usable UVs get new ones first (`unwrap`). ' +
    "transfer and normal need a source per target: `sources` is its name with {name} for the name of the target, e.g. \"{name}_high\" (a pattern such as \"{name}_high*\" may match several). Objects that serve as a source, and targets without one, are left out. " +
    'An object that fails is reported and the others go on. In the document everything is one undo step; files are saved one by one and must not be open. Placed assets, instance sets and cuboid elements are skipped. dryRun lists what would be baked. Returns { baked, failed: { items: [{ object, file, error }] }, files (changed), results }.',
  params: z.object({
    ids: z.array(z.string()).min(1).optional().describe(`Targets in the document: ${REFS_HINT}. Either this or files.`),
    files: z.array(z.string()).min(1).optional().describe(FILES_HINT),
    objects: z.array(z.string()).min(1).optional().describe('With files: only objects with these names or patterns. Default: all.'),
    bake: z.enum(['wear', 'transfer', 'normal', 'ao']),
    sources: z.string().optional(),
    settings: z.record(z.string(), z.unknown()).default({}),
    unwrap: unwrapParam,
    dryRun: dryRunParam,
  }),
  async run(ctx, p) {
    if ((p.ids === undefined) === (p.files === undefined)) throw new Error('Give either ids (objects of the document) or files');
    const needsSource = p.bake === 'transfer' || p.bake === 'normal';
    if (needsSource && !p.sources?.includes('{name}')) throw new Error(`bake "${p.bake}" needs "sources", the name of each target's source with {name} in it, e.g. "{name}_high"`);
    const command = single.get(batchKinds[p.bake])!;
    const known = Object.keys(command.params.shape).filter((key) => !['targetId', 'sourceIds', 'dryRun', 'unwrap'].includes(key));
    const wrong = Object.keys(p.settings).filter((key) => !known.includes(key));
    if (wrong.length > 0) throw new Error(`Unknown setting(s) ${wrong.join(', ')}. ${command.id} knows: ${known.join(', ')}`);
    command.params.parse({ ...p.settings, targetId: 'x', ...(needsSource ? { sourceIds: ['x'] } : {}) });

    /** The targets of a document with their sources. */
    const plan = (state: DocState, refs: readonly string[]) => {
      const pairs = resolveObjectIds(state, refs).flatMap((id) => {
        const o = state.objects[id];
        if (o.asset || o.cuboid || o.instances || o.mesh.faces.length === 0) return [];
        if (!needsSource) return [{ id, name: o.name, sourceIds: [] as string[] }];
        let sourceIds: string[] = [];
        try {
          // The name is meant literally, also if it looks like a pattern.
          sourceIds = resolveObjectIds(state, [p.sources!.replaceAll('{name}', o.name.replace(/[*?[\]]/g, '?'))]).filter((x) => x !== id);
        } catch {
          // No such object: this target has no source.
        }
        return sourceIds.length > 0 ? [{ id, name: o.name, sourceIds }] : [];
      });
      const serving = new Set(pairs.flatMap((pair) => pair.sourceIds));
      return pairs.filter((pair) => !serving.has(pair.id));
    };

    const before = docState(ctx);
    const failed: { object?: string; file?: string; error: string }[] = [];
    const results: Record<string, unknown>[] = [];
    const paths = p.files ? await lowpoFiles(ctx, p.files) : [];
    if (!p.dryRun) assertNotOpen(ctx, paths);
    let baked = 0;
    const work = watchedWork(ctx.services, 'Bake batch', p.files ? paths.length : null);

    const bakeAll = async (document: HeadlessDocument, refs: readonly string[], file?: string): Promise<number> => {
      const pairs = plan(document.state, refs);
      let count = 0;
      for (const [i, pair] of pairs.entries()) {
        await work.pause();
        if (!p.files) work.step(i, pair.name);
        const where = { object: pair.name, ...(file ? { file } : {}) };
        if (p.dryRun) {
          results.push({ ...where, ...(needsSource ? { sources: pair.sourceIds.map((id) => document.state.objects[id].name) } : {}) });
          continue;
        }
        const start = document.state;
        try {
          const own = 'unwrap' in command.params.shape;
          if (!own) {
            const ready = bakeableTarget(document.state, pair.id, p.unwrap, Number(p.settings.size ?? 1024));
            if (ready.unwrapped) updateDocState(document.ctx, () => ready.state);
          }
          const result = (await document.run(command, { ...p.settings, ...(own ? { unwrap: p.unwrap } : {}), targetId: pair.id, ...(needsSource ? { sourceIds: pair.sourceIds } : {}) })) as Record<string, unknown>;
          const { warnings, coverage, edges, dirt } = result;
          results.push({ ...where, ...(coverage !== undefined ? { coverage } : {}), ...(edges !== undefined ? { edges, dirt } : {}), ...(warnings ? { warnings } : {}) });
          count++;
        } catch (error) {
          updateDocState(document.ctx, () => start);
          failed.push({ ...where, error: error instanceof Error ? error.message : String(error) });
        }
      }
      baked += count;
      return count;
    };

    return work.finish(async () => {
      const changed: string[] = [];
      if (p.ids) {
        const document = headlessDocument('batch', before, ctx.services);
        if ((await bakeAll(document, p.ids)) > 0) storeUnchanged(ctx, before, document.state);
      } else {
        for (const [i, path] of paths.entries()) {
          work.step(i, path);
          try {
            const document = await openFile(ctx, path);
            const matchers = p.objects?.map(globMatcher);
            const refs = document.state.order.filter((id) => !matchers || matchers.some((matches) => matches(document.state.objects[id].name)));
            if (refs.length === 0 || (await bakeAll(document, refs, path)) === 0) continue;
            await saveFile(ctx, path, document);
            changed.push(path);
          } catch (error) {
            failed.push({ file: path, error: error instanceof Error ? error.message : String(error) });
          }
        }
      }
      if (results.length === 0 && failed.length === 0) throw new Error(`Nothing to bake${needsSource ? `: no object has a source named "${p.sources}"` : ''}`);
      return { ...(p.dryRun ? { dryRun: true } : { baked }), failed: shortList(failed), ...(p.files ? { files: shortList(changed, 100) } : {}), results: shortList(results) };
    });
  },
});
