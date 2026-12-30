// What a modifier refers to outside its object, and how one is mirrored. The one place that knows, so that commands
// that copy, delete, import or mirror objects need no list of modifier types. DOM-free.
import type { DocState, Modifier, ModifierOf, SceneObject, Vec3 } from '../types';

/** The modifiers that work with another object. */
export type TargetModifier = ModifierOf<'boolean'> | ModifierOf<'shrinkwrap'>;

export const hasTarget = (m: Modifier): m is TargetModifier => m.type === 'boolean' || m.type === 'shrinkwrap';

/** The object a modifier works with, or null. */
export const targetOf = (m: Modifier): string | null => (hasTarget(m) ? m.targetId : null);

/** The modifier with its target passed through `map` (only asked when there is one). The same modifier when nothing changes. */
export function withTarget(m: Modifier, map: (targetId: string) => string | null): Modifier {
  if (!hasTarget(m) || m.targetId === null) return m;
  const targetId = map(m.targetId);
  return targetId === m.targetId ? m : { ...m, targetId };
}

/** The texture a modifier reads, or null. */
export const textureOf = (m: Modifier): string | null => (m.type === 'displace' ? m.textureId : null);

export function withTexture(m: Modifier, map: (textureId: string) => string | null): Modifier {
  if (m.type !== 'displace' || m.textureId === null) return m;
  const textureId = map(m.textureId);
  return textureId === m.textureId ? m : { ...m, textureId };
}

/** Every texture that a modifier of these objects reads. */
export const modifierTextures = (objects: DocState['objects']): Set<string> => new Set(Object.values(objects).flatMap((o: SceneObject) => o.modifiers.flatMap((m) => textureOf(m) ?? [])));

/** Whether evaluating the stack may need the boolean engine (WASM): for a boolean of its own, or for one of a target. */
export const needsEngine = (modifiers: readonly Modifier[]): boolean => modifiers.some((m) => hasTarget(m) && m.enabled);

const flipped = (v: Vec3, axis: number): Vec3 => v.map((n, i) => (i === axis ? -n + 0 : n)) as unknown as Vec3;

/**
 * The modifier of an object whose mesh is mirrored along the local axis `l`, while the object is mirrored across the
 * world axis `world`: it gives the mirror image of what it gave before.
 */
export function mirroredModifier(m: Modifier, l: number, world: number): Modifier {
  const along = (axis: string) => 'xyz'.indexOf(axis) === l;
  switch (m.type) {
    case 'array': {
      const { offset, pivot, rotation } = m;
      return {
        ...m,
        offset: flipped(offset, m.offsetSpace === 'world' ? world : l),
        ...(pivot ? { pivot: flipped(pivot, l) } : {}),
        ...(rotation ? { rotation: rotation.map((v, i) => (i === l ? v : -v + 0)) as unknown as Vec3 } : {}),
      };
    }
    case 'deform': {
      const toward = m.toward ?? (m.axis === 'x' ? 'y' : 'x');
      if (along(m.axis)) return { ...m, range: [1 - m.range[1], 1 - m.range[0]], fixed: m.fixed === 'start' ? 'end' : m.fixed === 'end' ? 'start' : 'center' };
      return m.deformation === 'twist' || (m.deformation === 'bend' && along(toward)) ? { ...m, angle: -m.angle + 0 } : m;
    }
    case 'lattice':
      return {
        ...m,
        handles: m.handles.map((h) => ({ at: h.at.map((v, i) => (i === l ? m.divisions[l] - 1 - v : v)) as unknown as Vec3, offset: flipped(h.offset, l) })),
        box: m.box && { min: m.box.min.map((v, i) => (i === l ? -m.box!.max[l] + 0 : v)) as unknown as Vec3, max: m.box.max.map((v, i) => (i === l ? -m.box!.min[l] + 0 : v)) as unknown as Vec3 },
      };
    case 'curve': {
      const turned = m.forward.endsWith('xyz'[l]);
      return { ...m, points: m.points.map((p) => flipped(p, l)), forward: turned ? (m.forward[0] === '-' ? (m.forward[1] as 'x' | 'z') : (`-${m.forward}` as '-x' | '-z')) : m.forward };
    }
    case 'displace':
      return { ...m, noiseSize: flipped(m.noiseSize, l), ...(along(m.along) ? { strength: -m.strength + 0 } : {}) };
    case 'shrinkwrap':
      return { ...m, direction: flipped(m.direction, l) };
    default:
      return m;
  }
}
