// lod.generate: simpler versions of a model for larger distances.
import { z } from 'zod';
import { pruneAnimation } from '../animation';
import type { FlatObject } from '../assets/model';
import { mapClips } from '../clips';
import { requireBatch, fileStem } from '../batch/load';
import { heavyWork } from '../mesh/heavy';
import type { LodGoal, LodLevel } from '../mesh/lod';
import { withFaceMaterials } from '../mesh/faceMaterials';
import { transformMatrix } from '../modifiers/boolean';
import { evaluateWithShapes } from '../modifiers/evaluate';
import { REFS_HINT } from '../refs';
import { activeDoc, nameAllocator, newId } from '../state';
import type { DocState, SceneObject, Services } from '../types';
import {
  baseName,
  boundsOfAll,
  canPicture,
  diagonalOf,
  farCamera,
  folderOf,
  LOD_KEY,
  nearCamera,
  outputFormats,
  overFiles,
  pictureResult,
  shotSheet,
  sourcesOf,
  withoutEarlier,
  writeModel,
  type Shot,
  type Sources,
} from './derived';
import { defineCommand, docState, updateDocState } from './registry';

const levelSchema = z.object({
  triangles: z.number().int().min(1).optional().describe('Target number of triangles of the whole model.'),
  ratio: z.number().gt(0).max(1).optional().describe('Target as a share of the original triangles (0-1).'),
  pixels: z.number().positive().max(100).optional().describe('Allowed deviation in pixels on the screen at "distance" (default 1 when only "distance" is given).'),
  distance: z.number().positive().finite().optional().describe('Distance to the camera in meters from which this level is used.'),
  minPart: z.number().min(0).finite().optional().describe('Connected parts whose bounding box diagonal is below this many meters are left out; 0 keeps all.'),
});
type LevelParams = z.infer<typeof levelSchema>;

interface Screen {
  fov: number;
  screenHeight: number;
}

/** Meters that one pixel covers per meter of distance. */
const pixelAngle = ({ fov, screenHeight }: Screen) => (2 * Math.tan((fov * Math.PI) / 360)) / screenHeight;

function goalOf(level: LevelParams, index: number, screen: Screen): LodGoal {
  const counted = level.triangles !== undefined || level.ratio !== undefined;
  if (level.pixels !== undefined && level.distance === undefined) throw new Error(`Level ${index + 1}: "pixels" needs the "distance" at which they are counted`);
  if (!counted && level.distance === undefined) throw new Error(`Level ${index + 1} needs a goal: triangles, ratio, or a distance (with pixels)`);
  const error = level.distance !== undefined && (level.pixels !== undefined || !counted) ? (level.pixels ?? 1) * level.distance * pixelAngle(screen) : undefined;
  return { triangles: level.triangles, ratio: level.ratio, maxError: error, minPart: level.minPart };
}

const round = (v: number, digits = 4) => Number(v.toPrecision(digits));

interface Built {
  sources: Sources;
  levels: LodLevel[];
  /** Per level: the numbers for the result. */
  report: ({ name: string; distance: number } & Record<string, unknown>)[];
  warnings: string[];
}

async function build(services: Services, state: DocState, documentName: string, p: { ids?: string[]; name?: string; levels: LevelParams[] } & Screen, signal?: AbortSignal): Promise<Built> {
  const goals = p.levels.map((level, i) => goalOf(level, i, p));
  const sources = await sourcesOf(state, p.ids, documentName, p.name);
  const warnings: string[] = [];
  const meshes = sources.objects.map((o) => {
    const { mesh, dropped } = evaluateWithShapes(sources.flat, o.id);
    if (dropped.length > 0) warnings.push(`"${o.name}": its modifiers cannot keep the shape keys ${dropped.join(', ')}`);
    return { mesh, matrix: transformMatrix(o.transform), material: o.materialId };
  });
  const diagonal = diagonalOf(boundsOfAll(sources.flat, sources.objects));
  const faces = meshes.reduce((n, { mesh }) => n + mesh.faces.length, 0);
  const levels = await heavyWork(services, 'lods', { sources: meshes, goals, diagonal }, faces, signal);
  const pixel = pixelAngle(p);
  const report = levels.map((level, i) => {
    // Where the largest deviation covers the allowed pixels: from there on the level cannot be told from the original.
    const invisibleFrom = level.deviation / ((p.levels[i].pixels ?? 1) * pixel);
    const distance = p.levels[i].distance ?? Math.max(invisibleFrom, diagonal);
    const left = sources.objects.filter((_, n) => level.meshes[n] === null).map((o) => o.name);
    const wanted = Math.min(goals[i].triangles ?? Infinity, Math.round(level.before * (goals[i].ratio ?? Infinity)));
    if (!level.reached) warnings.push(`Level ${i + 1} has ${level.triangles} triangles instead of ${wanted}: with fewer, ${goals[i].maxError !== undefined ? 'the allowed deviation would be exceeded or ' : ''}parts would lose their shape. Fewer materials, UV seams and separate parts allow lower levels`);
    return {
      name: `${sources.name}_LOD${i + 1}`,
      triangles: level.triangles,
      ...(level.reached ? {} : { reached: false, wantedTriangles: wanted }),
      ratio: round(level.triangles / Math.max(1, level.before), 3),
      distance: round(distance),
      maxDeviation: round(level.deviation),
      meanDeviation: round(level.meanDeviation),
      deviationPixels: round(level.deviation / (distance * pixel), 3),
      /** Share of the screen height the model covers there, as Unity's LODGroup counts. */
      screenHeight: round(diagonal / (distance * pixel * p.screenHeight), 3),
      droppedParts: level.droppedParts,
      ...(level.droppedParts > 0 ? { largestDroppedPart: round(level.largestDropped) } : {}),
      ...(left.length > 0 ? { droppedObjects: left.slice(0, 50) } : {}),
    };
  });
  return { sources, levels, report, warnings };
}

