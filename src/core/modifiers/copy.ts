// The modifiers of a copied object (duplicate, mirror, paste, project import). DOM-free.
import { newId } from '../state';
import type { Modifier } from '../types';
import { withTarget, withTexture } from './kinds';

/**
 * Copies with new ids. `retarget` says what the target of a modifier (boolean, shrinkwrap) is for the copy: the copied
 * target, the original one, or null when there is nothing to point at. `retexture` does the same for a texture.
 */
export function copyModifiers(modifiers: readonly Modifier[], retarget: (targetId: string) => string | null, retexture: (textureId: string) => string | null = (id) => id): Modifier[] {
  return modifiers.map((m) => ({ ...withTexture(withTarget(m, retarget), retexture), id: newId() }));
}
