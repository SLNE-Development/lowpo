// Where the pictures of a model are taken from: the presets always the same way for the same box, and a player's eyes
// in front of it and in its rooms. DOM-free.
import { Bvh } from '../../bake/bvh';
import type { Bounds } from '../bounds';
import { cameraBasis, fitDistance, presetDirections } from '../screenshotViews';
import type { ScreenshotCamera, Vec3 } from '../types';
import type { SnapshotView } from './service';
import type { ModelSoup } from './soup';

export type Camera = Required<ScreenshotCamera>;
export interface NamedCamera {
  name: string;
  camera: Camera;
}

export const EYE_HEIGHT = 1.62;
const PRESET_FOV = 40;
const EYE_FOV = 60;
const INSIDE_FOV = 75;

const round3 = (v: readonly number[]): Vec3 => v.map((c) => Math.round(c * 1e4) / 1e4) as Vec3;

export function boxPoints(b: Bounds): Vec3[] {
  const out: Vec3[] = [];
  for (const x of [b.min[0], b.max[0]]) for (const y of [b.min[1], b.max[1]]) for (const z of [b.min[2], b.max[2]]) out.push([x, y, z]);
  return out;
}

/** Pixel position of a world point, also outside the picture; null behind the camera. */
export function projectPoint(point: Vec3, camera: Camera, width: number, height: number): [number, number] | null {
  const { back, right, up } = cameraBasis(camera.position, camera.target);
  const d = point.map((v, i) => v - camera.position[i]);
  const along = (axis: Vec3) => d[0] * axis[0] + d[1] * axis[1] + d[2] * axis[2];
  const depth = -along(back);
  if (depth <= 1e-6) return null;
  const scale = height / 2 / Math.tan((camera.fov * Math.PI) / 360) / depth;
  return [width / 2 + along(right) * scale, height / 2 - along(up) * scale];
}

export function framed(bounds: Bounds, direction: Vec3, fov: number, aspect: number): Camera {
  const centre = bounds.min.map((v, i) => (v + bounds.max[i]) / 2) as Vec3;
  const length = Math.hypot(...direction);
  const distance = fitDistance(boxPoints(bounds), centre, direction, fov, aspect);
  return { position: round3(centre.map((v, i) => v + (direction[i] / length) * distance)), target: round3(centre), fov };
}

/** Somebody in front of the model (+Z), as far back as it takes to see all of it, looking up at tall things. */
export function eyeCamera(bounds: Bounds, eyeHeight: number, aspect: number): Camera {
  const centre = bounds.min.map((v, i) => (v + bounds.max[i]) / 2) as Vec3;
  const eye = bounds.min[1] + eyeHeight;
  const points = boxPoints(bounds);
  let camera: Camera = { position: centre, target: centre, fov: EYE_FOV };
  for (let distance = 1.5; distance < 1e5; distance *= 1.08) {
    // Heads stay level until something is tall or lies on the ground.
    const reach = Math.tan((25 * Math.PI) / 180) * (distance + (bounds.max[2] - bounds.min[2]) / 2);
    const look = Math.min(eye + reach, Math.max(eye - reach, centre[1]));
    camera = { position: round3([centre[0], eye, bounds.max[2] + distance]), target: round3([centre[0], look, centre[2]]), fov: EYE_FOV };
    if (points.every((p) => {
      const at = projectPoint(p, camera, aspect, 1);
      return at !== null && at[0] >= aspect * 0.04 && at[0] <= aspect * 0.96 && at[1] >= 0.04 && at[1] <= 0.96;
    })) break;
  }
  return camera;
}

/** Room for a person: this wide to every side, and this much air above the eyes. */
const CLEARANCE = 0.3;
const HEADROOM = 0.15;
/** Directions looked into around a spot. */
const AROUND = 32;

interface Spot {
  eye: Vec3;
  /** Free distance per direction. */
  free: Float64Array;
  /** Share of directions (level and up) that end at the model. */
  enclosed: number;
  /** Free floor area around it, a measure of the room's size. */
  size: number;
}

/**
 * Places inside the model where a person can stand, the biggest rooms first, none in sight of an earlier one: on a
 * surface that faces up, with room for the head, walls most of the way round and a roof. Each camera stands with its
 * back to a wall and looks along the longest free line.
 */
