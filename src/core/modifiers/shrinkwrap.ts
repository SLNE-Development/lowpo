import { Bvh } from '../../bake/bvh';
import { closestPointFinder, triangleNormal, type ClosestPoint } from '../mesh/closest';
import { vertexNormals } from '../mesh/normals';
import { triangulateFace } from '../mesh/polymesh';
import type { ModifierOf, PolyMesh, Transform, Vec3 } from '../types';
import { relativeMatrix, transformMatrix, type Mat } from './boolean';
import { moved, selectionVertices } from './deform';

const IDENTITY: Transform = { position: [0, 0, 0], rotation: [0, 0, 0], scale: [1, 1, 1] };

const apply = (m: Mat, x: number, y: number, z: number): Vec3 => [
  m[0] * x + m[1] * y + m[2] * z + m[3],
  m[4] * x + m[5] * y + m[6] * z + m[7],
  m[8] * x + m[9] * y + m[10] * z + m[11],
];

/** The triangles of the target in world space, fronts outward also when a placement mirrors; 9 numbers each. */
function worldTriangles(target: PolyMesh, placements: readonly Transform[]): number[] {
  const triangles: number[] = [];
  for (const face of target.faces) triangulateFace(target, face, triangles);
  const out: number[] = [];
  for (const placement of placements) {
    const m = transformMatrix(placement);
    const mirrored = placement.scale[0] * placement.scale[1] * placement.scale[2] < 0;
    for (let i = 0; i < triangles.length; i += 3) {
      const corners = mirrored ? [triangles[i], triangles[i + 2], triangles[i + 1]] : [triangles[i], triangles[i + 1], triangles[i + 2]];
      for (const v of corners) out.push(...apply(m, target.positions[v * 3], target.positions[v * 3 + 1], target.positions[v * 3 + 2]));
    }
  }
  return out;
}

// The search trees of a target, as long as its mesh and places stay the same: a drag of the wrapped object asks again and again.
const trees = new WeakMap<PolyMesh, { key: string; triangles: number[]; find: (p: Vec3, max?: number) => ClosestPoint | null; bvh: Bvh }>();

function treesOf(target: PolyMesh, placements: readonly Transform[]) {
  const key = JSON.stringify(placements.map((t) => [t.position, t.rotation, t.scale]));
  let entry = trees.get(target);
  if (!entry || entry.key !== key) {
    const triangles = worldTriangles(target, placements);
    entry = { key, triangles, find: closestPointFinder(triangles), bvh: new Bvh(triangles) };
    trees.set(target, entry);
  }
  return entry;
}

/** Lays the mesh of an object with `transform` onto another surface. All distances are world meters. */
export function shrinkwrap(mesh: PolyMesh, transform: Transform, target: PolyMesh, placements: readonly Transform[], m: Omit<ModifierOf<'shrinkwrap'>, 'id' | 'enabled' | 'type' | 'targetId'>): PolyMesh {
  if (target.faces.length === 0) throw new Error('The target has no faces');
  const back = relativeMatrix(IDENTITY, transform);
  if (!back) throw new Error('The object has a scale of zero');
  const only = selectionVertices(mesh, m.selection);
  const { triangles, find, bvh } = treesOf(target, placements);
  const forth = transformMatrix(transform);
  const limit = m.maxDistance ?? Infinity;
  const count = mesh.positions.length / 3;
  const world: Vec3[] = [];
  for (let v = 0; v < count; v++) world.push(apply(forth, mesh.positions[v * 3], mesh.positions[v * 3 + 1], mesh.positions[v * 3 + 2]));

  let direction: Vec3 = [0, 0, 0];
  let front = 0;
  if (m.projection === 'direction') {
    const length = Math.hypot(...m.direction);
    if (!(length > 0)) throw new Error('direction must not be [0, 0, 0]');
    // Along the axes of the object: it turns with it.
    const turned = apply(transformMatrix({ ...IDENTITY, rotation: transform.rotation }), ...m.direction);
    direction = [turned[0] / length, turned[1] / length, turned[2] / length];
    front = -Infinity;
    world.forEach((p, v) => {
      if (!only || only.has(v)) front = Math.max(front, p[0] * direction[0] + p[1] * direction[1] + p[2] * direction[2]);
    });
  }
  let normals: Float64Array | null = null;
  if (m.projection === 'normal') normals = vertexNormals({ positions: world.flat(), faces: transform.scale[0] * transform.scale[1] * transform.scale[2] < 0 ? mesh.faces.map((f) => [...f].reverse()) : mesh.faces });

  /** Signed way along `d` to the nearest front of the target, either way; without one to its nearest back. */
  const cast = (p: Vec3, d: Vec3): number | null => {
    let best: number | null = null;
    for (const facing of [true, false]) {
      for (const sign of [1, -1]) {
        if (bvh.closest(p[0], p[1], p[2], d[0] * sign, d[1] * sign, d[2] * sign, 0, limit === Infinity ? 1e30 : limit, facing, -d[0], -d[1], -d[2]) && (best === null || bvh.hitT < Math.abs(best))) best = bvh.hitT * sign;
      }
      if (best !== null) return best;
    }
    return null;
  };

  const positions = [...mesh.positions];
  for (let v = 0; v < count; v++) {
    if (only && !only.has(v)) continue;
    const p = world[v];
    let to: Vec3 | null = null;
    if (m.projection === 'direction') {
      const way = cast(p, direction);
      if (way !== null) {
        const depth = m.keepDepth ? front - (p[0] * direction[0] + p[1] * direction[1] + p[2] * direction[2]) : 0;
        const by = way - m.distance - depth;
        to = [p[0] + direction[0] * by, p[1] + direction[1] * by, p[2] + direction[2] * by];
      }
    } else if (normals) {
      const n: Vec3 = [normals[v * 3], normals[v * 3 + 1], normals[v * 3 + 2]];
      if (Math.hypot(...n) > 0) {
        // The hit nearest along the normal; the distance is kept on the outside of the surface that was hit.
        let hit: { way: number; triangle: number } | null = null;
        for (const sign of [1, -1]) {
          if (bvh.closest(p[0], p[1], p[2], n[0] * sign, n[1] * sign, n[2] * sign, 0, limit === Infinity ? 1e30 : limit) && (!hit || bvh.hitT < Math.abs(hit.way))) hit = { way: bvh.hitT * sign, triangle: bvh.hitTriangle };
        }
        if (hit) {
          const out = triangleNormal(triangles, hit.triangle);
          to = [0, 1, 2].map((a) => p[a] + n[a] * hit!.way + out[a] * m.distance) as unknown as Vec3;
        }
      }
    } else {
      const hit = find(p, limit);
      if (hit) {
        // Outside, the straight way back to the vertex is the smooth choice at edges; inside, the surface's own normal.
        const away: Vec3 = [p[0] - hit.point[0], p[1] - hit.point[1], p[2] - hit.point[2]];
        const outside = hit.distance > 1e-9 && away[0] * hit.normal[0] + away[1] * hit.normal[1] + away[2] * hit.normal[2] > 0;
        const out = outside ? away.map((a) => a / hit.distance) : hit.normal;
        to = [0, 1, 2].map((a) => hit.point[a] + out[a] * m.distance) as unknown as Vec3;
      }
    }
    if (to) positions.splice(v * 3, 3, ...apply(back, ...to));
  }
  return moved(mesh, positions);
}
