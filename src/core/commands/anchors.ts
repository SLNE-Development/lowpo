// Named anchor points on models and plugging parts together at them (core/anchors.ts).
import { z } from 'zod';
import { anchorLabel, anchorsOf, attach, isAnchor, newAnchor, resolveAnchor } from '../anchors';
import { animationWarning } from '../animation';
import { describeBounds } from '../bounds';
import { FREE_ONLY } from '../formats';
import { ancestorsOf, composeTransform, hasZeroScale, localOf, parentOf, tidyTransform } from '../hierarchy';
import { basisOf } from '../measure/clearance';
import { addScaled, cross, dot, unit } from '../measure/soup';
import { originPlaces, placeOf, sides } from '../origin';
import { resolveObjectId } from '../refs';
import { apply3, eulerMatrix, matrixEuler, multiply3, type Mat3 } from '../transformMath';
import type { DocState, SceneObject, Transform, Vec3 } from '../types';
import { dryRunField, mm3, moveUnits, num, point3, settled, shortList, unitBounds, unitOf } from './arrangeTargets';
import { defineCommand, docState, updateDocState, withWarnings, type AnyCommand } from './registry';
import { objectsInGroup } from '../groups';

const REF = 'an anchor by id, name, or "object/name" when several objects have one of that name';
const transpose = (m: Mat3): Mat3 => [m[0], m[3], m[6], m[1], m[4], m[7], m[2], m[5], m[8]];

/** The rotation whose +Z looks along `direction`, upright. */
function facing(direction: Vec3): Vec3 {
  const z = unit(direction);
  const up: Vec3 = Math.abs(z[1]) > 0.999 ? basisOf(z).u : unit(addScaled([0, 1, 0], z, -dot([0, 1, 0], z)));
  const x = cross(up, z);
  return matrixEuler([x[0], up[0], z[0], x[1], up[1], z[1], x[2], up[2], z[2]]);
}

function describeAnchor(state: DocState, anchor: SceneObject) {
  const parent = parentOf(state, anchor.id);
  const local = localOf(state, anchor);
  return {
    id: anchor.id,
    name: anchor.name,
    object: parent?.name ?? null,
    position: anchor.transform.position,
    rotation: anchor.transform.rotation,
    ...(parent ? { localPosition: local.position, localRotation: local.rotation } : {}),
  };
}

