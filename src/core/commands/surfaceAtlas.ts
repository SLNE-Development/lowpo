// Many materials as one: material.bake_atlas and material.make_palette, on objects of the document or on files.
import { z } from 'zod';
import { globMatcher, REFS_HINT, resolveObjectIds } from '../refs';
import { newId, own, uniqueName } from '../state';
import { applyAtlas, atlasMaterial, atlasRegions, atlasSlots, drawAtlas, planAtlas, unusedMaterials, type AtlasModel, type AtlasOptions } from '../surface/atlas';
import { dryRunParam, faceTargets, makeTexture, pacer, round, shortList } from '../surface/common';
import { assertNotOpen, FILES_HINT, lowpoFiles, openFile, saveFile } from '../surface/modelFiles';
import type { DocState, Material, Texture, TextureSlot } from '../types';
import type { HeadlessDocument } from '../batch/headless';
import { defineCommand, docState, updateDocState, withWarnings, type CommandContext } from './registry';

const slotLabel: Record<TextureSlot, string> = { baseColor: 'Color', normal: 'Normal', roughness: 'Roughness', metallic: 'Metallic', emissive: 'Emissive', occlusion: 'Occlusion' };

interface AtlasParams {
  ids?: string[];
  files?: string[];
  materials?: string[];
  name: string;
  removeUnused: boolean;
  dryRun: boolean;
}

/** Objects of a file whose own mesh can be changed; the others are named in `left`. */
function changeable(state: DocState, file: string, left: string[]): string[] {
  return state.order.filter((id) => {
    const o = state.objects[id];
    if (o.mesh.faces.length === 0) return false;
    if (!o.asset && !o.cuboid) return true;
    left.push(`${file}: "${o.name}" (${o.asset ? 'a placed asset' : 'a cuboid element'})`);
    return false;
  });
}

