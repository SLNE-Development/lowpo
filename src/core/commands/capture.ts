// Pictures: files without opening them, sections, heatmaps, turntables.
import { z } from 'zod';
import { Bvh } from '../../bake/bvh';
import { projectToRect } from '../agent/sheet';
import { cardLayout, cardSheet, type Card } from '../capture/cards';
import { orbitCameras, resolveViews, type Camera } from '../capture/cameras';
import { sizeWords } from '../capture/dimensions';
import { findingCamera, findingCaption, findingSchema, isAbsolutePath, parseReport, resolveFile, worstFirst } from '../capture/findings';
import { flickerFindings, flickerPlaces, shiftedCameras, type FlickerPlace } from '../capture/flicker';
import { encodeGif } from '../capture/gif';
import { asJob, checkOutput, deliver, findTargets, fromFile, outputPaths, requireSheets, requireSnapshots, singleTarget, writeBytes } from '../capture/run';
import { explodeParts, heatmaps, type SnapshotOptions, type SnapshotView } from '../capture/service';
import { boundsOf, modelSoup } from '../capture/soup';
import { describeBounds } from '../bounds';
import type { Finding } from '../check/finding';
import { colorSchema } from '../materials';
import { initModifiers } from '../modifiers/evaluate';
import { REFS_HINT, resolveObjectIds } from '../refs';
import { roundVec3 } from '../transformMath';
import { cullings, shadings, viewPresets, type DocState, type Vec3 } from '../types';
import { requireBatch } from '../batch/load';
import { CULLING_HINT } from './agentView';
import { defineCommand, vec3, type AnyCommand } from './registry';

const viewSchema = z.union([
  z.enum([...viewPresets, 'eye', 'inside']),
  z.object({ position: vec3, target: vec3, fov: z.number().min(1).max(150).optional().describe('Vertical, degrees; default 40.'), name: z.string().max(60).optional() }),
]);

const VIEWS_HINT =
  'Views: the presets front, back, left, right, top, bottom, iso (they name the side the camera is on; front = on +Z) always frame the whole model the same way, so pictures of an old and a new version can be compared; ' +
  '"eye" = a person standing in front of the model (+Z), eyes 1.62 m above its lowest point; "inside" = a person standing in the largest room of the model (a free place on a floor with a roof and walls is looked for); ' +
  '{ position, target, fov?, name? } = a camera of your own in world coordinates.';

/** The look of a picture, shared by all commands here. */
const lookParams = {
  shading: z.enum(shadings).default('material').describe('material (default), solid = plain clay, wireframe = only edges.'),
  culling: z.enum(cullings).default('none').describe(CULLING_HINT),
  edges: z.boolean().default(false).describe('Draws the edges of the polygons over the surfaces (wireframe on top of the material).'),
  heatmap: z
    .enum(heatmaps)
    .optional()
    .describe('Colours by a measure instead of the material, with a legend in the picture: direction = the world axis a face looks along; facing = front blue, back red; texel_density = texture pixels per metre; triangle_density = triangles per m²; material = a colour per material with its area.'),
  heatmapRange: z.tuple([z.number().positive(), z.number().positive()]).optional().describe('[low, high] ends of the scale of texel_density (px/m) or triangle_density (/m²), to compare several pictures. Default: from the model.'),
  background: colorSchema('Background').optional(),
};

const extraParams = {
  section: z
    .object({ point: vec3.optional(), normal: vec3, })
    .optional()
    .describe('Cuts the model open at a plane: the half that normal points to is taken away and the cut is filled (orange). point = a point of the plane, default the middle of the model. Look from the side the normal points to, e.g. { normal: [0, 0, 1] } with view front, { normal: [0, 1, 0], point: [0, 1.5, 0] } with view top for a floor plan.'),
  explode: z
    .object({ distance: z.number().positive().max(20).default(0.6), by: z.enum(explodeParts).default('objects') })
    .optional()
    .describe('Pulls the parts apart: each moves away from the centre by distance x its offset from it. by: objects, groups (outermost ones) or pieces (connected parts of the meshes).'),
  dimensions: z.boolean().default(false).describe('Width, height and depth of the model as dimension lines.'),
  figure: z.boolean().default(false).describe('A 1.75 m tall figure beside the model, for scale.'),
};

