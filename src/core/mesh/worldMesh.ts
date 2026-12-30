// Working on the mesh of an object in world space, and back again without moving what was left alone. DOM-free.
import type { PolyMesh, Transform } from '../types';
import { relativeMatrix, transformMatrix, type Mat } from '../modifiers/boolean';
import { flipFaces } from './ops/flip';
import { carried } from './ops/types';

const UNIT: Transform = { position: [0, 0, 0], rotation: [0, 0, 0], scale: [1, 1, 1] };

const apply = (m: Mat, p: readonly number[], i: number, r: number) => m[r * 4] * p[i] + m[r * 4 + 1] * p[i + 1] + m[r * 4 + 2] * p[i + 2] + m[r * 4 + 3];

export const mirrors = (t: Transform): boolean => t.scale[0] * t.scale[1] * t.scale[2] < 0;

const flipAll = (mesh: PolyMesh): PolyMesh => carried(mesh, flipFaces(mesh, mesh.faces.map((_, f) => f)));

/** The mesh with every point through the matrix; `flip` turns the faces around (mirroring matrices). */
export function throughMatrix(mesh: PolyMesh, m: Mat, flip: boolean): PolyMesh {
  const p = mesh.positions;
  const positions = new Array<number>(p.length);
  for (let i = 0; i < p.length; i += 3) for (let r = 0; r < 3; r++) positions[i + r] = apply(m, p, i, r) + 0;
  const moved = { ...mesh, positions };
  return flip ? flipAll(moved) : moved;
}

/**
 * The mesh in world space with its faces outwards, and the way back. Vertices that end where they began get their
 * very old coordinates back, so that a change of one corner does not touch the digits of the others.
 */
export function inWorld(mesh: PolyMesh, transform: Transform): { mesh: PolyMesh; back: (changed: PolyMesh) => PolyMesh } {
  const inverse = relativeMatrix(UNIT, transform);
  if (!inverse) throw new Error('The object has a scale of 0, so its mesh has no place in the world');
  const flip = mirrors(transform);
  const world = throughMatrix(mesh, transformMatrix(transform), flip);
  return {
    mesh: world,
    back(changed) {
      const old = new Map<string, number>();
      for (let i = 0; i < world.positions.length; i += 3) old.set(world.positions.slice(i, i + 3).join(), i);
      const p = changed.positions;
      const positions = new Array<number>(p.length);
      for (let i = 0; i < p.length; i += 3) {
        const at = old.get(p.slice(i, i + 3).join());
        // Rounded to a nanometre, as every bake: 0 and not 6e-17.
        for (let r = 0; r < 3; r++) positions[i + r] = at !== undefined ? mesh.positions[at + r] : Math.round(apply(inverse, p, i, r) * 1e9) / 1e9 + 0;
      }
      const local = { ...changed, positions };
      return flip ? flipAll(local) : local;
    },
  };
}
