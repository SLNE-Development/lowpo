// What the building blocks (build.*) are made of: parts whose faces name material slots, put into a document as objects
// with named materials. Build space: meters, Y up, the block's own origin; a part can hang on an origin of its own
// (a hinge) and be turned about it. DOM-free.
import { boundsResult } from '../commands/results';
import { withFaceMaterials } from '../mesh/faceMaterials';
import { add3, isClosedMesh, joinSolids, mapSolid, rotate3, type SlotMesh } from '../mesh/solid';
import { defaultMaterial, withoutAlphaDefaults } from '../materials';
import { resolveGroupId, resolveMaterialId } from '../refs';
import { nameAllocator, newId } from '../state';
import type { DocState, Material, MetaValue, SceneObject, Vec3 } from '../types';

export interface BuildPart {
  name: string;
  /** Relative to `origin`. */
  solid: SlotMesh;
  /** Default: the origin of the block. */
  origin?: Vec3;
  /** Turn about the Y axis through `origin` in degrees. */
  turn?: number;
  /** Smooth shading with crisp edges from 30 degrees on. */
  smooth?: boolean;
}

/** A block: parts, and what is worth telling about it. */
export interface Block {
  parts: BuildPart[];
  info?: Record<string, unknown>;
}

const Y: Vec3 = [0, 1, 0];
export const turnY = (v: Vec3, degrees: number): Vec3 => (degrees === 0 ? v : rotate3(v, Y, (degrees * Math.PI) / 180));

/** The parts of a block placed inside another one. */
export function placeParts(parts: readonly BuildPart[], origin: Vec3, turn: number, prefix = ''): BuildPart[] {
  return parts.map((part) => ({ ...part, name: prefix + part.name, origin: add3(origin, turnY(part.origin ?? [0, 0, 0], turn)), turn: turn + (part.turn ?? 0) }));
}

/** The look of every slot, by the name of its material. */
const looks: Record<string, Partial<Material> & { name: string; baseColor: string }> = {
  wall: { name: 'Wand', baseColor: '#e6dfd2', roughness: 0.9 },
  inner: { name: 'Innenwand', baseColor: '#f0ede6', roughness: 0.9 },
  reveal: { name: 'Laibung', baseColor: '#d8d0c2', roughness: 0.9 },
  floor: { name: 'Boden', baseColor: '#a57c52', roughness: 0.6 },
  ceiling: { name: 'Decke', baseColor: '#f4f2ee', roughness: 0.9 },
  frame: { name: 'Fensterrahmen', baseColor: '#f2f2f0', roughness: 0.5 },
  glass: { name: 'Glas', baseColor: '#a9c4cf', roughness: 0.05, alphaMode: 'blend', opacity: 0.35 },
  sill: { name: 'Fensterbank', baseColor: '#8d9093', roughness: 0.4, metallic: 0.6 },
  casing: { name: 'Zarge', baseColor: '#ece8e0', roughness: 0.6 },
  door: { name: 'Türblatt', baseColor: '#8a5f3c', roughness: 0.6 },
  handle: { name: 'Beschlag', baseColor: '#b8babc', roughness: 0.3, metallic: 1 },
  roof: { name: 'Dachdeckung', baseColor: '#8f4636', roughness: 0.85 },
  trim: { name: 'Dachrand', baseColor: '#6e5743', roughness: 0.8 },
  gable: { name: 'Wand', baseColor: '#e6dfd2', roughness: 0.9 },
  tread: { name: 'Trittstufe', baseColor: '#9c7248', roughness: 0.6 },
  stairs: { name: 'Treppe', baseColor: '#cfcac0', roughness: 0.85 },
  railing: { name: 'Geländer', baseColor: '#4a4d50', roughness: 0.5, metallic: 0.8 },
  handrail: { name: 'Handlauf', baseColor: '#7c5633', roughness: 0.5 },
  post: { name: 'Zaunpfosten', baseColor: '#7a5a3a', roughness: 0.85 },
  rail: { name: 'Zaunriegel', baseColor: '#8a6843', roughness: 0.85 },
  picket: { name: 'Zaunlatte', baseColor: '#a07c52', roughness: 0.85 },
  board: { name: 'Regalbrett', baseColor: '#b58d5e', roughness: 0.65 },
  back: { name: 'Rückwand', baseColor: '#8f6e49', roughness: 0.75 },
  tire: { name: 'Reifen', baseColor: '#1e1f20', roughness: 0.9 },
  rim: { name: 'Felge', baseColor: '#b4b7ba', roughness: 0.3, metallic: 0.9 },
};

export type SlotName = keyof typeof looks;

/** The material slots a block of these parts uses, in order of appearance. */
export const slotsOf = (parts: readonly BuildPart[]): string[] => [...new Set(parts.flatMap((p) => p.solid.slots))];

