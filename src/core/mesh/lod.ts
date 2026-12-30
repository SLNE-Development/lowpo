// Levels of detail of a model that may consist of several meshes: pure, so that it can run in a worker. DOM-free.
import type { PolyMesh, Vec3 } from '../types';
import { pickFaces } from './faceMaterials';
import { decimate, looseParts, triangleCount } from './decimate';
import { oneSidedDeviation, surfaceOf } from './nearest';

export interface LodSource {
  mesh: PolyMesh;
  /** Size of a unit of the mesh in meters, per axis (never negative). */
  scale: Vec3;
}

export interface LodGoal {
  /** Triangles of all meshes together. */
  triangles?: number;
  /** Share of the triangles that stays (0-1). */
  ratio?: number;
  /** Largest distance to the original in meters. */
  maxError?: number;
  /** Connected parts with a smaller bounding box diagonal (meters) are left out; default: from the goal, 0: none. */
  minPart?: number;
}

export interface LodLevel {
  /** One per source; null: it is left out as a whole. */
  meshes: (PolyMesh | null)[];
  before: number;
  triangles: number;
  /** Whether the number of triangles was reached. */
  reached: boolean;
  /** Largest and mean distance in meters between the level and what it keeps of the original. */
  deviation: number;
  meanDeviation: number;
  parts: number;
  droppedParts: number;
  /** Diagonal in meters of the largest part that was left out. */
  largestDropped: number;
}

const scaled = (mesh: PolyMesh, [x, y, z]: Vec3): PolyMesh => {
  if (x === 1 && y === 1 && z === 1) return mesh;
  const f = [x, y, z];
  return { ...mesh, positions: mesh.positions.map((v, i) => v * f[i % 3]) };
};

const unscaled = (mesh: PolyMesh, scale: Vec3): PolyMesh => scaled(mesh, scale.map((v) => 1 / (v || 1)) as unknown as Vec3);

interface Part {
  source: number;
  faces: number[];
  size: number;
}

function partsOf(mesh: PolyMesh, source: number): Part[] {
  return looseParts(mesh).map((faces) => {
    const lo = [Infinity, Infinity, Infinity];
    const hi = [-Infinity, -Infinity, -Infinity];
    for (const f of faces) {
      for (const v of mesh.faces[f]) {
        for (let a = 0; a < 3; a++) {
          lo[a] = Math.min(lo[a], mesh.positions[v * 3 + a]);
          hi[a] = Math.max(hi[a], mesh.positions[v * 3 + a]);
        }
      }
    }
    return { source, faces, size: Math.hypot(hi[0] - lo[0], hi[1] - lo[1], hi[2] - lo[2]) };
  });
}

/** Parts below this many meters are left out when the caller names no size: twice the allowed deviation, or a share of the model that grows as fewer triangles stay. */
export function defaultPartSize(goal: LodGoal, before: number, diagonal: number): number {
  if (goal.maxError !== undefined) return goal.maxError * 2;
  const ratio = Math.min(goal.ratio ?? 1, (goal.triangles ?? before) / Math.max(1, before));
  return ratio >= 1 ? 0 : (diagonal * 0.004) / Math.sqrt(Math.max(ratio, 1e-4));
}

/** One level of detail per goal, each made from the original. `diagonal`: size of the whole model in meters. */
export function buildLods(sources: readonly LodSource[], goals: readonly LodGoal[], diagonal: number): LodLevel[] {
  const world = sources.map(({ mesh, scale }) => scaled(mesh, scale));
  const parts = world.flatMap(partsOf);
  const largest = Math.max(0, ...parts.map((p) => p.size));
  const before = world.reduce((n, mesh) => n + triangleCount(mesh), 0);
  return goals.map((goal) => {
    // The largest part always stays, so no level is empty.
    const size = Math.min(goal.minPart ?? defaultPartSize(goal, before, diagonal), largest);
    const kept: PolyMesh[] = [];
    let droppedParts = 0;
    let largestDropped = 0;
    const present = world.map((mesh, source) => {
      const mine = parts.filter((p) => p.source === source);
      const stay = mine.filter((p) => p.size >= size);
      for (const p of mine) {
        if (p.size >= size) continue;
        droppedParts++;
        largestDropped = Math.max(largestDropped, p.size);
      }
      if (stay.length === 0) return null;
      const next = stay.length === mine.length ? mesh : pickFaces(mesh, stay.flatMap((p) => p.faces).sort((a, b) => a - b));
      kept.push(next);
      return next;
    });

    const counts = kept.map(triangleCount);
    const available = counts.reduce((a, b) => a + b, 0);
    const wanted = goal.triangles === undefined && goal.ratio === undefined ? undefined : Math.round(Math.min(goal.triangles ?? Infinity, before * (goal.ratio ?? Infinity)));
    let goals = wanted === undefined ? undefined : counts.map((n) => Math.min(n, (wanted * n) / Math.max(1, available)));
    const run = (mesh: PolyMesh, n: number) => decimate(mesh, { maxError: goal.maxError, ...(goals ? { triangles: Math.floor(goals[n]) } : {}) }).mesh;
    let done = kept.map(run);
    // A mesh that cannot get as small as its share (its outline needs more) leaves less for the others.
    for (let round = 0; round < 3 && goals && goal.maxError === undefined && kept.length > 1; round++) {
      const now = done.map(triangleCount);
      const excess = now.reduce((a, b) => a + b, 0) - wanted!;
      if (excess <= Math.max(1, wanted! * 0.02)) break;
      const give = now.map((n, i) => (n <= goals![i] ? n : 0));
      const sum = give.reduce((a, b) => a + b, 0);
      if (sum === 0) break;
      const previous = goals;
      goals = previous.map((n, i) => (give[i] > 0 ? Math.max(0, give[i] - (excess * give[i]) / sum) : n));
      const next = goals;
      done = done.map((mesh, i) => (next[i] === previous[i] ? mesh : run(kept[i], i)));
    }

    let deviation = 0;
    let sum = 0;
    kept.forEach((mesh, i) => {
      if (done[i] === mesh) return;
      const there = oneSidedDeviation(mesh, surfaceOf(done[i]));
      const back = oneSidedDeviation(done[i], surfaceOf(mesh));
      deviation = Math.max(deviation, there.max, back.max);
      sum += Math.max(there.mean, back.mean) * counts[i];
    });
    let at = 0;
    const meshes = present.map((mesh, i) => {
      if (!mesh) return null;
      const result = done[at++];
      return result === world[i] ? sources[i].mesh : unscaled(result, sources[i].scale);
    });
    const triangles = done.reduce((n, mesh) => n + triangleCount(mesh), 0);
    return {
      meshes,
      before,
      triangles,
      reached: wanted === undefined || triangles <= Math.max(wanted, 1),
      deviation,
      meanDeviation: available > 0 ? sum / available : 0,
      parts: parts.length,
      droppedParts,
      largestDropped,
    };
  });
}
