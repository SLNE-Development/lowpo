import { instanceWorldTransform } from '../instances/model';
import { decimate } from '../mesh/decimate';
import { applyToShapes, shapedMesh } from '../mesh/shapeKeys';
import { mirrorBoneMap } from '../rig/mirrorNames';
import { own } from '../state';
import type { Bone, DocState, Modifier, PolyMesh, SceneObject, Texture, Transform } from '../types';
import { shownNormals } from '../mesh/faceMaterials';
import { shadingFields } from '../mesh/normals';
import { mergeByDistance } from '../mesh/ops/merge';
import { carried } from '../mesh/ops/types';
import { array } from './array';
import { bevelByAngle } from './bevel';
import { boolean, initManifold, manifoldReady, relativeMatrix } from './boolean';
import { curveArray } from './curve';
import { deform, displace, lattice, moved } from './deform';
import { heightImage } from './heightImage';
import { hasTarget, type TargetModifier } from './kinds';
import { mirror } from './mirror';
import { booleanOpen } from './openBoolean';
import { shrinkwrap } from './shrinkwrap';
import { solidify } from './solidify';
import { subdivide } from './subdivide';

export interface Evaluated {
  /** The object's mesh after all enabled modifiers, in the object's local space. */
  mesh: PolyMesh;
  /** Error message per modifier id for modifiers that failed and were skipped. */
  errors: Readonly<Record<string, string>>;
}

/** What a modifier with a target operates with, or the reason why it cannot. */
type Target = { object: SceneObject; evaluated: Evaluated } | string;

/** True if `fromId` depends on `toId` through enabled modifiers with a target. */
function dependsOn(state: DocState, fromId: string, toId: string, seen = new Set<string>()): boolean {
  if (fromId === toId) return true;
  if (seen.has(fromId)) return false;
  seen.add(fromId);
  return (own(state.objects, fromId)?.modifiers ?? []).some(
    (m) => hasTarget(m) && m.enabled && m.targetId !== null && dependsOn(state, m.targetId, toId, seen),
  );
}

function resolveTarget(state: DocState, object: SceneObject, { type, targetId }: TargetModifier): Target {
  if (targetId === null) return 'No target object is set';
  if (targetId === object.id) return `An object cannot be its own ${type} target`;
  const target = own(state.objects, targetId);
  if (!target) return `The target object "${targetId}" does not exist`;
  if (dependsOn(state, targetId, object.id)) return `The ${type} targets form a cycle (the target depends on this object)`;
  if (target.instances && !target.instances.items.some((i) => i.visible !== false)) return 'The target instance set has no visible instances';
  return { object: target, evaluated: evaluateObject(state, targetId) };
}

/** Where the target's mesh stands: at the object, or for an instance set at each of its visible instances. */
function placements(target: SceneObject): Transform[] {
  if (!target.instances) return [target.transform];
  return target.instances.items.filter((i) => i.visible !== false).map((i) => instanceWorldTransform(target, i));
}

function sameOrientation(a: Transform, b: Transform): boolean {
  return a === b || [0, 1, 2].every((i) => a.rotation[i] === b.rotation[i] && a.scale[i] === b.scale[i]);
}

function sameTarget(a: Target, b: Target): boolean {
  if (typeof a === 'string' || typeof b === 'string') return a === b;
  // The item list, not the set: selecting instances or editing their tracks keeps it.
  return a.object.transform === b.object.transform && a.object.instances?.items === b.object.instances?.items && a.evaluated === b.evaluated;
}

/**
 * The bones of the armature that bends a skinned object, when its mirror modifier needs their names (the mirrored half
 * moves with the bones of the other side): their list, which changes when a bone is renamed, added or removed. Else undefined.
 */
function mirrorBones(state: DocState, object: SceneObject): readonly Bone[] | undefined {
  if (!object.skin || !object.mesh.weights || !object.modifiers.some((m) => m.enabled && m.type === 'mirror' && m.axes.x)) return undefined;
  return own(state.objects, object.skin.armatureId)?.armature?.bones;
}

