// collider.generate: boxes, capsules and convex parts that stand for a model in the physics of a game.
import { z } from 'zod';
import { fileStem, requireBatch } from '../batch/load';
import { concatMeshes } from '../mesh/attributes';
import { colliderKinds, type ColliderFit, type ColliderShape } from '../mesh/colliders';
import { heavyWork } from '../mesh/heavy';
import { evaluateObject } from '../modifiers/evaluate';
import { bakeMatrix, decompose, multiply, type Mat } from '../placement';
import { transformMatrix } from '../modifiers/boolean';
import { REFS_HINT } from '../refs';
import { activeDoc, nameAllocator, newId } from '../state';
import type { DocState, Material, PolyMesh, SceneObject, Services, Vec3 } from '../types';
import type { FlatObject } from '../assets/model';
import { baseName, boundsOfAll, canPicture, COLLIDER_KEY, diagonalOf, folderOf, nearCamera, outputFormats, overFiles, pictureResult, shotSheet, sourcesOf, withoutEarlier, writeModel, type Shot, type Sources } from './derived';
import { defineCommand, docState, updateDocState } from './registry';

const round = (v: number, digits = 4) => Number(v.toPrecision(digits));

/** Objects that get their shapes together. */
interface Model {
  name: string;
  objects: FlatObject[];
  /** Position and rotation the shapes are fitted in: those of a single object, else the world. */
  frame: Mat;
  mesh: PolyMesh;
}

const IDENTITY: Mat = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0];

/** Only positions and faces: nothing else matters for collisions, and data that differs between objects does not have to be merged. */
const shapeOnly = ({ positions, faces }: PolyMesh): PolyMesh => ({ positions, faces });

function modelsOf(sources: Sources, perObject: boolean): Model[] {
  const { flat, objects } = sources;
  const single = (o: FlatObject, name: string): Model => {
    const [x, y, z] = o.transform.scale;
    return {
      name,
      objects: [o],
      frame: transformMatrix({ ...o.transform, scale: [1, 1, 1] }),
      mesh: bakeMatrix(shapeOnly(evaluateObject(flat, o.id).mesh), [x, 0, 0, 0, 0, y, 0, 0, 0, 0, z, 0]),
    };
  };
  if (objects.length === 1) return [single(objects[0], sources.name)];
  if (perObject) return objects.map((o) => single(o, baseName(o.name)));
  return [{ name: sources.name, objects, frame: IDENTITY, mesh: concatMeshes(objects.map((o) => bakeMatrix(shapeOnly(evaluateObject(flat, o.id).mesh), transformMatrix(o.transform)))) }];
}

interface Settings {
  ids?: string[];
  name?: string;
  shape: ColliderShape['kind'] | 'auto';
  max: number;
  perObject: boolean;
  minPart?: number;
  resolution: number;
  maxVertices: number;
  headroom: number;
}

interface Built {
  sources: Sources;
  models: { model: Model; fit: ColliderFit }[];
  warnings: string[];
}

async function build(services: Services, state: DocState, documentName: string, p: Settings, signal?: AbortSignal): Promise<Built> {
  const sources = await sourcesOf(state, p.ids, documentName, p.name);
  const warnings: string[] = [];
  const models: Built['models'] = [];
  for (const model of modelsOf(sources, p.perObject)) {
    if (model.mesh.faces.length === 0) {
      warnings.push(`"${model.name}" has no faces and gets no collider`);
      continue;
    }
    const diagonal = diagonalOf(boundsOfAll(sources.flat, model.objects));
    const fit = await heavyWork(
      services,
      'colliders',
      { mesh: model.mesh, options: { shape: p.shape, max: p.max, minPart: p.minPart ?? diagonal * 0.02, resolution: p.resolution, maxVertices: p.maxVertices, headroom: p.headroom } },
      // The number of parts, not of faces, decides how long it takes.
      p.max > 1 ? Infinity : model.mesh.faces.length,
      signal,
    );
    if (fit.walkable > 0 && fit.blocked > Math.max(0.005 * fit.walkable, 4 * (diagonal / p.resolution) ** 2 * 0.25)) {
      warnings.push(`"${model.name}": ${round(fit.blocked, 3)} m2 of the free floor or of openings are covered by a shape; allow more shapes (max)${p.shape === 'auto' || p.shape === 'convex' ? '' : ' or use shape "auto"'}`);
    }
    models.push({ model, fit });
  }
  if (models.length === 0) throw new Error('None of the objects has faces');
  return { sources, models, warnings };
}

