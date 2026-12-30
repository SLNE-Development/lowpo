import { z } from 'zod';
import { booleanOperations, deformations, deformEnds, displaceDirections, displacePatterns, forwardAxes, latticeInterpolations, projections, solidifySides } from '../types';

const vec3 = z.tuple([z.number().finite(), z.number().finite(), z.number().finite()]);
const number = z.number().finite();
const positive = z.number().finite().min(0);
const angle180 = z.number().min(0).max(180);
const division = z.number().int().min(2).max(16);
const index = z.number().int().min(0).max(15);

const fields = {
  axes: z.object({ x: z.boolean(), y: z.boolean(), z: z.boolean() }),
  mergeDistance: z.number().min(0),
  levels: z.number().int().min(1).max(4),
  count: z.number().int().min(1).max(1000),
  offset: vec3,
  operation: z.enum(booleanOperations),
  targetId: z.string().nullable(),
  ratio: z.number().min(0).max(1),
  triangles: z.number().int().min(1).nullable(),
  maxError: z.number().finite().min(0),
  openMeshes: z.enum(['error', 'close']),
  width: z.number().finite().min(0),
  segments: z.number().int().min(1).max(32),
  side: z.enum(solidifySides),
  deformation: z.enum(deformations),
  axis: z.enum(['x', 'y', 'z']),
  range: z.tuple([z.number().min(0).max(1), z.number().min(0).max(1)]),
  fixed: z.enum(deformEnds),
  projection: z.enum(projections),
  divisions: z.tuple([division, division, division]),
  handles: z.array(z.object({ at: z.tuple([index, index, index]), offset: vec3 })).max(4096),
  interpolation: z.enum(latticeInterpolations),
  box: z.object({ min: vec3, max: vec3 }),
  pattern: z.enum(displacePatterns),
  along: z.enum(displaceDirections),
  octaves: z.number().int().min(1).max(8),
  seed: z.number().int(),
  points: z.array(vec3).min(2).max(10_000),
  spacing: z.number().finite().positive(),
  forward: z.enum(forwardAxes),
};

/** Parameters of each modifier type (without id / enabled). Defaults are what a new modifier starts with. */
export const modifierParams = {
  mirror: z.object({
    axes: fields.axes.default({ x: true, y: false, z: false }),
    mergeDistance: fields.mergeDistance.default(0.001),
  }),
  subdivision: z.object({ levels: fields.levels.default(1) }),
  // The fields after `offset` are optional; their defaults serve minimal modifiers from scripts and MCP clients.
  array: z.object({
    count: fields.count.default(2),
    offset: fields.offset.default([2, 0, 0]),
    rotation: vec3.default([0, 0, 0]),
    pivot: vec3.default([0, 0, 0]),
    offsetSpace: z.enum(['local', 'world']).default('local'),
  }),
  boolean: z.object({
    operation: fields.operation.default('difference'),
    targetId: fields.targetId.default(null),
    // Absent = 'error': booleans of files from before it existed stay as they are.
    openMeshes: fields.openMeshes.optional(),
  }),
  decimate: z.object({
    ratio: fields.ratio.default(0.5),
    triangles: fields.triangles.default(null),
    maxError: fields.maxError.default(0),
  }),
  bevel: z.object({ width: fields.width.default(0.02), segments: fields.segments.default(1), angle: angle180.default(30) }),
  solidify: z.object({ thickness: positive.default(0.05), side: fields.side.default('in'), rim: z.boolean().default(true) }),
  deform: z.object({
    deformation: fields.deformation.default('bend'),
    axis: fields.axis.default('y'),
    toward: fields.axis.nullable().default(null),
    angle: number.default(45),
    factor: number.default(0.5),
    range: fields.range.default([0, 1]),
    fixed: fields.fixed.default('start'),
  }),
  shrinkwrap: z.object({
    targetId: fields.targetId.default(null),
    distance: number.default(0),
    projection: fields.projection.default('nearest'),
    direction: vec3.default([0, -1, 0]),
    keepDepth: z.boolean().default(true),
    maxDistance: positive.nullable().default(null),
    selection: z.string().nullable().default(null),
  }),
  lattice: z.object({
    divisions: fields.divisions.default([2, 2, 2]),
    handles: fields.handles.default([]),
    interpolation: fields.interpolation.default('smooth'),
    box: fields.box.nullable().default(null),
  }),
  displace: z.object({
    pattern: fields.pattern.default('noise'),
    strength: number.default(0.1),
    midlevel: number.default(0.5),
    along: fields.along.default('normal'),
    noiseSize: vec3.default([0.5, 0.5, 0.5]),
    octaves: fields.octaves.default(3),
    seed: fields.seed.default(1),
    textureId: z.string().nullable().default(null),
    selection: z.string().nullable().default(null),
  }),
  curve: z.object({
    points: fields.points.default([
      [0, 0, 0],
      [4, 0, 0],
    ]),
    closed: z.boolean().default(false),
    rounded: z.boolean().default(false),
    count: fields.count.default(5),
    spacing: fields.spacing.nullable().default(null),
    align: z.boolean().default(true),
    forward: fields.forward.default('x'),
  }),
  weld: z.object({ mergeDistance: fields.mergeDistance.default(0.0001) }),
  weighted_normals: z.object({ angle: angle180.default(180) }),
};

