// Flicker test: the same view from cameras a hair apart. Where two faces lie in one plane the depth buffer cannot
// tell which is in front, so a movement that small changes which one is seen. DOM-free.
import { depthResolution } from '../clipPlanes';
import { cameraBasis } from '../screenshotViews';
import type { Finding, FindingPart, Severity } from '../check/finding';
import type { Vec3 } from '../types';
import type { Camera } from './cameras';
import type { IdPicture } from './service';
import { areaVector, boundsOf, type ModelSoup } from './soup';

export interface FlickerPlace {
  view: string;
  camera: Camera;
  /** Pixels that changed between the pictures, and those of them where the colour changes visibly. */
  pixels: number;
  visible: number;
  /** m² that these pixels cover on the surface. */
  area: number;
  position: Vec3;
  /** Triangles of the soup that fight, ascending. */
  triangles: number[];
  a: FindingPart;
  b: FindingPart;
  key: string;
}

export interface DepthRange {
  near: number;
  far: number;
}

/** The camera and eight copies of it: right, left, up and down by `pixels` of the picture at its target, then a little further. */
export function shiftedCameras(camera: Camera, height: number, pixels = 0.12): Camera[] {
  const { right, up } = cameraBasis(camera.position, camera.target);
  const distance = Math.hypot(...camera.position.map((v, i) => v - camera.target[i]));
  const step = (pixels * 2 * Math.tan((camera.fov * Math.PI) / 360) * distance) / height;
  const moved = (axis: Vec3, sign: number): Camera => {
    const by = (v: Vec3) => v.map((c, i) => c + axis[i] * step * sign) as Vec3;
    return { position: by(camera.position), target: by(camera.target), fov: camera.fov };
  };
  // Whether a pixel flips is down to rounding: more small movements catch more of a flickering face.
  return [camera, ...[1, 2.6].flatMap((far) => [moved(right, far), moved(right, -far), moved(up, far), moved(up, -far)])];
}

/** Colours further apart than this in a channel (0..255) are seen as flicker. */
const VISIBLE_STEP = 10;

/** Compares the first picture with the others (see `shiftedCameras`) and gathers the changed pixels into places. */
export function flickerPlaces(soup: ModelSoup, view: string, camera: Camera, width: number, height: number, pictures: readonly IdPicture[], depth: DepthRange): FlickerPlace[] {
  const [base, ...others] = pictures;
  const { back, right, up } = cameraBasis(camera.position, camera.target);
  const scale = (2 * Math.tan((camera.fov * Math.PI) / 360)) / height;
  const forward = back.map((v) => -v) as Vec3;

  /** Distance along the view direction at which the ray through a pixel meets triangle `t`, or null when it misses it. */
  const rayDepth = (x: number, y: number, t: number): { z: number; cos: number } | null => {
    const sx = (x + 0.5 - width / 2) * scale;
    const sy = (height / 2 - y - 0.5) * scale;
    const d = forward.map((v, i) => v + right[i] * sx + up[i] * sy) as Vec3;
    const n = areaVector(soup.positions, t);
    const facing = n[0] * d[0] + n[1] * d[1] + n[2] * d[2];
    if (Math.abs(facing) < 1e-12) return null;
    const p = soup.positions;
    const i = t * 9;
    const o = camera.position;
    const z = (n[0] * (p[i] - o[0]) + n[1] * (p[i + 1] - o[1]) + n[2] * (p[i + 2] - o[2])) / facing;
    const hit = o.map((v, k) => v + d[k] * z);
    const size = n[0] ** 2 + n[1] ** 2 + n[2] ** 2;
    for (let c = 0; c < 3; c++) {
      const a = i + c * 3;
      const b = i + ((c + 1) % 3) * 3;
      const e = [p[b] - p[a], p[b + 1] - p[a + 1], p[b + 2] - p[a + 2]];
      const h = [hit[0] - p[a], hit[1] - p[a + 1], hit[2] - p[a + 2]];
      const inside = (e[1] * h[2] - e[2] * h[1]) * n[0] + (e[2] * h[0] - e[0] * h[2]) * n[1] + (e[0] * h[1] - e[1] * h[0]) * n[2];
      if (inside < 1e-6 * size) return null;
    }
    return { z, cos: Math.abs(facing) / Math.sqrt(size) / Math.hypot(...d) };
  };

  interface Pixel {
    a: number;
    b: number;
    z: number;
    area: number;
    visible: boolean;
    key: string;
  }
  const changed = new Map<number, Pixel>();
  for (const other of others) {
    for (let i = 0; i < base.ids.length; i++) {
      if (base.ids[i] === other.ids[i] || base.ids[i] === 0 || other.ids[i] === 0) continue;
      const known = changed.get(i);
      if (known?.visible) continue;
      const a = base.ids[i] - 1;
      const b = other.ids[i] - 1;
      const at = rayDepth(i % width, Math.floor(i / width), a);
      const from = at && rayDepth(i % width, Math.floor(i / width), b);
      // Outlines move with the camera as well; only faces at one depth fight.
      if (!at || !from || Math.abs(at.z - from.z) > 4 * depthResolution(at.z, depth, false) + 1e-5) continue;
      const visible = [0, 1, 2].some((c) => Math.abs(base.colors[i * 4 + c] - other.colors[i * 4 + c]) > VISIBLE_STEP);
      const pair = [a, b].map((t) => `${soup.object[t]}:${soup.surface[t]}`).sort();
      changed.set(i, { a, b, z: at.z, area: (at.z * scale) ** 2 / Math.max(0.05, at.cos), visible, key: pair.join('|') });
    }
  }

  const places: FlickerPlace[] = [];
  const done = new Set<number>();
  for (const [start, first] of changed) {
    if (done.has(start)) continue;
    done.add(start);
    const queue = [start];
    for (let q = 0; q < queue.length; q++) {
      const x = queue[q] % width;
      const y = Math.floor(queue[q] / width);
      for (let dy = -4; dy <= 4; dy++) {
        for (let dx = -4; dx <= 4; dx++) {
          const [nx, ny] = [x + dx, y + dy];
          if (nx < 0 || ny < 0 || nx >= width || ny >= height) continue;
          const n = ny * width + nx;
          if (done.has(n) || changed.get(n)?.key !== first.key) continue;
          done.add(n);
          queue.push(n);
        }
      }
    }
    const triangles = new Set<number>();
    const sum = [0, 0, 0];
    let area = 0;
    let visible = 0;
    for (const i of queue) {
      const pixel = changed.get(i)!;
      triangles.add(pixel.a).add(pixel.b);
      area += pixel.area;
      if (pixel.visible) visible++;
      const sx = ((i % width) + 0.5 - width / 2) * scale;
      const sy = (height / 2 - Math.floor(i / width) - 0.5) * scale;
      for (let k = 0; k < 3; k++) sum[k] += camera.position[k] + (forward[k] + right[k] * sx + up[k] * sy) * pixel.z;
    }
    const partOf = (t: number): FindingPart => {
      const surface = soup.surfaces[soup.surface[t]];
      return { object: soup.objects[soup.object[t]].name, material: surface.material?.name ?? surface.texture?.name ?? null };
    };
    places.push({
      view,
      camera,
      pixels: queue.length,
      visible,
      area,
      position: sum.map((v) => Math.round((v / queue.length) * 1e3) / 1e3) as Vec3,
      triangles: [...triangles].sort((a, b) => a - b),
      a: partOf(first.a),
      b: partOf(first.b),
      key: first.key,
    });
  }
  return places;
}