/** The shapes as objects `<name>_COL_<n>`. */
function shapeObjects({ model, fit }: Built['models'][number], groupId: string | null, visible: boolean, freeName: (name: string) => string): SceneObject[] {
  const first = model.objects[0];
  const attached = model.objects.length === 1 && first.parentId !== undefined;
  return fit.shapes.map((shape, i) => {
    const r = shape.rotation;
    const [x, y, z] = shape.center;
    const transform = decompose(multiply(model.frame, [r[0], r[1], r[2], x, r[3], r[4], r[5], y, r[6], r[7], r[8], z]))!;
    return {
      id: newId(),
      name: freeName(`${model.name}_COL_${i + 1}`),
      visible,
      transform,
      mesh: shape.mesh,
      modifiers: [],
      smooth: false,
      groupId,
      materialId: null,
      meta: {
        collider: shape.kind,
        [COLLIDER_KEY]: first.sourceId ?? first.id,
        ...(shape.kind === 'capsule' ? { radius: round(shape.radius!, 6), height: round(shape.height!, 6) } : {}),
      },
      ...(attached ? { parentId: first.parentId, ...(first.parentBone !== undefined ? { parentBone: first.parentBone } : {}), ...(first.inheritScale === false ? { inheritScale: false as const } : {}) } : {}),
    };
  });
}

function withShapes(state: DocState, built: Built, visible: boolean): { state: DocState; ids: string[][] } {
  const base = withoutEarlier(state, COLLIDER_KEY, built.sources.objects);
  const freeName = nameAllocator(Object.values(base.objects).map((o) => o.name));
  const objects = { ...base.objects };
  const order = [...base.order];
  const ids = built.models.map((entry) => {
    const groups = new Set(entry.model.objects.map((o) => o.groupId));
    const groupId = groups.size === 1 ? entry.model.objects[0].groupId : null;
    return shapeObjects(entry, groupId !== null && Object.hasOwn(base.groups, groupId) ? groupId : null, visible, freeName).map((object) => {
      objects[object.id] = object;
      order.push(object.id);
      return object.id;
    });
  });
  return { state: { ...base, objects, order }, ids };
}

const PICTURE = 420;

/** The model with the shapes see-through over it, from the front right and from the back left. */
function shotsOf(built: Built, state: DocState, ids: readonly string[]): Shot[] {
  const { flat, objects } = built.sources;
  const colors = { box: '#2f9e44', capsule: '#f08c00', convex: '#1c7ed6' };
  const materials = { ...flat.materials };
  for (const kind of colliderKinds) {
    const material: Material = { id: `collider-${kind}`, name: kind, baseColor: colors[kind], metallic: 0, roughness: 1, emissive: '#000000', emissiveStrength: 0, normalScale: 1, maps: {}, alphaMode: 'blend', opacity: 0.45 };
    materials[material.id] = material;
  }
  const shown: Record<string, SceneObject> = Object.fromEntries(objects.map((o) => [o.id, { ...o, visible: true }]));
  for (const id of ids) {
    const o = state.objects[id];
    shown[id] = { ...o, visible: true, materialId: `collider-${o.meta!.collider}` };
  }
  const view: DocState = { ...flat, materials, objects: { ...flat.objects, ...shown }, order: [...flat.order, ...ids.filter((id) => !Object.hasOwn(flat.objects, id))] };
  const bounds = boundsOfAll(flat, objects);
  const onlyIds = Object.keys(shown);
  const sides: [string, Vec3][] = [['Front right', [0.75, 0.45, 1]], ['Back left', [-0.75, 0.45, -1]]];
  return sides.map(([label, direction]) => ({ state: view, onlyIds, camera: nearCamera(bounds, 1, direction), label: `${label}: box green, capsule orange, convex blue` }));
}

