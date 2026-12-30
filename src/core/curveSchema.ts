// Curves of a file, which is untrusted input.
import { z } from 'zod';
import { curveMesh, withCurve } from './curve';
import { curveKinds, type SceneObject } from './types';

const num = z.number().finite();
const vec3 = z.tuple([num, num, num]);
const vec2 = z.tuple([num, num]);
const ring = z.array(vec2).min(3).max(100_000);
const surfaceBase = { caps: z.literal(false).optional(), uv: z.enum(['meters', 'unit', 'none']).optional() };

export const curveSchema = z.object({
  kind: z.enum(curveKinds),
  points: z
    .array(z.object({ position: vec3, in: vec3.optional(), out: vec3.optional(), scale: num.positive().optional(), tilt: num.optional() }))
    .min(2)
    .max(10_000),
  closed: z.boolean().default(false),
  resolution: z.number().int().min(1).max(256).default(12),
  surface: z
    .discriminatedUnion('type', [
      z.object({ type: z.literal('tube'), radius: num.positive(), segments: z.number().int().min(3).max(256), ...surfaceBase }),
      z.object({ type: z.literal('profile'), shapes: z.array(z.object({ outer: ring, holes: z.array(ring) })).max(1000).optional(), line: z.array(vec2).min(2).max(100_000).optional(), ...surfaceBase }),
    ])
    .optional(),
});

/**
 * The object of a file with its curve: a surface that the file left out is built again, and a curve that does not go
 * with the object (a path that has faces, or one that cannot be built) is dropped.
 */
export function readCurve(obj: SceneObject, value: unknown): SceneObject {
  if (value === undefined || obj.asset || obj.instances || obj.empty || obj.armature) return obj;
  const parsed = curveSchema.safeParse(value);
  if (!parsed.success) return obj;
  const curve = parsed.data;
  if (!curve.surface) return obj.mesh.faces.length === 0 ? { ...obj, curve } : obj;
  try {
    if (obj.mesh.faces.length === 0) return withCurve(obj, curve);
    curveMesh(curve);
    return { ...obj, curve };
  } catch {
    return obj;
  }
}