function applyResolved(state: DocState, object: SceneObject, mesh: PolyMesh, modifier: Modifier, target: Target | null): PolyMesh {
  switch (modifier.type) {
    case 'mirror': {
      const bones = mirrorBones(state, object);
      const other = bones && mirrorBoneMap({ bones });
      return mirror(mesh, modifier.axes, modifier.mergeDistance, other && other.size > 0 ? (id) => other.get(id) ?? id : undefined);
    }
    case 'subdivision':
      return subdivide(mesh, modifier.levels);
    case 'array':
      return array(mesh, modifier.count, modifier.offset, { ...modifier, transform: object.transform });
    case 'boolean': {
      if (typeof target === 'string') throw new Error(target);
      const matrices = placements(target!.object).map((placement) => {
        const matrix = relativeMatrix(placement, object.transform);
        if (!matrix) throw new Error('The object has a scale of zero');
        return matrix;
      });
      const other = target!.evaluated.mesh;
      // Face materials say "the object's own" as null, which means another material on each side.
      const cutter = other.faceMaterials ? { ...other, faceMaterials: other.faceMaterials.map((id) => id ?? target!.object.materialId) } : other;
      return modifier.openMeshes === 'close' ? booleanOpen(mesh, cutter, matrices, modifier.operation) : boolean(mesh, cutter, matrices, modifier.operation);
    }
    case 'decimate':
      return decimate(mesh, {
        ...(modifier.triangles !== null ? { triangles: modifier.triangles } : { ratio: modifier.ratio }),
        ...(modifier.maxError > 0 ? { maxError: modifier.maxError } : {}),
      }).mesh;
    case 'bevel':
      return bevelByAngle(mesh, modifier.width, modifier.segments, modifier.angle);
    case 'solidify':
      return solidify(mesh, modifier);
    case 'deform':
      return deform(mesh, modifier);
    case 'shrinkwrap':
      if (typeof target === 'string') throw new Error(target);
      return shrinkwrap(mesh, object.transform, target!.evaluated.mesh, placements(target!.object), modifier);
    case 'lattice':
      return lattice(mesh, modifier);
    case 'displace': {
      if (modifier.pattern === 'noise') return displace(mesh, modifier, null);
      const texture = modifier.textureId === null ? undefined : own(state.textures, modifier.textureId);
      if (modifier.textureId !== null && !texture) throw new Error(`The texture "${modifier.textureId}" does not exist`);
      return displace(mesh, modifier, texture ? heightImage(texture) : null);
    }
    case 'curve':
      return curveArray(mesh, modifier);
    case 'weld':
      return modifier.mergeDistance > 0 ? carried(mesh, mergeByDistance(mesh, null, modifier.mergeDistance)) : mesh;
    case 'weighted_normals':
      mesh = moved(mesh, mesh.positions);
      return { ...mesh, normals: shownNormals(mesh, { smooth: true, autoSmooth: modifier.angle, weightedNormals: true }, true) };
  }
}

/** The textures that enabled modifiers of the object read, as they are now: the result depends on them. */
function readTextures(state: DocState, object: SceneObject): readonly (Texture | undefined)[] {
  return object.modifiers.flatMap((m) => (m.enabled && m.type === 'displace' && m.pattern === 'texture' && m.textureId !== null ? [own(state.textures, m.textureId)] : []));
}

/** Applies one modifier of `object` to `mesh` (in the object's local space), its shape keys included. Throws if it cannot be applied. */
export function applyModifier(state: DocState, object: SceneObject, mesh: PolyMesh, modifier: Modifier, dropped: string[] = []): PolyMesh {
  const target = hasTarget(modifier) ? resolveTarget(state, object, modifier) : null;
  const result = applyToShapes(mesh, (m) => applyResolved(state, object, m, modifier, target), modifier.type === 'decimate');
  dropped.push(...result.dropped);
  return result.mesh;
}

/**
 * The object's mesh after its modifiers WITH its shape keys (values untouched, `positions` = all at 0), for exports that
 * can hold them. `dropped`: keys a modifier could not keep. Without shape keys simply the evaluated mesh.
 */
export function evaluateWithShapes(state: DocState, objectId: string): { mesh: PolyMesh; dropped: string[] } {
  const object = own(state.objects, objectId);
  const dropped: string[] = [];
  if (!object?.mesh.shapes) return { mesh: evaluateObject(state, objectId).mesh, dropped };
  let mesh = object.mesh;
  for (const modifier of object.modifiers) {
    if (!modifier.enabled) continue;
    try {
      mesh = applyModifier(state, object, mesh, modifier, dropped);
    } catch {
      // Skipped, as in evaluateObject.
    }
  }
  return { mesh, dropped };
}

/**
 * The object with a modifier baked into it: its new mesh and, for weighted normals (which a stored mesh cannot hold),
 * the shading that shows the same. `dropped`: shape keys the modifier could not keep.
 */
export function bakedModifier(state: DocState, object: SceneObject, modifier: Modifier, dropped: string[] = []): Pick<SceneObject, 'mesh'> & Partial<SceneObject> {
  if (modifier.type === 'weighted_normals') return { mesh: object.mesh, smooth: true, ...shadingFields({ autoSmooth: modifier.angle < 180 ? modifier.angle : undefined, weightedNormals: true }) };
  return { mesh: applyModifier(state, object, object.mesh, modifier, dropped) };
}

interface CacheEntry {
  objectId: string;
  mesh: PolyMesh;
  transform: Transform;
  /** Whether the WASM was loaded when this was computed. */
  ready: boolean;
  /** One per enabled modifier with a target, in stack order. Empty: the result depends on mesh, modifiers and `textures` only. */
  targets: Target[];
  /** The textures read (see `readTextures`). */
  textures: readonly (Texture | undefined)[];
  /**
   * An enabled array modifier offsets in world space, so the result depends on the object's rotation and scale.
   * (Commands that change those rewrite the offset - worldOffsets.ts -, which gives a new modifier list anyway;
   * animated poses come with the offsets in local form, so playback does not get here.)
   */
  worldArray: boolean;
  /** The bones list of the armature, when a mirror modifier of a skinned object reads their names (see `mirrorBones`). */
  bones: readonly Bone[] | undefined;
  result: Evaluated;
}

