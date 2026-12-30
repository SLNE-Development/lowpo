// nature.*: rocks, trees and plants from a seed (core/studio/nature.ts).
import { z } from 'zod';
import { triangleCount } from '../mesh/decimate';
import { resolveGroupId } from '../refs';
import { natureScene, plantKinds, plantMeshes, rockMesh, treeKinds, treeMeshes, type NaturePart } from '../studio/nature';
import type { Vec3 } from '../types';
import { FREE_ONLY } from '../formats';
import { addImported } from './importScene';
import { defineCommand, docState, updateDocState, type CommandContext } from './registry';
import { boundsResult } from './results';

const length = z.number().positive().finite().max(1000);
const color = z.string().regex(/^#[0-9a-fA-F]{6}$/, 'a colour #rrggbb');
const placement = {
  seed: z.union([z.string().max(200), z.number().finite()]).default(1).describe('Any number or word: another seed gives another shape, the same seed and values always the same one.'),
  position: z.tuple([z.number().finite(), z.number().finite(), z.number().finite()]).default([0, 0, 0]).describe('World position of the middle of the foot.'),
  rotation: z.number().finite().default(0).describe('Turn about Y in degrees.'),
  name: z.string().min(1).optional(),
  groupId: z.string().optional().describe('Group (id or name) to add it to. Default: top level.'),
};

function place(ctx: CommandContext, p: { position: number[]; rotation: number; name?: string; groupId?: string; seed: string | number }, title: string, parts: NaturePart[]) {
  const state = docState(ctx);
  const added = addImported(state, natureScene(p.name ?? title, parts), p.name ?? title, {
    position: p.position as unknown as Vec3,
    rotation: [0, p.rotation, 0],
    groupId: p.groupId === undefined ? null : resolveGroupId(state, p.groupId),
  });
  updateDocState(ctx, () => added.state);
  return {
    seed: p.seed,
    ...(added.result.groups[0] && { groupId: added.result.groups[0].id }),
    objects: added.result.objects.map((o, i) => ({ id: o.id, name: o.name, triangles: triangleCount(parts[i].mesh) })),
    bounds: boundsResult(docState(ctx), added.result.objects.map((o) => o.id)),
  };
}

const common = 'It stands on the ground at "position" and is made of closed bodies with UVs (box projection) and plain materials. Vary only the seed for many different ones, then place copies with scatter or asset.place.';

export const natureCommands = [
  defineCommand({
    id: 'nature.rock',
    title: 'Fels erzeugen',
    description: `Generate a rock or boulder as one object. ${common} size is the exact bounding box in meters. angular 0 gives a round pebble, 1 a broken block with flat faces; sunk cuts off the bottom so that it lies flat. Triangles: 20 x 4^detail (detail 2 = 320, 3 = 1280).`,
    params: z.object({
      size: z.tuple([length, length, length]).default([1.2, 0.8, 1]).describe('Width, height and depth in meters.'),
      detail: z.number().int().min(1).max(5).default(3),
      angular: z.number().min(0).max(1).default(0.8),
      roughness: z.number().min(0).max(1).default(0.25).describe('Bumps, 0-1.'),
      sunk: z.number().min(0).max(0.6).default(0.15).describe('Share of the height cut off at the bottom.'),
      smooth: z.boolean().default(false).describe('Smooth shading; false shows the facets.'),
      color: color.default('#8a857c'),
      ...placement,
    }),
    formats: FREE_ONLY,
    run(ctx, p) {
      return place(ctx, p, 'Fels', [{ name: 'Fels', mesh: rockMesh({ ...p, size: p.size as unknown as Vec3 }), smooth: p.smooth, material: 'Fels', color: p.color }]);
    },
  }),

  defineCommand({
    id: 'nature.tree',
    title: 'Baum erzeugen',
    description: `Generate a tree as a group of trunk and foliage: kind "broadleaf" (branches with lumpy clumps of leaves), "conifer" (tiers of hanging twigs) or "bare" (branches and twigs only, one object). ${common} height and crownWidth are exact. The foliage is solid low-poly geometry, not leaf cards with a transparent texture. detail 0 is for the distance.`,
    params: z.object({
      kind: z.enum(treeKinds).default('broadleaf'),
      height: length.default(6),
      crownWidth: length.optional().describe('Diameter of the crown in meters. Default: 0.6 of the height, conifer 0.4.'),
      trunkRadius: length.optional().describe('Radius of the trunk at the ground. Default: 0.03 of the height.'),
      trunkHeight: z.number().min(0).max(0.8).optional().describe('Share of the height below the crown. Default: 0.3, conifer 0.12.'),
      branches: z.number().int().min(2).max(60).optional().describe('Branches, or tiers of a conifer. Default: 7, conifer 6, bare 9.'),
      detail: z.number().int().min(0).max(2).default(1),
      barkColor: color.default('#6b4a32'),
      leafColor: color.optional().describe('Default: a green that fits the kind.'),
      smooth: z.boolean().default(false),
      ...placement,
    }),
    formats: FREE_ONLY,
    run(ctx, p) {
      const conifer = p.kind === 'conifer';
      const { wood, leaves } = treeMeshes({
        seed: p.seed,
        kind: p.kind,
        height: p.height,
        crownWidth: p.crownWidth ?? p.height * (conifer ? 0.4 : 0.6),
        trunkRadius: p.trunkRadius ?? p.height * 0.03,
        trunkHeight: p.trunkHeight ?? (conifer ? 0.12 : 0.3),
        branches: p.branches ?? (conifer ? 6 : p.kind === 'bare' ? 9 : 7),
        detail: p.detail,
      });
      const parts: NaturePart[] = [{ name: 'Holz', mesh: wood, smooth: p.smooth, material: 'Rinde', color: p.barkColor }];
      if (leaves) parts.push({ name: 'Laub', mesh: leaves, smooth: p.smooth, material: conifer ? 'Nadeln' : 'Laub', color: p.leafColor ?? (conifer ? '#2f5a3a' : '#5d8a3a') });
      return place(ctx, p, 'Baum', parts);
    },
  }),

  defineCommand({
    id: 'nature.plant',
    title: 'Pflanze erzeugen',
    description: `Generate a small plant: kind "grass" (a tuft of blades), "fern" (arching fronds with leaflets), "bush" (stems with clumps of leaves) or "flower" (stalks with leaves and blossoms). ${common} height and width are exact; count is the number of blades, fronds, clumps or stalks. Leaves are thin closed bodies, so they are visible from both sides. Returns one object, or a group when it has several materials.`,
    params: z.object({
      kind: z.enum(plantKinds).default('bush'),
      height: length.optional().describe('Default: grass 0.4, fern 0.6, bush 1, flower 0.5.'),
      width: length.optional().describe('Diameter in meters. Default: grass 0.4, fern 1.1, bush 1.2, flower 0.35.'),
      count: z.number().int().min(1).max(300).optional().describe('Default: grass 24, fern 9, bush 9, flower 3.'),
      leafColor: color.default('#5f8f3c'),
      stemColor: color.optional().describe('Default: brown for a bush, green otherwise.'),
      blossomColor: color.default('#e0567a'),
      smooth: z.boolean().default(false),
      ...placement,
    }),
    formats: FREE_ONLY,
    run(ctx, p) {
      const [height, width, count] = { grass: [0.4, 0.4, 24], fern: [0.6, 1.1, 9], bush: [1, 1.2, 9], flower: [0.5, 0.35, 3] }[p.kind];
      const meshes = plantMeshes({ seed: p.seed, kind: p.kind, height: p.height ?? height, width: p.width ?? width, count: p.count ?? count });
      const look = {
        green: { name: 'Blätter', material: 'Blätter', color: p.leafColor },
        stem: { name: 'Stängel', material: 'Stängel', color: p.stemColor ?? (p.kind === 'bush' ? '#6b4a32' : '#4d7434') },
        blossom: { name: 'Blüten', material: 'Blüten', color: p.blossomColor },
      };
      const parts = (['green', 'stem', 'blossom'] as const).flatMap((k): NaturePart[] => (meshes[k] ? [{ ...look[k], mesh: meshes[k], smooth: p.smooth }] : []));
      return place(ctx, p, 'Pflanze', parts);
    },
  }),
];