export interface PlaceOptions {
  name: string;
  position: Vec3;
  /** Turn about Y in degrees. */
  rotation: number;
  groupId: string | null;
  /** Material (id or name) per slot; the others get the block's own. */
  materials?: Readonly<Record<string, string>>;
  merge: boolean;
  meta?: Readonly<Record<string, MetaValue>>;
}

export interface Placed {
  state: DocState;
  objects: SceneObject[];
  groupId: string | null;
  materials: Record<string, string>;
}

/**
 * Adds a block to a document: one object per part in a group of its own (a single part goes without a group), or with
 * `merge` one object with materials per face. A material of a block that the document already has by name is used again.
 */
export function addBlock(state: DocState, block: Block, options: PlaceOptions): Placed {
  const parent = options.groupId === null ? null : resolveGroupId(state, options.groupId);
  const slots = slotsOf(block.parts);
  const unknown = Object.keys(options.materials ?? {}).filter((slot) => !slots.includes(slot));
  if (unknown.length > 0) throw new Error(`Unknown material slot ${unknown.map((s) => JSON.stringify(s)).join(', ')}; this block has ${slots.join(', ')}`);
  const materials = { ...state.materials };
  const used: Record<string, string> = {};
  for (const slot of slots) {
    const given = options.materials?.[slot];
    if (given !== undefined) {
      used[slot] = resolveMaterialId(state, given);
      continue;
    }
    const look = looks[slot] ?? { name: slot, baseColor: '#cccccc' };
    const found = Object.values(materials).find((m) => m.name === look.name);
    const material = found ?? withoutAlphaDefaults({ ...defaultMaterial, id: newId(), ...look });
    materials[material.id] = material;
    used[slot] = material.id;
  }

  // One object: every part is moved to where it stands.
  const parts: BuildPart[] = options.merge && block.parts.length > 1
    ? [{ name: options.name, smooth: block.parts.some((p) => p.smooth), solid: joinSolids(block.parts.map((p) => mapSolid(p.solid, (v) => add3(p.origin ?? [0, 0, 0], turnY(v, p.turn ?? 0))))) }]
    : block.parts;
  const grouped = parts.length > 1;
  const groupId = grouped ? newId() : parent;
  const objectName = nameAllocator(Object.values(state.objects).map((o) => o.name));
  const round = (v: number) => Math.round(v * 1e9) / 1e9 + 0;
  const objects = parts.map((part): SceneObject => {
    const ids = part.solid.slots.map((slot) => used[slot]);
    // The material most faces have is the object's own.
    const count = new Map<string, number>();
    for (const id of ids) count.set(id, (count.get(id) ?? 0) + 1);
    const main = [...count].reduce((a, b) => (b[1] > a[1] ? b : a))[0];
    return {
      id: newId(),
      name: objectName(grouped ? part.name : options.name),
      visible: true,
      transform: { position: add3(options.position, turnY(part.origin ?? [0, 0, 0], options.rotation)).map(round) as Vec3, rotation: [0, round(options.rotation + (part.turn ?? 0)), 0], scale: [1, 1, 1] },
      mesh: withFaceMaterials(part.solid.mesh, ids.map((id) => (id === main ? null : id))),
      modifiers: [],
      smooth: part.smooth === true,
      ...(part.smooth ? { autoSmooth: 30 } : {}),
      groupId,
      materialId: main,
      ...(options.meta ? { meta: options.meta } : {}),
    };
  });
  const groupName = nameAllocator(Object.values(state.groups).map((g) => g.name));
  return {
    state: {
      ...state,
      materials,
      objects: { ...state.objects, ...Object.fromEntries(objects.map((o) => [o.id, o])) },
      order: [...state.order, ...objects.map((o) => o.id)],
      ...(grouped ? { groups: { ...state.groups, [groupId!]: { id: groupId!, name: groupName(options.name), parentId: parent } }, groupOrder: [...state.groupOrder, groupId!] } : {}),
      selection: objects.map((o) => o.id),
      activeId: objects.at(-1)?.id ?? null,
      edit: null,
    },
    objects,
    groupId,
    materials: used,
  };
}

/** The result every build command gives. */
export function describeBlock(placed: Placed, block: Block, dryRun: boolean) {
  const { objects, state } = placed;
  return {
    ...(dryRun ? { dryRun: true } : { groupId: placed.groupId }),
    objects: objects.map((o) => ({ ...(dryRun ? {} : { id: o.id }), name: o.name, faces: o.mesh.faces.length })),
    materials: Object.fromEntries(Object.entries(placed.materials).map(([slot, id]) => [slot, state.materials[id].name])),
    bounds: boundsResult(state, objects.map((o) => o.id)),
    vertices: objects.reduce((n, o) => n + o.mesh.positions.length / 3, 0),
    triangles: objects.reduce((n, o) => n + o.mesh.faces.reduce((m, f) => m + f.length - 2, 0), 0),
    closed: objects.every((o) => isClosedMesh(o.mesh)),
    ...block.info,
  };
}
