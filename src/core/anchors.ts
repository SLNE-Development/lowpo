// Anchors: named places on a model (door_hinge, seat_driver, wheel_fl) with a position and a rotation. An anchor is an
// empty below the object it belongs to, marked in its metadata, so it moves with the object and is exported as a node. DOM-free.
import { mapClipTracks } from './clips';
import { childrenOf, inheritsScale, isUniformScale, parentOf, withoutParent } from './hierarchy';
import { convertTrack, type Frame } from './parentKeys';
import { newId, own } from './state';
import type { DocState, SceneObject, Transform } from './types';

/** The metadata key that marks an empty as an anchor. */
export const ANCHOR_META = 'anchor';

export const isAnchor = (obj: SceneObject | undefined): boolean => obj?.empty !== undefined && obj.meta?.[ANCHOR_META] === true;

/** All anchors in outliner order, or only those that sit directly on one object. */
export const anchorsOf = (state: DocState, objectId?: string): SceneObject[] =>
  (objectId === undefined ? state.order : childrenOf(state, objectId)).map((id) => state.objects[id]).filter(isAnchor);

export function newAnchor(parent: SceneObject, name: string, transform: Transform, size: number): SceneObject {
  return {
    id: newId(),
    name,
    visible: true,
    transform,
    mesh: { positions: [], faces: [] },
    modifiers: [],
    smooth: false,
    groupId: parent.groupId,
    materialId: null,
    empty: { display: 'axes', size },
    meta: { [ANCHOR_META]: true },
    parentId: parent.id,
    // Its own size means nothing, so a stretched parent must not stretch it.
    ...(isUniformScale(parent.transform.scale) ? {} : { inheritScale: false as const }),
  };
}

export const anchorLabel = (state: DocState, anchor: SceneObject): string => {
  const parent = parentOf(state, anchor.id);
  return parent ? `${parent.name}/${anchor.name}` : anchor.name;
};

/** An anchor by id, name or "object/name"; an ordinary empty can be named too. */
export function resolveAnchor(state: DocState, ref: string): SceneObject {
  const direct = own(state.objects, ref);
  if (direct?.empty) return direct;
  if (direct) throw new Error(`"${direct.name}" is an object, not an anchor; name one of its anchors as "${direct.name}/<anchor>"`);
  const empties = state.order.map((id) => state.objects[id]).filter((o) => o.empty);
  const named = empties.filter((o) => o.name === ref || anchorLabel(state, o) === ref || (parentOf(state, o.id) && `${o.parentId}/${o.name}` === ref));
  const marked = named.filter(isAnchor);
  const matches = marked.length > 0 ? marked : named;
  if (matches.length === 1) return matches[0];
  if (matches.length > 1) throw new Error(`"${ref}" matches ${matches.length} anchors: ${matches.slice(0, 8).map((o) => `"${anchorLabel(state, o)}"`).join(', ')}. Name one as "object/anchor" or by its id`);
  const known = anchorsOf(state).slice(0, 10).map((o) => `"${anchorLabel(state, o)}"`);
  throw new Error(`There is no anchor "${ref}". ${known.length > 0 ? `Anchors: ${known.join(', ')}` : 'The document has no anchors; add them with anchor.add'}`);
}

/** The document with objects attached to `parent`; they stay where they are and keep their motion. */
export function attach(state: DocState, ids: readonly string[], parent: SceneObject): DocState {
  const objects = { ...state.objects };
  const inherit = isUniformScale(parent.transform.scale);
  const changed = ids.filter((id) => state.objects[id].parentId !== parent.id);
  for (const id of changed) objects[id] = { ...withoutParent(state.objects[id]), parentId: parent.id, ...(inherit ? {} : { inheritScale: false as const }) };
  return mapClipTracks(
    { ...state, objects },
    (id, track) => {
      const obj = state.objects[id];
      const old = parentOf(state, id);
      const from: Frame = old && { parent: old.transform, inheritScale: inheritsScale(obj) };
      return convertTrack(track, obj.transform, from, { parent: parent.transform, inheritScale: inherit });
    },
    changed,
  );
}
