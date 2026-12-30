// What differs between two states of a model: parts, triangles, dimensions and materials. DOM-free, pure.
import { describeBounds, objectWorldBounds, unionBounds, type Bounds } from './bounds';
import { parentOf } from './hierarchy';
import { shownFaceMaterial } from './mesh/faceMaterials';
import { posedMesh } from './rig/skinning';
import type { DocState, Material, PolyMesh, SceneObject, Vec3 } from './types';

export interface PartChange {
  name: string;
  /** Its name before, when it was renamed. */
  was?: string;
  /** What changed, in a fixed order: moved, turned, scaled, shape, uvs, material, visibility, parent, smooth. */
  changes: string[];
  moved?: Vec3;
  rotation?: [Vec3, Vec3];
  scale?: [Vec3, Vec3];
  triangles?: [number, number];
  size?: [Vec3, Vec3];
  /** Shape only: the farthest any vertex moved in object space, when the vertices still correspond. */
  largestShift?: number;
  materials?: [string[], string[]];
  visible?: [boolean, boolean];
  parent?: [string | null, string | null];
}

export interface PartInfo {
  name: string;
  triangles: number;
  size: Vec3 | null;
}

export interface MaterialChange {
  name: string;
  /** Property: [before, after]. */
  changes: Record<string, [unknown, unknown]>;
}

export interface Totals {
  objects: number;
  triangles: number;
  materials: number;
  size: Vec3 | null;
  bounds: Bounds | null;
}

export interface ModelDiff {
  identical: boolean;
  before: Totals;
  after: Totals;
  added: PartInfo[];
  removed: PartInfo[];
  changed: PartChange[];
  materialsAdded: string[];
  materialsRemoved: string[];
  materialsChanged: MaterialChange[];
  /** Ids of the parts that differ, for the picture. */
  touched: { before: string[]; after: string[] };
}

const triangles = (mesh: PolyMesh) => mesh.faces.reduce((n, f) => n + Math.max(0, f.length - 2), 0);
const trianglesOf = (state: DocState, obj: SceneObject) => triangles(posedMesh(state, obj.id)) * (obj.instances ? obj.instances.items.filter((i) => i.visible !== false).length : 1);
const sizeOf = (b: Bounds | null): Vec3 | null => b && describeBounds(b).size;

/** Files round differently: 0.01 mm and 0.001 degrees are the same place. */
const LENGTH = 1e-5;
const ANGLE = 1e-3;
const apart = (a: readonly number[], b: readonly number[], tolerance: number) => a.some((v, i) => Math.abs(v - b[i]) > tolerance);

function totals(state: DocState): Totals {
  const list = state.order.map((id) => state.objects[id]);
  const bounds = unionBounds(list.map((o) => objectWorldBounds(state, o.id)));
  return { objects: list.length, triangles: list.reduce((n, o) => n + trianglesOf(state, o), 0), materials: Object.keys(state.materials).length, size: sizeOf(bounds), bounds };
}

const materialName = (state: DocState, id: string | null) => (id === null ? 'none' : (state.materials[id]?.name ?? 'none'));

function shownMaterials(state: DocState, obj: SceneObject): string[] {
  const mesh = posedMesh(state, obj.id);
  if (mesh.faces.length === 0) return [];
  const names = new Set<string>();
  if (!mesh.faceMaterials) names.add(materialName(state, obj.materialId));
  else mesh.faces.forEach((_, f) => names.add(materialName(state, shownFaceMaterial(mesh, f, obj.materialId))));
  return [...names].sort();
}

/** The material name of every face, compared as one list: the same set of materials can lie on other faces. */
const faceNames = (state: DocState, obj: SceneObject, mesh: PolyMesh) => mesh.faces.map((_, f) => materialName(state, shownFaceMaterial(mesh, f, obj.materialId)));

const sameFaces = (a: PolyMesh, b: PolyMesh) => a.faces === b.faces || (a.faces.length === b.faces.length && a.faces.every((f, i) => f.length === b.faces[i].length && f.every((v, k) => v === b.faces[i][k])));