export function insideCameras(soup: ModelSoup, eyeHeight: number, count: number): Camera[] {
  const bounds = soup.bounds;
  if (!bounds) return [];
  const bvh = new Bvh(soup.positions);
  const [w, h, d] = bounds.max.map((v, i) => v - bounds.min[i]);
  const far = Math.hypot(w, h, d) * 2;
  const cast = (o: Vec3, dir: Vec3, limit = far) => (bvh.closest(o[0], o[1], o[2], dir[0], dir[1], dir[2], 1e-4, limit) ? bvh.hitT : Infinity);
  const step = Math.max(0.4, Math.max(w, d) / 48);
  const nx = Math.max(1, Math.floor(w / step));
  const nz = Math.max(1, Math.floor(d / step));
  const level = Array.from({ length: AROUND }, (_, i): Vec3 => [Math.sin((i / AROUND) * Math.PI * 2), 0, Math.cos((i / AROUND) * Math.PI * 2)]);

  const spots: Spot[] = [];
  for (let ix = 0; ix < nx; ix++) {
    for (let iz = 0; iz < nz; iz++) {
      const x = bounds.min[0] + ((ix + 0.5) / nx) * w;
      const z = bounds.min[2] + ((iz + 0.5) / nz) * d;
      // Down through the whole model: every surface with enough air above it is a floor.
      let top = bounds.max[1] + 1;
      let above = Infinity;
      for (let guard = 0; guard < 200; guard++) {
        const t = cast([x, top, z], [0, -1, 0]);
        const floor = t === Infinity ? null : top - t;
        if (floor === null) break;
        const up = bvh.hitTriangle;
        const air = above - floor;
        above = floor;
        top = floor - 1e-3;
        // Open to the sky is outside; so is a surface that is a wall or a ceiling.
        if (air === Infinity || air < eyeHeight + HEADROOM || !looksUp(soup, up)) continue;
        const eye: Vec3 = [x, floor + eyeHeight, z];
        const free = new Float64Array(AROUND);
        let hits = 0;
        let size = 0;
        let clear = true;
        for (let i = 0; i < AROUND && clear; i++) {
          free[i] = cast(eye, level[i]);
          // Things below the eyes are in the way as well.
          const knee = cast([x, floor + 0.5, z], level[i], CLEARANCE);
          if (free[i] < CLEARANCE || knee < CLEARANCE) clear = false;
          if (free[i] < Infinity) hits++;
          // What can be seen through a window or a door does not make the room bigger.
          if (free[i] < Infinity) size += free[i] ** 2;
        }
        if (!clear) continue;
        // Up at 45 degrees too: a roof on posts is not a room.
        let roof = 0;
        for (let i = 0; i < AROUND; i += 4) if (cast(eye, [level[i][0] * Math.SQRT1_2, Math.SQRT1_2, level[i][2] * Math.SQRT1_2]) < Infinity) roof++;
        const enclosed = (hits / AROUND + roof / (AROUND / 4)) / 2;
        if (hits / AROUND < 0.6 || roof < AROUND / 8) continue;
        spots.push({ eye, free, enclosed, size });
      }
    }
  }
  // Large rooms first, badly closed ones later; equal ones by position.
  spots.sort((a, b) => b.size * b.enclosed ** 3 - a.size * a.enclosed ** 3 || a.eye[1] - b.eye[1] || a.eye[0] - b.eye[0] || a.eye[2] - b.eye[2]);
  const taken: Spot[] = [];
  for (const spot of spots) {
    if (taken.length >= count) break;
    const seen = taken.some((other) => {
      const to = spot.eye.map((v, i) => v - other.eye[i]) as Vec3;
      const length = Math.hypot(...to);
      return length < 1e-6 || cast(other.eye, to.map((v) => v / length) as Vec3, length) === Infinity;
    });
    if (!seen) taken.push(spot);
  }

  return taken.map(({ eye, free }) => {
    let best = { score: -1, position: eye, look: level[0] };
    for (let i = 0; i < AROUND; i++) {
      // Up to the wall behind, so that as much of the room as possible is in front; never out through an opening.
      const behind = free[(i + AROUND / 2) % AROUND];
      const room = behind === Infinity ? 0 : Math.max(0, behind - CLEARANCE);
      for (const back of new Set([0, room / 2, room])) {
        const position = eye.map((v, k) => v - level[i][k] * back) as Vec3;
        // What is seen across the picture: the open door in it shows nothing of the room, a wall close by hides it.
        let score = 0;
        for (let k = -3; k <= 3; k++) {
          const reach = cast(position, level[(i + k + AROUND) % AROUND]);
          if (reach < Infinity) score += Math.min(reach, 1.5) * 4 + reach;
        }
        if (score > best.score + 1e-9) best = { score, position, look: level[i] };
      }
    }
    const { position, look } = best;
    const target = position.map((v, i) => v + look[i] * 3) as Vec3;
    target[1] -= 0.25;
    return { position: round3(position), target: round3(target), fov: INSIDE_FOV };
  });
}

