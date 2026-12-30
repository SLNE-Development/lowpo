// build.*: building blocks for houses and vehicles (core/build), placed as groups of objects with named materials.
import { z } from 'zod';
import { addBlock, describeBlock, type Block } from '../build/assembly';
import { fenceBlock, fenceStyles, shelfBlock, wheelBlock } from '../build/furnishings';
import { casingSolid, doorBlock, doorStyles, windowBlock } from '../build/openings';
import { roofBlock, roofTypes } from '../build/roof';
import { roomBlock, wallBlock, type Opening } from '../build/room';
import { stairsBlock } from '../build/stairs';
import type { Vec2 } from '../mesh/outline2d';
import type { Vec3 } from '../types';
import { dryRunParam, finiteVec2, finiteVec3 } from './addShape';
import { defineCommand, docState, updateDocState, withWarnings, type CommandContext } from './registry';

const meters = z.number().positive().max(10000);
const upTo = (max: number) => z.number().min(0).max(max);

const place = {
  name: z.string().min(1).optional(),
  position: finiteVec3.default([0, 0, 0]).describe('Where the origin of the block goes, in meters.'),
  rotation: z.number().finite().default(0).describe('Turn about Y in degrees, counter-clockwise from above.'),
  groupId: z.string().nullable().default(null).describe('Group (id or name) to put the block into. Default: top level.'),
  materials: z.record(z.string(), z.string()).optional().describe('Material (id or name) per slot, e.g. { wall: "Putz" }. The other slots use the material with the block\'s own name (see the result), which is created when the document has none.'),
  merge: z.boolean().default(false).describe('One object with materials per face instead of a group of parts.'),
  dryRun: dryRunParam,
};
type Place = z.output<z.ZodObject<typeof place>>;

const RESULT = ' Everything is closed and without overlapping coplanar faces. Returns { groupId, objects: [{ id, name, faces }], materials by slot, bounds, vertices, triangles, closed } and what is said above.';

function addTo(ctx: CommandContext, p: Place, defaultName: string, block: Block, at: Vec3 = p.position) {
  const placed = addBlock(docState(ctx), block, { name: p.name ?? defaultName, position: at, rotation: p.rotation, groupId: p.groupId, materials: p.materials, merge: p.merge });
  const notes = p.dryRun ? [] : updateDocState(ctx, () => placed.state);
  return { ...describeBlock(placed, block, p.dryRun), ...withWarnings(notes) };
}

const opening = z
  .object({
    type: z.enum(['door', 'window', 'hole']),
    wall: z.number().int().min(0).default(0).describe('Which piece of the wall: piece i runs from point i to the next one.'),
    position: z.number().finite().describe('Middle of the opening in meters along that piece, from its first point.'),
    width: meters.optional().describe('Default: door 0.9, window 1.2, hole 1.'),
    height: meters.optional().describe('Up to the top of an arch. Default: door 2.05, window 1.2, hole 2.'),
    sill: upTo(10000).optional().describe('Height of the lower edge. Default: window 0.9, else 0 (open down to the floor).'),
    rise: upTo(10000).default(0).describe('Rise of an arched top (part of height), at most half of the width; 0 = straight.'),
    fill: z.boolean().default(true).describe('false leaves out the window or door and makes only the hole.'),
    columns: z.number().int().min(1).max(12).default(1).describe('Window: casements side by side.'),
    barsX: z.number().int().min(0).max(20).default(0).describe('Window: upright glazing bars per casement.'),
    barsY: z.number().int().min(0).max(20).default(0).describe('Window: level glazing bars per casement.'),
    sillDepth: upTo(1).default(0.04).describe('Window: how far the sill stands out of the wall; 0 = no sill.'),
    style: z.enum(doorStyles).default('panels').describe('Door: look of the leaf.'),
    leaves: z.union([z.literal(1), z.literal(2)]).default(1),
    hinge: z.enum(['left', 'right']).default('left').describe('Door: side of the hinges, seen from the right side of the wall (a room: from outside).'),
    open: z.number().min(-180).max(180).default(0).describe('Opening angle in degrees. Doors: positive opens to the left side of the wall (a room: inwards), negative to the other.'),
  })
  .strict();