export const anchorCommands: readonly AnyCommand[] = [
  defineCommand({
    id: 'anchor.add',
    title: 'Ankerpunkt hinzufügen',
    formats: FREE_ONLY,
    description:
      'Add a named anchor point to an object, e.g. "door_hinge", "seat_driver" or "wheel_fl": a place with a rotation that moves with the object, is exported as an empty node below it (glb, gltf, fbx; obj as a comment) and to which parts can be plugged with anchor.join. ' +
      'Where: `position` (in `space` "local" = the axes of the object, default, or "world"), or `at`, a place on its bounding box ("bottom_center", "center", "top_center", "hinge" with `side`, "corner"); default: the origin of the object. ' +
      'Turn: `rotation` (Euler XYZ degrees, same space) or `facing`, a direction the anchor\'s +Z axis looks along. `replace: true` moves an existing anchor of that name. One undo step. ' +
      'Example: { object: "Car", name: "wheel_fl", position: [0.8, 0.33, 1.3] }.',
    params: z.object({
      object: z.string().describe('Object the anchor belongs to (id or name).'),
      name: z.string().trim().min(1).max(200),
      position: point3.optional(),
      at: z.enum(originPlaces).optional(),
      side: z.enum(sides).default('-x').describe('For at: "hinge".'),
      rotation: point3.optional(),
      facing: point3.optional(),
      space: z.enum(['local', 'world']).default('local'),
      size: num.positive().default(0.1).describe('Drawn length of its axes in metres.'),
      replace: z.boolean().default(false),
      dryRun: dryRunField,
    }),
    async run(ctx, p) {
      if (p.position && p.at) throw new Error('Give either position or at, not both');
      if (p.rotation && p.facing) throw new Error('Give either rotation or facing, not both');
      const state = await settled(ctx);
      const parent = state.objects[resolveObjectId(state, p.object)];
      if (isAnchor(parent)) throw new Error(`"${parent.name}" is an anchor itself; give the object`);
      if (hasZeroScale(parent.transform)) throw new Error(`"${parent.name}" has a scale of 0 on an axis, so nothing can be attached to it`);
      const existing = anchorsOf(state, parent.id).find((a) => a.name === p.name);
      if (existing && !p.replace) throw new Error(`"${parent.name}" already has an anchor "${p.name}"; pass replace: true to move it`);
      const old: Transform = existing?.transform ?? { ...parent.transform, scale: [1, 1, 1] };
      const own = eulerMatrix(parent.transform.rotation);
      let position = old.position;
      if (p.at) {
        const point = placeOf(state, parent.id, p.at, p.side);
        if (!point) throw new Error(`"${parent.name}" has no geometry, so "${p.at}" is nowhere; give a position`);
        position = point;
      } else if (p.position) {
        position = p.space === 'world' ? p.position : composeTransform(parent.transform, { position: p.position, rotation: [0, 0, 0], scale: [1, 1, 1] }).position;
      }
      const given = p.rotation ?? (p.facing ? facing(p.facing) : undefined);
      const rotation = given === undefined ? old.rotation : p.space === 'world' ? given : matrixEuler(multiply3(own, eulerMatrix(given)));
      const transform = tidyTransform({ position, rotation, scale: [1, 1, 1] });
      const anchor = existing ? { ...existing, transform, empty: { ...existing.empty!, size: p.size } } : newAnchor(parent, p.name, transform, p.size);
      const next = (s: DocState): DocState => ({ ...s, objects: { ...s.objects, [anchor.id]: anchor }, order: existing ? s.order : [...s.order, anchor.id] });
      if (p.dryRun) return { dryRun: true, ...describeAnchor(next(state), anchor), id: existing?.id ?? null };
      const warnings = updateDocState(ctx, next, { placed: [anchor.id] });
      return { ...describeAnchor(docState(ctx), docState(ctx).objects[anchor.id]), ...withWarnings(warnings) };
    },
  }),

  defineCommand({
    id: 'anchor.list',
    title: 'Ankerpunkte auflisten',
    description: 'All anchors of the document, or of one `object`: name, the object they belong to, world and local position and rotation. Changes nothing.',
    params: z.object({ object: z.string().optional().describe('Object (id or name); default: all.') }),
    history: false,
    run(ctx, p) {
      const state = docState(ctx);
      const found = p.object === undefined ? anchorsOf(state) : anchorsOf(state, resolveObjectId(state, p.object));
      const { items, more } = shortList(found.map((a) => describeAnchor(state, a)), 100);
      return { count: found.length, anchors: items, ...(more ? { more } : {}) };
    },
  }),

  defineCommand({
    id: 'anchor.remove',
    title: 'Ankerpunkte entfernen',
    formats: FREE_ONLY,
    description: `Remove anchors. What was attached to them stays in place and hangs on their object afterwards. \`anchors\`: ${REF}; or \`object\` for all anchors of one object. One undo step.`,
    params: z.object({ anchors: z.array(z.string()).min(1).optional(), object: z.string().optional(), dryRun: dryRunField }),
    run(ctx, p) {
      if ((p.anchors === undefined) === (p.object === undefined)) throw new Error('Give either anchors or object');
      const state = docState(ctx);
      const found = p.anchors ? [...new Set(p.anchors.map((ref) => resolveAnchor(state, ref)))] : anchorsOf(state, resolveObjectId(state, p.object!));
      const other = found.find((a) => !isAnchor(a));
      if (other) throw new Error(`"${other.name}" is an ordinary empty, not an anchor; delete it with scene.delete_objects`);
      const removed = found.map((a) => anchorLabel(state, a));
      const gone = new Set(found.map((a) => a.id));
      let warnings: string[] = [];
      if (!p.dryRun && gone.size > 0) {
        warnings = updateDocState(ctx, (s) => ({
          ...s,
          objects: Object.fromEntries(Object.entries(s.objects).filter(([id]) => !gone.has(id))),
          order: s.order.filter((id) => !gone.has(id)),
          selection: s.selection.filter((id) => !gone.has(id)),
          activeId: s.activeId !== null && gone.has(s.activeId) ? null : s.activeId,
        }));
      }
      return { ...(p.dryRun ? { dryRun: true } : {}), removed, ...withWarnings(warnings) };
    },
  }),

  defineCommand({
    id: 'anchor.join',
    title: 'Teile an Ankerpunkten verbinden',
    formats: FREE_ONLY,
    description:
      `Plug one part into another: moves and turns the part so that its anchor \`part\` lies on the anchor \`to\`, and attaches it there. Both are ${REF}; ordinary empties work as well. ` +
      'The axes of the two anchors coincide; `facing: "opposite"` turns the part half around the Y axis of the anchor, so that the two +Z axes look at each other (plug and socket). `turn` adds degrees about the +Z axis, `offset` metres along the axes of the target anchor. ' +
      'What moves is the whole part the anchor belongs to: `move: "root"` (default) = everything up to the top of its hierarchy, "object" = the object with the anchor and what hangs on it, "group" = the group of that object. ' +
      '`attach`: "object" (default) hangs the part on the object of the target anchor, "anchor" on the anchor itself, "none" only places it. The scale does not change. One undo step. ' +
      'Example: { part: "Door/door_hinge", to: "Frame/door_hinge" }.',
    params: z.object({
      part: z.string().describe('Anchor on the part that moves.'),
      to: z.string().describe('Anchor it is put on.'),
      facing: z.enum(['same', 'opposite']).default('same'),
      turn: num.default(0),
      offset: point3.default([0, 0, 0]),
      move: z.enum(['root', 'object', 'group']).default('root'),
      attach: z.enum(['object', 'anchor', 'none']).default('object'),
      dryRun: dryRunField,
    }),
    async run(ctx, p) {
      const state = await settled(ctx);
      const from = resolveAnchor(state, p.part);
      const to = resolveAnchor(state, p.to);
      if (from.id === to.id) throw new Error('part and to are the same anchor');
      const above = ancestorsOf(state, from.id);
      const owner = above[0] ?? from;
      let ids = [p.move === 'root' ? (above.at(-1) ?? from).id : owner.id];
      if (p.move === 'group') {
        if (owner.groupId === null) throw new Error(`"${owner.name}" is in no group; use move: "root" or "object"`);
        ids = objectsInGroup(state, owner.groupId);
      }
      const part = unitOf(state, owner.name, ids);
      if (part.all.includes(to.id)) throw new Error(`"${anchorLabel(state, to)}" belongs to the part that would move${p.move === 'root' ? '; with move: "object" only the object with the anchor moves' : ''}`);

      // Rt * F * Ra^-1 turns the part's anchor onto the target.
      const target = eulerMatrix(to.transform.rotation);
      const goal = multiply3(target, multiply3(eulerMatrix([0, 0, p.turn]), p.facing === 'opposite' ? eulerMatrix([0, 180, 0]) : eulerMatrix([0, 0, 0])));
      const rotation = multiply3(goal, transpose(eulerMatrix(from.transform.rotation)));
      const shift = apply3(target, p.offset);
      const by = to.transform.position.map((v, i) => v + shift[i] - from.transform.position[i]) as Vec3;
      let next = moveUnits(state, [{ unit: part, by, turn: { rotation, pivot: from.transform.position } }]);
      const holder = p.attach === 'none' ? null : p.attach === 'anchor' ? to : (parentOf(state, to.id) ?? to);
      if (holder) {
        if (hasZeroScale(holder.transform)) throw new Error(`"${holder.name}" has a scale of 0 on an axis, so nothing can be attached to it`);
        next = attach(next, part.roots, next.objects[holder.id]);
      }
      const warnings = p.dryRun ? [] : updateDocState(ctx, () => next, { placed: part.all });
      const animated = animationWarning(state, part.roots, 'their static place changed; keys were carried over to the new parent, but still hold the motion at the old place.');
      const now = p.dryRun ? next : docState(ctx);
      return {
        ...(p.dryRun ? { dryRun: true } : {}),
        part: part.name,
        moved: shortList(part.roots.map((id) => ({ id, name: now.objects[id].name, transform: now.objects[id].transform })), 20).items,
        attachedTo: holder?.name ?? null,
        at: mm3(now.objects[from.id].transform.position),
        bounds: describeBounds(unitBounds(now, part)),
        ...withWarnings(warnings, animated ? [animated] : undefined),
      };
    },
  }),
];
