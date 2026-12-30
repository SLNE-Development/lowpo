// Vertex colours (colors.*): fill, paint, gradients, ambient occlusion in the corners, removing them.
import { z } from 'zod';
import { Bvh } from '../../bake/bvh';
import { worldSoup } from '../../bake/geometry';
import { colorSchema } from '../materials';
import { hexOfLinear, linearColor, withColors, type Rgba } from '../mesh/cornerColors';
import { REFS_HINT, resolveObjectIds } from '../refs';
import { blendColors, colorBlends, cornerOpenness, strokeWeight, type BrushStroke } from '../surface/colors';
import { dryRunParam, facesParam, faceTargets, idsParam, materialParam, pacer, pointOf, round, shortList, withMeshes, worldMeshOf, type FaceTarget } from '../surface/common';
import type { PolyMesh, Vec3 } from '../types';
import { defineCommand, docState, updateDocState, vec3, withWarnings, type CommandContext } from './registry';

const KEEP =
  'Colours are kept per face corner and multiply the base colour of the material; the viewport shows them in material shading, and glTF (COLOR_0), PLY and .lowpo files carry them. They belong to the base mesh; modifiers and mesh edits carry them along. Placed assets are refused.';

const target = { ids: idsParam, faces: facesParam, materialId: materialParam };

/** Stores new meshes (unless it is a dry run) and says per object how many corners changed. */
function store(ctx: CommandContext, targets: readonly FaceTarget[], change: (target: FaceTarget) => { mesh: PolyMesh; changed: number }, dryRun: boolean) {
  const meshes = new Map<string, PolyMesh>();
  const objects = targets.map((t) => {
    const { mesh, changed } = change(t);
    if (changed > 0) meshes.set(t.object.id, mesh);
    return { id: t.object.id, name: t.object.name, faces: t.faces.length, changedCorners: changed };
  });
  if (!dryRun && meshes.size > 0) updateDocState(ctx, (s) => withMeshes(s, meshes));
  return { changedObjects: meshes.size, changedCorners: objects.reduce((n, o) => n + o.changedCorners, 0), objects: shortList(objects), ...(dryRun ? { dryRun: true } : {}) };
}

const alpha = z.number().min(0).max(1).default(1).describe('Alpha 0..1. It only shows where the material is masked or blended.');
const blend = z.enum(colorBlends).default('replace').describe('replace the old colour, multiply it, or add to it.');