async function runAtlas(ctx: CommandContext, p: AtlasParams, options: Omit<AtlasOptions, 'include'>) {
  if ((p.ids === undefined) === (p.files === undefined)) throw new Error('Give either ids (objects of the document) or files');
  const before = docState(ctx);
  const left: string[] = [];
  const documents: { path: string; document: HeadlessDocument }[] = [];
  const models: AtlasModel[] = [];
  if (p.ids) models.push({ name: 'document', state: before, ids: faceTargets(before, { ids: resolveObjectIds(before, p.ids) }).map((t) => t.object.id) });
  else {
    const paths = await lowpoFiles(ctx, p.files!);
    if (!p.dryRun) assertNotOpen(ctx, paths);
    for (const path of paths) {
      const document = await openFile(ctx, path);
      documents.push({ path, document });
      models.push({ name: path, state: document.state, ids: changeable(document.state, path, left) });
    }
  }
  let include: AtlasOptions['include'];
  if (p.materials) {
    if (p.ids) {
      const matchers = p.materials.map((ref) => (own(before.materials, ref) ? (m: Material) => m.id === ref : ((matches) => (m: Material) => matches(m.name))(globMatcher(ref))));
      include = (m) => matchers.some((matches) => matches(m));
    } else {
      const matchers = p.materials.map(globMatcher);
      include = (m) => matchers.some((matches) => matches(m.name));
    }
  }
  const plan = planAtlas(models, { ...options, include });
  if (plan.entries.length === 0) throw new Error(`Nothing to combine${plan.skipped.length > 0 ? `: ${plan.skipped.slice(0, 5).map((s) => `"${s.material}" ${s.reason}`).join('; ')}` : ''}`);
  const slots = atlasSlots(plan.entries);
  const used = plan.entries.reduce((n, e) => n + (e.cell[2] + options.margin * 2) * (e.cell[3] + options.margin * 2), 0) / plan.size ** 2;
  const summary = {
    size: plan.size,
    scale: round(plan.scale, 3),
    filled: round(used, 3),
    maps: slots,
    materials: shortList(plan.entries.map((e) => ({ name: [...e.names].join(' / '), cell: e.cell, objects: e.uses.length })), 100),
    skipped: shortList(plan.skipped),
    ...(left.length > 0 ? { notChanged: shortList(left, 20) } : {}),
  };
  const warnings = plan.scale < 0.999 ? [`The images did not fit at full resolution: they keep ${Math.round(plan.scale * 100)} % of their width and height. A larger size or fewer materials avoids that.`] : [];

  const textures: Texture[] = [];
  const maps: Partial<Record<TextureSlot, string>> = {};
  let material: Material | null = null;
  if (!p.dryRun) {
    const pause = pacer();
    const job = ctx.services.jobs?.start({ kind: 'other', title: 'Atlas', total: slots.length });
    try {
      for (const [i, slot] of slots.entries()) {
        const texture = await makeTexture(ctx.services, await drawAtlas(ctx.services, plan, slot, options.margin, pause), `${p.name} ${slotLabel[slot]}`, []);
        textures.push(slot === 'baseColor' ? { ...texture, regions: atlasRegions(plan) } : texture);
        maps[slot] = texture.id;
        job?.progress(i + 1);
      }
      job?.finish();
    } catch (error) {
      job?.fail(error);
      throw error;
    }
    material = atlasMaterial(plan.entries, newId(), p.name, maps);
  }

  /** The document with the atlas; its materials that nothing shows any more are named, or removed. */
  const store = (state: DocState, model: number): { state: DocState; unused: string[] } => {
    const names = Object.values(state.textures).map((t) => t.name);
    const added = textures.map((t) => {
      const texture = { ...t, name: uniqueName(names, t.name) };
      names.push(texture.name);
      return [t.id, texture] as const;
    });
    const own = material!;
    const next: DocState = {
      ...applyAtlas(state, plan, model, own.id),
      textures: { ...state.textures, ...Object.fromEntries(added) },
      materials: { ...state.materials, [own.id]: { ...own, name: uniqueName(Object.values(state.materials).map((m) => m.name), own.name) } },
    };
    const replaced = plan.entries.flatMap((e) => e.uses.filter((u) => u.model === model).flatMap((u) => replacedMaterials(state, u.objectId, u.faces.keys())));
    const unused = unusedMaterials(next, replaced);
    if (!p.removeUnused || unused.length === 0) return { state: next, unused };
    const gone = new Set(unused);
    const materials = Object.fromEntries(Object.entries(next.materials).filter(([id]) => !gone.has(id)));
    // Their images go too, unless another material shows them.
    const images = new Set(unused.flatMap((id) => Object.values(next.materials[id].maps)));
    for (const m of Object.values(materials)) for (const id of Object.values(m.maps)) images.delete(id);
    return { state: { ...next, materials, textures: Object.fromEntries(Object.entries(next.textures).filter(([id]) => !images.has(id))) }, unused };
  };
  const nameOf = (state: DocState) => (id: string) => state.materials[id]?.name ?? id;

  if (p.ids) {
    if (p.dryRun) return { dryRun: true, ...summary, ...withWarnings(warnings) };
    if (docState(ctx) !== before) throw new Error('The document was changed while the atlas was drawn, so nothing was stored. Run the command again.');
    const result = store(before, 0);
    updateDocState(ctx, () => result.state);
    return { materialId: material!.id, textureIds: maps, ...summary, unused: shortList(result.unused.map(nameOf(before))), ...withWarnings(warnings) };
  }
  const changed: string[] = [];
  for (const [i, { path, document }] of documents.entries()) {
    if (!plan.entries.some((e) => e.uses.some((u) => u.model === i))) continue;
    changed.push(path);
    if (p.dryRun) continue;
    updateDocState(document.ctx, (s) => store(s, i).state);
    await saveFile(ctx, path, document);
  }
  return { ...(p.dryRun ? { dryRun: true } : { material: p.name }), files: shortList(changed, 100), ...summary, ...withWarnings(warnings) };
}

