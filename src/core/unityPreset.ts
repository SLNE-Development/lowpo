// The export preset "unity": names and visibility as Unity's model importer wants them. The formats themselves already
// fit: Y up, +Z front, meters (FBX with a unit of 1 m, so the importer's scale is 1), pivots as node origins and anchors
// as empty nodes. DOM-free; the document itself is never changed, only the copy that is exported.
import { childrenOf, isUniformScale } from './hierarchy';
import type { DocState, ExportFormat, SceneObject } from './types';

/** How collision meshes are named: `Wall_COL` (docs/unity handles it) or `UCX_Wall` (the Unreal convention some importers know). */
export const collisionStyles = ['_COL', 'UCX_'] as const;
export type CollisionStyle = (typeof collisionStyles)[number];

const LOD = /^(.+?)[ ._-]*lod[ ._-]*(\d+)$/i;
const COLLISION_END = /^(.+?)[ ._-]+(?:col|collider|collision)(?:[ ._-]*(\d+))?$/i;
const COLLISION_START = /^(?:UCX|UBX|USP|UCP)_(.+)$/i;

export const lodOf = (name: string): { base: string; level: number } | null => {
  const match = LOD.exec(name);
  return match ? { base: match[1], level: Number(match[2]) } : null;
};

/** What a collision mesh belongs to, or null if the name is not one of a collision mesh. */
export const collisionOf = (name: string): { base: string; number?: string } | null => {
  const start = COLLISION_START.exec(name);
  if (start) return { base: start[1] };
  const end = COLLISION_END.exec(name);
  return end ? { base: end[1], ...(end[2] !== undefined ? { number: end[2] } : {}) } : null;
};

export interface UnityExport {
  state: DocState;
  renamed: { id: string; from: string; to: string }[];
  /** Hidden LODs and collision meshes that are exported all the same. */
  shown: string[];
  lods: number;
  colliders: number;
  warnings: string[];
}

/**
 * The document as Unity should get it, limited to `ids` if given: LODs are called `<name>_LOD0`, `_LOD1`, … (an object
 * without a number that has LODs is number 0), collision meshes `<name>_COL` or `UCX_<name>`; both are exported even if hidden.
 */
export function forUnity(state: DocState, format: ExportFormat, options: { ids?: readonly string[]; collision?: CollisionStyle } = {}): UnityExport {
  const style = options.collision ?? '_COL';
  const only = options.ids ? new Set(options.ids) : null;
  const list = state.order.map((id) => state.objects[id]).filter((o) => o && (!only || only.has(o.id)));
  const objects: Record<string, SceneObject> = { ...state.objects };
  const out: UnityExport = { state, renamed: [], shown: [], lods: 0, colliders: 0, warnings: [] };
  const solid = (o: SceneObject) => !o.empty && !o.armature;
  /** Objects that have further levels. */
  const levelled = new Set(list.flatMap((o) => (solid(o) && !collisionOf(o.name) && lodOf(o.name) ? [lodOf(o.name)!.base.toLowerCase()] : [])));
  const taken = new Set(list.map((o) => o.name));
  const unique = (wanted: string, own: string) => {
    if (wanted === own || !taken.has(wanted)) return wanted;
    for (let n = 2; ; n++) if (!taken.has(`${wanted}_${n}`)) return `${wanted}_${n}`;
  };
  const change = (o: SceneObject, wanted: string) => {
    const name = unique(wanted, o.name);
    if (name === o.name && o.visible) return;
    if (name !== o.name) {
      taken.delete(o.name);
      taken.add(name);
      out.renamed.push({ id: o.id, from: o.name, to: name });
    }
    if (!o.visible) out.shown.push(name);
    objects[o.id] = { ...o, name, visible: true };
  };
  const levels = new Map<string, Set<number>>();
  for (const o of list) {
    if (!solid(o)) continue;
    const collision = collisionOf(o.name);
    if (collision) {
      out.colliders++;
      const number = collision.number === undefined ? '' : `_${collision.number}`;
      change(o, style === '_COL' ? `${collision.base}_COL${number}` : `UCX_${collision.base}${number}`);
      continue;
    }
    const lod = lodOf(o.name) ?? (levelled.has(o.name.toLowerCase()) ? { base: o.name, level: 0 } : null);
    if (!lod) continue;
    out.lods++;
    const known = levels.get(lod.base.toLowerCase()) ?? new Set();
    if (known.has(lod.level)) out.warnings.push(`"${lod.base}" has more than one object for LOD ${lod.level}; Unity shows them together.`);
    levels.set(lod.base.toLowerCase(), known.add(lod.level));
    change(o, `${lod.base}_LOD${lod.level}`);
  }
  for (const [base, known] of levels) {
    const missing = Array.from({ length: Math.max(...known) + 1 }, (_, i) => i).filter((i) => !known.has(i));
    if (missing.length > 0) out.warnings.push(`The LODs of "${base}" have gaps (missing: ${missing.join(', ')}); Unity needs them numbered from 0 without gaps.`);
  }

  // What Unity shows differently or needs help with.
  const named = (found: readonly SceneObject[]) => found.slice(0, 5).map((o) => `"${objects[o.id].name}"`).join(', ') + (found.length > 5 ? ` and ${found.length - 5} more` : '');
  const exported = list.filter((o) => objects[o.id].visible);
  const mirrored = exported.filter((o) => solid(o) && o.transform.scale[0] * o.transform.scale[1] * o.transform.scale[2] < 0);
  if (mirrored.length > 0) out.warnings.push(`Mirrored with a negative scale, which Unity cannot batch and colliders do not like (scene.apply_transform bakes it in): ${named(mirrored)}.`);
  const stretched = exported.filter((o) => !isUniformScale(o.transform.scale) && childrenOf(state, o.id).length > 0);
  if (stretched.length > 0 && format !== 'obj') out.warnings.push(`Stretched parents (their scale is written on a mesh node below the object): ${named(stretched)}.`);
  const used = new Set(exported.filter(solid).flatMap((o) => [o.materialId, ...(o.mesh.faceMaterials ?? [])]));
  const unread = Object.values(state.materials).filter((m) => used.has(m.id) && (m.maps.roughness !== undefined || m.maps.metallic !== undefined));
  if (unread.length > 0 && format === 'fbx') {
    out.warnings.push(`Unity's FBX importer ignores roughness and metallic images (URP wants them combined in one mask); only the plain values arrive: ${unread.slice(0, 5).map((m) => `"${m.name}"`).join(', ')}${unread.length > 5 ? ` and ${unread.length - 5} more` : ''}.`);
  }
  if (format === 'glb' || format === 'gltf') out.warnings.push('Unity reads glTF only with a package such as glTFast (com.unity.cloud.gltfast); use fbx for the built-in importer.');
  if (format === 'obj') out.warnings.push('OBJ has no pivots, parents or empties: all objects have their origin at 0, 0, 0 in Unity and anchors are only comments; use fbx to keep them.');
  if (format === 'stl' || format === 'ply' || format === 'usdz') out.warnings.push(`Unity cannot read .${format} files by itself; use fbx.`);
  if (out.renamed.length > 0 || out.shown.length > 0) out.state = { ...state, objects };
  return out;
}