/** The level's objects as new ones next to their sources. */
function levelObjects(sources: Sources, level: LodLevel, index: number, groupId: string | null, visible: boolean, freeName: (name: string) => string): { source: FlatObject; object: SceneObject }[] {
  return sources.objects.flatMap((source, n) => {
    const mesh = level.meshes[n];
    if (!mesh) return [];
    const { asset: _asset, instances: _instances, cuboid: _cuboid, sourceId, ...rest } = source;
    const single = sources.objects.length === 1;
    const object: SceneObject = {
      ...rest,
      id: newId(),
      name: freeName(`${single ? sources.name : baseName(source.name)}_LOD${index + 1}`),
      visible,
      mesh: withFaceMaterials(mesh, mesh.faceMaterials),
      modifiers: [],
      groupId,
      meta: { ...source.meta, [LOD_KEY]: sourceId ?? source.id, lod: index + 1 },
    };
    return [{ source, object }];
  });
}

/** The state with all levels put in. Levels of several objects are groups `<name>_LOD<n>`. */
function withLevels(state: DocState, { sources, levels }: Built, visible: boolean): { state: DocState; perLevel: { ids: string[]; groupId: string | null }[] } {
  const base = withoutEarlier(state, LOD_KEY, sources.objects);
  const freeName = nameAllocator(Object.values(base.objects).map((o) => o.name));
  const freeGroup = nameAllocator(Object.values(base.groups).map((g) => g.name));
  const objects = { ...base.objects };
  const groups = { ...base.groups };
  const order = [...base.order];
  const groupOrder = [...base.groupOrder];
  const copies: [string, string][] = [];
  const parent = sources.groupId !== null && Object.hasOwn(groups, sources.groupId) ? sources.groupId : null;
  const perLevel = levels.map((level, i) => {
    let groupId = parent;
    if (sources.objects.length > 1) {
      groupId = newId();
      groups[groupId] = { id: groupId, name: freeGroup(`${sources.name}_LOD${i + 1}`), parentId: parent };
      groupOrder.push(groupId);
    }
    const made = levelObjects(sources, level, i, groupId, visible, freeName);
    for (const { source, object } of made) {
      objects[object.id] = object;
      order.push(object.id);
      copies.push([source.sourceId ?? source.id, object.id]);
    }
    return { ids: made.map((m) => m.object.id), groupId: sources.objects.length > 1 ? groupId : null };
  });
  // The levels move like the objects they stand for.
  const next = mapClips({ ...base, objects, groups, order, groupOrder }, (animation) => {
    const found = copies.filter(([from]) => Object.hasOwn(animation.tracks, from));
    if (found.length === 0) return animation;
    const tracks = { ...animation.tracks };
    for (const [from, to] of found) {
      // Shown from the start on, whatever the visibility keys of the original do.
      const { visible: keys, ...track } = tracks[from];
      if (visible && keys) tracks[to] = tracks[from];
      else if (track.position || track.rotation || track.scale || track.shapes)tracks[to] = track;
    }
    return { ...animation, tracks };
  });
  return { state: next, perLevel };
}