function replacedMaterials(state: DocState, objectId: string, faces: Iterable<number>): string[] {
  const { mesh, materialId } = state.objects[objectId];
  const ids = new Set<string>();
  for (const f of faces) {
    const id = mesh.faceMaterials?.[f] ?? materialId;
    if (id) ids.add(id);
  }
  return [...ids];
}

const shared = {
  ids: z.array(z.string()).min(1).optional().describe(`Objects of the document: ${REFS_HINT}. Either this or files.`),
  files: z.array(z.string()).min(1).optional().describe(`${FILES_HINT} All objects of all files get the same material; the files are changed on disk and must not be open.`),
  materials: z.array(z.string()).min(1).optional().describe('Only these materials (names or glob patterns). Default: all that the objects show.'),
  removeUnused: z.boolean().default(false).describe('Also delete the replaced materials that nothing shows any more, and the images only they used.'),
  dryRun: dryRunParam,
};
const RESULT =
  'Objects keep their geometry, vertex colours, marks and modifiers; only UVs and materials change. Placed assets and cuboid elements are refused (in files: left alone and listed). In the document it is one undo step. dryRun reports the layout without drawing.';

export const atlasCommands = [
  defineCommand({
    id: 'material.bake_atlas',
    title: 'Texturatlas erstellen',
    description:
      'Combine the materials of one or many objects, or of many model files, into ONE material with one set of textures, so that everything draws in a single call. Each image gets its cell in the atlas (only the part the faces use, at full resolution where it fits), plain colours get small swatches, and the UVs of every face are moved to its cell, so the objects look as before. Base colour factors, roughness, metallic and emission are drawn into maps where the materials differ; equal materials (same values and images, also across files) share a cell. `margin` pixels of edge colour around each cell keep neighbours from bleeding in with mipmaps. ' +
      'Tiling textures are supported by drawing their repetitions; a material that repeats more than `maxRepeats` times on one piece, and transparent (blend) or animated ones, stay as they are and are listed in `skipped`. ' +
      `The cells are saved as named regions of the colour texture (uv.trim_list). ${RESULT} Returns { materialId, textureIds, size, scale (share of the full resolution kept), filled, maps, materials: [{ name, cell [x, y, width, height] }], skipped, unused }, for files { files (changed), ... }.`,
    params: z.object({
      ...shared,
      name: z.string().min(1).default('Atlas'),
      size: z.number().int().min(16).max(8192).optional().describe('Width and height in pixels. Default: the smallest power of two that holds everything at full resolution, up to maxSize.'),
      maxSize: z.number().int().min(16).max(8192).default(4096),
      margin: z.number().int().min(0).max(64).default(8),
      maxRepeats: z.number().min(1).max(64).default(4),
    }),
    run: (ctx, p) => runAtlas(ctx, p, { size: p.size, maxSize: p.maxSize, margin: p.margin, swatch: 8, maxRepeats: p.maxRepeats, textured: 'image' }),
  }),

  defineCommand({
    id: 'material.make_palette',
    title: 'Farbpalette erstellen',
    description:
      'Combine the plain colours of objects, or of many model files, into ONE material with a tiny palette texture: every material becomes a small square, and its faces point into the middle of it. The usual way to give a low-poly set a single material. Roughness, metallic and emission become maps of the same layout where they differ. ' +
      "`textured`: materials with images are left alone ('skip', default) or become their average colour ('average'). To keep images use material.bake_atlas. " +
      `The squares are saved as named regions (uv.trim_list). ${RESULT} Returns the same as material.bake_atlas.`,
    params: z.object({
      ...shared,
      name: z.string().min(1).default('Palette'),
      size: z.number().int().min(4).max(4096).optional().describe('Width and height in pixels. Default: the smallest power of two that holds all colours.'),
      cell: z.number().int().min(1).max(256).default(8).describe('Edge of a square in pixels.'),
      textured: z.enum(['skip', 'average']).default('skip'),
    }),
    run: (ctx, p) => runAtlas(ctx, p, { size: p.size, maxSize: 4096, margin: 0, swatch: p.cell, maxRepeats: 1, textured: p.textured }),
  }),
];
