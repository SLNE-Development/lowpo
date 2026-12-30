// Placing objects by their sides instead of by coordinates: aligning, spacing out, setting one against another, dropping,
// and moving origins. Everything attached to an object moves with it.
import { z } from 'zod';
import { animationWarning } from '../animation';
import { assertOwnMesh } from '../assets/refs';
import { describeBounds, unionBounds, type Bounds } from '../bounds';
import { FREE_ONLY } from '../formats';
import { clearance } from '../measure/clearance';
import { addScaled, cross, dot, extentAlong, unit, worldSoup, type Soup } from '../measure/soup';
import { moveOrigins, originPlaces, placeOf, placeOnBox, sides } from '../origin';
import { REFS_HINT, resolveObjectId, resolveObjectIds } from '../refs';
import { eulerMatrix, multiply3, type Mat3 } from '../transformMath';
import type { DocState, Vec3 } from '../types';
import { dryRunField, groupsField, idsField, mm, mm3, moveUnits, num, point3, settled, shortList, unitBounds, unitOf, unitsOf, withDescendants, type Unit } from './arrangeTargets';
import { defineCommand, docState, updateDocState, withWarnings, type AnyCommand, type CommandContext } from './registry';

const AXES = ['x', 'y', 'z'] as const;
const middle = (b: Bounds): Vec3 => [0, 1, 2].map((a) => (b.min[a] + b.max[a]) / 2) as Vec3;

/** Commits the moves as one undo step (nothing on a dry run) and reports them. */
function commit(ctx: CommandContext, before: DocState, moves: readonly { unit: Unit; by?: Vec3; turn?: { rotation: Mat3; pivot: Vec3 } }[], dryRun: boolean) {
  const real = moves.filter((m) => m.turn || (m.by && Math.hypot(...m.by) > 1e-9));
  const next = real.length > 0 ? moveUnits(before, real) : before;
  let warnings: string[] = [];
  if (real.length > 0 && !dryRun) warnings = updateDocState(ctx, () => next, { placed: real.flatMap((m) => m.unit.all) });
  const animated = real.length > 0 ? animationWarning(before, real.flatMap((m) => m.unit.roots), 'their static place changed, the keys did not; while they play, the keys decide where the objects are.') : undefined;
  const now = dryRun ? next : docState(ctx);
  const { items, more } = shortList(
    moves.map((m) => ({ name: m.unit.name, ids: shortList(m.unit.roots, 10).items, moved: mm3(m.by ?? [0, 0, 0]), ...(m.unit.roots.length === 1 ? { position: now.objects[m.unit.roots[0]].transform.position } : {}) })),
    50,
  );
  return { ...(dryRun ? { dryRun } : {}), changed: real.length, objects: items, ...(more ? { more } : {}), now, ...withWarnings(warnings, animated ? [animated] : undefined) };
}

const alignTo = z.enum(['min', 'center', 'max', 'origin']);

const soupOfUnit = (state: DocState, ids: readonly string[], what: string): Soup => {
  const soup = worldSoup(state, ids);
  if (soup.owner.length === 0) throw new Error(`${what} has no geometry`);
  return soup;
};

/** The shortest rotation that turns the unit vector `a` into `b`. */
function turnBetween(a: Vec3, b: Vec3): Mat3 {
  const v = cross(a, b);
  const c = dot(a, b);
  if (c < -0.999999999) {
    // Half a turn about any axis across it, upright if possible.
    const k = unit(Math.abs(a[1]) < 0.9 ? addScaled([0, 1, 0], a, -a[1]) : addScaled([1, 0, 0], a, -a[0]));
    return [0, 1, 2].flatMap((r) => [0, 1, 2].map((s) => 2 * k[r] * k[s] - (r === s ? 1 : 0)));
  }
  const f = 1 / (1 + c);
  return [
    c + f * v[0] * v[0], f * v[0] * v[1] - v[2], f * v[0] * v[2] + v[1],
    f * v[0] * v[1] + v[2], c + f * v[1] * v[1], f * v[1] * v[2] - v[0],
    f * v[0] * v[2] - v[1], f * v[1] * v[2] + v[0], c + f * v[2] * v[2],
  ];
}

