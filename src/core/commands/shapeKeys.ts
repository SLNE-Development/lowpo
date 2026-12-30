// shape_key.*: named variants of a mesh (morph targets, blend shapes) with a value each.
import { z } from 'zod';
import { MAX_SHAPE_VALUE, shapedPositions, withShapes, withShapeValues } from '../mesh/shapeKeys';
import { countKeys, defaultAnimation, mapShapeKeys, MAX_KEY_FRAME, withKey, withTrack } from '../animation';
import { mapClips } from '../clips';
import { resolveObjectId } from '../refs';
import { own } from '../state';
import { keyInterpolations, type PolyMesh, type SceneObject, type ShapeKey } from '../types';
import { commit, rangeWarning } from './anim';
import { defineCommand, docState, updateDocState, withWarnings, type CommandContext } from './registry';
import { ownMeshObject, setMeshes } from './sculpt';

const frame = z.number().int().min(0).max(MAX_KEY_FRAME);

const id = z.string().describe('The object (id or exact name).');
const keyName = z.string().trim().min(1).max(200);
const value = z.number().finite().min(-MAX_SHAPE_VALUE).max(MAX_SHAPE_VALUE);
const round = (v: number, digits = 4) => Number(v.toPrecision(digits));

function describe(mesh: PolyMesh) {
  return (mesh.shapes ?? []).map((s) => {
    let vertices = 0;
    let largest = 0;
    for (let i = 0; i < s.offsets.length; i += 3) {
      const length = Math.hypot(s.offsets[i], s.offsets[i + 1], s.offsets[i + 2]);
      if (length > 1e-7) vertices++;
      largest = Math.max(largest, length);
    }
    return { name: s.name, value: s.value, vertices, largestOffset: round(largest) };
  });
}

function keyOf(obj: SceneObject, name: string): ShapeKey {
  const key = obj.mesh.shapes?.find((s) => s.name === name);
  if (key) return key;
  const names = (obj.mesh.shapes ?? []).map((s) => `"${s.name}"`);
  throw new Error(`"${obj.name}" has no shape key "${name}"${names.length > 0 ? `; it has ${names.join(', ')}` : ' (add one with shape_key.add)'}`);
}

const what = 'A shape key stores where every vertex goes for one variant of the mesh (mouth open, blink, thin); the mesh shows its basic shape plus every key times its value.';

