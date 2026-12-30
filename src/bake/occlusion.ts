// How open the surroundings of a surface point are: the ray casting of ambient occlusion, for texels and for vertices. DOM-free.
import type { Bvh } from './bvh';
import { cosineDirection, hash32 } from './sampling';

const local = new Float64Array(3);

/**
 * The share (0..1) of rays from the point p that hit nothing within `distance`. n: the unit normal the cosine-weighted
 * hemisphere stands on; g: the unit normal of the actual face. `points`: a Hammersley set; `index` shifts it per point.
 */
export function openness(
  bvh: Bvh,
  points: Float64Array,
  px: number,
  py: number,
  pz: number,
  nx: number,
  ny: number,
  nz: number,
  gx: number,
  gy: number,
  gz: number,
  distance: number,
  index: number,
): number {
  // Any two unit vectors perpendicular to the normal.
  let tx: number;
  let ty: number;
  let tz: number;
  if (Math.abs(nx) > 0.9) {
    // normal x (0, 1, 0)
    tx = -nz;
    ty = 0;
    tz = nx;
  } else {
    // normal x (1, 0, 0)
    tx = 0;
    ty = nz;
    tz = -ny;
  }
  const tl = Math.hypot(tx, ty, tz);
  tx /= tl;
  ty /= tl;
  tz /= tl;
  const bx = ny * tz - nz * ty;
  const by = nz * tx - nx * tz;
  const bz = nx * ty - ny * tx;

  // The same well-spread sample set for every point, shifted by an offset of its own (Cranley–Patterson).
  const h = hash32(index);
  const shift1 = h / 4294967296;
  const shift2 = hash32(h) / 4294967296;
  const samples = points.length / 2;
  let counted = 0;
  let occluded = 0;
  for (let i = 0; i < samples; i++) {
    let u1 = points[i * 2] + shift1;
    let u2 = points[i * 2 + 1] + shift2;
    if (u1 >= 1) u1 -= 1;
    if (u2 >= 1) u2 -= 1;
    cosineDirection(u1, u2, local);
    const dx = tx * local[0] + bx * local[1] + nx * local[2];
    const dy = ty * local[0] + by * local[1] + ny * local[2];
    const dz = tz * local[0] + bz * local[1] + nz * local[2];
    // Directions below the actual triangle would only hit the triangle's own neighbourhood
    // (the facets of a smooth low-poly object); they are left out instead of counted as dark.
    if (!(dx * gx + dy * gy + dz * gz > 1e-4)) continue;
    counted++;
    if (bvh.occluded(px, py, pz, dx, dy, dz, 0, distance)) occluded++;
  }
  return counted > 0 ? 1 - occluded / counted : 1;
}
