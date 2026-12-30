// Moving the origin of an object without moving the object: the mesh takes over what the position loses. DOM-free.
import { mapClipTracks, allClips } from './clips';
import { localOf } from './hierarchy';
import { boundingBox } from './mesh/polymesh';
import { transformMatrix } from './modifiers/boolean';
import { mapTrack, movesObject } from './parentKeys';
import { posedMesh } from './rig/skinning';
import { own } from './state';
import { apply3, applyMat, eulerMatrix, roundVec3 } from './transformMath';
import type { DocState, Modifier, SceneObject, Transform, Vec3 } from './types';

const tidy = (v: number) => Math.round(v * 1e9) / 1e9 + 0;

export const originPlaces = ['bottom_center', 'center', 'top_center', 'hinge', 'corner'] as const;
export type OriginPlace = (typeof originPlaces)[number];

const AXES = { x: 0, y: 1, z: 2 } as const;
export const sides = ['-x', '+x', '-z', '+z'] as const;
export type Side = (typeof sides)[number];

/**
 * A place on a box. 'hinge': the lower end of the upright edge line on `side`, in the middle of the thickness, or on its
 * `face` side ('+'/'-' along the other horizontal axis), where a real hinge sits. 'corner': all three smallest values.
 */
export function placeOnBox(box: { min: Vec3; max: Vec3 }, place: OriginPlace, side: Side = '-x', face: 'center' | '+' | '-' = 'center'): Vec3 {
  const mid = [0, 1, 2].map((a) => (box.min[a] + box.max[a]) / 2) as Vec3;
  if (place === 'center') return mid;
  if (place === 'corner') return box.min;
  if (place === 'top_center') return [mid[0], box.max[1], mid[2]];
  const at: [number, number, number] = [mid[0], box.min[1], mid[2]];
  if (place === 'hinge') {
    const axis = AXES[side[1] as 'x' | 'z'];
    at[axis] = side[0] === '+' ? box.max[axis] : box.min[axis];
    if (face !== 'center') at[2 - axis] = face === '+' ? box.max[2 - axis] : box.min[2 - axis];
  }
  return at;
}

/** The world point `place` stands for on one object, measured in its own axes. Null without geometry. */
export function placeOf(state: DocState, id: string, place: OriginPlace, side?: Side, face?: 'center' | '+' | '-'): Vec3 | null {
  const box = boundingBox(posedMesh(state, id));
  return box && applyMat(transformMatrix(state.objects[id].transform), ...placeOnBox(box, place, side, face));
}

/** The world point in the axes of the object; null when a scale of 0 leaves none. */
export function toLocal(t: Transform, point: Vec3): Vec3 | null {
  if (t.scale.some((s) => s === 0)) return null;
  const r = eulerMatrix(t.rotation);
  const d = point.map((v, i) => v - t.position[i]);
  return [0, 1, 2].map((c) => (r[c] * d[0] + r[3 + c] * d[1] + r[6 + c] * d[2]) / t.scale[c]) as Vec3;
}

/** The object with its origin at the world point; it looks exactly as before. Throws when a modifier depends on the origin. */
export function withOrigin(obj: SceneObject, point: Vec3): { object: SceneObject; local: Vec3 } {
  const local = toLocal(obj.transform, point);
  if (!local) throw new Error(`"${obj.name}" has a scale of 0 on an axis, so its origin cannot be moved`);
  const transform = { ...obj.transform, position: roundVec3(point) };
  if (obj.empty) return { object: { ...obj, transform }, local };
  const mirror = obj.modifiers.find((m) => m.type === 'mirror' && (['x', 'y', 'z'] as const).some((axis) => m.axes[axis] && Math.abs(local[AXES[axis]]) > 1e-9));
  if (mirror) throw new Error(`"${obj.name}" has a mirror modifier whose plane goes through the origin, so moving the origin off that plane would change the shape; apply the modifier first (modifier.apply)`);
  const modifiers = local.every((v) => v === 0)
    ? obj.modifiers
    : obj.modifiers.map((m): Modifier => (m.type === 'array' ? { ...m, pivot: m.pivot.map((v, i) => tidy(v - local[i])) as Vec3 } : m));
  const positions = obj.mesh.positions.map((v, i) => tidy(v - local[i % 3]));
  return { object: { ...obj, transform, modifiers, mesh: { ...obj.mesh, positions } }, local };
}

/**
 * The document with the origins of objects at the given world points. Position keys are moved along, so an object that
 * only slides moves as before; `turning` names those that now turn or scale about the new origin. To be committed with
 * `children: 'stay'`.
 */
export function moveOrigins(state: DocState, points: ReadonlyMap<string, Vec3>): { state: DocState; turning: string[] } {
  const objects = { ...state.objects };
  const shift = new Map<string, Vec3>();
  for (const [id, point] of points) {
    const { object, local } = withOrigin(state.objects[id], point);
    objects[id] = object;
    shift.set(id, local);
  }
  const turning = [...points.keys()].filter((id) => allClips(state).some((clip) => {
    const track = own(clip.tracks, id);
    return movesObject(track) && ((track?.rotation?.length ?? 0) > 0 || (track?.scale?.length ?? 0) > 0);
  }));
  const next = mapClipTracks(
    { ...state, objects },
    (id, track) => {
      const d = shift.get(id)!;
      return mapTrack(track, localOf(state, state.objects[id]), (t) => {
        const step = apply3(eulerMatrix(t.rotation), [t.scale[0] * d[0], t.scale[1] * d[1], t.scale[2] * d[2]]);
        return { ...t, position: roundVec3(t.position.map((v, i) => v + step[i])) };
      });
    },
    points.keys(),
  );
  return { state: next, turning };
}