export const shapeKeyCommands = [
  defineCommand({
    id: 'shape_key.list',
    title: 'Formziele auflisten',
    description: `List the shape keys (morph targets) of an object: name, value, how many vertices they move and the largest offset in the units of the mesh. ${what}`,
    params: z.object({ id }),
    history: false,
    run(ctx, p) {
      const obj = docState(ctx).objects[resolveObjectId(docState(ctx), p.id)];
      return { id: obj.id, name: obj.name, vertices: obj.mesh.positions.length / 3, shapeKeys: describe(obj.mesh) };
    },
  }),

  defineCommand({
    id: 'shape_key.add',
    title: 'Formziel hinzufügen',
    description:
      `Add a shape key (morph target) to an object. ${what} Where the new shape comes from: "from" = another object with the same faces and vertices (a changed duplicate; compared in their own local spaces), "offsets" = a list of vertices with their local offset, "mix" true = what the object shows now with its keys and values. Without any of them the key is empty: shape it with sculpt.stroke or mesh.soft_transform and shape: "<name>" (these also create a missing key). ` +
      'Keys survive modeling operations, modifiers (as far as the modifier gives the same faces for every shape), saving, and glb / gltf export and import as morph targets. The value starts at 0 unless given.',
    params: z.object({
      id,
      name: keyName,
      value: value.default(0),
      from: z.string().optional().describe('Object (id or exact name) that has the shape.'),
      offsets: z.array(z.object({ vertex: z.number().int().min(0), offset: z.tuple([z.number().finite(), z.number().finite(), z.number().finite()]) })).min(1).max(100_000).optional(),
      mix: z.boolean().default(false),
    }),
    run(ctx, p) {
      const state = docState(ctx);
      const obj = ownMeshObject(state, p.id);
      const { mesh } = obj;
      if ([p.from !== undefined, p.offsets !== undefined, p.mix].filter(Boolean).length > 1) throw new Error('Give only one of from, offsets and mix');
      if (mesh.shapes?.some((s) => s.name === p.name)) throw new Error(`"${obj.name}" already has a shape key "${p.name}"`);
      const offsets = new Array<number>(mesh.positions.length).fill(0);
      if (p.from !== undefined) {
        const other = state.objects[resolveObjectId(state, p.from)];
        if (other.id === obj.id) throw new Error('from must be another object; use mix for the shape the object shows now');
        const same = other.mesh.positions.length === mesh.positions.length && other.mesh.faces.length === mesh.faces.length && other.mesh.faces.every((face, f) => face.length === mesh.faces[f].length && face.every((v, c) => v === mesh.faces[f][c]));
        if (!same) throw new Error(`"${other.name}" does not have the same vertices and faces as "${obj.name}": a shape key needs a copy of the mesh in which only vertices were moved`);
        const shape = shapedPositions(other.mesh.positions, other.mesh.shapes ?? []);
        for (let i = 0; i < offsets.length; i++) offsets[i] = shape[i] - mesh.positions[i];
      } else if (p.mix) {
        const shape = shapedPositions(mesh.positions, mesh.shapes ?? []);
        for (let i = 0; i < offsets.length; i++) offsets[i] = shape[i] - mesh.positions[i];
      } else {
        for (const { vertex, offset } of p.offsets ?? []) {
          if (vertex * 3 >= offsets.length) throw new Error(`Vertex ${vertex} does not exist; "${obj.name}" has ${offsets.length / 3} vertices`);
          for (let k = 0; k < 3; k++) offsets[vertex * 3 + k] = offset[k];
        }
      }
      const next = withShapes(mesh, [...(mesh.shapes ?? []), { name: p.name, value: p.value, offsets }]);
      setMeshes(ctx, new Map([[obj.id, next]]));
      return { id: obj.id, shapeKeys: describe(next), ...withWarnings((p.from !== undefined || p.mix) && offsets.every((v) => v === 0) ? ['The shape is the same as the basic shape, so the key does nothing'] : []) };
    },
  }),

  defineCommand({
    id: 'shape_key.set_values',
    title: 'Formzielwerte setzen',
    description: `Set how strongly shape keys act: values by name, 0 = not at all, 1 = fully; -${MAX_SHAPE_VALUE} to ${MAX_SHAPE_VALUE} are allowed (above 1 exaggerates, below 0 goes the other way). Keys that are not named keep their value; reset sets those to 0. Example: { id: "Head", values: { Smile: 0.7, Blink: 1 } }.`,
    params: z.object({ id, values: z.record(z.string(), value).default({}), reset: z.boolean().default(false) }),
    run(ctx, p) {
      const obj = ownMeshObject(docState(ctx), p.id);
      if (Object.keys(p.values).length === 0 && !p.reset) throw new Error('Give values, or reset true');
      for (const name of Object.keys(p.values)) keyOf(obj, name);
      const all = p.reset ? { ...Object.fromEntries((obj.mesh.shapes ?? []).map((s) => [s.name, 0])), ...p.values } : p.values;
      const next = withShapeValues(obj.mesh, all);
      if (next !== obj.mesh) setMeshes(ctx, new Map([[obj.id, next]]));
      return { id: obj.id, values: Object.fromEntries((next.shapes ?? []).map((s) => [s.name, s.value])) };
    },
  }),

  defineCommand({
    id: 'shape_key.rename',
    title: 'Formziel umbenennen',
    description: 'Rename a shape key of an object. The name is also what other applications show for the morph target after a glb / gltf export.',
    params: z.object({ id, name: keyName, newName: keyName }),
    run(ctx, p) {
      const obj = ownMeshObject(docState(ctx), p.id);
      const key = keyOf(obj, p.name);
      if (p.newName !== p.name) {
        if (obj.mesh.shapes!.some((s) => s.name === p.newName)) throw new Error(`"${obj.name}" already has a shape key "${p.newName}"`);
        const mesh = withShapes(obj.mesh, obj.mesh.shapes!.map((s) => (s === key ? { ...s, name: p.newName } : s)));
        setMeshAndKeys(ctx, obj.id, mesh, (name) => (name === p.name ? p.newName : name));
      }
      return { id: obj.id, name: p.newName };
    },
  }),

  defineCommand({
    id: 'shape_key.delete',
    title: 'Formziele löschen',
    description: 'Delete shape keys of an object. By default the mesh goes back to its basic shape; apply true keeps the look: the deleted keys are added to the basic shape with their current values first. Without names all keys are deleted.',
    params: z.object({ id, names: z.array(z.string()).min(1).optional(), apply: z.boolean().default(false) }),
    run(ctx, p) {
      const obj = ownMeshObject(docState(ctx), p.id);
      const { mesh } = obj;
      const gone = new Set((p.names ?? (mesh.shapes ?? []).map((s) => s.name)).map((name) => keyOf(obj, name)));
      if (gone.size === 0) throw new Error(`"${obj.name}" has no shape keys`);
      const rest = mesh.shapes!.filter((s) => !gone.has(s));
      const positions = p.apply ? shapedPositions(mesh.positions, [...gone]) : mesh.positions;
      const next = withShapes({ ...mesh, positions }, rest);
      const names = new Set([...gone].map((s) => s.name));
      setMeshAndKeys(ctx, obj.id, next, (name) => (names.has(name) ? null : name));
      return { id: obj.id, deleted: [...names], shapeKeys: describe(next) };
    },
  }),

  defineCommand({
    id: 'shape_key.set_key',
    title: 'Formziel-Keyframe setzen',
    description:
      'Animate shape keys: set keyframes for their values at one frame of the active clip (frames start at 0; seconds = frame / fps). values: number by shape key name, e.g. { Blink: 1 }; without values every shape key of the object is keyed at its current static value. Between keys the value is interpolated, before the first and after the last key it holds. anim.get lists the keys, anim.shift_keys and anim.clear include them, view.screenshot with frame shows them, and glb / gltf export writes them as morph weights.',
    params: z.object({
      id,
      frame,
      values: z.record(z.string(), value).optional(),
      interpolation: z.enum(keyInterpolations).default('smooth').describe('How the value goes on to the next key: linear, smooth (eases in and out) or step.'),
    }),
    run(ctx, p) {
      const state = docState(ctx);
      const obj = ownMeshObject(state, p.id);
      if (!obj.mesh.shapes) throw new Error(`"${obj.name}" has no shape keys (add one with shape_key.add)`);
      const values = p.values ?? Object.fromEntries(obj.mesh.shapes.map((s) => [s.name, s.value]));
      if (Object.keys(values).length === 0) throw new Error('values is empty');
      for (const name of Object.keys(values)) keyOf(obj, name);
      const animation = state.animation ?? defaultAnimation();
      const track = own(animation.tracks, obj.id);
      const shapes = { ...track?.shapes };
      for (const [name, v] of Object.entries(values)) shapes[name] = withKey(own(shapes, name), { frame: p.frame, value: v, interpolation: p.interpolation });
      const next = withTrack(animation, obj.id, { ...track, shapes });
      commit(ctx, next);
      return { id: obj.id, frame: p.frame, time: p.frame / next.fps, values, keyCount: countKeys(next), ...rangeWarning(next, p.frame) };
    },
  }),

  defineCommand({
    id: 'shape_key.delete_keys',
    title: 'Formziel-Keyframes löschen',
    description: 'Delete keyframes of shape key values in the active clip: those of the given names (default: all shape keys of the object), on one frame or, without frame, on all frames. A shape key without keyframes shows its static value again. Returns the number of keyframes removed.',
    params: z.object({ id, names: z.array(z.string()).min(1).optional(), frame: frame.optional() }),
    run(ctx, p) {
      const state = docState(ctx);
      const obj = state.objects[resolveObjectId(state, p.id)];
      const track = state.animation && own(state.animation.tracks, obj.id);
      if (!track?.shapes) throw new Error(`"${obj.name}" has no keyframes of shape keys`);
      let removed = 0;
      const next = mapShapeKeys(track, (keys, name) => {
        if (p.names && !p.names.includes(name)) return keys;
        const rest = p.frame === undefined ? [] : keys.filter((k) => k.frame !== p.frame);
        removed += keys.length - rest.length;
        return rest;
      });
      if (removed === 0) throw new Error(`"${obj.name}" has no such keyframes; its shape keys with keyframes: ${Object.keys(track.shapes).map((n) => `"${n}"`).join(', ')}`);
      commit(ctx, withTrack(state.animation!, obj.id, { ...track, ...next }));
      return { id: obj.id, removed };
    },
  }),
];

/** Stores the mesh, and renames (or, for null, removes) the keyframes of its shape keys in every clip. */
function setMeshAndKeys(ctx: CommandContext, objectId: string, mesh: PolyMesh, rename: (name: string) => string | null): void {
  updateDocState(ctx, (s) =>
    mapClips({ ...s, objects: { ...s.objects, [objectId]: { ...s.objects[objectId], mesh } } }, (clip) => {
      const track = own(clip.tracks, objectId);
      if (!track?.shapes) return clip;
      const shapes = Object.fromEntries(
        Object.entries(track.shapes).flatMap(([name, keys]) => {
          const next = rename(name);
          return next === null ? [] : [[next, keys]];
        }),
      );
      return withTrack(clip, objectId, { ...track, shapes });
    }),
  );
}