type Look = { [K in keyof typeof lookParams]?: z.infer<(typeof lookParams)[K]> };

const lookOf = (p: Look): Pick<SnapshotOptions, 'shading' | 'culling' | 'edges' | 'heatmap' | 'heatmapRange' | 'background'> => ({
  shading: p.shading,
  culling: p.culling,
  edges: p.edges,
  ...(p.heatmap ? { heatmap: p.heatmap } : {}),
  ...(p.heatmapRange ? { heatmapRange: p.heatmapRange } : {}),
  ...(p.background ? { background: p.background } : {}),
});

const asyncParam = z.boolean().default(false).describe('true: returns { jobId } at once; poll job_status, whose result has what this call would return (without the image, so give output).');
const filesParam = (what: string) => z.array(z.string().min(1)).max(2000).optional().describe(what);
const FILES_HINT = 'Absolute paths of model files (.lowpo, .obj, .glb, .gltf), of folders (with their subfolders) or patterns with * ? **. They are not opened as tabs.';

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));
const round = (v: number) => Math.round(v * 1000) / 1000;
/** Lists in results stay short. */
const MAX_LISTED = 100;

function listed<T>(items: readonly T[]): { items: T[]; more?: number } {
  return items.length > MAX_LISTED ? { items: items.slice(0, MAX_LISTED), more: items.length - MAX_LISTED } : { items: [...items] };
}

/** `section` with its point, default the middle of what is shown. */
function sectionOf(state: DocState, section: { point?: Vec3; normal: Vec3 } | undefined, hideIds?: readonly string[], onlyIds?: readonly string[]) {
  if (!section) return undefined;
  if (section.point) return { point: section.point, normal: section.normal };
  const bounds = modelSoup(state, { hideIds, onlyIds }).bounds;
  return { point: bounds ? describeBounds(bounds).center : ([0, 0, 0] as Vec3), normal: section.normal };
}