const reportOf = ({ model, fit }: Built['models'][number]) => ({
  name: model.name,
  shapes: fit.shapes.length,
  ...Object.fromEntries(colliderKinds.map((kind) => [kind, fit.shapes.filter((s) => s.kind === kind).length]).filter(([, n]) => n !== 0)),
  triangles: fit.shapes.reduce((n, s) => n + s.mesh.faces.reduce((m, f) => m + f.length - 2, 0), 0),
  maxDeviation: round(Math.max(fit.overhang.max, fit.gap.max)),
  overhang: round(fit.overhang.max),
  ...(fit.overhang.at ? { overhangAt: worldPoint(model.frame, fit.overhang.at) } : {}),
  gap: round(fit.gap.max),
  ...(fit.gap.at ? { gapAt: worldPoint(model.frame, fit.gap.at) } : {}),
  freeFloor: round(fit.walkable, 3),
  coveredFloor: round(fit.blocked, 3),
  ...(fit.droppedParts > 0 ? { ignoredParts: fit.droppedParts } : {}),
});

const worldPoint = (m: Mat, [x, y, z]: Vec3): Vec3 => [0, 4, 8].map((r) => round(m[r] * x + m[r + 1] * y + m[r + 2] * z + m[r + 3])) as Vec3;

export const colliderGenerate = defineCommand({
  id: 'collider.generate',
  title: 'Kollisionskörper erzeugen',
  description:
    'Make collision shapes for a model: boxes, capsules and convex parts, at most "max" of them. The model is cut into nearly convex parts along its flat faces and each part gets the simplest shape that fits (shape "auto"), so walls, floors and lintels become exact boxes and doorways, windows, stairs and the space above floors stay free; when "max" forces parts together, space somebody could stand in is covered last. ' +
    'The shapes are new hidden objects <name>_COL_1, <name>_COL_2, ... (largest first) in the group of the model, with metadata { collider: "box" | "capsule" | "convex", colliderOf: id } and, for capsules, radius and height (along the object\'s Y axis); box objects have their origin in the centre, so center, size and rotation can be read off directly. A second run replaces the shapes of the first. ' +
    'All given objects together are ONE model (e.g. a house of many parts); perObject gives every object shapes of its own. ' +
    'OVER FILES (files): .lowpo, .obj, .glb and .gltf, folders with their subfolders or patterns, without opening tabs: writes <name>_COL.<format> next to each file (or in outDir) with the model and its shapes (shown, so that every exporter writes them); several files run as a job: poll job_status { jobId }. ' +
    'Returns per model the number of shapes by kind, the largest deviation in meters and where it is - "overhang": a shape stands out into empty space, "gap": the model stands out of the shapes - the free floor area and how much of it is covered, and a picture with the shapes over the model. dryRun computes the same and changes nothing. Example: { "ids": ["Haus*"], "max": 24 }.',
  params: z.object({
    ids: z.array(z.string()).min(1).max(10_000).optional().describe(`Objects: ${REFS_HINT}. Default: every visible mesh. Not together with "files".`),
    files: z.array(z.string().min(1)).min(1).max(1000).optional().describe('Absolute paths of model files, folders or patterns.'),
    shape: z.enum([...colliderKinds, 'auto']).default('auto').describe('Kind of all shapes; auto picks per part: box, else capsule, else convex.'),
    max: z.number().int().min(1).max(64).default(16).describe('Most shapes per model.'),
    perObject: z.boolean().default(false).describe('Every object is a model of its own.'),
    minPart: z.number().min(0).finite().optional().describe('Loose parts with a smaller bounding box diagonal (meters) get no shape. Default: 2 percent of the model; 0: none is left out.'),
    maxVertices: z.number().int().min(8).max(128).default(64).describe('Most vertices of a convex part (Unity allows 255 triangles, which 128 vertices never exceed).'),
    resolution: z.number().int().min(16).max(128).default(48).describe('Grid cells along the longest side used to find the parts; raise it when openings are narrow compared to the model.'),
    headroom: z.number().positive().max(100).default(1.8).describe('Height in meters above floors that has to stay free.'),
    name: z.string().min(1).max(200).optional().describe('Name of the model in the names of the shapes. Default: the object, the group all objects are in, or the document.'),
    visible: z.boolean().default(false).describe('Show the new objects.'),
    format: z.enum(outputFormats).default('lowpo').describe('files: format of the written files.'),
    outDir: z.string().min(1).optional().describe('files: folder for the results. Default: next to each file.'),
    overwrite: z.boolean().default(true).describe('files: replace results that exist already.'),
    picture: z.boolean().optional().describe('Render the picture (default: yes in the document, no for files, where it is written as <name>_COL.png).'),
    saveTo: z.string().regex(/\.png$/i, 'must end in .png').optional().describe('Write the picture to this .png file instead of returning it (not for files).'),
    dryRun: z.boolean().default(false).describe('Only compute and report.'),
  }),
  async run(ctx, p) {
    if (p.picture && !canPicture(ctx.services)) throw new Error('Pictures need the desktop editor');
    if (p.files) {
      if (p.ids) throw new Error('Pass either ids or files, not both');
      const { services } = ctx;
      const { files } = requireBatch(services);
      const documentId = activeDoc(ctx.get())?.id ?? 'collider';
      return overFiles(ctx, {
        title: 'collider.generate',
        files: p.files,
        skip: /_(COL|LOD\d+)$/i,
        async each(model, signal) {
          const built = await build(services, model.state, model.name, { ...p, name: undefined }, signal);
          const target = `${p.outDir?.replace(/[\\/]+$/, '') ?? folderOf(model.path)}/${fileStem(model.path)}_COL`;
          const file = `${target}.${p.format}`;
          const warnings = [...model.warnings, ...built.warnings];
          const next = withShapes(model.state, built, true);
          let picture: string | undefined;
          if (!p.dryRun) {
            if (!p.overwrite && (await files.stat(file))) throw new Error(`"${file}" exists already (overwrite is false)`);
            warnings.push(...(await writeModel(services, file, next.state)));
            if (p.picture) {
              picture = `${target}.png`;
              await services.agent!.writePng(picture, await shotSheet(services, documentId, shotsOf(built, next.state, next.ids.flat()), PICTURE, 2));
            }
          }
          return { models: built.models.map(reportOf), ...(p.dryRun ? {} : { output: file }), ...(picture ? { picture } : {}), ...(warnings.length > 0 ? { warnings: [...new Set(warnings)] } : {}) };
        },
      });
    }

    const built = await build(ctx.services, docState(ctx), activeDoc(ctx.get()).name, p);
    const next = withShapes(docState(ctx), built, p.visible);
    const picture = (p.picture ?? true) && canPicture(ctx.services) ? await pictureResult(ctx, 'collider.generate', shotsOf(built, next.state, next.ids.flat()), PICTURE, 2, p.saveTo) : {};
    if (!p.dryRun) updateDocState(ctx, () => next.state);
    return {
      ...picture,
      ...(p.dryRun ? { dryRun: true } : {}),
      models: built.models.map((entry, i) => ({ ...reportOf(entry), ...(p.dryRun ? {} : { ids: next.ids[i] }) })),
      ...(built.warnings.length > 0 ? { warnings: built.warnings } : {}),
    };
  },
});