export const colorCommands = [
  defineCommand({
    id: 'colors.fill',
    title: 'Eckenfarben füllen',
    description: `Give whole objects or single faces a vertex colour. ${KEEP} One undo step. Returns { changedObjects, changedCorners, objects }.`,
    params: z.object({ ...target, color: colorSchema('color'), alpha, blend, strength: z.number().min(0).max(1).default(1).describe('How much of the change is applied.'), dryRun: dryRunParam }),
    run(ctx, p) {
      const color = linearColor(p.color, p.alpha);
      return store(ctx, faceTargets(docState(ctx), p), (t) => blendColors(t.object.mesh, t.faces, p.blend, () => ({ color, weight: p.strength })), p.dryRun);
    },
  }),

  defineCommand({
    id: 'colors.paint',
    title: 'Eckenfarben malen',
    description:
      `Paint vertex colours with round brushes in world space: every corner within \`radius\` meters of a stroke's \`center\` gets its colour, fading towards the rim with \`softness\`. Strokes are applied in order. A brush only reaches vertices, so on a coarse mesh subdivide first where the colour should end (the result warns when a stroke touched nothing). ${KEEP} One undo step. Returns { changedObjects, changedCorners, objects }.`,
    params: z.object({
      ...target,
      strokes: z
        .array(
          z.object({
            center: vec3.describe('World position in meters.'),
            radius: z.number().positive(),
            color: colorSchema('color'),
            alpha,
            strength: z.number().min(0).max(1).default(1),
            softness: z.number().min(0).max(1).default(0.5).describe('0 = hard edge, 1 = fades out from the centre.'),
          }),
        )
        .min(1)
        .max(1000),
      blend,
      dryRun: dryRunParam,
    }),
    run(ctx, p) {
      const strokes = p.strokes.map((s): BrushStroke => ({ center: s.center as Vec3, radius: s.radius, color: linearColor(s.color, s.alpha), strength: s.strength, softness: s.softness }));
      const touched = strokes.map(() => false);
      const result = store(
        ctx,
        faceTargets(docState(ctx), p),
        ({ object, faces }) => {
          const w = worldMeshOf(object, object.mesh);
          let mesh = object.mesh;
          const before = mesh.colors;
          strokes.forEach((stroke, i) => {
            mesh = blendColors(mesh, faces, p.blend, (f, c) => {
              const weight = strokeWeight(stroke, pointOf(w, object.mesh.faces[f][c]));
              if (weight > 0) touched[i] = true;
              return weight > 0 ? { color: stroke.color, weight } : null;
            }).mesh;
          });
          const changed = mesh.colors!.reduce((n, face, f) => {
            for (let c = 0; c < face.length; c += 4) if ([0, 1, 2, 3].some((k) => face[c + k] !== (before ? before[f][c + k] : 1))) n++;
            return n;
          }, 0);
          return { mesh, changed };
        },
        p.dryRun,
      );
      const missed = touched.flatMap((hit, i) => (hit ? [] : [i]));
      return { ...result, ...withWarnings(missed.length > 0 ? [`Stroke(s) ${missed.slice(0, 20).join(', ')} touched no vertex: the mesh has none within the radius`] : []) };
    },
  }),

  defineCommand({
    id: 'colors.gradient',
    title: 'Eckenfarben-Verlauf',
    description:
      `Colour objects with a gradient along a world axis, e.g. darker towards the ground. The gradient runs from \`from\` to \`to\` (meters on that axis; default: the lowest and highest point of all the objects together) through all \`colors\`, evenly spaced. ${KEEP} One undo step. Returns { from, to, changedObjects, changedCorners, objects }.`,
    params: z.object({
      ...target,
      axis: z.enum(['x', 'y', 'z']).default('y'),
      colors: z.array(colorSchema('colors')).min(2).max(16).describe('Two or more colours, from low to high.'),
      from: z.number().optional(),
      to: z.number().optional(),
      blend,
      strength: z.number().min(0).max(1).default(1),
      dryRun: dryRunParam,
    }),
    run(ctx, p) {
      const targets = faceTargets(docState(ctx), p);
      const axis = 'xyz'.indexOf(p.axis);
      const worlds = new Map(targets.map((t) => [t.object.id, worldMeshOf(t.object, t.object.mesh)]));
      let low = Infinity;
      let high = -Infinity;
      for (const t of targets) {
        const w = worlds.get(t.object.id)!;
        for (const f of t.faces) for (const v of w.mesh.faces[f]) [low, high] = [Math.min(low, w.positions[v * 3 + axis]), Math.max(high, w.positions[v * 3 + axis])];
      }
      const from = p.from ?? low;
      const to = p.to ?? high;
      if (from === to) throw new Error(`The gradient has no length: everything is at ${round(from)} m on ${p.axis}. Give "from" and "to".`);
      const stops = p.colors.map((c) => linearColor(c));
      const at = (x: number): Rgba => {
        const t = Math.min(1, Math.max(0, (x - from) / (to - from))) * (stops.length - 1);
        const i = Math.min(stops.length - 2, Math.floor(t));
        return stops[i].map((value, k) => value + (stops[i + 1][k] - value) * (t - i)) as unknown as Rgba;
      };
      const result = store(
        ctx,
        targets,
        (t) => {
          const w = worlds.get(t.object.id)!;
          return blendColors(t.object.mesh, t.faces, p.blend, (f, c) => ({ color: at(w.positions[t.object.mesh.faces[f][c] * 3 + axis]), weight: p.strength }));
        },
        p.dryRun,
      );
      return { from: round(from), to: round(to), ...result };
    },
  }),

  defineCommand({
    id: 'colors.bake_ao',
    title: 'Verdeckung in Eckenfarben',
    description:
      `Bake ambient occlusion into the vertex colours: corners in creases, under overhangs and next to other objects get darker. Needs no UVs and no texture. All the objects given occlude each other, plus those in \`includeIds\`. ` +
      '`mode` multiply (default) darkens the colours there are (baking twice darkens twice), replace writes plain grey, alpha puts the openness into the alpha channel and leaves the colour. The detail is limited by the vertices: for shadows in the middle of a large face use bake.ao with a texture. ' +
      `Deterministic. ${KEEP} One undo step. Returns { distance, darkest, average, changedObjects, changedCorners, objects }; darkest and average are the openness (1 = open) of the corners.`,
    params: z.object({
      ...target,
      includeIds: z.array(z.string()).default([]).describe(`Other objects that cast occlusion: ${REFS_HINT}.`),
      samples: z.number().int().min(8).max(1024).default(64).describe('Rays per corner.'),
      distance: z.number().positive().optional().describe('Only surfaces closer than this (meters) darken. Default: 25 % of the diagonal of everything involved.'),
      strength: z.number().min(0).max(1).default(1),
      mode: z.enum(['multiply', 'replace', 'alpha']).default('multiply'),
      dryRun: dryRunParam,
    }),
    async run(ctx, p) {
      const state = docState(ctx);
      const targets = faceTargets(state, p);
      const casting = new Set([...targets.map((t) => t.object.id), ...(p.includeIds.length > 0 ? resolveObjectIds(state, p.includeIds) : [])]);
      const soups = [...casting].map((id) => worldSoup(state, id, false).positions);
      const positions = new Float32Array(soups.reduce((n, s) => n + s.length, 0));
      let offset = 0;
      const min = [Infinity, Infinity, Infinity];
      const max = [-Infinity, -Infinity, -Infinity];
      for (const soup of soups) {
        positions.set(soup, offset);
        offset += soup.length;
        for (let i = 0; i < soup.length; i++) [min[i % 3], max[i % 3]] = [Math.min(min[i % 3], soup[i]), Math.max(max[i % 3], soup[i])];
      }
      const distance = p.distance ?? Math.hypot(max[0] - min[0], max[1] - min[1], max[2] - min[2]) * 0.25;
      if (!(distance > 0)) throw new Error('The objects have no size');
      const bvh = new Bvh(positions);
      const pause = pacer();
      const open = new Map<string, number[][]>();
      let seed = 0;
      for (const { object } of targets) {
        const w = worldMeshOf(object, object.mesh);
        open.set(object.id, await cornerOpenness(w, bvh, { samples: p.samples, distance, smooth: object.smooth, seed }, pause));
        seed += 100_003;
      }
      let darkest = 1;
      let sum = 0;
      let count = 0;
      // The document as it is now: baking took a while.
      const now = docState(ctx);
      for (const { object } of targets) if (now.objects[object.id]?.mesh !== object.mesh) throw new Error(`"${object.name}" was changed while it was baked, so nothing was stored. Run the command again.`);
      const result = store(
        ctx,
        targets,
        (t) => {
          const values = open.get(t.object.id)!;
          return blendColors(t.object.mesh, t.faces, 'replace', (f, c) => {
            const value = 1 - (1 - values[f][c]) * p.strength;
            darkest = Math.min(darkest, value);
            sum += value;
            count++;
            const old = t.object.mesh.colors?.[f].slice(c * 4, c * 4 + 4) ?? [1, 1, 1, 1];
            if (p.mode === 'alpha') return { color: [old[0], old[1], old[2], value], weight: 1 };
            const base = p.mode === 'replace' ? [1, 1, 1] : old;
            return { color: [base[0] * value, base[1] * value, base[2] * value, old[3]], weight: 1 };
          });
        },
        p.dryRun,
      );
      return { distance: round(distance), darkest: round(darkest, 3), average: round(sum / count, 3), ...result };
    },
  }),

  defineCommand({
    id: 'colors.clear',
    title: 'Eckenfarben entfernen',
    description: 'Remove the vertex colours of objects, so that they show their materials alone again. One undo step. Returns { cleared }: the ids of the objects that had colours.',
    params: z.object({ ids: idsParam, dryRun: dryRunParam }),
    run(ctx, p) {
      const cleared = faceTargets(docState(ctx), p).filter((t) => t.object.mesh.colors);
      if (!p.dryRun && cleared.length > 0) updateDocState(ctx, (s) => withMeshes(s, new Map(cleared.map((t) => [t.object.id, withColors(t.object.mesh, undefined)]))));
      return { cleared: cleared.map((t) => t.object.id), ...(p.dryRun ? { dryRun: true } : {}) };
    },
  }),

  defineCommand({
    id: 'colors.get',
    title: 'Eckenfarben auslesen',
    description: 'What vertex colours objects have. Returns per object { id, name, hasColors, distinct, colors }: how many different colours, and the most frequent ones as { color (#rrggbb), alpha, corners }.',
    params: z.object({ ids: idsParam }),
    history: false,
    run(ctx, p) {
      const state = docState(ctx);
      const objects = resolveObjectIds(state, p.ids).map((id) => {
        const { name, mesh } = state.objects[id];
        const counts = new Map<string, { color: string; alpha: number; corners: number }>();
        for (const face of mesh.colors ?? []) {
          for (let c = 0; c < face.length; c += 4) {
            const color = hexOfLinear(face.slice(c, c + 3));
            const a = round(face[c + 3], 3);
            const entry = counts.get(`${color}${a}`) ?? { color, alpha: a, corners: 0 };
            entry.corners++;
            counts.set(`${color}${a}`, entry);
          }
        }
        return { id, name, hasColors: mesh.colors !== undefined, distinct: counts.size, colors: [...counts.values()].sort((a, b) => b.corners - a.corners || (a.color < b.color ? -1 : 1)).slice(0, 12) };
      });
      return { objects: shortList(objects) };
    },
  }),
];