/** All type parameters flat and optional, as the modifier commands take them. `axes` may be partial. */
export const modifierCommandParams = {
  axes: z
    .object({ x: z.boolean().optional(), y: z.boolean().optional(), z: z.boolean().optional() })
    .optional()
    .describe('mirror: mirror across the local planes x=0 / y=0 / z=0. Omitted axes keep their value (default: x only).'),
  mergeDistance: fields.mergeDistance
    .optional()
    .describe('mirror: vertices closer than this to the mirror plane are snapped onto it and welded (default 0.001). weld: vertices closer than this to each other become one (default 0.0001).'),
  levels: fields.levels.optional().describe('subdivision: Catmull-Clark levels, 1-4 (default 1).'),
  count: fields.count.optional().describe('array: total number of copies including the original (default 2). curve: copies spread evenly over the path (default 5), unless spacing is set.'),
  offset: fields.offset
    .optional()
    .describe(
      'array: translation from one copy to the next (default [2, 0, 0]). In the space given by offsetSpace: the object\'s local axes and units by default (the object\'s own rotation and scale apply to it), or world meters along the world axes (which then turn and scale with the object when it is transformed later, see offsetSpace). Use [0, 0, 0] for a purely radial array.',
    ),
  rotation: vec3
    .optional()
    .describe(
      'array: Euler XYZ in degrees by which each copy is turned further than the previous one, about pivot, around the object\'s local axes (default [0, 0, 0]). A radial array of n copies around the local Y axis is count n, offset [0, 0, 0], rotation [0, 360 / n, 0]. Positive Y turns counter-clockwise seen from above.',
    ),
  pivot: vec3
    .optional()
    .describe(
      'array: the point the per-copy rotation turns about, in the object\'s local space (default [0, 0, 0] = the object\'s origin). For a radial array either keep the origin as centre and model the mesh away from it, or set the pivot to the centre of the circle.',
    ),
  offsetSpace: z
    .enum(['local', 'world'])
    .optional()
    .describe(
      'array: space of offset. "local" (default): along the object\'s own axes in its local units. "world": in meters along the world axes for the object as it stands when the offset is set, regardless of its rotation and scale, so copy i lands exactly i * offset away in the scene. From then on the copies belong to the object and move rigidly with it: every command that rotates or scales the object (scene.set_transform, scene.transform_objects, the gizmo, placing a model, animation) rewrites offset for the new rotation / scale, so a row of legs stays under its turned machine; read the current value with scene.get_object.',
    ),
  operation: fields.operation.optional().describe('boolean: union, difference (this minus target) or intersect (default difference).'),
  ratio: fields.ratio.optional().describe('decimate: share of the triangles that stay, 0-1 (default 0.5). Not used while triangles is set.'),
  triangles: fields.triangles.optional().describe('decimate: number of triangles to end with; null goes back to ratio (default null).'),
  maxError: fields.maxError.optional().describe('decimate: largest distance the surface may move, in local units, even if the target count is then not reached; 0 = no limit (default 0).'),
  targetId: fields.targetId.optional().describe('boolean, shrinkwrap: id of the other object. Its mesh after its own modifiers is used.'),
  openMeshes: fields.openMeshes
    .optional()
    .describe('boolean: "error" (default) refuses open meshes and names the open places; "close" puts lids on the holes for the operation and takes those of the object off again (an open sheet is cut like a surface).'),
  width: fields.width.optional().describe('bevel: width of the bevel along the faces, local units (default 0.02).'),
  segments: fields.segments.optional().describe('bevel: 1 = a flat chamfer, more = rounder (default 1).'),
  angle: number
    .optional()
    .describe(
      'bevel: only edges whose faces meet at a sharper angle than this, 0-180 degrees (default 30; the edges of a cube have 90). deform bend / twist: degrees over the whole range (default 45). weighted_normals: faces that meet at a sharper angle keep their own normals (default 180 = all smooth).',
    ),
  thickness: positive.optional().describe('solidify: wall thickness, local units (default 0.05).'),
  side: fields.side.optional().describe('solidify: where the thickness goes: "in" (default, behind the faces; the visible surface stays), "out" or "both".'),
  rim: z.boolean().optional().describe('solidify: close the gap along open edges (default true).'),
  deformation: fields.deformation.optional().describe('deform: bend (default), twist or taper.'),
  axis: fields.axis.optional().describe('deform: the local axis along which the shape is bent, twisted or tapered (default y). Bending needs edge loops across this axis: subdivide first.'),
  toward: fields.axis.nullable().optional().describe('deform bend: the local axis it leans towards; a negative angle leans the other way (default null: x, or y when axis is x).'),
  factor: number.optional().describe('deform taper: size of the end that is not fixed, 1 = unchanged, 0 = a point (default 0.5).'),
  range: fields.range.optional().describe('deform: the part along axis that is deformed, as fractions of the bounding box (default [0, 1]). The rest goes on straight.'),
  fixed: fields.fixed.optional().describe('deform: the end of the range that stays as it is: start (default, the lower end along axis), center or end.'),
  distance: number.optional().describe('shrinkwrap: distance kept from the surface in WORLD meters (default 0).'),
  projection: fields.projection
    .optional()
    .describe('shrinkwrap: "nearest" (default) moves every vertex to the nearest point of the target, "normal" along its own normal, "direction" along one direction (a sign onto a round column, a road onto terrain). A vertex that hits nothing stays.'),
  direction: vec3.optional().describe('shrinkwrap with projection "direction": the direction towards the target along the axes of the object, so it turns with the object (default [0, -1, 0]).'),
  keepDepth: z.boolean().optional().describe('shrinkwrap with projection "direction": keep the depth of the shape along the direction, so that a sign keeps its thickness (default true). false presses everything onto the surface.'),
  maxDistance: positive.nullable().optional().describe('shrinkwrap: vertices farther away than this (world meters) stay (default null = no limit).'),
  selection: z.string().nullable().optional().describe('shrinkwrap, displace: only the vertices of this named selection (mesh.save_selection); default null = all.'),
  divisions: fields.divisions.optional().describe('lattice: control points along x, y and z, 2-16 each (default [2, 2, 2]).'),
  handles: fields.handles
    .optional()
    .describe('lattice: the moved control points as { at: [i, j, k] (counted from 0 along x, y, z), offset: [x, y, z] (local units) }; all others stay. Replaces the whole list.'),
  interpolation: fields.interpolation.optional().describe('lattice: "smooth" (default) or "linear" between the control points.'),
  box: fields.box.nullable().optional().describe('lattice: the local box { min, max } the lattice fills (default null: the bounding box of the mesh).'),
  pattern: fields.pattern.optional().describe('displace: "noise" (default) or "texture" (the brightness of textureId under the UVs of the mesh).'),
  strength: number.optional().describe('displace: how far the brightest value moves away from the darkest, local units (default 0.1).'),
  midlevel: number.optional().describe('displace: the value 0-1 that moves nothing (default 0.5; 0 only moves outwards).'),
  along: fields.along.optional().describe('displace: along the vertex normals (default) or a local axis.'),
  noiseSize: vec3.optional().describe('displace noise: size of the bumps along x, y, z in local units (default [0.5, 0.5, 0.5]).'),
  octaves: fields.octaves.optional().describe('displace noise: layers of finer detail, 1-8 (default 3).'),
  seed: fields.seed.optional().describe('displace noise: another whole number gives another pattern (default 1).'),
  textureId: z.string().nullable().optional().describe('displace texture: id of a PNG texture of the document.'),
  points: fields.points.optional().describe('curve: the path as [[x, y, z], ...] in local space, at least 2 points (default a 4 unit line along x).'),
  closed: z.boolean().optional().describe('curve: the path goes back to its first point (default false).'),
  rounded: z.boolean().optional().describe('curve: a round path through the points instead of straight lines (default false).'),
  spacing: fields.spacing.nullable().optional().describe('curve: distance between copies along the path; count then follows from the length (a closed path rounds it so that the copies fit). Default null.'),
  align: z.boolean().optional().describe('curve: turn the copies along the path, y staying upright (default true).'),
  forward: fields.forward.optional().describe('curve: the local axis that points along the path (default x).'),
};