const defaults = { door: [0.9, 2.05, 0], window: [1.2, 1.2, 0.9], hole: [1, 2, 0] } as const;
const readOpenings = (list: readonly z.output<typeof opening>[]): Opening[] =>
  list.map((o) => ({ ...o, width: o.width ?? defaults[o.type][0], height: o.height ?? defaults[o.type][1], sill: o.sill ?? defaults[o.type][2] }));
const openings = z.array(opening).max(500).default([]);

const casing = {
  width: meters.default(0.9).describe('Width of the opening in the wall.'),
  height: meters.default(2.05).describe('Height of the opening in the wall.'),
  rise: upTo(10000).default(0).describe('Rise of an arched top, at most half of the width; 0 = straight.'),
  wallThickness: meters.default(0.24),
  lining: meters.max(0.5).default(0.03).describe('Thickness of the lining on the jambs.'),
  casingWidth: upTo(1).default(0.07).describe('Width of the cover boards on both faces of the wall; 0 = none.'),
  casingThickness: upTo(0.2).default(0.015),
  arcSegments: z.number().int().min(2).max(128).default(16),
};

export const buildCommands = [
  defineCommand({
    id: 'build.wall',
    title: 'Wand bauen',
    description:
      'Build a wall with openings as one closed solid, straight or around corners (mitred), with windows and doors in it. points are [x, z] in meters; position moves them all, and the first point is the origin of the wall object. "Left" and "right" are meant along the wall: slot inner is the left face, wall the right one with top and ends, reveal the inside of the openings. A straight wall can end in a slope (endHeight) or a gable (gableHeight). Also returns { length, openings }.' + RESULT,
    params: z.object({
      points: z.array(finiteVec2).min(2).max(500).describe('Plan of the wall as [x, z].'),
      closed: z.boolean().default(false).describe('Join the last point to the first.'),
      height: meters.default(2.5),
      thickness: meters.default(0.24),
      align: z.enum(['center', 'left', 'right']).default('center').describe('Which part of the wall the points give: its middle, its left or its right face.'),
      endHeight: meters.optional().describe('Straight wall only: height at the last point (height is the one at the first).'),
      gableHeight: meters.optional().describe('Straight wall only: height of a gable over the middle, measured from height.'),
      openings,
      ...place,
    }),
    run(ctx, p) {
      const [ox, oz] = p.points[0];
      const points = p.points.map(([x, z]): Vec2 => [x - ox, z - oz]);
      if (p.endHeight !== undefined && p.gableHeight !== undefined) throw new Error('Give either endHeight or gableHeight');
      const run = Math.hypot(points[1][0], points[1][1]);
      const end = p.endHeight ?? p.height;
      const top: Vec2[] | undefined = p.endHeight !== undefined ? [[0, p.height], [run, end]] : p.gableHeight !== undefined ? [[0, p.height], [run / 2, p.height + p.gableHeight], [run, p.height]] : undefined;
      if (top && p.points.length > 2) throw new Error('endHeight and gableHeight only work for a straight wall (two points)');
      const block = wallBlock({ points, closed: p.closed, thickness: p.thickness, align: p.align, height: p.height, top }, readOpenings(p.openings));
      return addTo(ctx, p, 'Wand', block, [p.position[0] + ox, p.position[1], p.position[2] + oz]);
    },
  }),

  defineCommand({
    id: 'build.room',
    title: 'Raum bauen',
    description:
      'Build a room from a footprint: walls around it as one closed solid, windows and doors, floor and ceiling. points are the corners as [x, z] in any direction; wall i runs from point i to the next one. y = 0 is the surface of the floor. Slots: wall (outside), inner, reveal, floor, ceiling and those of windows and doors. Also returns { floorArea, volume, walls, openings }.' + RESULT,
    params: z.object({
      points: z.array(finiteVec2).min(3).max(500).describe('Footprint as [x, z].'),
      height: meters.default(2.5).describe('Clear height.'),
      thickness: meters.default(0.24),
      measure: z.enum(['inside', 'outside']).default('inside').describe('Whether the footprint gives the inner or the outer faces of the walls.'),
      openings,
      floor: upTo(10).default(0.2).describe('Thickness of the floor slab; 0 = none.'),
      ceiling: upTo(10).default(0.2).describe('Thickness of the ceiling; 0 = none.'),
      ...place,
    }),
    run: (ctx, p) => addTo(ctx, p, 'Raum', roomBlock(p, readOpenings(p.openings))),
  }),

  defineCommand({
    id: 'build.window',
    title: 'Fenster bauen',
    description:
      'Build a window: fixed frame, casements with glass that hang on hinges of their own (objects whose origin is the hinge, so rotating them about Y opens them), glazing bars and an outer sill. The origin is the middle of the lower edge, +Z is outside, z = 0 the middle of the wall. Slots: frame, glass, sill. Also returns { glassArea } in square meters.' + RESULT,
    params: z.object({
      width: meters.default(1.2),
      height: meters.default(1.2),
      rise: upTo(10000).default(0).describe('Rise of an arched top (part of height), at most half of the width; 0 = straight. Only with one casement and no bars.'),
      columns: z.number().int().min(1).max(12).default(1).describe('Casements side by side.'),
      barsX: z.number().int().min(0).max(20).default(0).describe('Upright glazing bars per casement.'),
      barsY: z.number().int().min(0).max(20).default(0).describe('Level glazing bars per casement.'),
      frameWidth: meters.max(1).default(0.06),
      frameDepth: meters.max(1).default(0.08),
      barWidth: meters.max(1).default(0.03),
      glass: meters.max(0.05).default(0.012).describe('Thickness of the glass.'),
      open: z.number().min(0).max(180).default(0).describe('Opening angle of the casements in degrees, into the room (-Z).'),
      sillDepth: upTo(1).default(0.04).describe('How far the sill stands out of the wall; 0 = no sill.'),
      wallThickness: meters.default(0.24).describe('Wall the window sits in (for the sill).'),
      offset: z.number().min(-10).max(10).default(0).describe('Moves the frame outwards from the middle of the wall.'),
      arcSegments: z.number().int().min(2).max(128).default(16),
      ...place,
    }),
    run: (ctx, p) => addTo(ctx, p, 'Fenster', windowBlock({ ...p, wallOut: p.wallThickness / 2 })),
  }),

  defineCommand({
    id: 'build.door',
    title: 'Tür bauen',
    description:
      'Build a door: lining (door frame) and one or two leaves, each an object whose origin is its hinge, so rotating it about Y opens it. The origin is the middle of the threshold, +Z is outside, z = 0 the middle of the wall. style: flat, panels (sunk fields on both sides) or glass. Slots: casing, door, glass, handle. Also returns { clearWidth, clearHeight }.' + RESULT,
    params: z.object({
      ...casing,
      style: z.enum(doorStyles).default('panels'),
      leaves: z.union([z.literal(1), z.literal(2)]).default(1),
      hinge: z.enum(['left', 'right']).default('left').describe('Side of the hinges, seen from outside (+Z).'),
      open: z.number().min(-180).max(180).default(0).describe('Opening angle in degrees; positive opens inwards (-Z), negative outwards.'),
      leafThickness: meters.max(0.5).default(0.04),
      panels: z.number().int().min(1).max(12).default(3).describe('Fields above each other (panels, glass).'),
      frame: z.boolean().default(true).describe('false builds only the leaves.'),
      handle: z.boolean().default(true),
      ...place,
    }),
    run: (ctx, p) => addTo(ctx, p, 'Tür', doorBlock(p)),
  }),

  defineCommand({
    id: 'build.frame',
    title: 'Zarge bauen',
    description:
      'Build only the lining of a door opening: jambs and head with cover boards on both faces of the wall, mitred, one closed solid. The origin is the middle of the threshold, z = 0 the middle of the wall. Slot: casing.' + RESULT,
    params: z.object({ ...casing, ...place }),
    run: (ctx, p) => addTo(ctx, p, 'Zarge', { parts: [{ name: 'Zarge', solid: casingSolid(p), smooth: p.rise > 0 }] }),
  }),

  defineCommand({
    id: 'build.roof',
    title: 'Dach bauen',
    description:
      'Build a roof over a rectangle of width (X) by depth (Z): gable (two slopes), hip (four slopes, a pyramid over a square), shed (one slope, low at +Z), flat (with an optional parapet) or mansard (steep below, flat above). The origin is the middle of the rectangle at the top of the walls; the underside starts at their outer upper edge, so put it at the height of the walls. Slots: roof (top), trim (underside and edges), gable (walls that close the ends, parapet). Also returns { ridgeHeight (top of the roof above the origin), eavesHeight, ridge }.' + RESULT,
    params: z.object({
      type: z.enum(roofTypes),
      width: meters.default(8),
      depth: meters.default(6),
      pitch: z.number().min(1).max(80).optional().describe('Slope in degrees. Default: gable and hip 35, shed 10, mansard 25 (upper part).'),
      lowerPitch: z.number().min(2).max(88).default(70).describe('Mansard: slope of the lower part.'),
      lowerHeight: meters.default(2).describe('Mansard: height of the lower part.'),
      ends: z.enum(['hip', 'gable']).default('hip').describe('Mansard: slopes on all four sides or gables at the ends.'),
      ridge: z.enum(['x', 'z', 'auto']).default('auto').describe('Direction of the ridge; auto takes the longer side. Shed: "z" makes it low at +X.'),
      overhang: upTo(100).default(0.4).describe('Level distance of the eaves from the wall.'),
      gableOverhang: upTo(100).default(0.3).describe('How far the roof stands out at the gables.'),
      thickness: meters.max(10).default(0.2).describe('Square to the slope.'),
      gableWall: upTo(10).default(0.24).describe('Thickness of the walls under the slopes at the ends; 0 = open.'),
      parapetHeight: upTo(100).default(0).describe('Flat: height of a parapet around the edge; 0 = none.'),
      parapetWidth: meters.max(10).default(0.2),
      ...place,
    }),
    run: (ctx, p) => addTo(ctx, p, 'Dach', roofBlock({ ...p, pitch: p.pitch ?? (p.type === 'shed' ? 10 : p.type === 'mansard' ? 25 : 35) })),
  }),

  defineCommand({
    id: 'build.stairs',
    title: 'Treppe bauen',
    description:
      'Build a straight flight of stairs with treads and railings from one floor to the next. The origin is the middle of its foot; it climbs towards -Z, and the last tread is level with height. style solid stands on the ground, open has two stringers. Slots: stairs, tread, railing, handrail. Also returns { steps, rise, going, length, slope in degrees, stepRule (2 x rise + going, comfortable near 0.63) }.' + RESULT,
    params: z.object({
      width: meters.default(1),
      height: meters.default(2.75).describe('From floor to floor.'),
      steps: z.number().int().min(1).max(500).optional().describe('Default: as few as maxRise allows.'),
      maxRise: meters.default(0.18).describe('Highest step when steps is not given.'),
      going: meters.default(0.28).describe('Depth of a step without the nosing.'),
      style: z.enum(['solid', 'open']).default('solid'),
      treadThickness: meters.max(1).default(0.04),
      nosing: upTo(0.5).default(0.03).describe('How far a tread stands out over the one below.'),
      railing: z.enum(['none', 'left', 'right', 'both']).default('both').describe('Seen going up.'),
      railingHeight: meters.min(0.2).max(3).default(0.9).describe('Top of the handrail above the front edges of the treads.'),
      barSpacing: meters.default(0.12).describe('Largest clear distance of the bars.'),
      ...place,
    }),
    run: (ctx, p) => addTo(ctx, p, 'Treppe', stairsBlock(p)),
  }),

  defineCommand({
    id: 'build.fence',
    title: 'Zaun bauen',
    description:
      'Build a fence along points: posts at every corner and at most postSpacing apart, rails between them, and pickets or closed boards on their right side. Points with different heights give a sloping fence whose posts and pickets stay upright. The first point is the origin. Slots: post, rail, picket. Also returns { length, posts, fields, pickets }.' + RESULT,
    params: z.object({
      points: z.array(z.union([finiteVec2, finiteVec3])).min(2).max(1000).describe('Foot of the fence as [x, z] or [x, y, z].'),
      closed: z.boolean().default(false),
      height: meters.max(100).default(1),
      style: z.enum(fenceStyles).default('pickets'),
      postSpacing: meters.min(0.1).default(2),
      postSize: meters.min(0.05).max(1).default(0.1),
      rails: z.number().int().min(1).max(20).default(2),
      picketWidth: meters.max(1).default(0.08),
      picketGap: upTo(1).default(0.05).describe('Smallest gap between pickets; the rest of a field is shared out evenly.'),
      pointed: z.boolean().default(true).describe('Pickets end in a point.'),
      clearance: upTo(10).default(0.05).describe('Distance of the pickets from the ground.'),
      ...place,
    }),
    run(ctx, p) {
      const all = p.points.map((v): Vec3 => (v.length === 2 ? [v[0], 0, v[1]] : [v[0], v[1], v[2]]));
      const [ox, oy, oz] = all[0];
      const points = all.map(([x, y, z]): Vec3 => [x - ox, y - oy, z - oz]);
      return addTo(ctx, p, 'Zaun', fenceBlock({ ...p, points }), [p.position[0] + ox, p.position[1] + oy, p.position[2] + oz]);
    },
  }),

  defineCommand({
    id: 'build.shelf',
    title: 'Regal bauen',
    description:
      'Build a shelf: two sides, boards at even distances, upright dividers, a plinth and a back panel. It stands on the origin with its open side to +Z. Slots: board, back. Also returns { compartments, compartment: [width, height, depth] } (clear size).' + RESULT,
    params: z.object({
      width: meters.default(0.8),
      height: meters.default(2),
      depth: meters.default(0.3),
      boards: z.number().int().min(2).max(100).default(5).describe('Including the lowest and the topmost.'),
      columns: z.number().int().min(1).max(50).default(1),
      thickness: meters.max(1).default(0.02),
      back: z.boolean().default(true),
      plinth: upTo(10).default(0.06).describe('Height of the lowest board above the floor.'),
      ...place,
    }),
    run: (ctx, p) => addTo(ctx, p, 'Regal', shelfBlock(p)),
  }),

  defineCommand({
    id: 'build.wheel',
    title: 'Rad bauen',
    description:
      'Build a wheel with tyre, tread, rim, hub, spokes and bolts. It turns about its X axis (rotation about X rolls it), its centre is the origin and +X is the outside; use rotation 180 for the other side of a vehicle and position y = radius to stand it on the ground. Two objects: tyre and rim. Slots: tire, rim. Also returns { circumference, treadBlocks }.' + RESULT,
    params: z.object({
      radius: meters.default(0.32).describe('Outer radius with the tread.'),
      width: meters.default(0.2),
      rimRadius: meters.optional().describe('Default: 0.65 x radius.'),
      style: z.enum(['spokes', 'disc']).default('spokes'),
      spokes: z.number().int().min(3).max(40).default(5),
      bolts: z.number().int().min(0).max(12).default(5),
      treadBlocks: z.number().int().min(0).max(200).default(28).describe('Tread blocks around the wheel in each of three rows; 0 = a smooth tyre.'),
      treadDepth: meters.optional().describe('Default: 0.03 x radius.'),
      segments: z.number().int().min(8).max(256).default(32),
      ...place,
    }),
    run: (ctx, p) => {
      if (p.treadBlocks > 0 && p.treadBlocks < 6) throw new Error('treadBlocks must be 0 or at least 6');
      return addTo(ctx, p, 'Rad', wheelBlock({ ...p, rimRadius: p.rimRadius ?? p.radius * 0.65, treadDepth: p.treadDepth ?? p.radius * 0.03 }));
    },
  }),
];
