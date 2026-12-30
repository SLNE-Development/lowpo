// render.unity_preview: the model as Unity's URP will show it, without opening Unity (snapshots/unityLook.ts).
import { z } from 'zod';
import { describeBounds } from '../bounds';
import { checkOutput, deliver, requireSnapshots, singleTarget, viewSheet } from '../capture/run';
import { colorSchema } from '../materials';
import { REFS_HINT, resolveObjectIds } from '../refs';
import { viewSchema, VIEWS_HINT } from './capture';
import { defineCommand, type AnyCommand } from './registry';

export const unityPreviewCommands: readonly AnyCommand[] = [
  defineCommand({
    id: 'render.unity_preview',
    title: 'Vorschau wie in Unity (URP)',
    description:
      'Quick picture of a document or model file with the colours it will have in Unity\'s Universal Render Pipeline, before exporting: directional light of 5000 K with shadows, ambient light and reflections of the default skybox, tonemapping "Neutral", as in a new URP scene. ' +
      'Darker and less even than view_screenshot and image_capture, so materials that only look right in the editor show here. The look is measured from Unity 6 (URP 17); a scene with its own light, exposure, bloom or baked light looks different. Nothing in the document changes. ' +
      `${VIEWS_HINT} Several views go on one sheet. Returns the image and { name, size, triangles, pictures: [{ name, camera, rect }], warnings }; with output (a .png path or a folder) the file is written and its path returned in files instead of the image. ` +
      'Example: { views: ["iso", "front"], output: "C:/game/preview.png" }.',
    params: z.object({
      file: z.string().min(1).optional().describe('Absolute path of a .lowpo, .obj, .glb or .gltf file; default: the document.'),
      views: z.array(viewSchema).min(1).max(12).default(['iso']),
      width: z.number().int().min(64).max(4096).default(960).describe('Of each view, pixels.'),
      height: z.number().int().min(64).max(4096).default(720),
      columns: z.number().int().min(1).max(12).optional().describe('Views per row of the sheet; default as square as possible.'),
      sun: z
        .tuple([z.number().min(-90).max(90), z.number().min(-360).max(360)])
        .default([50, 150])
        .describe('Rotation of the directional light as in Unity: [X, Y] in degrees. Default [50, 150] lights the front (+Z); a new Unity scene has [50, -30], which lights the back.'),
      intensity: z.number().min(0).max(20).default(2).describe('Of the directional light, as in Unity\'s inspector.'),
      ground: z.boolean().default(true).describe('A grey floor under the model that takes its shadow.'),
      background: colorSchema('Background').optional().describe('#rrggbb instead of the sky.'),
      hideIds: z.array(z.string()).max(2000).optional().describe(`Objects left out, e.g. collision meshes (${REFS_HINT}).`),
      onlyIds: z.array(z.string()).max(2000).optional().describe(`Show and frame only these objects (${REFS_HINT}).`),
      fov: z.number().min(1).max(120).optional().describe('Field of view of the presets, default 40.'),
      output: z.string().min(1).optional().describe('Absolute .png path or folder to write to.'),
    }),
    history: false,
    concurrent: true,
    async run(ctx, p) {
      const snapshots = requireSnapshots(ctx.services);
      checkOutput(p.output);
      const target = await singleTarget(ctx, p.file);
      const { state, warnings } = await target.load();
      const result = await snapshots.render(state, p.views, {
        width: p.width,
        height: p.height,
        unity: { sun: p.sun, intensity: p.intensity, ground: p.ground },
        background: p.background,
        hideIds: p.hideIds && resolveObjectIds(state, p.hideIds),
        onlyIds: p.onlyIds && resolveObjectIds(state, p.onlyIds),
        fov: p.fov,
      });
      const { pictures } = result;
      if (pictures.length === 0) throw new Error(`Nothing to show: ${result.warnings.join(' ') || 'no view could be drawn'}`);
      const { base64, rects } = await viewSheet(ctx.services, pictures, p.width, p.height, p.columns);
      return {
        ...(await deliver(ctx.services, null, [{ label: target.name, base64 }], p.output, `${target.name}-urp`)),
        name: target.name,
        ...(target.file ? { file: target.file } : {}),
        size: result.bounds ? describeBounds(result.bounds).size : null,
        triangles: result.triangles,
        pictures: pictures.map((picture, i) => ({ name: picture.name, camera: picture.camera, rect: rects[i] })),
        warnings: [...warnings, ...result.warnings],
      };
    },
  }),
];