const base = { id: z.string().min(1), enabled: z.boolean().default(true) };

/** Validates modifiers from untrusted input (project files). */
export const modifierSchema = z.discriminatedUnion('type', [
  z.object({ ...base, type: z.literal('mirror'), ...modifierParams.mirror.shape }),
  z.object({ ...base, type: z.literal('subdivision'), ...modifierParams.subdivision.shape }),
  z.object({ ...base, type: z.literal('array'), ...modifierParams.array.shape }),
  z.object({ ...base, type: z.literal('boolean'), ...modifierParams.boolean.shape }),
  z.object({ ...base, type: z.literal('decimate'), ...modifierParams.decimate.shape }),
  z.object({ ...base, type: z.literal('bevel'), ...modifierParams.bevel.shape }),
  z.object({ ...base, type: z.literal('solidify'), ...modifierParams.solidify.shape }),
  z.object({ ...base, type: z.literal('deform'), ...modifierParams.deform.shape }),
  z.object({ ...base, type: z.literal('shrinkwrap'), ...modifierParams.shrinkwrap.shape }),
  z.object({ ...base, type: z.literal('lattice'), ...modifierParams.lattice.shape }),
  z.object({ ...base, type: z.literal('displace'), ...modifierParams.displace.shape }),
  z.object({ ...base, type: z.literal('curve'), ...modifierParams.curve.shape }),
  z.object({ ...base, type: z.literal('weld'), ...modifierParams.weld.shape }),
  z.object({ ...base, type: z.literal('weighted_normals'), ...modifierParams.weighted_normals.shape }),
]);