/** The places of several views as findings: the same faces seen in two views are one place, shown from where most of it is seen. */
export function flickerFindings(soup: ModelSoup, places: readonly FlickerPlace[], file: string, options: { minPixels: number; sameColor: boolean }): { finding: Finding; view: string; pixels: number; visible: number }[] {
  const merged: FlickerPlace[] = [];
  const owner = new Map<string, FlickerPlace>();
  for (const place of [...places].sort((a, b) => b.visible - a.visible || b.pixels - a.pixels)) {
    if ((options.sameColor ? place.pixels : place.visible) < options.minPixels) continue;
    const keys = place.triangles.map((t) => `${place.key}#${t}`);
    const known = keys.map((key) => owner.get(key)).find((p) => p !== undefined);
    const target = known ?? { ...place };
    if (!known) merged.push(target);
    else target.triangles = [...new Set([...target.triangles, ...place.triangles])].sort((a, b) => a - b);
    for (const key of keys) if (!owner.has(key)) owner.set(key, target);
  }
  return merged.map((place) => {
    const severity: Severity = place.visible === 0 ? 'low' : place.area >= 1 ? 'high' : place.area >= 0.05 ? 'medium' : 'low';
    const area = Math.round(place.area * 1e4) / 1e4;
    // From where it was seen, zoomed in on the faces.
    const box = boundsOf(place.triangles.flatMap((t) => [...soup.positions.subarray(t * 9, t * 9 + 9)]))!;
    const radius = Math.hypot(...box.max.map((v, i) => v - box.min[i])) / 2;
    const distance = Math.hypot(...place.camera.position.map((v, i) => v - place.position[i]));
    const fov = Math.round(Math.min(place.camera.fov, Math.max(4, (Math.atan((radius * 1.5) / distance) * 360) / Math.PI)));
    const finding: Finding = {
      file,
      rule: 'coplanar',
      severity,
      area,
      position: place.position,
      a: place.a,
      b: place.b,
      camera: { position: place.camera.position, target: place.position, fov },
      triangles: place.triangles.slice(0, 200).flatMap((t) => [...soup.positions.subarray(t * 9, t * 9 + 9)]),
      message: `Two faces fight for the same depth: ${place.pixels} pixels change when the camera moves by a fraction of a pixel${place.visible === 0 ? ', but both have the same colour' : ''}.`,
      fix: 'Remove the covered face or move one of them a few millimetres.',
    };
    return { finding, view: place.view, pixels: place.pixels, visible: place.visible };
  });
}