/** The document with one level in place of the original, for a file of its own: names, ids, bones and animation stay. */
function levelDocument({ sources, levels }: Built, index: number): DocState {
  const { flat } = sources;
  const objects: Record<string, SceneObject> = {};
  const mesh = new Map(sources.objects.map((o, n) => [o.id, levels[index].meshes[n]]));
  const order = flat.order.filter((id) => {
    const { sourceId: _sourceId, ...obj } = flat.objects[id] as FlatObject;
    if (obj.empty || obj.armature) objects[id] = obj;
    else if (mesh.get(id)) objects[id] = { ...obj, mesh: mesh.get(id)!, modifiers: [], meta: { ...obj.meta, lod: index + 1 } };
    else return false;
    return true;
  });
  for (const id of order) {
    const obj = objects[id];
    if (obj.parentId === undefined || Object.hasOwn(objects, obj.parentId)) continue;
    const { parentId: _parentId, parentBone: _parentBone, inheritScale: _inheritScale, ...free } = obj;
    objects[id] = free;
  }
  const { assets: _assets, ...rest } = flat;
  return pruneAnimation({ ...rest, objects, order, selection: [], activeId: null, edit: null });
}

const PICTURE = 320;

/** First row: the original and every level close up. Second row: the level at its distance, as large as on the screen. */
function shotsOf({ sources, report }: Built, state: DocState, perLevel: { ids: string[] }[], screen: Screen): Shot[] {
  const bounds = boundsOfAll(sources.flat, sources.objects);
  const close = nearCamera(bounds);
  const flatIds = sources.objects.map((o) => o.id);
  const show = (s: DocState, ids: string[]): DocState => ({ ...s, objects: { ...s.objects, ...Object.fromEntries(ids.map((id) => [id, { ...s.objects[id], visible: true }])) } });
  const original = show(sources.flat, flatIds);
  const all = show(state, perLevel.flatMap((l) => l.ids));
  const count = (n: number) => `${n} tris`;
  const far = (distance: number) => farCamera(bounds, distance, screen.fov, screen.screenHeight, PICTURE);
  const first = report[0].distance;
  return [
    { state: original, onlyIds: flatIds, camera: close, label: 'Original' },
    ...perLevel.map(({ ids }, i) => ({ state: all, onlyIds: ids, camera: close, label: `LOD${i + 1}, ${count(report[i].triangles as number)}` })),
    { state: original, onlyIds: flatIds, camera: far(first), label: `Original at ${first} m` },
    ...perLevel.map(({ ids }, i) => ({ state: all, onlyIds: ids, camera: far(report[i].distance), label: `LOD${i + 1} at ${report[i].distance} m` })),
  ];
}

