// The angle at which the two faces of an edge meet. DOM-free.
import type { Edge, PolyMesh, Vec3 } from '../types';
import { faceNormals } from './ops/util';
import { edgeFaces } from './topology';

/** Degrees between two unit normals: 0 = in one plane, 90 = the edge of a cube. */
export function normalAngle(a: Vec3, b: Vec3): number {
  const cos = a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
  const cross = Math.hypot(a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]);
  // atan2 stays exact where acos loses half its digits (nearly equal normals).
  return (Math.atan2(cross, cos) * 180) / Math.PI;
}

export interface EdgeAngle {
  readonly edge: Edge;
  readonly faces: readonly [number, number];
  readonly angle: number;
}

/** Every edge between exactly two faces, with the angle between their normals. */
export function edgeAngles(mesh: PolyMesh): EdgeAngle[] {
  const normals = faceNormals(mesh);
  const out: EdgeAngle[] = [];
  for (const [key, faces] of edgeFaces(mesh)) {
    if (faces.length !== 2 || faces[0] === faces[1]) continue;
    const at = key.indexOf(':');
    out.push({ edge: [Number(key.slice(0, at)), Number(key.slice(at + 1))], faces: [faces[0], faces[1]], angle: normalAngle(normals[faces[0]], normals[faces[1]]) });
  }
  return out;
}

/** The edges whose two faces meet at a sharper angle than `angle` degrees. */
export const sharpEdges = (mesh: PolyMesh, angle: number): Edge[] => edgeAngles(mesh).flatMap((e) => (e.angle > angle + 1e-6 ? [e.edge] : []));