function looksUp(soup: ModelSoup, t: number): boolean {
  const p = soup.positions;
  const i = t * 9;
  const ny = (p[i + 5] - p[i + 2]) * (p[i + 6] - p[i]) - (p[i + 3] - p[i]) * (p[i + 8] - p[i + 2]);
  const nx = (p[i + 4] - p[i + 1]) * (p[i + 8] - p[i + 2]) - (p[i + 5] - p[i + 2]) * (p[i + 7] - p[i + 1]);
  const nz = (p[i + 3] - p[i]) * (p[i + 7] - p[i + 1]) - (p[i + 4] - p[i + 1]) * (p[i + 6] - p[i]);
  return ny > 0.7 * Math.hypot(nx, ny, nz);
}

export interface CameraOptions {
  /** What the presets frame. */
  bounds: Bounds;
  aspect: number;
  fov?: number;
  eyeHeight?: number;
  insideViews?: number;
}

/** The cameras of the views asked for, in order; `inside` may give several or none (then a warning). */
export function resolveViews(views: readonly SnapshotView[], soup: ModelSoup, options: CameraOptions): { cameras: NamedCamera[]; warnings: string[] } {
  const cameras: NamedCamera[] = [];
  const warnings: string[] = [];
  const eyeHeight = options.eyeHeight ?? EYE_HEIGHT;
  let custom = 0;
  for (const view of views) {
    if (typeof view === 'object') {
      custom++;
      cameras.push({ name: view.name ?? (custom > 1 ? `camera ${custom}` : 'camera'), camera: { position: view.position, target: view.target, fov: view.fov ?? options.fov ?? PRESET_FOV } });
    } else if (view === 'eye') cameras.push({ name: 'eye', camera: eyeCamera(options.bounds, eyeHeight, options.aspect) });
    else if (view === 'inside') {
      const found = insideCameras(soup, eyeHeight, options.insideViews ?? 1);
      if (found.length === 0) warnings.push('inside: there is no room in the model where a person could stand (a floor, a roof and walls most of the way round).');
      found.forEach((camera, i) => cameras.push({ name: found.length > 1 ? `inside ${i + 1}` : 'inside', camera }));
    } else cameras.push({ name: view, camera: framed(options.bounds, presetDirections[view], options.fov ?? PRESET_FOV, options.aspect) });
  }
  return { cameras, warnings };
}

/** `count` cameras once around the box, `elevation` degrees above it, all at the same distance. */
export function orbitCameras(bounds: Bounds, count: number, elevation: number, aspect: number, fov = PRESET_FOV): Camera[] {
  const pitch = (elevation * Math.PI) / 180;
  const directions = Array.from({ length: count }, (_, i): Vec3 => {
    const angle = (i / count) * Math.PI * 2;
    return [Math.sin(angle) * Math.cos(pitch), Math.sin(pitch), Math.cos(angle) * Math.cos(pitch)];
  });
  const centre = bounds.min.map((v, i) => (v + bounds.max[i]) / 2) as Vec3;
  const points = boxPoints(bounds);
  const distance = Math.max(...directions.map((direction) => fitDistance(points, centre, direction, fov, aspect)));
  return directions.map((direction) => ({ position: round3(centre.map((v, i) => v + direction[i] * distance)), target: round3(centre), fov }));
}
