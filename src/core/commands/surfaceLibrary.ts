// The material library of a project: a .lowpo file whose materials are the allowed ones. Models are linked to it by the
// names of their materials. materials.library_save, .library_apply, .overview, .replace_in_files.
import { z } from 'zod';
import { loadModel, MODEL_EXTENSIONS, requireBatch } from '../batch/load';
import { isMinecraft } from '../formats';
import { defaultMaterial, materialAlpha, withoutAlphaDefaults } from '../materials';
import { linearColor } from '../mesh/cornerColors';
import { globMatcher } from '../refs';
import { createDoc, emptyDocState, newId, own, uniqueName } from '../state';
import { serializeProject } from '../project';
import { dryRunParam, shortList } from '../surface/common';
import { assertNotOpen, FILES_HINT, lowpoFiles, openFile, samePath, saveFile } from '../surface/modelFiles';
import { watchedWork } from '../surface/baking';
import { textureSlots } from '../types';
import type { DocState, Material, Texture, TextureSlot } from '../types';
import { isAssetOwnedId } from './assets';
import { baseName, sameMaterial, sameTexture } from './importScene';
import { removeMaterial, replaceMaterial } from './material';
import { defineCommand, docState, updateDocState, withWarnings, type CommandContext } from './registry';

interface Library {
  path: string;
  state: DocState;
  /** By base name. */
  materials: Map<string, Material>;
}

async function readLibrary(ctx: CommandContext, path: string): Promise<Library> {
  if (!/\.lowpo$/i.test(path)) throw new Error('The material library is a .lowpo file (materials.library_save makes one)');
  const { state } = await loadModel(ctx.services, path);
  const materials = new Map<string, Material>();
  for (const m of Object.values(state.materials)) {
    const name = baseName(m.name);
    if (materials.has(name)) throw new Error(`The library has two materials named "${name}"; rename or delete one`);
    materials.set(name, m);
  }
  if (materials.size === 0) throw new Error(`"${path}" contains no materials`);
  return { path, state, materials };
}

/** The id of a texture of another document in `textures`: one with the same image, or a copy added to it. */
function textureIn(textures: Record<string, Texture>, source: Texture): string {
  const known = Object.values(textures).find((t) => !isAssetOwnedId(t.id) && sameTexture(t, source));
  if (known) return known.id;
  const id = newId();
  textures[id] = { ...source, id, name: uniqueName(Object.values(textures).map((t) => t.name), source.name) };
  return id;
}

/** `state` where material `id` has the values and images of `source`; its name and id stay unless `name` is given. */
function withValues(state: DocState, id: string, source: Material, sourceTextures: DocState['textures'], name?: string): DocState {
  const textures = { ...state.textures };
  const maps: Partial<Record<TextureSlot, string>> = {};
  for (const slot of textureSlots) {
    const texture = own(sourceTextures, source.maps[slot] ?? '');
    if (texture) maps[slot] = textureIn(textures, texture);
  }
  const old = own(state.materials, id);
  const material: Material = { ...source, id, name: name ?? old?.name ?? source.name, maps };
  return withoutOrphans({ ...state, textures, materials: { ...state.materials, [id]: material } }, Object.values(old?.maps ?? {}));
}

/** Drops those of the given textures that no material shows any more. */
function withoutOrphans(state: DocState, candidates: readonly string[]): DocState {
  const used = new Set(Object.values(state.materials).flatMap((m) => Object.values(m.maps)));
  const gone = candidates.filter((id) => !used.has(id) && state.textures[id]);
  if (gone.length === 0) return state;
  return { ...state, textures: Object.fromEntries(Object.entries(state.textures).filter(([id]) => !gone.includes(id))) };
}

/** Everything that showed material `from` shows `to`, and `from` is gone. Asset definitions keep theirs; their placements are overridden. */
function mergedMaterial(state: DocState, from: string, to: string): DocState {
  const objects = { ...state.objects };
  for (const id of state.order) objects[id] = replaceMaterial(state, objects[id], from, to);
  const maps = Object.values(state.materials[from].maps);
  return withoutOrphans(removeMaterial({ ...state, objects }, from), maps);
}