export const lodGenerate = defineCommand({
  id: 'lod.generate',
  title: 'Vereinfachte Stufen erzeugen',
  description:
    'Make levels of detail (LODs): simpler versions of a model for larger distances, by collapsing edges with the least error. Outlines and open edges, material borders, UV seams and marked edges keep their course; UVs, materials per face, skin weights and shape keys are kept; small parts (buttons, screws) and parts that others of the same material cover vanish completely instead of turning into splinters. All objects are simplified together: the triangles stay where they are needed most, and objects that share an edge keep sharing it. No surface moves further than about 1.5 percent of the model\'s size: when a goal needs more than that, the level keeps more triangles, "reached" is false and a warning says so. ' +
    'Each entry of "levels" has a goal: "triangles" or "ratio" (of the whole model), or a "distance" with the deviation in "pixels" that is allowed there (default 1) - then as many triangles go as this allows; both together: whichever stops first. Deviations are measured against the original. ' +
    'IN THE DOCUMENT (ids; default: all visible meshes): the levels are new hidden objects <name>_LOD1, ... in the same place, for several objects as groups <name>_LOD1, ... with one object per source; the originals stay as they are. They move, are bound to bones and are attached like their source. A second run replaces the levels of the first. ' +
    'OVER FILES (files): .lowpo, .obj, .glb and .gltf, folders with their subfolders or patterns, without opening tabs; every level becomes a file <name>_LOD1.<format> next to the original (or in outDir), with the objects under their own names; files that already are levels are skipped. Several files run as a job: poll job_status { jobId }. ' +
    'Returns per level the triangles, the measured largest and mean deviation in meters (of what the level keeps; dropped parts are counted separately), the deviation in pixels at its distance, the share of the screen height for Unity\'s LODGroup, and a picture: every level close up, and below it at its distance in the size it has on the screen. dryRun computes the same numbers (and the picture) and changes nothing. ' +
    'Example: { "ids": ["Figur*"], "levels": [{ "ratio": 0.5 }, { "triangles": 8000 }, { "distance": 60, "pixels": 1.5 }] }.',
  params: z.object({
    ids: z.array(z.string()).min(1).max(10_000).optional().describe(`Objects: ${REFS_HINT}. Default: every visible mesh. Not together with "files".`),
    files: z.array(z.string().min(1)).min(1).max(1000).optional().describe('Absolute paths of model files, folders or patterns ("D:/art/**/*.lowpo").'),
    levels: z.array(levelSchema).min(1).max(8).default([{ ratio: 0.5 }, { ratio: 0.2 }, { ratio: 0.05 }]).describe('One entry per level, nearest first. Default: 50, 20 and 5 percent of the triangles.'),
    name: z.string().min(1).max(200).optional().describe('Name the levels are derived from. Default: the object, the group all objects are in, or the document.'),
    fov: z.number().min(5).max(120).default(60).describe('Vertical field of view of the game camera in degrees.'),
    screenHeight: z.number().int().min(100).max(10_000).default(1080).describe('Height of the screen in pixels.'),
    visible: z.boolean().default(false).describe('Show the new objects (they lie exactly on the original).'),
    renameOriginal: z.boolean().default(false).describe('Also rename the originals to <name>_LOD0, as Unity\'s model import expects for an automatic LODGroup.'),
    format: z.enum(outputFormats).default('lowpo').describe('files: format of the written files.'),
    outDir: z.string().min(1).optional().describe('files: folder for the results. Default: next to each file.'),
    overwrite: z.boolean().default(true).describe('files: replace levels that exist already.'),
    picture: z.boolean().optional().describe('Render the picture (default: yes in the document, no for files, where it is written as <name>_LODs.png).'),
    saveTo: z.string().regex(/\.png$/i, 'must end in .png').optional().describe('Write the picture to this .png file instead of returning it (not for files).'),
    dryRun: z.boolean().default(false).describe('Only compute and report.'),
  }),
  async run(ctx, p) {
    if (p.files) {
      if (p.ids) throw new Error('Pass either ids or files, not both');
      if (p.picture && !canPicture(ctx.services)) throw new Error('Pictures need the desktop editor');
      const { services } = ctx;
      const { files } = requireBatch(services);
      return overFiles(ctx, {
        title: 'lod.generate',
        files: p.files,
        skip: /_LOD\d+$/i,
        async each(model, signal) {
          const built = await build(services, model.state, model.name, { ...p, name: p.files!.length === 1 ? p.name : undefined }, signal);
          const folder = p.outDir?.replace(/[\\/]+$/, '') ?? folderOf(model.path);
          const stem = fileStem(model.path);
          const paths = built.levels.map((_, i) => `${folder}/${stem}_LOD${i + 1}.${p.format}`);
          const warnings = [...model.warnings, ...built.warnings];
          if (!p.dryRun) {
            if (!p.overwrite) for (const path of paths) if (await files.stat(path)) throw new Error(`"${path}" exists already (overwrite is false)`);
            for (const [i, path] of paths.entries()) warnings.push(...(await writeModel(services, path, levelDocument(built, i))));
          }
          let picture: string | undefined;
          if (p.picture && !p.dryRun) {
            const { state, perLevel } = withLevels(built.sources.flat, built, true);
            picture = `${folder}/${stem}_LODs.png`;
            await services.agent!.writePng(picture, await shotSheet(services, shotsOf(built, state, perLevel, p), PICTURE, p.levels.length + 1));
          }
          return {
            triangles: built.levels[0].before,
            levels: built.report.map((r, i) => ({ ...r, ...(p.dryRun ? {} : { file: paths[i] }) })),
            ...(picture ? { picture } : {}),
            ...(warnings.length > 0 ? { warnings: [...new Set(warnings)] } : {}),
          };
        },
      });
    }

    const doc = activeDoc(ctx.get());
    const built = await build(ctx.services, docState(ctx), doc.name, p);
    const next = withLevels(docState(ctx), built, p.visible);
    let result = next.state;
    if (p.renameOriginal) {
      const objects = { ...result.objects };
      const single = built.sources.objects.length === 1;
      for (const o of built.sources.objects) {
        const id = o.sourceId ?? o.id;
        const base = single ? built.sources.name : baseName(objects[id].name);
        objects[id] = { ...objects[id], name: `${base}_LOD0` };
      }
      result = { ...result, objects };
    }
    const wantsPicture = p.picture ?? true;
    if (p.picture && !canPicture(ctx.services)) throw new Error('Pictures need the desktop editor');
    const picture = wantsPicture && canPicture(ctx.services) ? await pictureResult(ctx, 'lod.generate', shotsOf(built, next.state, next.perLevel, p), PICTURE, p.levels.length + 1, p.saveTo) : {};
    if (!p.dryRun) updateDocState(ctx, () => result);
    return {
      ...picture,
      ...(p.dryRun ? { dryRun: true } : {}),
      name: built.sources.name,
      objects: built.sources.objects.length,
      triangles: built.levels[0].before,
      parts: built.levels[0].parts,
      levels: built.report.map((r, i) => ({ ...r, ...(p.dryRun ? {} : { ids: next.perLevel[i].ids.slice(0, 200), ...(next.perLevel[i].groupId ? { groupId: next.perLevel[i].groupId } : {}) }) })),
      ...(built.warnings.length > 0 ? { warnings: built.warnings } : {}),
    };
  },
});