const allSides = ['+x', '-x', '+y', '-y', '+z', '-z'] as const;
type AnySide = (typeof allSides)[number];
const sideVector = (side: AnySide): Vec3 => AXES.map((a) => (a === side[1] ? (side[0] === '+' ? 1 : -1) : 0)) as unknown as Vec3;
const columns = (m: Mat3): Vec3[] => [0, 1, 2].map((c) => [m[c], m[3 + c], m[6 + c]] as Vec3);
const place1 = z.enum(['center', 'min', 'max', 'keep']);

export const placeCommands: readonly AnyCommand[] = [
  defineCommand({
    id: 'scene.align',
    title: 'Objekte ausrichten',
    description:
      'Align objects along world axes by their bounding boxes. Per axis (`x`, `y`, `z`) say what is lined up: "min" (left / bottom / back edges), "center", "max" or "origin"; axes that are not given stay as they are. ' +
      '`to` is what they are lined up with: "bounds" (default: the common box of all given objects), "first" or "last" of the given objects (that one does not move), the name or id of another object, or a number (the world coordinate, for every given axis). ' +
      'With `edge` the other side of the reference can be used, e.g. { y: "min", edge: { y: "max" }, to: "Table" } puts objects on top of the table. ' +
      'Every object counts with everything attached to it; each entry of `groups` moves as one. One undo step. Example: { ids: ["Lamp *"], y: "min", z: "center", to: "first" }.',
    params: z.object({
      ids: idsField('Objects to align; default the selection'),
      groups: groupsField('Groups that each move as one'),
      x: alignTo.optional(),
      y: alignTo.optional(),
      z: alignTo.optional(),
      to: z.union([z.string(), num]).default('bounds'),
      edge: z.object({ x: alignTo.optional(), y: alignTo.optional(), z: alignTo.optional() }).optional().describe('Per axis the side of the reference; default the same as that of the objects.'),
      offset: point3.default([0, 0, 0]).describe('Added to the aligned position (metres, only on aligned axes).'),
      dryRun: dryRunField,
    }),
    async run(ctx, p) {
      const axes = AXES.filter((a) => p[a] !== undefined);
      if (axes.length === 0) throw new Error('Give at least one axis: x, y or z = "min", "center", "max" or "origin"');
      const state = await settled(ctx);
      const units = unitsOf(state, p.ids, p.groups);
      const boxes = units.map((u) => unitBounds(state, u));
      const value = (box: Bounds, origin: Vec3, axis: number, how: z.infer<typeof alignTo>) => (how === 'origin' ? origin[axis] : how === 'center' ? middle(box)[axis] : box[how][axis]);
      const originOf = (u: Unit) => state.objects[u.roots[0]].transform.position;
      let fixed = -1;
      let reference: { box: Bounds; origin: Vec3 } | null = null;
      if (p.to === 'first' || p.to === 'last') {
        fixed = p.to === 'first' ? 0 : units.length - 1;
        reference = { box: boxes[fixed], origin: originOf(units[fixed]) };
      } else if (p.to === 'bounds') {
        const box = unionBounds(boxes)!;
        reference = { box, origin: middle(box) };
      } else if (typeof p.to === 'string') {
        const id = resolveObjectId(state, p.to);
        const target = unitOf(state, state.objects[id].name, [id]);
        if (units.some((u) => u.all.some((o) => target.all.includes(o)))) throw new Error(`"${target.name}" is one of the objects to align; use to: "first" or "last", or leave it out of ids`);
        reference = { box: unitBounds(state, target), origin: state.objects[id].transform.position };
      }
      const moves = units.map((unit_, n) => {
        const by: [number, number, number] = [0, 0, 0];
        if (n !== fixed) {
          for (const axis of axes) {
            const a = AXES.indexOf(axis);
            const goal = reference ? value(reference.box, reference.origin, a, p.edge?.[axis] ?? p[axis]!) : (p.to as number);
            by[a] = goal + p.offset[a] - value(boxes[n], originOf(unit_), a, p[axis]!);
          }
        }
        return { unit: unit_, by };
      });
      const { now: _, ...result } = commit(ctx, state, moves, p.dryRun);
      return result;
    },
  }),

  defineCommand({
    id: 'scene.distribute',
    title: 'Objekte verteilen',
    description:
      'Space objects out evenly along a world axis. Without `gap` the first and the last stay and the others are spread between them; with `gap` (metres) the first stays and each next one follows with that distance. ' +
      '`by`: "gaps" (default) makes the free spaces between the bounding boxes equal, "centers" and "origins" the distances of the centres or origins. ' +
      '`between` [from, to] spreads all of them over a stretch of the axis instead (the outer boxes end there). The order is that along the axis, or with `order: "given"` that of the list. ' +
      'Every object counts with everything attached to it; each entry of `groups` moves as one. One undo step. Example: { ids: ["Post *"], axis: "x", gap: 0.12 }.',
    params: z.object({
      ids: idsField('Objects; default the selection'),
      groups: groupsField('Groups that each move as one'),
      axis: z.enum(AXES),
      by: z.enum(['gaps', 'centers', 'origins']).default('gaps'),
      gap: num.optional().describe('Fixed distance (between boxes, centres or origins, see `by`).'),
      between: z.tuple([num, num]).optional().describe('World coordinates the row begins and ends at.'),
      order: z.enum(['position', 'given']).default('position'),
      dryRun: dryRunField,
    }),
    async run(ctx, p) {
      if (p.gap !== undefined && p.between) throw new Error('Give either gap or between, not both');
      const state = await settled(ctx);
      const units = unitsOf(state, p.ids, p.groups);
      if (units.length < 2) throw new Error('Distributing needs at least two objects or groups');
      const a = AXES.indexOf(p.axis);
      const items = units.map((unit_) => {
        const box = unitBounds(state, unit_);
        const at = p.by === 'origins' ? state.objects[unit_.roots[0]].transform.position[a] : p.by === 'centers' ? middle(box)[a] : box.min[a];
        return { unit: unit_, at, size: p.by === 'gaps' ? box.max[a] - box.min[a] : 0, middle: middle(box)[a], min: box.min[a], max: box.max[a] };
      });
      if (p.order === 'position') items.sort((x, y) => x.middle - y.middle);
      const n = items.length;
      const [first, last] = [items[0], items[n - 1]];
      const sizes = items.reduce((s, i) => s + i.size, 0);
      let start = first.at;
      let step: number;
      if (p.gap !== undefined) step = p.gap;
      else if (p.between) {
        const [from, to] = p.between;
        start = p.by === 'gaps' ? from : from + (first.at - first.min);
        const end = p.by === 'gaps' ? to : to - (last.max - last.at);
        step = (end - start - sizes) / (n - 1);
      } else step = (last.at + last.size - first.at - sizes) / (n - 1);
      let at = start;
      const moves = items.map((item) => {
        const by: [number, number, number] = [0, 0, 0];
        by[a] = at - item.at;
        at += item.size + step;
        return { unit: item.unit, by };
      });
      const { now: _, ...result } = commit(ctx, state, moves, p.dryRun);
      const overlap = p.by === 'gaps' && step < -1e-6 ? [`There is not enough room: the objects overlap by ${mm(-step)} m each.`] : undefined;
      return { ...result, [p.by === 'gaps' ? 'gap' : 'step']: mm(step), ...withWarnings(result.warnings, overlap) };
    },
  }),

  defineCommand({
    id: 'scene.snap',
    title: 'Objekt an Fläche setzen',
    description:
      'Set objects against a side of another object, with an optional gap: { ids: ["Sign"], to: "Wall", side: "+z", gap: 0.005 } puts the sign in the middle of the front of the wall, 5 mm in front of it. ' +
      'All given objects move as one unit. `side` is a side of the target in its own axes (so a turned wall is fine; `space: "world"` for world axes); "auto" takes the side the objects are on now. ' +
      '`across` and `along` place them on that side: "center" (default), "min", "max" (flush with the edge) or "keep" (stay where they are); for upright sides `across` is horizontal (max = the right end, seen from outside) and `along` the height; for top and bottom they are the X and Z axis of the target. `offset` [across, along] is added in metres. ' +
      '`face` turns them first, so that this side of the first object (in its own axes, e.g. "-z" = its back) lies against the target. ' +
      'The real surfaces are brought together at the place where they meet (a window recess counts); `surface: "box"` uses the outer box of the target instead. One undo step.',
    params: z.object({
      ids: idsField('Objects to move (as one unit); default the selection'),
      groups: groupsField('Groups that belong to the unit'),
      to: z.string().describe('The target object (with everything attached to it).'),
      side: z.enum(['auto', ...allSides]).default('auto'),
      space: z.enum(['local', 'world']).default('local'),
      gap: num.default(0).describe('Metres between the surfaces; negative = sunk in.'),
      across: place1.default('center'),
      along: place1.default('center'),
      offset: z.tuple([num, num]).default([0, 0]),
      face: z.enum(allSides).optional(),
      surface: z.enum(['mesh', 'box']).default('mesh'),
      dryRun: dryRunField,
    }),
    async run(ctx, p) {
      const state = await settled(ctx);
      const units = unitsOf(state, p.ids, p.groups);
      const unit_ = unitOf(state, units.map((u) => u.name).join(', '), units.flatMap((u) => u.roots));
      const targetId = resolveObjectId(state, p.to);
      const targetObject = state.objects[targetId];
      const targetIds = withDescendants(state, [targetId]).filter((id) => !unit_.all.includes(id));
      if (unit_.all.includes(targetId)) throw new Error(`"${targetObject.name}" is (part of) what is to be moved, so nothing can be set against it`);
      const target = soupOfUnit(state, targetIds, `"${targetObject.name}"`);
      const mover = soupOfUnit(state, unit_.all, `"${unit_.name}"`);
      const axes = p.space === 'local' ? columns(eulerMatrix(targetObject.transform.rotation)) : columns([1, 0, 0, 0, 1, 0, 0, 0, 1]);
      const along = (v: Vec3): Vec3 => [0, 1, 2].map((r) => axes[0][r] * v[0] + axes[1][r] * v[1] + axes[2][r] * v[2]) as Vec3;
      let side = p.side as AnySide | 'auto';
      if (side === 'auto') {
        const apart = (s: AnySide) => extentAlong(mover.positions, along(sideVector(s)))[0] - extentAlong(target.positions, along(sideVector(s)))[1];
        side = [...allSides].sort((a, b) => apart(b) - apart(a))[0];
      }
      const normal = along(sideVector(side));
      const upright = side[1] !== 'y';
      const second = upright ? axes[1] : axes[2];
      const first = upright ? cross(second, normal) : axes[0];

      let turn: { rotation: Mat3; pivot: Vec3 } | undefined;
      if (p.face) {
        const own = eulerMatrix(state.objects[unit_.roots[0]].transform.rotation);
        const world = (v: Vec3): Vec3 => [0, 1, 2].map((r) => own[r * 3] * v[0] + own[r * 3 + 1] * v[1] + own[r * 3 + 2] * v[2]) as Vec3;
        const from = world(sideVector(p.face));
        const to = normal.map((v) => -v) as Vec3;
        let rotation = turnBetween(from, to);
        if (upright && p.face[1] !== 'y') {
          // Its own up stays up on the wall.
          const basis = (f: Vec3, u: Vec3): Mat3 => {
            const s = cross(u, f);
            return [s[0], u[0], f[0], s[1], u[1], f[1], s[2], u[2], f[2]];
          };
          const a = basis(from, world([0, 1, 0]));
          const b = basis(to, second);
          rotation = multiply3(b, [a[0], a[3], a[6], a[1], a[4], a[7], a[2], a[5], a[8]]);
        }
        turn = { rotation, pivot: state.objects[unit_.roots[0]].transform.position };
      }
      const turned = turn ? moveUnits(state, [{ unit: unit_, turn }]) : state;
      const moving = turn ? worldSoup(turned, unit_.all) : mover;
      let by: Vec3 = [0, 0, 0];
      ([[first, p.across, p.offset[0]], [second, p.along, p.offset[1]]] as const).forEach(([axis, how, offset]) => {
        if (how === 'keep') {
          by = addScaled(by, axis, offset);
          return;
        }
        const [a0, a1] = extentAlong(moving.positions, axis);
        const [b0, b1] = extentAlong(target.positions, axis);
        const step = how === 'center' ? (b0 + b1 - a0 - a1) / 2 : how === 'min' ? b0 - a0 : b1 - a1;
        by = addScaled(by, axis, step + offset);
      });
      const shifted: Soup = { ...moving, positions: moving.positions.map((v, i) => v + by[i % 3]) };
      const inward = normal.map((v) => -v + 0) as Vec3;
      const contact = p.surface === 'mesh' ? clearance(shifted, target, inward) : null;
      const travel = contact?.travel ?? extentAlong(shifted.positions, normal)[0] - extentAlong(target.positions, normal)[1];
      by = addScaled(by, inward, travel - p.gap);
      const { now, ...result } = commit(ctx, state, [{ unit: unit_, by, turn }], p.dryRun);
      return {
        ...result,
        target: targetObject.name,
        side,
        gap: p.gap,
        ...(contact ? { contact: { object: state.objects[target.ids[target.owner[contact.triangle]]].name, point: mm3(contact.point) } } : { surface: 'box' }),
        ...(turn && unit_.roots.length === 1 ? { rotation: now.objects[unit_.roots[0]].transform.rotation } : {}),
        bounds: describeBounds(unitBounds(now, unit_)),
      };
    },
  }),

  defineCommand({
    id: 'scene.drop',
    title: 'Objekte fallen lassen',
    description:
      'Let objects fall straight down until they touch the next surface below (exact contact of the real surfaces, not of the boxes). ' +
      '`onto` limits what they can land on (default: every other visible object); with nothing below they land on the plane at height `ground` (default 0; null = they stay). ' +
      'Objects that are sunk in by up to `lift` metres are raised onto the surface. Each object falls on its own with everything attached to it, the lowest first, so that they can land on each other; each entry of `groups` falls as one. ' +
      'Returns for every object how far it went and what it stands on. One undo step. Example: { ids: ["Crate *"], onto: ["Terrain"] }.',
    params: z.object({
      ids: idsField('Objects; default the selection'),
      groups: groupsField('Groups that each fall as one'),
      onto: z.array(z.string()).min(1).optional().describe(`Surfaces to land on: ${REFS_HINT}.`),
      ground: num.nullable().default(0),
      lift: num.min(0).optional().describe('Default: half the height of the object, at most 0.5 m.'),
      gap: num.default(0).describe('Metres left between the object and the surface; negative = sunk in.'),
      dryRun: dryRunField,
    }),
    async run(ctx, p) {
      const state = await settled(ctx);
      const units = unitsOf(state, p.ids, p.groups);
      const given = p.onto ? withDescendants(state, resolveObjectIds(state, p.onto)) : state.order.filter((id) => state.objects[id].visible);
      const surfaces = given.filter((id) => state.objects[id].mesh.faces.length > 0);
      const order = units.map((u) => ({ unit: u, box: unitBounds(state, u) })).sort((a, b) => a.box.min[1] - b.box.min[1]);
      let draft = state;
      const moves: { unit: Unit; by: Vec3 }[] = [];
      const results: { name: string; dropped: number; onto: string | null; at?: Vec3 }[] = [];
      for (const { unit: u, box } of order) {
        const own = new Set(u.all);
        const soup = worldSoup(draft, u.all);
        const target = worldSoup(draft, surfaces.filter((id) => !own.has(id)));
        const lift = p.lift ?? Math.min(0.5, (box.max[1] - box.min[1]) / 2);
        const down: Vec3 = [0, -1, 0];
        const contact =
          soup.owner.length === 0 ? null : (clearance(soup, target, down, { from: -lift - 1e-9, facing: true }) ?? clearance(soup, target, down, { from: -1e-9 }));
        const travel = contact ? contact.travel : p.ground === null ? null : box.min[1] - p.ground;
        const by: Vec3 = travel === null ? [0, 0, 0] : [0, -(travel - p.gap), 0];
        moves.push({ unit: u, by });
        draft = moveUnits(draft, [{ unit: u, by }]);
        results.push({
          name: u.name,
          dropped: mm(-by[1]),
          onto: contact ? draft.objects[target.ids[target.owner[contact.triangle]]].name : travel === null ? null : 'ground',
          ...(contact ? { at: mm3(contact.point) } : {}),
        });
      }
      const { now: _, objects: _o, more: _m, ...result } = commit(ctx, state, moves, p.dryRun);
      const { items, more } = shortList(results, 50);
      return { ...result, objects: items, ...(more ? { more } : {}) };
    },
  }),

  defineCommand({
    id: 'scene.set_origin',
    title: 'Ursprung setzen',
    formats: FREE_ONLY,
    description:
      'Move the origin (pivot) of objects without moving the objects: `to` is "bottom_center" (default), "center", "top_center", "hinge", "corner" (smallest x, y, z) of the bounding box in the object\'s own axes, or `point`, a world point. ' +
      '"hinge": the lower end of the upright line on `side` ("-x", "+x", "-z", "+z" in the object\'s axes), in the middle of its thickness or with `face` "+" / "-" on the front or back; a door turned about Y then swings there. ' +
      '`shared: true` gives all objects the same origin, from their common world box (e.g. LOD levels of one model). Modifiers, UVs, materials and marks stay; children stay where they are; position keys are converted. ' +
      'Refused for placed assets, instance sets, armatures and when a mirror modifier would change the shape. One undo step. Example: { ids: ["Door"], to: "hinge", side: "-x" }.',
    params: z.object({
      ids: idsField('Objects; default the selection'),
      groups: groupsField('Groups whose objects are changed'),
      to: z.enum(originPlaces).optional(),
      side: z.enum(sides).default('-x'),
      face: z.enum(['center', '+', '-']).default('center'),
      point: point3.optional().describe('World point, instead of `to`.'),
      shared: z.boolean().default(false),
      dryRun: dryRunField,
    }),
    async run(ctx, p) {
      if (p.point && p.to) throw new Error('Give either to or point, not both');
      const state = await settled(ctx);
      const ids = p.ids || p.groups ? unitsGiven(state, p.ids, p.groups) : [...state.selection];
      if (ids.length === 0) throw new Error('No objects given (ids or groups) and nothing is selected');
      for (const id of ids) {
        const obj = state.objects[id];
        if (state.edit?.objectId === id) throw new Error(`"${obj.name}" is in edit mode; call edit.exit first`);
        if (obj.armature) throw new Error(`"${obj.name}" is an armature; its origin belongs to its bones`);
        assertOwnMesh(state, obj);
      }
      const place = p.to ?? 'bottom_center';
      const common = p.shared && !p.point ? unionBounds(ids.map((id) => unitBounds(state, { name: '', roots: [id], all: [id] }))) : null;
      const points = new Map<string, Vec3>();
      const skipped: string[] = [];
      for (const id of ids) {
        const point = p.point ?? (common ? placeOnBox(common, place, p.side, p.face) : placeOf(state, id, place, p.side, p.face));
        if (point) points.set(id, point);
        else skipped.push(state.objects[id].name);
      }
      const { state: next, turning } = moveOrigins(state, points);
      const changed = [...points.keys()].filter((id) => next.objects[id].transform.position.some((v, i) => Math.abs(v - state.objects[id].transform.position[i]) > 1e-9));
      let warnings: string[] = [];
      if (changed.length > 0 && !p.dryRun) warnings = updateDocState(ctx, () => next, { children: 'stay' });
      const now = p.dryRun ? next : docState(ctx);
      if (skipped.length > 0) warnings.push(`Without geometry there is no box to take a place from: ${skipped.join(', ')}. Give a point for them.`);
      if (turning.length > 0) warnings.push(`${turning.map((id) => `"${state.objects[id].name}"`).join(', ')}: the rotation and scale keys now act about the new origin, so the motion looks different.`);
      const { items, more } = shortList(
        [...points.keys()].map((id) => ({ id, name: now.objects[id].name, origin: now.objects[id].transform.position, was: state.objects[id].transform.position })),
        50,
      );
      return { ...(p.dryRun ? { dryRun: true } : {}), changed: changed.length, objects: items, ...(more ? { more } : {}), ...withWarnings(warnings) };
    },
  }),
];

/** The given objects themselves, without what is attached to them. */
const unitsGiven = (state: DocState, ids: readonly string[] | undefined, groups: readonly string[] | undefined): string[] => [
  ...new Set([...resolveObjectIds(state, ids ?? []), ...(groups ? unitsOf(state, [], groups).flatMap((u) => u.all) : [])]),
];