/** Brings the materials of a document that the library has by name up to date with it. */
function applyLibrary(state: DocState, library: Library): { state: DocState; updated: string[]; merged: number; unknown: string[]; assetOwned: string[] } {
  const updated: string[] = [];
  const unknown = new Set<string>();
  const assetOwned = new Set<string>();
  let merged = 0;
  const combined = { ...library.state.textures, ...state.textures };
  const first = new Map<string, string>();
  for (const material of Object.values(state.materials)) {
    const name = baseName(material.name);
    const source = library.materials.get(name);
    if (!source) {
      unknown.add(name);
      continue;
    }
    const same = sameMaterial(material, source, combined);
    if (isAssetOwnedId(material.id)) {
      if (!same) assetOwned.add(name);
      continue;
    }
    const before = first.get(name);
    if (before !== undefined) {
      state = mergedMaterial(state, material.id, before);
      merged++;
      continue;
    }
    first.set(name, material.id);
    if (same) continue;
    state = withValues(state, material.id, source, library.state.textures);
    updated.push(name);
  }
  return { state, updated, merged, unknown: [...unknown], assetOwned: [...assetOwned] };
}

/** CIE Lab of a base colour: distances in it follow the eye; below about 2.3 two colours look the same. */
function lab(hex: string): [number, number, number] {
  const [r, g, b] = linearColor(hex);
  const f = (t: number) => (t > 216 / 24389 ? Math.cbrt(t) : (t * 24389) / 27 / 116 + 16 / 116);
  const [x, y, z] = [f((0.4124 * r + 0.3576 * g + 0.1805 * b) / 0.95047), f(0.2126 * r + 0.7152 * g + 0.0722 * b), f((0.0193 * r + 0.1192 * g + 0.9505 * b) / 1.08883)];
  return [116 * y - 16, 500 * (x - y), 200 * (y - z)];
}

interface Variant {
  name: string;
  /** Values without id and name, with the numbers of the images. */
  key: string;
  material: Material;
  images: string;
  files: Set<string>;
  objects: number;
}

const describeMaterial = (m: Material, state: DocState) => ({
  baseColor: m.baseColor,
  roughness: m.roughness,
  metallic: m.metallic,
  ...(m.emissive !== '#000000' ? { emissive: m.emissive, emissiveStrength: m.emissiveStrength } : {}),
  ...(m.alphaMode ? { alphaMode: m.alphaMode, opacity: m.opacity ?? 1 } : {}),
  ...(Object.keys(m.maps).length > 0 ? { maps: Object.fromEntries(textureSlots.flatMap((slot) => (m.maps[slot] ? [[slot, own(state.textures, m.maps[slot])?.name ?? '?']] : []))) } : {}),
});

const libraryParam = z.string().describe('Absolute path of the library (.lowpo).');
const filesParam = z.array(z.string()).min(1);
const LINK = 'A model is linked to the library by the names of its materials ("Oak" and its copies "Oak.001" are the same material); there is nothing else to set up.';