function largestShift(a: PolyMesh, b: PolyMesh): number {
  let most = 0;
  for (let i = 0; i < a.positions.length; i += 3) {
    most = Math.max(most, Math.hypot(a.positions[i] - b.positions[i], a.positions[i + 1] - b.positions[i + 1], a.positions[i + 2] - b.positions[i + 2]));
  }
  return most;
}

const sameUvs = (a: PolyMesh, b: PolyMesh) =>
  a.uvs === b.uvs || (a.uvs !== undefined && b.uvs !== undefined && a.uvs.length === b.uvs.length && a.uvs.every((f, i) => f.length === b.uvs![i].length && !apart(f, b.uvs![i], LENGTH)));

/** A shape by its numbers, to recognise a renamed part. */
const signature = (state: DocState, obj: SceneObject) => {
  const mesh = posedMesh(state, obj.id);
  if (mesh.faces.length === 0) return null;
  const box = objectWorldBounds(state, obj.id);
  return `${mesh.faces.length}/${mesh.positions.length}/${box ? [...box.min, ...box.max].map((v) => v.toFixed(3)).join()  : ''}`;
};

/** Pairs the objects: by id, then by name (repeated names in their order), then by the same shape in the same place. */
function pair(before: DocState, after: DocState): { pairs: [string, string][]; removed: string[]; added: string[] } {
  const pairs: [string, string][] = [];
  let left = [...before.order];
  let right = [...after.order];
  const match = (keyOf: (state: DocState, id: string) => string | null) => {
    const byKey = new Map<string, string[]>();
    for (const id of right) {
      const key = keyOf(after, id);
      if (key !== null) byKey.set(key, [...(byKey.get(key) ?? []), id]);
    }
    const taken = new Set<string>();
    left = left.filter((id) => {
      const key = keyOf(before, id);
      const other = key === null ? undefined : byKey.get(key)?.shift();
      if (other === undefined) return true;
      pairs.push([id, other]);
      taken.add(other);
      return false;
    });
    right = right.filter((id) => !taken.has(id));
  };
  match((_, id) => id);
  match((state, id) => `${parentOf(state, id)?.name ?? ''}/${state.objects[id].name}`);
  match((state, id) => state.objects[id].name);
  match((state, id) => signature(state, state.objects[id]));
  return { pairs, removed: left, added: right };
}

function compareObjects(before: DocState, after: DocState, idA: string, idB: string): PartChange | null {
  const a = before.objects[idA];
  const b = after.objects[idB];
  const change: PartChange = { name: b.name, changes: [] };
  const note = (what: string) => change.changes.push(what);
  if (a.name !== b.name) {
    change.was = a.name;
    note('renamed');
  }
  if (a.transform !== b.transform) {
    if (apart(a.transform.position, b.transform.position, LENGTH)) {
      change.moved = b.transform.position.map((v, i) => Math.round((v - a.transform.position[i]) * 1e5) / 1e5 + 0) as Vec3;
      note('moved');
    }
    if (apart(a.transform.rotation, b.transform.rotation, ANGLE)) {
      change.rotation = [a.transform.rotation, b.transform.rotation];
      note('turned');
    }
    if (apart(a.transform.scale, b.transform.scale, LENGTH)) {
      change.scale = [a.transform.scale, b.transform.scale];
      note('scaled');
    }
  }
  const [ma, mb] = [posedMesh(before, idA), posedMesh(after, idB)];
  const [ta, tb] = [trianglesOf(before, a), trianglesOf(after, b)];
  const sameTopology = ma === mb || (ma.positions.length === mb.positions.length && sameFaces(ma, mb));
  const shift = ma === mb ? 0 : sameTopology ? largestShift(ma, mb) : Infinity;
  if (ta !== tb) change.triangles = [ta, tb];
  if (shift > LENGTH || a.instances !== b.instances) {
    note('shape');
    if (Number.isFinite(shift) && shift > 0) change.largestShift = Math.round(shift * 1e5) / 1e5;
  }
  if (ma !== mb && (sameTopology ? !sameUvs(ma, mb) : (ma.uvs === undefined) !== (mb.uvs === undefined))) note('uvs');
  if (change.changes.some((c) => c === 'shape' || c === 'scaled' || c === 'turned')) {
    const [sa, sb] = [sizeOf(objectWorldBounds(before, idA)), sizeOf(objectWorldBounds(after, idB))];
    if (sa && sb && apart(sa, sb, LENGTH)) change.size = [sa, sb];
  }
  const [na, nb] = [shownMaterials(before, a), shownMaterials(after, b)];
  if (na.join('\n') !== nb.join('\n')) {
    change.materials = [na, nb];
    note('material');
  } else if (sameTopology && (ma.faceMaterials || mb.faceMaterials) && ma !== mb) {
    const [fa, fb] = [faceNames(before, a, ma), faceNames(after, b, mb)];
    if (fa.some((name, i) => name !== fb[i])) note('material');
  }
  if (a.visible !== b.visible) {
    change.visible = [a.visible, b.visible];
    note('visibility');
  }
  const [pa, pb] = [parentOf(before, idA)?.name ?? null, parentOf(after, idB)?.name ?? null];
  if (pa !== pb) {
    change.parent = [pa, pb];
    note('parent');
  }
  if (ma.faces.length > 0 && (a.smooth !== b.smooth || (a.smooth && (a.autoSmooth !== b.autoSmooth || a.weightedNormals !== b.weightedNormals)))) note('smooth');
  return change.changes.length > 0 ? change : null;
}

