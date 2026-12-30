// Which point of the sources belongs to a point of the target: the ray casting that baking between models shares. DOM-free.
import type { Bvh } from './bvh';

export interface SourceHit {
  /** Triangle of the sources. */
  triangle: number;
  /** Barycentric weights of its corners 1 and 2. */
  u: number;
  v: number;
  /** Where the hit is along the normal: positive outside the target, negative inside. */
  along: number;
}

/**
 * Looks from p along the unit normal n, outwards and inwards up to maxDistance, for the source surface that belongs to
 * p. `positions`: the soup of `bvh`. Writes `hit`; false if there is none.
 */
export function findSource(bvh: Bvh, positions: ArrayLike<number>, px: number, py: number, pz: number, nx: number, ny: number, nz: number, maxDistance: number, hit: SourceHit): boolean {
  // A source lying exactly on the target must be found by one of the two rays.
  const tMin = -1e-7 * maxDistance;
  // Far enough to leave the surface a ray starts on.
  const skip = 1e-5 * maxDistance;
  // Of the two nearest surfaces that face the way the target does, the closer one.
  hit.triangle = -1;
  hit.along = Infinity;
  if (bvh.closest(px, py, pz, nx, ny, nz, tMin, maxDistance, true, nx, ny, nz)) {
    hit.triangle = bvh.hitTriangle;
    hit.along = bvh.hitT;
    hit.u = bvh.hitU;
    hit.v = bvh.hitV;
  }
  if (bvh.closest(px, py, pz, -nx, -ny, -nz, tMin, maxDistance, true, nx, ny, nz) && Math.abs(bvh.hitT) < Math.abs(hit.along)) {
    hit.triangle = bvh.hitTriangle;
    hit.along = -bvh.hitT;
    hit.u = bvh.hitU;
    hit.v = bvh.hitV;
  }
  if (hit.triangle === -1) return false;

  // Sources may run through each other (a bump pushed into a body): a surface inside another
  // source is not what one sees. Going outwards from the hit, leaving a solid first (through a
  // surface facing outwards) means the hit was buried, and that outer surface takes its place.
  // Meeting a surface from behind, or nothing, means the hit is the visible one.
  for (let step = 0; step < 16; step++) {
    const { along } = hit;
    if (!bvh.closest(px + nx * along, py + ny * along, pz + nz * along, nx, ny, nz, skip, maxDistance - along)) break;
    const g = bvh.hitTriangle * 9;
    const e1x = positions[g + 3] - positions[g];
    const e1y = positions[g + 4] - positions[g + 1];
    const e1z = positions[g + 5] - positions[g + 2];
    const e2x = positions[g + 6] - positions[g];
    const e2y = positions[g + 7] - positions[g + 1];
    const e2z = positions[g + 8] - positions[g + 2];
    if (!((e1y * e2z - e1z * e2y) * nx + (e1z * e2x - e1x * e2z) * ny + (e1x * e2y - e1y * e2x) * nz > 0)) break;
    hit.along += bvh.hitT;
    hit.triangle = bvh.hitTriangle;
    hit.u = bvh.hitU;
    hit.v = bvh.hitV;
  }
  return true;
}