// Unchanged objects keep their identity across state changes, so identity is the cache key. The
// second map keeps results alive across changes that do not matter here (rename, visibility, and
// the transform unless a boolean is involved).
const byObject = new WeakMap<SceneObject, CacheEntry>();
const byModifiers = new WeakMap<readonly Modifier[], CacheEntry>();
const unmodified = new WeakMap<PolyMesh, Evaluated>();

function isValid(entry: CacheEntry | undefined, state: DocState, object: SceneObject): entry is CacheEntry {
  if (!entry || entry.mesh !== object.mesh) return false;
  if (entry.worldArray && !sameOrientation(entry.transform, object.transform)) return false;
  if (entry.bones !== mirrorBones(state, object)) return false;
  if (entry.textures.length > 0 && readTextures(state, object).some((texture, i) => texture !== entry.textures[i])) return false;
  if (entry.targets.length === 0) return true;
  if (entry.objectId !== object.id || entry.transform !== object.transform || entry.ready !== manifoldReady()) return false;
  let i = 0;
  for (const m of object.modifiers) {
    if (hasTarget(m) && m.enabled && !sameTarget(entry.targets[i++], resolveTarget(state, object, m))) return false;
  }
  return true;
}

/**
 * Evaluates an object's modifier stack. Cached: repeated calls with unchanged inputs return the
 * same `Evaluated` object, and an object without enabled modifiers and shape keys returns its base mesh itself.
 * Modifiers that fail (see `errors`) are skipped. Boolean modifiers need `initModifiers()` to have
 * resolved; until then they are skipped with an error, and the next call after it returns a new result.
 */
export function evaluateObject(state: DocState, objectId: string): Evaluated {
  const object = own(state.objects, objectId);
  if (!object) throw new Error(`Object "${objectId}" does not exist`);
  const enabled = object.modifiers.filter((m) => m.enabled);
  if (enabled.length === 0) {
    let plain = unmodified.get(object.mesh);
    if (!plain) unmodified.set(object.mesh, (plain = { mesh: shapedMesh(object.mesh), errors: {} }));
    return plain;
  }

  let entry = byObject.get(object);
  if (!isValid(entry, state, object)) {
    entry = byModifiers.get(object.modifiers);
    if (!isValid(entry, state, object)) {
      const ready = manifoldReady();
      const targets: Target[] = [];
      const errors: Record<string, string> = {};
      let mesh = shapedMesh(object.mesh);
      for (const modifier of enabled) {
        let target: Target | null = null;
        if (hasTarget(modifier)) targets.push((target = resolveTarget(state, object, modifier)));
        try {
          mesh = applyResolved(state, object, mesh, modifier, target);
        } catch (error) {
          errors[modifier.id] = error instanceof Error ? error.message : String(error);
        }
      }
      const worldArray = enabled.some((m) => m.type === 'array' && m.offsetSpace === 'world');
      entry = { objectId, mesh: object.mesh, transform: object.transform, ready, targets, textures: readTextures(state, object), worldArray, bones: mirrorBones(state, object), result: { mesh, errors } };
      byModifiers.set(object.modifiers, entry);
    }
    byObject.set(object, entry);
  }
  return entry.result;
}

/** The mesh `evaluateObject` last computed for exactly this object and still holds for it, if any. */
export function cachedEvaluation(object: SceneObject): PolyMesh | undefined {
  return byObject.get(object)?.result.mesh;
}

/**
 * The evaluated mesh held for `object` that `newer`, its next version, does not share. `newer` need not have
 * been evaluated yet: then this says whether evaluating it would take over the result (a change of a boolean's
 * target is left aside, as it does not give the object a new version).
 */
export function unsharedEvaluation(object: SceneObject, newer: SceneObject | undefined): PolyMesh | undefined {
  const entry = byObject.get(object);
  if (!entry) return undefined;
  const { mesh } = entry.result;
  if (!newer) return mesh;
  const next = byObject.get(newer);
  if (next) return next.result.mesh === mesh ? undefined : mesh;
  const takenOver =
    newer.mesh === entry.mesh &&
    newer.modifiers === object.modifiers &&
    !(entry.worldArray && !sameOrientation(entry.transform, newer.transform)) &&
    (entry.targets.length === 0 || (newer.id === entry.objectId && newer.transform === entry.transform));
  return takenOver ? undefined : mesh;
}

/** Loads what boolean modifiers need (WASM). Resolves immediately once loaded. */
export function initModifiers(): Promise<void> {
  return initManifold();
}