const materialFields = ['baseColor', 'metallic', 'roughness', 'emissive', 'emissiveStrength', 'normalScale', 'alphaMode', 'opacity', 'alphaCutoff', 'doubleSided'] as const;

function compareMaterials(before: DocState, after: DocState, a: Material, b: Material): MaterialChange | null {
  const changes: Record<string, [unknown, unknown]> = {};
  for (const field of materialFields) {
    const [x, y] = [a[field], b[field]];
    if (typeof x === 'number' && typeof y === 'number' ? Math.abs(x - y) > 1e-4 : x !== y) changes[field] = [x ?? null, y ?? null];
  }
  for (const slot of new Set([...Object.keys(a.maps), ...Object.keys(b.maps)]) as Set<keyof Material['maps']>) {
    const [x, y] = [a.maps[slot] ? before.textures[a.maps[slot]!] : undefined, b.maps[slot] ? after.textures[b.maps[slot]!] : undefined];
    if (x === y || (x && y && x.data === y.data)) continue;
    const label = (t: typeof x) => (t ? `${t.name} (${t.width}x${t.height})` : null);
    changes[`${slot} map`] = [label(x), label(y)];
  }
  return Object.keys(changes).length > 0 ? { name: b.name, changes } : null;
}

export function diffStates(before: DocState, after: DocState): ModelDiff {
  const { pairs, removed, added } = pair(before, after);
  const changed: PartChange[] = [];
  const touched = { before: [...removed], after: [...added] };
  for (const [a, b] of pairs) {
    const change = compareObjects(before, after, a, b);
    if (!change) continue;
    changed.push(change);
    touched.before.push(a);
    touched.after.push(b);
  }
  const info = (state: DocState, id: string): PartInfo => ({ name: state.objects[id].name, triangles: trianglesOf(state, state.objects[id]), size: sizeOf(objectWorldBounds(state, id)) });

  const pool = new Map(Object.values(after.materials).map((m) => [m.id, m]));
  const materialsRemoved: string[] = [];
  const materialsChanged: MaterialChange[] = [];
  for (const material of Object.values(before.materials)) {
    const other = pool.get(material.id) ?? [...pool.values()].find((m) => m.name === material.name);
    if (!other) {
      materialsRemoved.push(material.name);
      continue;
    }
    pool.delete(other.id);
    if (material === other && before.textures === after.textures) continue;
    const change = compareMaterials(before, after, material, other);
    if (change) materialsChanged.push(change);
  }
  const materialsAdded = [...pool.values()].map((m) => m.name);
  return {
    identical: removed.length + added.length + changed.length + materialsRemoved.length + materialsChanged.length + materialsAdded.length === 0,
    before: totals(before),
    after: totals(after),
    added: added.map((id) => info(after, id)),
    removed: removed.map((id) => info(before, id)),
    changed,
    materialsAdded,
    materialsRemoved,
    materialsChanged,
    touched,
  };
}