export const libraryCommands = [
  defineCommand({
    id: 'materials.library_save',
    title: 'Materialbibliothek speichern',
    description:
      `Write materials of the document, with their images, into the material library of the project: a .lowpo file that holds the allowed materials. ${LINK} ` +
      '`mode`: \'merge\' (default) adds them to the library and overwrites those of the same name, \'replace\' makes them the whole library. Afterwards materials.library_apply brings the models up to date. The library can also be opened and edited like any model. The document is not changed. Returns { path, added, changed, removed, total }.',
    params: z.object({
      path: z.string().describe('Absolute path ending in .lowpo; created if it does not exist.'),
      materials: z.array(z.string()).min(1).optional().describe('Ids, names or glob patterns. Default: all materials of the document.'),
      mode: z.enum(['merge', 'replace']).default('merge'),
      dryRun: dryRunParam,
    }),
    history: false,
    async run(ctx, p) {
      if (!/\.lowpo$/i.test(p.path)) throw new Error('The path of the library must end in .lowpo');
      const { files } = requireBatch(ctx.services);
      const state = docState(ctx);
      const matchers = p.materials?.map((ref) => ({ ref, matches: globMatcher(ref) }));
      const chosen = Object.values(state.materials).filter((m) => !matchers || matchers.some(({ ref, matches }) => ref === m.id || matches(m.name)));
      const missing = matchers?.find(({ ref, matches }) => !Object.values(state.materials).some((m) => ref === m.id || matches(m.name)));
      if (missing) throw new Error(`No material matches "${missing.ref}"`);
      if (chosen.length === 0) throw new Error('The document has no materials');
      const exists = (await files.stat(p.path)) !== null;
      if (!p.dryRun && exists) assertNotOpen(ctx, [p.path]);
      const old = exists ? (await loadModel(ctx.services, p.path)).state : emptyDocState;
      let next: DocState = old;
      const byName = new Map(Object.values(old.materials).map((m) => [baseName(m.name), m]));
      const added: string[] = [];
      const changed: string[] = [];
      const seen = new Map<string, Material>();
      for (const material of chosen) {
        const name = baseName(material.name);
        const twin = seen.get(name);
        if (twin) {
          if (!sameMaterial(twin, material, state.textures)) throw new Error(`"${twin.name}" and "${material.name}" have the same base name but different values. Rename one, or name the one you mean in "materials".`);
          continue;
        }
        seen.set(name, material);
        const known = byName.get(name);
        if (known && sameMaterial(known, material, { ...state.textures, ...old.textures })) continue;
        (known ? changed : added).push(name);
        next = withValues(next, known?.id ?? newId(), material, state.textures, name);
      }
      const removed = p.mode === 'replace' ? Object.values(old.materials).filter((m) => !seen.has(baseName(m.name))) : [];
      for (const m of removed) next = withoutOrphans(removeMaterial(next, m.id), Object.values(m.maps));
      if (!p.dryRun && (next !== old || !exists)) await files.writeText(p.path, serializeProject(createDoc(p.path.replace(/^.*[\\/]|\.lowpo$/gi, ''), next, p.path), { compact: true }));
      return { path: p.path, added: shortList(added), changed: shortList(changed), removed: shortList(removed.map((m) => m.name)), total: Object.keys(next.materials).length, ...(p.dryRun ? { dryRun: true } : {}) };
    },
  }),

  defineCommand({
    id: 'materials.library_apply',
    title: 'Materialbibliothek anwenden',
    description:
      `Make materials equal to those of the same name in the material library, in the open document or in many .lowpo files: values and images are taken over, copies ("Oak.001") are merged into one material. ${LINK} So a colour changed in the library reaches every model. Materials the library does not have stay and are listed as notInLibrary. Materials that belong to a placed asset follow the asset's own file: they are listed in assetMaterials; run this on that file and reload the asset. ` +
      'Without files: the document, one undo step. Files must not be open; only files that differ are written, and one that cannot be read does not stop the others. Returns { updated, merged, notInLibrary } or, for files, { changedFiles: { items: [{ file, updated, merged }], total }, unchanged, notInLibrary, failed }.',
    params: z.object({ library: libraryParam, files: filesParam.optional().describe(FILES_HINT), dryRun: dryRunParam }),
    async run(ctx, p) {
      const library = await readLibrary(ctx, p.library);
      if (!p.files) {
        const result = applyLibrary(docState(ctx), library);
        if (!p.dryRun && (result.updated.length > 0 || result.merged > 0)) updateDocState(ctx, () => result.state);
        return { updated: shortList(result.updated), merged: result.merged, notInLibrary: shortList(result.unknown), assetMaterials: shortList(result.assetOwned), ...(p.dryRun ? { dryRun: true } : {}) };
      }
      const paths = (await lowpoFiles(ctx, p.files)).filter((path) => samePath(path) !== samePath(p.library));
      const unknown = new Map<string, number>();
      const assetOwned = new Set<string>();
      const result = await overFiles(ctx, 'Apply materials', paths, p.dryRun, (state) => {
        const applied = applyLibrary(state, library);
        for (const name of applied.unknown) unknown.set(name, (unknown.get(name) ?? 0) + 1);
        for (const name of applied.assetOwned) assetOwned.add(name);
        return applied.updated.length > 0 || applied.merged > 0 ? { state: applied.state, info: { updated: applied.updated, merged: applied.merged } } : null;
      });
      return { ...result, notInLibrary: shortList([...unknown].map(([name, files]) => ({ name, files }))), assetMaterials: shortList([...assetOwned]) };
    },
  }),

  defineCommand({
    id: 'materials.replace_in_files',
    title: 'Material in Dateien ersetzen',
    description:
      'Replace materials in many .lowpo files: everything that shows a material named in `from` (exact names or patterns; copies such as "Oak.001" count) shows `to` instead, and the replaced material is removed, with images only it used. `to` is taken from the library if one is given, else from the first of the files that has it (each file that already has a material of that name keeps its own version). Objects, faces with a material of their own and overrides of placed assets are changed; materials inside asset definitions follow the asset\'s own file. ' +
      'Files must not be open. dryRun lists the files that would change. Returns { changedFiles: { items: [{ file, replaced, objects }], total }, unchanged, failed }.',
    params: z.object({
      files: filesParam.describe(FILES_HINT),
      from: z.array(z.string()).min(1).describe('Names or glob patterns of the materials to replace.'),
      to: z.string().min(1).describe('Name of the material that takes their place.'),
      library: libraryParam.optional(),
      dryRun: dryRunParam,
    }),
    async run(ctx, p) {
      const paths = (await lowpoFiles(ctx, p.files)).filter((path) => !p.library || samePath(path) !== samePath(p.library));
      let source: { material: Material; textures: DocState['textures'] } | null = null;
      if (p.library) {
        const library = await readLibrary(ctx, p.library);
        const material = library.materials.get(baseName(p.to));
        if (!material) throw new Error(`The library has no material "${p.to}". It has: ${[...library.materials.keys()].slice(0, 20).join(', ')}`);
        source = { material, textures: library.state.textures };
      } else {
        for (const path of paths) {
          let state: DocState;
          try {
            ({ state } = await loadModel(ctx.services, path));
          } catch {
            // Reported as failed below.
            continue;
          }
          const material = Object.values(state.materials).find((m) => m.name === p.to);
          if (!material) continue;
          source = { material, textures: state.textures };
          break;
        }
        if (!source) throw new Error(`None of these files has a material "${p.to}". Give a library that has it.`);
      }
      const { material: target, textures } = source;
      const matchers = p.from.map(globMatcher);
      return overFiles(ctx, 'Replace materials', paths, p.dryRun, (state) => {
        const replaced = Object.values(state.materials).filter((m) => m.name !== p.to && !isAssetOwnedId(m.id) && matchers.some((matches) => matches(m.name) || matches(baseName(m.name))));
        // Placed assets show materials of their definition: those are overridden, not removed.
        const shown = Object.values(state.materials).filter((m) => isAssetOwnedId(m.id) && matchers.some((matches) => matches(m.name) || matches(baseName(m.name))));
        if (replaced.length === 0 && shown.length === 0) return null;
        let next = state;
        let id = Object.values(state.materials).find((m) => m.name === p.to && !isAssetOwnedId(m.id))?.id;
        if (id === undefined) {
          id = newId();
          next = withValues(next, id, target, textures, uniqueName(Object.values(next.materials).map((m) => m.name), p.to));
        }
        const before = next.objects;
        for (const m of shown) next = { ...next, objects: Object.fromEntries(Object.entries(next.objects).map(([key, o]) => [key, replaceMaterial(next, o, m.id, id!)])) };
        for (const m of replaced) next = mergedMaterial(next, m.id, id);
        const objects = state.order.filter((key) => next.objects[key] !== before[key]).length;
        if (objects === 0 && replaced.length === 0) return null;
        return { state: next, info: { replaced: [...replaced, ...shown].map((m) => m.name), objects } };
      });
    },
  }),

  defineCommand({
    id: 'materials.overview',
    title: 'Materialübersicht',
    description:
      'Which materials the model files of a project use, and where they drift apart. Lists every material (by name without ".001") with the number of files and objects that show it, the materials of every file, names that stand for different values in different files (sameName), pairs of materials with different names that are the same or nearly the same (nearlyEqual: base colour within `tolerance` in Lab distance, 2.3 = just visible; roughness and metal within 0.1; same images), and with `library` the materials that are not in it (notInLibrary) or differ from it (differsFromLibrary). ' +
      'Reads .lowpo, .obj, .glb and .gltf; changes nothing. Long lists are cut; `saveTo` writes everything into a JSON file.',
    params: z.object({
      files: filesParam.describe('Absolute paths of model files, folders (with subfolders) or globs.'),
      library: libraryParam.optional(),
      tolerance: z.number().min(0).max(50).default(5),
      saveTo: z.string().optional().describe('Absolute path of a .json file for the full lists.'),
    }),
    history: false,
    concurrent: true,
    async run(ctx, p) {
      const { files } = requireBatch(ctx.services);
      const library = p.library ? await readLibrary(ctx, p.library) : null;
      const paths = (await files.list(p.files, MODEL_EXTENSIONS)).map((f) => f.path).filter((path) => !p.library || samePath(path) !== samePath(p.library));
      if (paths.length === 0) throw new Error('No model file matches');
      const variants = new Map<string, Variant & { info: object }>();
      const imageIds = new Map<string, number>();
      const failed: { file: string; error: string }[] = [];
      const perFile: { file: string; materials: string[]; unused?: string[]; without?: number }[] = [];
      const differs = new Map<string, string[]>();
      const work = watchedWork(ctx.services, 'Material overview', paths.length);
      const signature = (m: Material, state: DocState) => textureSlots.map((slot) => {
        const texture = own(state.textures, m.maps[slot] ?? '');
        return texture ? (imageIds.get(texture.data) ?? imageIds.set(texture.data, imageIds.size).get(texture.data)) : null;
      });
      return work.finish(async () => {
        for (const [i, path] of paths.entries()) {
          await work.pause();
          work.step(i, path);
          let state: DocState;
          try {
            ({ state } = await loadModel(ctx.services, path));
          } catch (error) {
            failed.push({ file: path, error: error instanceof Error ? error.message : String(error) });
            continue;
          }
          const uses = new Map<string, number>();
          let without = 0;
          for (const o of Object.values(state.objects)) {
            const shown = new Set<string | null>(o.asset ? (state.assets?.[o.asset.id]?.parts ?? []).map((part) => o.asset!.overrides?.[part.name] ?? o.asset!.overrides?.['*'] ?? part.materialId) : o.mesh.faces.map((_, f) => o.mesh.faceMaterials?.[f] ?? o.materialId));
            if (shown.has(null)) without++;
            for (const id of shown) if (id !== null) uses.set(id, (uses.get(id) ?? 0) + 1);
          }
          const names = new Set<string>();
          const unused = new Set<string>();
          for (const m of Object.values(state.materials)) {
            const name = baseName(m.name);
            (uses.has(m.id) ? names : unused).add(name);
            const images = JSON.stringify(signature(m, state));
            const { alphaMode, opacity, alphaCutoff, doubleSided, baseColor, metallic, roughness, emissive, emissiveStrength, normalScale } = withoutAlphaDefaults(m);
            const key = JSON.stringify([baseColor, metallic, roughness, emissive, emissiveStrength, normalScale, alphaMode, opacity, alphaCutoff, doubleSided, images]);
            const known = variants.get(`${name}\n${key}`) ?? { name, key, material: m, images, files: new Set<string>(), objects: 0, info: describeMaterial(m, state) };
            known.files.add(path);
            known.objects += uses.get(m.id) ?? 0;
            variants.set(`${name}\n${key}`, known);
            const reference = library?.materials.get(name);
            if (reference && !sameMaterial(m, reference, { ...library!.state.textures, ...state.textures })) (differs.get(name) ?? differs.set(name, []).get(name)!).push(path);
          }
          perFile.push({ file: path, materials: [...names].sort(), ...(unused.size > 0 ? { unused: [...unused].sort() } : {}), ...(without > 0 ? { without } : {}) });
        }
        const all = [...variants.values()].sort((a, b) => b.files.size - a.files.size || (a.name < b.name ? -1 : a.name > b.name ? 1 : a.key < b.key ? -1 : 1));
        const byName = new Map<string, typeof all>();
        for (const v of all) (byName.get(v.name) ?? byName.set(v.name, []).get(v.name)!).push(v);
        const materials = [...byName].map(([name, list]) => ({ name, files: new Set(list.flatMap((v) => [...v.files])).size, objects: list.reduce((n, v) => n + v.objects, 0), ...(list.length > 1 ? { versions: list.length } : {}), ...list[0].info }));
        const sameName = [...byName].filter(([, list]) => list.length > 1).map(([name, list]) => ({ name, versions: list.map((v) => ({ ...v.info, files: [...v.files].slice(0, 5), fileCount: v.files.size })) }));
        const nearlyEqual: { a: string; b: string; distance: number; files: number }[] = [];
        const reported = new Set<string>();
        const colors = all.map((v) => lab(v.material.baseColor));
        for (let i = 0; i < all.length; i++) {
          for (let j = i + 1; j < all.length; j++) {
            const [a, b] = [all[i], all[j]];
            if (a.name === b.name || a.images !== b.images) continue;
            const distance = Math.hypot(...colors[i].map((x, k) => x - colors[j][k]));
            if (distance > p.tolerance || !alike(a.material, b.material)) continue;
            const pair = [a.name, b.name].sort().join('\n');
            if (reported.has(pair)) continue;
            reported.add(pair);
            nearlyEqual.push({ a: a.name, b: b.name, distance: Math.round(distance * 10) / 10, files: new Set([...a.files, ...b.files]).size });
          }
        }
        nearlyEqual.sort((x, y) => x.distance - y.distance || y.files - x.files || (x.a < y.a ? -1 : 1));
        const notInLibrary = library ? materials.filter((m) => !library.materials.has(m.name)).map((m) => ({ name: m.name, files: m.files })) : null;
        const differing = [...differs].map(([name, list]) => ({ name, files: [...new Set(list)] }));
        if (p.saveTo) await files.writeText(p.saveTo, JSON.stringify({ materials, files: perFile, sameName, nearlyEqual, notInLibrary, differsFromLibrary: library ? differing : null, failed }, null, 2));
        return {
          fileCount: perFile.length,
          materials: shortList(materials),
          files: shortList(perFile),
          sameName: shortList(sameName, 20),
          nearlyEqual: shortList(nearlyEqual),
          ...(library ? { notInLibrary: shortList(notInLibrary!), differsFromLibrary: shortList(differing.map((d) => ({ name: d.name, files: d.files.slice(0, 5), fileCount: d.files.length }))) } : {}),
          failed: shortList(failed),
          ...(p.saveTo ? { savedTo: p.saveTo } : {}),
        };
      });
    },
  }),
];

