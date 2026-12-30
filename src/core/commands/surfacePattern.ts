// Computed tiling textures (texture.generate_pattern) and what gives a tiling texture away (texture.check_tiling).
import { z } from 'zod';
import { colorSchema, defaultMaterial } from '../materials';
import { REFS_HINT, resolveMaterialId, resolveObjectIds } from '../refs';
import { newId, uniqueName } from '../state';
import { slotNames, watchedWork } from '../surface/baking';
import { dryRunParam, makeTexture, newImage, readTexture, requirePixels, round, sampleImage, type Image } from '../surface/common';
import { checkTiling, drawPattern, patternDefaults, patternKinds } from '../surface/patterns';
import type { Material, Texture, TextureSlot } from '../types';
import { defineCommand, docState, updateDocState } from './registry';
import { resolveTexture } from './surfaceDecal';
import { shownTexture } from './surfaceUv';

const kindHelp = patternKinds.map((kind) => `${kind} (${patternDefaults[kind].names.join(', ')}; ${patternDefaults[kind].meters} m)`).join('; ');

export const patternCommands = [
  defineCommand({
    id: 'texture.generate_pattern',
    title: 'Muster-Textur erzeugen',
    description:
      'Compute a tiling surface texture, no image files needed: matching colour, normal and roughness maps (and metal for rust), without seams, plus a material that uses them. Kinds, with what their `colors` stand for and how large one tile is: ' +
      `${kindHelp}. The result is fully determined by the parameters: another \`seed\` gives another piece of the same surface. ` +
      'Map it in real size with uv.project_world and the returned metersPerTile. Wood grain and brushed metal run along u (uv.align_faces turns it). With `ids` the objects get the material. One undo step. dryRun only reports the size. Returns { materialId, textureIds, metersPerTile }.',
    params: z.object({
      kind: z.enum(patternKinds),
      size: z.number().int().min(32).max(4096).default(1024).describe('Width and height in pixels.'),
      seed: z.number().int().default(1),
      density: z.number().int().min(1).max(8).default(1).describe('How many times as many bricks, boards or threads on one tile; the tile then covers that many times the meters.'),
      colors: z.array(colorSchema('colors')).max(3).default([]).describe('In the order given for the kind; missing ones keep their default.'),
      variation: z.number().min(0).max(2).default(1).describe('How uneven the colours are.'),
      relief: z.number().min(0).max(10).default(1).describe('Strength of the normal map; 1 = true depth.'),
      name: z.string().min(1).optional(),
      ids: z.array(z.string()).min(1).optional().describe(`Objects that get the material: ${REFS_HINT}.`),
      dryRun: dryRunParam,
    }),
    async run(ctx, p) {
      const { names, meters } = patternDefaults[p.kind];
      if (p.colors.length > names.length) throw new Error(`"${p.kind}" has ${names.length} colours: ${names.join(', ')}`);
      const metersPerTile = round(meters * p.density);
      const ids = p.ids ? resolveObjectIds(docState(ctx), p.ids) : [];
      const special = ids.map((id) => docState(ctx).objects[id]).find((o) => o.asset || o.cuboid);
      if (special) throw new Error(`"${special.name}" is ${special.asset ? 'a placed asset' : 'a cuboid element'}; assign the material with material.assign`);
      if (p.dryRun) return { dryRun: true, metersPerTile, pixelsPerMeter: round(p.size / metersPerTile, 1), maps: ['baseColor', 'normal', 'roughness', ...(p.kind === 'rust' ? ['metallic'] : [])] };
      requirePixels(ctx.services);
      const work = watchedWork(ctx.services, `Pattern ${p.kind}`, 1);
      return work.finish(async () => {
        const maps = await drawPattern(p, work.pause);
        const name = p.name ?? p.kind[0].toUpperCase() + p.kind.slice(1);
        const taken = Object.values(docState(ctx).textures).map((t) => t.name);
        const textures: Texture[] = [];
        const slots: Partial<Record<TextureSlot, string>> = {};
        for (const slot of ['baseColor', 'normal', 'roughness', 'metallic'] as const) {
          const image = maps[slot];
          if (!image) continue;
          const texture = await makeTexture(ctx.services, image, `${name} ${slotNames[slot]}`, taken);
          textures.push(texture);
          slots[slot] = texture.id;
        }
        const material: Material = {
          ...defaultMaterial,
          id: newId(),
          name: uniqueName(Object.values(docState(ctx).materials).map((m) => m.name), name),
          baseColor: '#ffffff',
          roughness: 1,
          metallic: maps.metallicValue,
          maps: slots,
        };
        updateDocState(ctx, (s) => ({
          ...s,
          textures: { ...s.textures, ...Object.fromEntries(textures.map((t) => [t.id, t])) },
          materials: { ...s.materials, [material.id]: material },
          objects: {
            ...s.objects,
            ...Object.fromEntries(
              ids.filter((id) => s.objects[id]).map((id) => {
                const { faceMaterials: _faces, ...mesh } = s.objects[id].mesh;
                return [id, { ...s.objects[id], mesh, materialId: material.id }];
              }),
            ),
          },
        }));
        return { materialId: material.id, name: material.name, textureIds: slots, metersPerTile };
      });
    },
  }),

  defineCommand({
    id: 'texture.check_tiling',
    title: 'Kachelung prüfen',
    description:
      'Check whether a texture can be repeated without showing it. Finds visible seams (the step across the left/right and top/bottom edge compared with the usual step between neighbouring pixels), spots that stand out from afar and make the repetition obvious (position in pixels from the top left, difference in brightness), brightness that drifts from one side to the other (e.g. a photo lit from the side), and images that already contain several copies of themselves (`copies` [across, down]: they could be smaller). ' +
      'With `preview` the texture is returned as an image, repeated 3 x 3. Changes nothing. Returns { tiles (no seam), seams, spots, drift, copies, problems }.',
    params: z.object({
      textureId: z.string().optional().describe('Texture (id or name).'),
      materialId: z.string().optional().describe('Or a material: its base colour map.'),
      preview: z.boolean().default(false),
    }),
    history: false,
    async run(ctx, p) {
      if ((p.textureId === undefined) === (p.materialId === undefined)) throw new Error('Give either textureId or materialId');
      const state = docState(ctx);
      const texture = p.textureId !== undefined ? resolveTexture(state, p.textureId) : shownTexture(state, resolveMaterialId(state, p.materialId!));
      if (!texture) throw new Error('This material has no texture');
      const image = await readTexture(ctx.services, texture);
      const report = checkTiling(image);
      const problems = [
        ...report.seams.filter((s) => s.visible).map((s) => `Visible seam at the ${s.edge} edge: the step there is ${round(s.ratio, 1)} times the usual one`),
        ...(report.spots.length > 0 ? [`${report.spots.length} spot(s) stand out and will show the repetition from afar`] : []),
        ...(report.drift.across > 0.06 ? ['The brightness drifts from left to right'] : []),
        ...(report.drift.down > 0.06 ? ['The brightness drifts from top to bottom'] : []),
        ...(report.copies[0] > 1 || report.copies[1] > 1 ? [`The image contains ${report.copies[0]} x ${report.copies[1]} copies of itself; one of them would do`] : []),
      ];
      return {
        ...(p.preview ? { image: await tiled(ctx.services, image) } : {}),
        textureId: texture.id,
        name: texture.name,
        tiles: report.seams.every((s) => !s.visible),
        seams: report.seams.map((s) => ({ ...s, step: round(s.step), usual: round(s.usual), ratio: round(s.ratio, 2) })),
        spots: report.spots.slice(0, 10).map((s) => ({ ...s, difference: round(s.difference, 3) })),
        drift: { across: round(report.drift.across, 3), down: round(report.drift.down, 3) },
        copies: report.copies,
        problems,
      };
    },
  }),
];

/** The image repeated 3 x 3, at most 768 pixels wide or high. */
async function tiled(services: Parameters<typeof requirePixels>[0], image: Image): Promise<{ mimeType: string; base64: string }> {
  const scale = Math.min(1, 256 / Math.max(image.width, image.height));
  const [w, h] = [Math.max(1, Math.round(image.width * scale)), Math.max(1, Math.round(image.height * scale))];
  const out = newImage(w * 3, h * 3);
  const one = [0, 0, 0, 0];
  const n = Math.ceil(1 / scale);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const sum = [0, 0, 0, 0];
      for (let j = 0; j < n; j++) {
        for (let i = 0; i < n; i++) {
          sampleImage(image, (x + (i + 0.5) / n) / w, 1 - (y + (j + 0.5) / n) / h, one, true);
          for (let k = 0; k < 4; k++) sum[k] += one[k] / (n * n);
        }
      }
      for (let j = 0; j < 3; j++) for (let i = 0; i < 3; i++) out.pixels.set(sum, ((y + j * h) * w * 3 + x + i * w) * 4);
    }
  }
  return { mimeType: 'image/png', base64: await requirePixels(services).encode(out.pixels, out.width, out.height) };
}