export const captureCommands: readonly AnyCommand[] = [
  defineCommand({
    id: 'view.set_culling',
    title: 'Rückseiten anzeigen',
    description: `Set how the viewport shows the back of faces, for the user and as the default of view_screenshot. ${CULLING_HINT} To see it in one picture only, pass "culling" to view_screenshot, image_capture or render_image instead. Returns { culling }.`,
    params: z.object({ culling: z.enum(cullings) }),
    history: false,
    run(ctx, { culling }) {
      ctx.set((app) => ((app.culling ?? 'none') === culling ? app : { ...app, culling }));
      return { culling };
    },
  }),

  defineCommand({
    id: 'image.capture',
    title: 'Bild ohne Ansicht aufnehmen',
    description:
      'Picture of a document (documentId, no tab switch) or of a model file that is open nowhere (file), drawn off-screen with fixed cameras: same model and options, same picture. The user\'s viewport does not change. ' +
      `Unlike view_screenshot it can cut the model open (section, the cut is filled), pull it apart (explode), draw dimension lines (dimensions), a 1.75 m figure (figure), edges over the material (edges) and heatmaps with a legend (heatmap), and stand inside a building (view "inside"). ${VIEWS_HINT} ` +
      'Several views go on one sheet. Returns the image and { name, size: [x, y, z], triangles, objects, pictures: [{ name, camera, rect }], section?: { area (m² filled), openLines (cut lines of open meshes, not filled), closedGaps }, warnings }; with output (a .png path or a folder) the file is written and its path returned in files instead of the image.',
    params: z.object({
      file: z.string().min(1).optional().describe('Absolute path of a .lowpo, .obj, .glb or .gltf file; default: the document.'),
      views: z.array(viewSchema).min(1).max(12).default(['iso']),
      width: z.number().int().min(64).max(4096).default(960).describe('Of each view, pixels.'),
      height: z.number().int().min(64).max(4096).default(720),
      columns: z.number().int().min(1).max(12).optional().describe('Views per row of the sheet; default as square as possible.'),
      ...lookParams,
      ...extraParams,
      hideIds: z.array(z.string()).max(2000).optional().describe(`Objects left out (${REFS_HINT}).`),
      onlyIds: z.array(z.string()).max(2000).optional().describe(`Show and frame only these objects (${REFS_HINT}).`),
      fov: z.number().min(1).max(120).optional().describe('Field of view of the presets, default 40.'),
      eyeHeight: z.number().min(0.2).max(5).optional().describe('Eye height for "eye" and "inside", default 1.62 m.'),
      insideViews: z.number().int().min(1).max(8).default(1).describe('How many rooms "inside" shows, one picture each, the largest first.'),
      output: z.string().min(1).optional().describe('Absolute .png path or folder to write to.'),
    }),
    history: false,
    concurrent: true,
    async run(ctx, p) {
      const snapshots = requireSnapshots(ctx.services);
      checkOutput(p.output);
      const target = await singleTarget(ctx, p.file);
      const { state, warnings } = await target.load();
      const hideIds = p.hideIds && resolveObjectIds(state, p.hideIds);
      const onlyIds = p.onlyIds && resolveObjectIds(state, p.onlyIds);
      if (p.section && !p.section.point) await initModifiers();
      const result = await snapshots.render(state, p.views, {
        width: p.width,
        height: p.height,
        ...lookOf(p),
        section: sectionOf(state, p.section, hideIds, onlyIds),
        explode: p.explode,
        dimensions: p.dimensions,
        figure: p.figure,
        hideIds,
        onlyIds,
        fov: p.fov,
        eyeHeight: p.eyeHeight,
        insideViews: p.insideViews,
      });
      const { pictures } = result;
      if (pictures.length === 0) throw new Error(`Nothing to show: ${result.warnings.join(' ') || 'no view could be drawn'}`);
      let base64 = pictures[0].base64;
      let rects = [{ x: 0, y: 0, width: p.width, height: p.height }];
      if (pictures.length > 1) {
        const columns = Math.min(pictures.length, p.columns ?? Math.ceil(Math.sqrt(pictures.length)));
        const layout = { ...cardLayout(pictures.length, 1, p.width, p.height, columns, Math.ceil(pictures.length / columns)) };
        layout.labelHeight = layout.fontSize + 8;
        const sheet = cardSheet(layout, pictures.map((picture) => ({ caption: [picture.name, ''] as const, pictures: [picture] })));
        base64 = await requireSheets(ctx.services).composeSheet({ ...sheet, tiles: sheet.tiles.map((tile) => ({ ...tile, label: tile.label.trimEnd() })) });
        rects = sheet.tiles.map((tile) => tile.image);
      }
      const delivered = await deliver(ctx.services, null, [{ label: target.name, base64 }], p.output, target.name);
      return {
        ...delivered,
        name: target.name,
        ...(target.file ? { file: target.file } : {}),
        size: result.bounds ? describeBounds(result.bounds).size : null,
        triangles: result.triangles,
        objects: result.objects,
        pictures: pictures.map((picture, i) => ({ name: picture.name, camera: picture.camera, rect: rects[i] })),
        ...(result.section ? { section: { ...result.section, area: round(result.section.area) } } : {}),
        ...(result.legend ? { legend: result.legend.entries.map((entry) => entry.label) } : {}),
        warnings: [...warnings, ...result.warnings],
      };
    },
  }),

  defineCommand({
    id: 'image.contact_sheet',
    title: 'Kontaktbogen über Dateien',
    description:
      `Contact sheets of many models: files and folders in, a few large pictures out, each model with its name, width x height x depth and triangles above its views. Nothing is opened as a tab; one model at a time is read, drawn and dropped, so whole folders work. ${VIEWS_HINT} ` +
      'Models that cannot be read are shown as empty tiles and listed in failed. The cameras are fixed: run it before and after a change with the same options to compare. ' +
      'Returns { models, sheets, files?: [paths], failed: [{ file, error }], warnings } and, without output, the first sheet as the image. With output (a folder: contact-sheet-N.png, or a .png path that gets numbers) all sheets are written. ' +
      'Shows as a job that can be cancelled. Example: { files: ["C:/game/models"], views: ["iso", "back"], culling: "back", output: "C:/game/sheets" }.',
    params: z.object({
      files: filesParam(FILES_HINT),
      documents: z.array(z.string()).max(200).optional().describe('Ids of open documents to show (after the files). Without files and documents: the document the call is about.'),
      views: z.array(viewSchema).min(1).max(8).default(['iso']),
      columns: z.number().int().min(1).max(32).optional().describe('Models per row; default: what fits a sheet of about 2400 pixels.'),
      rows: z.number().int().min(1).max(32).optional().describe('Rows per sheet, more models go on further sheets; default: what fits about 2400 pixels.'),
      tileWidth: z.number().int().min(64).max(2048).default(360).describe('Of each view, pixels.'),
      tileHeight: z.number().int().min(64).max(2048).default(270),
      ...lookParams,
      dimensions: extraParams.dimensions,
      figure: extraParams.figure,
      output: z.string().min(1).optional().describe('Absolute folder, or .png path, to write the sheets to.'),
      async: asyncParam,
    }),
    history: false,
    concurrent: true,
    async run(ctx, p) {
      const snapshots = requireSnapshots(ctx.services);
      const sheets = requireSheets(ctx.services);
      checkOutput(p.output);
      const targets = await findTargets(ctx, p.files, p.documents);
      const layout = cardLayout(targets.length, p.views.length, p.tileWidth, p.tileHeight, p.columns, p.rows);
      const perSheet = layout.columns * layout.rows;
      const count = Math.ceil(targets.length / perSheet);
      return asJob(ctx, { kind: 'batch', title: 'image_contact_sheet', detail: p.output, total: targets.length, background: p.async }, async (progress) => {
        const images: { label: string; base64: string }[] = [];
        const written: string[] = [];
        const failed: { file: string; error: string }[] = [];
        const warnings: string[] = [];
        const paths = p.output ? outputPaths(p.output, count, 'contact-sheet') : [];
        for (let sheet = 0; sheet < count; sheet++) {
          const cards: Card[] = [];
          for (const [i, target] of targets.slice(sheet * perSheet, (sheet + 1) * perSheet).entries()) {
            progress.step(sheet * perSheet + i, target.name);
            try {
              const { state, warnings: notes } = await target.load();
              const result = await snapshots.render(state, p.views, { width: p.tileWidth, height: p.tileHeight, ...lookOf(p), dimensions: p.dimensions, figure: p.figure });
              // `inside` gives no picture without a room; the other views keep their places.
              const pictures = p.views.map((view, k) => ({ base64: pictureOf(result.pictures, p.views, view, k) }));
              for (const note of [...notes, ...result.warnings]) warnings.push(`${target.name}: ${note}`);
              const size = result.bounds ? sizeWords(result.bounds) : 'empty';
              cards.push({ caption: [target.name, `${size} | ${result.triangles} tris`], pictures });
            } catch (error) {
              failed.push({ file: target.file ?? target.name, error: errorText(error) });
              cards.push({ caption: [target.name, `not drawn: ${errorText(error)}`], pictures: p.views.map(() => ({ base64: null })) });
            }
          }
          if (failed.length === targets.length) throw new Error(`None of the ${targets.length} models could be drawn. ${failed[0].file}: ${failed[0].error}`);
          progress.step(sheet * perSheet + cards.length);
          const base64 = await sheets.composeSheet(cardSheet(layout, cards));
          const label = `${sheet + 1} / ${count}`;
          if (paths[sheet]) {
            // Written at once, so that a folder of thousands does not pile up in memory.
            await writeBytes(ctx.services, paths[sheet], Uint8Array.from(atob(base64), (c) => c.charCodeAt(0)));
            written.push(paths[sheet]);
          } else images.push({ label, base64 });
        }
        const delivered = images.length ? await deliver(ctx.services, 'Contact sheet', images, undefined, '') : { files: written };
        const notes = listed(warnings);
        const errors = listed(failed);
        return {
          ...delivered,
          models: targets.length,
          sheets: count,
          columns: layout.columns,
          rows: Math.min(layout.rows, Math.ceil(targets.length / layout.columns)),
          failed: errors.items,
          ...(errors.more ? { moreFailed: errors.more } : {}),
          warnings: notes.items,
          ...(notes.more ? { moreWarnings: notes.more } : {}),
        };
      });
    },
  }),

  defineCommand({
    id: 'image.findings',
    title: 'Bilder zu Funden',
    description:
      'One close-up per finding of a check, with the faces concerned in red (they shine through what covers them), the worst first, on a few contact sheets. report = the JSON file model_check wrote ({ findings: [...] }), or pass findings directly. ' +
      'Each picture is taken with the camera of the finding (without one: from in front of its faces) and captioned with rank, file, rule, severity, area, objects and materials. File names in findings are relative to the root of the report, else to its folder (root overrides both); findings about an open document may use its id or name as file. ' +
      'Returns { shown, total, sheets, files?: [paths], findings: [{ rank, sheet, file, rule, severity, area?, position }], failed, skipped } and, without output, the first sheet as the image. Shows as a job that can be cancelled. ' +
      'Example: { report: "C:/game/check.json", output: "C:/game/findings", top: 50 }.',
    params: z.object({
      report: z.string().min(1).optional().describe('Absolute path of the JSON report of model_check.'),
      findings: z.array(findingSchema).max(5000).optional().describe('Findings as model_check returns them, instead of report.'),
      root: z.string().min(1).optional().describe('Absolute folder that relative file names count from.'),
      top: z.number().int().min(1).max(500).default(50).describe('How many of the worst findings to show (by severity, then area).'),
      rules: z.array(z.string()).max(50).optional().describe('Only findings of these rules, e.g. ["coplanar"].'),
      columns: z.number().int().min(1).max(32).optional(),
      rows: z.number().int().min(1).max(32).optional().describe('Rows per sheet; default: what fits about 2400 pixels.'),
      tileWidth: z.number().int().min(64).max(2048).default(460),
      tileHeight: z.number().int().min(64).max(2048).default(340),
      overview: z.boolean().default(false).describe('Adds a second picture per finding: the whole model with the place marked.'),
      ...lookParams,
      output: z.string().min(1).optional().describe('Absolute folder (findings-N.png), or .png path, to write the sheets to.'),
      async: asyncParam,
    }),
    history: false,
    concurrent: true,
    async run(ctx, p) {
      const snapshots = requireSnapshots(ctx.services);
      const composer = requireSheets(ctx.services);
      checkOutput(p.output);
      if ((p.report === undefined) === (p.findings === undefined)) throw new Error('Give either report (a JSON file of model_check) or findings');
      if (p.root !== undefined && !isAbsolutePath(p.root)) throw new Error('root must be an absolute path');
      const app = ctx.get();
      let source: { findings: readonly Finding[]; root: string | null };
      if (p.report !== undefined) {
        if (!isAbsolutePath(p.report)) throw new Error('report must be an absolute path');
        source = parseReport(await requireBatch(ctx.services).files.readText(p.report), p.report);
      } else source = { findings: p.findings as Finding[], root: null };
      const root = p.root ?? source.root;
      const matching = p.rules ? source.findings.filter((f) => p.rules!.includes(f.rule)) : source.findings;
      const chosen = worstFirst(matching).slice(0, p.top);
      if (chosen.length === 0) return { shown: 0, total: matching.length, sheets: 0, findings: [], failed: [], note: 'There are no findings to show.' };
      const views = p.overview ? 2 : 1;
      const layout = cardLayout(chosen.length, views, p.tileWidth, p.tileHeight, p.columns, p.rows);
      const perSheet = layout.columns * layout.rows;

      return asJob(ctx, { kind: 'batch', title: 'image_findings', detail: p.report ?? p.output, total: chosen.length, background: p.async }, async (progress) => {
        const cards: Card[] = new Array(chosen.length);
        const failed: { rank: number; file: string; error: string }[] = [];
        // Each model is read once for all its findings.
        const byFile = new Map<string, number[]>();
        chosen.forEach((finding, i) => byFile.set(finding.file, [...(byFile.get(finding.file) ?? []), i]));
        let done = 0;
        for (const [file, ranks] of byFile) {
          progress.step(done, file);
          let state: DocState | null = null;
          let bvh: Bvh | undefined;
          let problem = '';
          try {
            const open = app.docs[file] ?? Object.values(app.docs).find((doc) => doc.name === file);
            if (open) state = open.state;
            else {
              const path = resolveFile(file, root);
              if (!isAbsolutePath(path)) throw new Error(`"${file}" is neither an open document nor an absolute path; pass root (the folder the names count from)`);
              state = (await fromFile(ctx.services, path).load()).state;
            }
            // What stands in the way matters only for findings that bring no camera.
            if (ranks.some((i) => !chosen[i].camera)) {
              await initModifiers();
              const soup = modelSoup(state);
              if (soup.count) bvh = new Bvh(soup.positions);
            }
          } catch (error) {
            problem = errorText(error);
          }
          for (const i of ranks) {
            progress.step(done++, file);
            const finding = chosen[i];
            const caption = findingCaption(finding, i + 1);
            try {
              if (!state) throw new Error(problem);
              const marks = finding.triangles?.length ? [{ triangles: finding.triangles }] : [];
              const close = findingCamera(finding, p.tileWidth / p.tileHeight, bvh);
              const shots: SnapshotView[] = p.overview ? [close, 'iso'] : [close];
              const { pictures } = await snapshots.render(state, shots, { width: p.tileWidth, height: p.tileHeight, ...lookOf(p), marks });
              const rect = { x: 0, y: 0, width: p.tileWidth, height: p.tileHeight };
              cards[i] = {
                caption,
                pictures: pictures.map((picture, k) => {
                  // A place without faces, or one that is tiny in the overview, gets a label.
                  const at = marks.length === 0 || k > 0 ? projectToRect(finding.position, picture.camera, rect) : null;
                  return { base64: picture.base64, ...(at ? { annotations: [{ x: Math.round(at.x), y: Math.round(at.y), text: `${i + 1}`, color: '#ff8a80' }] } : {}) };
                }),
              };
            } catch (error) {
              failed.push({ rank: i + 1, file, error: errorText(error) });
              cards[i] = { caption: [caption[0], `not drawn: ${errorText(error)}`], pictures: Array.from({ length: views }, () => ({ base64: null })) };
            }
          }
        }
        if (failed.length === chosen.length) throw new Error(`None of the ${chosen.length} findings could be drawn. ${failed[0].file}: ${failed[0].error}`);
        const images: { label: string; base64: string }[] = [];
        for (let at = 0; at < cards.length; at += perSheet) images.push({ label: `${at + 1} - ${Math.min(cards.length, at + perSheet)}`, base64: await composer.composeSheet(cardSheet(layout, cards.slice(at, at + perSheet))) });
        progress.step(chosen.length);
        const delivered = await deliver(ctx.services, 'Findings', images, p.output, 'findings');
        const lines = listed(chosen.map((f, i) => ({ rank: i + 1, sheet: Math.floor(i / perSheet) + 1, file: f.file, rule: f.rule, severity: f.severity, ...(f.area !== undefined ? { area: f.area } : {}), position: roundVec3(f.position) })));
        const errors = listed(failed.sort((a, b) => a.rank - b.rank));
        return {
          ...delivered,
          shown: chosen.length,
          total: matching.length,
          sheets: images.length,
          findings: lines.items,
          ...(lines.more ? { moreFindings: lines.more } : {}),
          failed: errors.items,
          ...(errors.more ? { moreFailed: errors.more } : {}),
        };
      });
    },
  }),

  defineCommand({
    id: 'image.turntable',
    title: 'Rundumbild',
    description:
      'The model turned once around its vertical axis, as an animated GIF (output ends in .gif) or as numbered PNG files (output is a folder: turntable-1.png, ...). From a document (documentId, no tab switch) or a model file. The camera keeps its distance, frame 1 is the front view (+Z), then it moves towards +X. ' +
      'Returns { files or file, frames, width, height, bytes }. Example: { file: "C:/game/models/chair.lowpo", output: "C:/game/chair.gif", frames: 36 }.',
    params: z.object({
      file: z.string().min(1).optional().describe('Absolute path of a .lowpo, .obj, .glb or .gltf file; default: the document.'),
      output: z.string().min(1).describe('Absolute path of a .gif file, or a folder for PNG files.'),
      frames: z.number().int().min(4).max(180).default(36),
      seconds: z.number().min(0.2).max(60).default(4).describe('One turn of the GIF takes this long.'),
      elevation: z.number().min(-85).max(85).default(20).describe('Degrees the camera is above the middle of the model.'),
      width: z.number().int().min(64).max(1280).default(480),
      height: z.number().int().min(64).max(1280).default(360),
      ...lookParams,
      ...extraParams,
      hideIds: z.array(z.string()).max(2000).optional().describe(`Objects left out (${REFS_HINT}).`),
    }),
    history: false,
    concurrent: true,
    async run(ctx, p) {
      const snapshots = requireSnapshots(ctx.services);
      checkOutput(p.output, ['gif']);
      const gif = /\.gif$/i.test(p.output);
      if (gif && p.frames * p.width * p.height > 80_000_000) throw new Error(`${p.frames} frames of ${p.width} x ${p.height} are too much for one GIF: use at most ${Math.floor(80_000_000 / p.width / p.height)} frames of that size, or a folder for PNG files`);
      const target = await singleTarget(ctx, p.file);
      const { state, warnings } = await target.load();
      const hideIds = p.hideIds && resolveObjectIds(state, p.hideIds);
      await initModifiers();
      const bounds = modelSoup(state, { hideIds }).bounds;
      if (!bounds) throw new Error(`"${target.name}" has no visible faces`);
      // Pulled apart parts and the figure need more room.
      const grow = p.explode ? p.explode.distance : 0;
      const frame = { min: bounds.min.map((v, i) => v - ((bounds.max[i] - v) / 2) * grow) as Vec3, max: bounds.max.map((v, i) => v + ((v - bounds.min[i]) / 2) * grow) as Vec3 };
      if (p.figure) {
        frame.max = [frame.max[0] + 1.6, Math.max(frame.max[1], frame.min[1] + 1.75), frame.max[2]];
      }
      const cameras = orbitCameras(frame, p.frames, p.elevation, p.width / p.height);
      const options: SnapshotOptions = {
        width: p.width,
        height: p.height,
        ...lookOf(p),
        section: sectionOf(state, p.section, hideIds),
        explode: p.explode,
        dimensions: p.dimensions,
        figure: p.figure,
        hideIds,
        output: gif ? 'pixels' : 'png',
      };
      return asJob(ctx, { kind: 'batch', title: 'image_turntable', detail: p.output, total: p.frames }, async (progress) => {
        const pixels: Uint8ClampedArray[] = [];
        const paths = gif ? [] : outputPaths(p.output, p.frames, 'turntable');
        const notes = new Set(warnings);
        let bytes = 0;
        // In portions, so that a cancel is noticed.
        for (let at = 0; at < p.frames; at += 12) {
          progress.step(at);
          const result = await snapshots.render(state, cameras.slice(at, at + 12), options);
          // The camera goes all round: that the cut is not seen from every side is no news.
          for (const note of result.warnings) if (!/kept, so the cut/.test(note)) notes.add(note);
          for (const [k, picture] of result.pictures.entries()) {
            if (picture.pixels) pixels.push(picture.pixels);
            else {
              const data = Uint8Array.from(atob(picture.base64), (c) => c.charCodeAt(0));
              bytes += data.length;
              await writeBytes(ctx.services, paths[at + k], data);
            }
          }
        }
        if (gif) {
          const data = encodeGif(pixels, p.width, p.height, p.seconds / p.frames);
          bytes = data.length;
          await writeBytes(ctx.services, p.output, data);
        }
        progress.step(p.frames);
        return { name: target.name, ...(gif ? { file: p.output } : { files: listed(paths).items }), frames: p.frames, width: p.width, height: p.height, bytes, warnings: [...notes] };
      });
    },
  }),

  defineCommand({
    id: 'image.flicker_test',
    title: 'Flimmertest',
    description:
      'Finds surfaces that flicker (z-fighting) by looking: every view is drawn again from cameras moved by a fraction of a pixel, with the depth buffer of a game (24 bits between near and far), and pixels where another face at the same depth comes to the front are gathered into places. It finds what can be seen from the views; model_check finds coplanar faces by geometry, also hidden ones. ' +
      `${VIEWS_HINT} For a building pass "inside" too. Faces of the same colour do not flicker visibly and are only reported with sameColor: true. ` +
      'Returns { places: [{ view, pixels, visiblePixels, area (m² of the changed pixels, an estimate), position, severity, a, b, camera }], count, changedPixels, clean } and the image: the worst places in red (image_findings shows them again with "findings" as returned with findings: true). With output the sheet is written instead.',
    params: z.object({
      file: z.string().min(1).optional().describe('Absolute path of a .lowpo, .obj, .glb or .gltf file; default: the document.'),
      views: z.array(viewSchema).min(1).max(12).default(['front', 'back', 'left', 'right', 'top', 'iso']),
      width: z.number().int().min(64).max(4096).default(1280),
      height: z.number().int().min(64).max(4096).default(720),
      near: z.number().positive().default(0.3).describe('Near plane of the game camera in metres; the smaller, the more flickers.'),
      far: z.number().positive().default(1000),
      culling: z.enum(['none', 'back']).default('back').describe('back (default): as in the game, backs of faces are not drawn. none: both sides.'),
      minPixels: z.number().int().min(1).default(6).describe('Smaller places are ignored.'),
      sameColor: z.boolean().default(false).describe('Also report places where both faces have the same colour.'),
      top: z.number().int().min(1).max(100).default(20).describe('Places listed and shown.'),
      findings: z.boolean().default(false).describe('Also return the places in the format of model_check, with triangles.'),
      insideViews: z.number().int().min(1).max(8).default(3),
      output: z.string().min(1).optional().describe('Absolute .png path or folder for the sheet of the places.'),
    }),
    history: false,
    concurrent: true,
    async run(ctx, p) {
      const snapshots = requireSnapshots(ctx.services);
      checkOutput(p.output);
      if (p.near >= p.far) throw new Error('near must be smaller than far');
      const target = await singleTarget(ctx, p.file);
      const { state, warnings } = await target.load();
      await initModifiers();
      const soup = modelSoup(state);
      if (!soup.bounds) throw new Error(`"${target.name}" has no visible faces`);
      const { cameras, warnings: missing } = resolveViews(p.views, soup, { bounds: soup.bounds, aspect: p.width / p.height, insideViews: p.insideViews });
      warnings.push(...missing);
      if (cameras.length === 0) throw new Error(`Nothing to test: ${missing.join(' ')}`);
      return asJob(ctx, { kind: 'check', title: 'image_flicker_test', detail: target.file ?? target.name, total: cameras.length }, async (progress) => {
        const places: FlickerPlace[] = [];
        for (const [i, { name, camera }] of cameras.entries()) {
          progress.step(i, name);
          const pictures = await snapshots.pick(state, shiftedCameras(camera, p.height), { width: p.width, height: p.height, near: p.near, far: p.far, culling: p.culling });
          places.push(...flickerPlaces(soup, name, camera, p.width, p.height, pictures, { near: p.near, far: p.far }));
        }
        const all = flickerFindings(soup, places, target.file ?? target.documentId ?? target.name, { minPixels: p.minPixels, sameColor: p.sameColor });
        const shown = all.slice(0, p.top);
        let delivered: Awaited<ReturnType<typeof deliver>> = {};
        if (shown.length && ctx.services.agent) {
          const cards: Card[] = [];
          const layout = cardLayout(shown.length, 1, 460, 340);
          // The faces of a place, seen from where they were found.
          for (const [i, { finding }] of shown.entries()) {
            const box = boundsOf(finding.triangles!)!;
            const { pictures } = await snapshots.render(state, [finding.camera as Camera], { width: 460, height: 340, culling: p.culling, marks: [{ triangles: finding.triangles! }], frame: box });
            cards.push({ caption: findingCaption(finding, i + 1), pictures });
          }
          const images: { label: string; base64: string }[] = [];
          const perSheet = layout.columns * layout.rows;
          for (let at = 0; at < cards.length; at += perSheet) images.push({ label: `${at + 1}`, base64: await ctx.services.agent.composeSheet(cardSheet(layout, cards.slice(at, at + perSheet))) });
          delivered = await deliver(ctx.services, 'Flicker test', images, p.output, 'flicker');
        }
        progress.step(cameras.length);
        return {
          ...delivered,
          name: target.name,
          clean: all.length === 0,
          count: all.length,
          changedPixels: all.reduce((sum, place) => sum + place.pixels, 0),
          places: shown.map(({ finding, view, pixels, visible }) => ({ view, pixels, visiblePixels: visible, area: finding.area, severity: finding.severity, position: finding.position, a: finding.a, b: finding.b, camera: finding.camera })),
          ...(p.findings ? { findings: shown.map((s) => s.finding) } : {}),
          views: cameras.map((c) => c.name),
          warnings,
        };
      });
    },
  }),
];

/** The picture of the k-th view asked for: views without a picture (`inside` without a room) leave a gap. */
function pictureOf(pictures: readonly { name: string; base64: string }[], views: readonly SnapshotView[], view: SnapshotView, k: number): string | null {
  if (pictures.length === views.length) return pictures[k].base64;
  if (view === 'inside') return null;
  return pictures[k - views.slice(0, k).filter((v) => v === 'inside').length]?.base64 ?? null;
}