/** Whether two materials are close in everything but colour and images. */
function alike(a: Material, b: Material): boolean {
  const [x, y] = [materialAlpha(a), materialAlpha(b)];
  if (x.mode !== y.mode || (x.mode !== 'opaque' && Math.abs(x.opacity - y.opacity) > 0.1)) return false;
  if (Math.abs(a.roughness - b.roughness) > 0.1 || Math.abs(a.metallic - b.metallic) > 0.1) return false;
  const glow = (m: Material) => (m.emissive === defaultMaterial.emissive ? '' : `${m.emissive} ${m.emissiveStrength}`);
  return glow(a) === glow(b);
}

/** Changes files one by one; a file that fails is reported and the others go on. Only changed files are written. */
async function overFiles(ctx: CommandContext, title: string, paths: readonly string[], dryRun: boolean, change: (state: DocState) => { state: DocState; info: object } | null) {
  if (!dryRun) assertNotOpen(ctx, paths);
  const changedFiles: object[] = [];
  const failed: { file: string; error: string }[] = [];
  let unchanged = 0;
  const work = watchedWork(ctx.services, title, paths.length);
  return work.finish(async () => {
    for (const [i, path] of paths.entries()) {
      await work.pause();
      work.step(i, path);
      try {
        const document = await openFile(ctx, path);
        if (isMinecraft(document.state)) throw new Error('Minecraft documents show textures directly and have no materials to change');
        const result = change(document.state);
        if (!result) {
          unchanged++;
          continue;
        }
        if (!dryRun) {
          updateDocState(document.ctx, () => result.state);
          await saveFile(ctx, path, document);
        }
        changedFiles.push({ file: path, ...result.info });
      } catch (error) {
        failed.push({ file: path, error: error instanceof Error ? error.message : String(error) });
      }
    }
    return { ...(dryRun ? { dryRun: true } : {}), changedFiles: shortList(changedFiles, 100), unchanged, failed: shortList(failed), ...withWarnings(failed.length > 0 ? [`${failed.length} file(s) could not be processed`] : []) };
  });
}
