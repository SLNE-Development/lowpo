// What commands that add generated objects share: where the object goes, how it is shaded, a dry run and the result.
import { z } from 'zod';
import { shadingFields } from '../mesh/normals';
import { meshSurface } from '../mesh/solid';
import { resolveGroupId, resolveMaterialId } from '../refs';
import { newId, uniqueName } from '../state';
import type { DocState, PolyMesh, SceneObject, Transform } from '../types';
import { docState, updateDocState, vec3, withWarnings, type CommandContext } from './registry';
import { boundsResult } from './results';

export const finiteVec3 = z.tuple([z.number().finite(), z.number().finite(), z.number().finite()]);
export const finiteVec2 = z.tuple([z.number().finite(), z.number().finite()]);

export const placementParams = {
  name: z.string().min(1).optional(),
  groupId: z.string().nullable().default(null).describe('Group (id or name) to add the object to. Default: top level.'),
  materialId: z.string().nullable().default(null).describe('Material (id or name) of the object. Default: none.'),
};

export const transformParams = {
  position: finiteVec3.default([0, 0, 0]).describe('World position of the object origin in meters.'),
  rotation: vec3.default([0, 0, 0]).describe('Euler XYZ in degrees'),
  scale: vec3.default([1, 1, 1]),
};

export const dryRunParam = z.boolean().default(false).describe('Only report what would be made; nothing is changed.');

export const shadingParams = (smooth: boolean) => ({
  smooth: z.boolean().default(smooth).describe('Smooth shading (rounded look). false shows every face flat.'),
  autoSmooth: z.number().finite().min(0).max(180).default(30).describe('Smooth shading only: faces meeting at a sharper angle (degrees) keep a crisp edge. 180 = none do.'),
});

export interface NewShape {
  defaultName: string;
  mesh: PolyMesh;
  transform: Transform;
  /** Further fields of the object. */
  extra?: Partial<Pick<SceneObject, 'curve'>>;
}

/** Adds the object to the active document and selects it, or with dryRun only measures it. Returns the command's result. */
export function addShape(
  ctx: CommandContext,
  p: { name?: string; groupId: string | null; materialId: string | null; smooth: boolean; autoSmooth?: number; dryRun: boolean },
  shape: NewShape,
  warnings: readonly string[] = [],
) {
  const before = docState(ctx);
  const obj: SceneObject = {
    id: newId(),
    name: uniqueName(Object.values(before.objects).map((o) => o.name), p.name ?? shape.defaultName),
    visible: true,
    transform: shape.transform,
    mesh: shape.mesh,
    modifiers: [],
    smooth: p.smooth,
    ...(p.smooth ? shadingFields({ autoSmooth: p.autoSmooth }) : {}),
    groupId: p.groupId === null ? null : resolveGroupId(before, p.groupId),
    materialId: p.materialId === null ? null : resolveMaterialId(before, p.materialId),
    ...shape.extra,
  };
  const add = (s: DocState): DocState => ({ ...s, objects: { ...s.objects, [obj.id]: obj }, order: [...s.order, obj.id], selection: [obj.id], activeId: obj.id, edit: null });
  const notes = p.dryRun ? [] : updateDocState(ctx, add);
  const surface = meshSurface(shape.mesh);
  return {
    ...((p.dryRun ? { dryRun: true } : { id: obj.id }) as { dryRun?: true; id?: string }),
    name: obj.name,
    transform: obj.transform,
    bounds: boundsResult(p.dryRun ? add(before) : docState(ctx), [obj.id]),
    ...surface,
    vertices: shape.mesh.positions.length / 3,
    faces: shape.mesh.faces.length,
    ...withWarnings(warnings, notes),
  };
}
