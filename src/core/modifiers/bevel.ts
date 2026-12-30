import { bevelEdges } from '../mesh/ops/bevel';
import { carried } from '../mesh/ops/types';
import { sharpEdges } from '../mesh/angles';
import type { PolyMesh } from '../types';

/** Bevels every edge between two faces that meet at a sharper angle than `angle` degrees. A mesh without such an edge comes back as it is. */
export function bevelByAngle(mesh: PolyMesh, width: number, segments: number, angle: number): PolyMesh {
  if (width === 0) return mesh;
  const edges = sharpEdges(mesh, angle);
  return edges.length === 0 ? mesh : carried(mesh, bevelEdges(mesh, edges, width, segments));
}
