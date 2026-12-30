// What the measuring and placing commands act on: objects by reference, groups, and units that move as one.
import { z } from 'zod';
import { unionBounds, objectWorldBounds, type Bounds } from '../bounds';
import { objectsInGroup } from '../groups';
import { ancestorsOf, descendantsOf } from '../hierarchy';
import { initModifiers } from '../modifiers/evaluate';
import { withTransform } from '../modifiers/worldOffsets';
import { changeTopDown } from '../followParents';
import { REFS_HINT, resolveGroupId, resolveObjectIds } from '../refs';
import { rotateAbout, roundVec3, type Mat3 } from '../transformMath';
import type { DocState, Vec3 } from '../types';
import { docState, type CommandContext } from './registry';

export const num = z.number().finite();
export const point3 = z.tuple([num, num, num]);
export const idsField = (what: string) => z.array(z.string()).optional().describe(`${what}: ${REFS_HINT}.`);
export const groupsField = (what: string) => z.array(z.string()).optional().describe(`${what}: group ids or names.`);
export const dryRunField = z.boolean().default(false).describe('true: only report what would happen, change nothing.');

/** Lengths in results: a tenth of a millimetre is enough to read. */
export const mm = (v: number): number => Math.round(v * 1e4) / 1e4 + 0;
export const mm3 = (v: readonly number[]): Vec3 => [mm(v[0]), mm(v[1]), mm(v[2])];
export const round2 = (v: number): number => Math.round(v * 100) / 100 + 0;

/** The document once every boolean modifier can be evaluated (its engine loads asynchronously). */
export async function settled(ctx: CommandContext): Promise<DocState> {
  const state = docState(ctx);
  if (!state.order.some((id) => state.objects[id].modifiers.some((m) => m.type === 'boolean' && m.enabled))) return state;
  await initModifiers().catch(() => {});
  return docState(ctx);
}

const hasGeometry = (state: DocState, id: string) => state.objects[id].mesh.faces.length > 0;

/** Objects by reference and groups, with everything attached to them; without either, `fallback`. */
export function objectsOf(state: DocState, ids: readonly string[] | undefined, groups: readonly string[] | undefined, fallback: 'selection' | 'visible' | 'none'): string[] {
  if (!ids && !groups) {
    if (fallback === 'visible') return state.order.filter((id) => state.objects[id].visible && hasGeometry(state, id));
    if (fallback === 'selection' && state.selection.length > 0) return withDescendants(state, state.selection);
    throw new Error('No objects given (ids or groups)' + (fallback === 'selection' ? ' and nothing is selected' : ''));
  }
  const given = [...resolveObjectIds(state, ids ?? []), ...(groups ?? []).flatMap((ref) => objectsInGroup(state, resolveGroupId(state, ref)))];
  if (given.length === 0) throw new Error('The given groups contain no objects');
  return withDescendants(state, given);
}

export const withDescendants = (state: DocState, ids: readonly string[]): string[] => [...new Set([...ids, ...descendantsOf(state, ids)])];

/** Objects that keep their places among each other. */
export interface Unit {
  name: string;
  /** What is given a new transform; what is attached to them follows. */
  roots: string[];
  /** The roots and everything attached to them. */
  all: string[];
}

export function unitOf(state: DocState, name: string, ids: readonly string[]): Unit {
  const inside = new Set(ids);
  const roots = [...inside].filter((id) => !ancestorsOf(state, id).some((o) => inside.has(o.id)));
  return { name, roots, all: withDescendants(state, roots) };
}

/** One unit per object (an object whose parent is given too moves with that parent) and one per group. */
export function unitsOf(state: DocState, ids: readonly string[] | undefined, groups: readonly string[] | undefined): Unit[] {
  const given = ids ? resolveObjectIds(state, ids) : groups ? [] : [...state.selection];
  if (given.length === 0 && !groups) throw new Error('No objects given (ids or groups) and nothing is selected');
  const units = unitOf(state, '', given).roots.map((id) => unitOf(state, state.objects[id].name, [id]));
  for (const ref of groups ?? []) {
    const id = resolveGroupId(state, ref);
    const inside = objectsInGroup(state, id);
    if (inside.length === 0) throw new Error(`The group "${state.groups[id].name}" contains no objects`);
    units.push(unitOf(state, state.groups[id].name, inside));
  }
  const seen = new Map<string, string>();
  for (const unit of units) {
    for (const id of unit.all) {
      if (seen.has(id)) throw new Error(`"${state.objects[id].name}" is part of both "${seen.get(id)}" and "${unit.name}"; give it only once`);
      seen.set(id, unit.name);
    }
  }
  return units;
}

/** World box of a unit; one without geometry (empties only) is the box of its origins. */
export function unitBounds(state: DocState, unit: Unit): Bounds {
  const box = unionBounds(unit.all.map((id) => objectWorldBounds(state, id)));
  if (box) return box;
  const at = unit.roots.map((id) => state.objects[id].transform.position);
  return { min: [0, 1, 2].map((a) => Math.min(...at.map((p) => p[a]))) as Vec3, max: [0, 1, 2].map((a) => Math.max(...at.map((p) => p[a]))) as Vec3 };
}

/** The document with units moved (and turned about `pivot` first); children follow, and stay where they were relative to them. */
export function moveUnits(state: DocState, moves: readonly { unit: Unit; by?: Vec3; turn?: { rotation: Mat3; pivot: Vec3 } }[]): DocState {
  const of = new Map(moves.flatMap((move) => move.unit.roots.map((id) => [id, move] as const)));
  return changeTopDown(state, of.keys(), (s, layer) => {
    const objects = { ...s.objects };
    for (const id of layer) {
      const { by, turn } = of.get(id)!;
      let t = objects[id].transform;
      if (turn) t = rotateAbout(t, turn.pivot, turn.rotation);
      if (by) t = { ...t, position: roundVec3(t.position.map((v, i) => v + by[i])) };
      objects[id] = withTransform(objects[id], t);
    }
    return { ...s, objects };
  });
}

/** A long list cut for the answer: `{ items, more? }`. */
export function shortList<T>(list: readonly T[], max: number): { items: T[]; more?: number } {
  return list.length > max ? { items: list.slice(0, max), more: list.length - max } : { items: [...list] };
}
