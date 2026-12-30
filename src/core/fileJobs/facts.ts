// What the index of model files knows about a model besides its place on the disk.
import { metaKeys } from '../meta';
import type { DocState, Vec3 } from '../types';
import { measureShape, shownMaterialNames } from './measure';

export interface ModelFacts {
  /** Width, height, depth in metres. */
  size: Vec3;
  triangles: number;
  objects: number;
  area: number;
  materials: string[];
  /** Names of objects and groups, and metadata ("kind=chair"), each once. */
  words: string[];
  hash: string;
  shape: number[];
  radius: number;
  animated?: boolean;
  thumbnail?: string;
}

const MAX_WORDS = 60;

export function describeModel(state: DocState): ModelFacts {
  const names = [
    ...metaKeys(state, 10).flatMap(({ key, values }) => values.map((value) => `${key}=${String(value).slice(0, 60)}`)),
    ...state.groupOrder.map((id) => state.groups[id].name),
    // "Leg.001" and "Leg.002" are one word.
    ...state.order.map((id) => state.objects[id].name.replace(/[._ -]*\d+$/, '')),
  ];
  const { size, triangles, objects, area, hash, shape, radius } = measureShape(state);
  return {
    size,
    triangles,
    objects,
    area,
    materials: shownMaterialNames(state),
    words: [...new Set(names.filter((name) => name !== ''))].slice(0, MAX_WORDS),
    hash,
    shape,
    radius,
    ...(state.animation || state.clips ? { animated: true } : {}),
  };
}
