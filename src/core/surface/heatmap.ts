// A small software renderer for pictures that show a value per face, without a viewport: works for files that are open
// nowhere. Parallel projection from above at an angle, one flat colour per triangle. DOM-free.
import type { Vec3 } from '../types';
import { cross, dot, newImage, unit, type Image } from './common';

export interface ColoredTriangles {
  /** 9 numbers per triangle, world space. */
  positions: number[];
  /** r, g, b (0..255) per triangle. */
  colors: number[];
}

/** Blue (0) over green (0.5) to red (1). */
export function heatColor(t: number): [number, number, number] {
  const x = Math.min(1, Math.max(0, t));
  const stops = [
    [40, 80, 220],
    [40, 190, 220],
    [70, 200, 80],
    [240, 200, 40],
    [220, 50, 40],
  ];
  const at = x * (stops.length - 1);
  const i = Math.min(stops.length - 2, Math.floor(at));
  return stops[i].map((c, k) => Math.round(c + (stops[i + 1][k] - c) * (at - i))) as [number, number, number];
}

/** Renders the triangles as seen from `from` (a direction towards the viewer), filling the picture. */
export function renderTriangles(t: ColoredTriangles, size: number, from: Vec3 = [0.6, 0.5, 0.8]): Image {
  const toward = unit(from);
  const right = unit(cross([0, 1, 0], toward));
  const up = cross(toward, right);
  const count = t.positions.length / 9;
  const flat = new Float64Array(count * 9);
  const min = [Infinity, Infinity];
  const max = [-Infinity, -Infinity];
  for (let i = 0; i < count * 3; i++) {
    const p: Vec3 = [t.positions[i * 3], t.positions[i * 3 + 1], t.positions[i * 3 + 2]];
    const q = [dot(p, right), dot(p, up), dot(p, toward)];
    flat.set(q, i * 3);
    for (let k = 0; k < 2; k++) [min[k], max[k]] = [Math.min(min[k], q[k]), Math.max(max[k], q[k])];
  }
  const span = Math.max(max[0] - min[0], max[1] - min[1], 1e-9);
  const scale = (size * 0.94) / span;
  const x0 = size / 2 - ((min[0] + max[0]) / 2) * scale;
  const y0 = size / 2 + ((min[1] + max[1]) / 2) * scale;
  const image = newImage(size, size, [255, 255, 255, 255]);
  const depth = new Float64Array(size * size).fill(-Infinity);
  for (let i = 0; i < count; i++) {
    const [ax, ay, az, bx, by, bz, cx, cy, cz] = flat.subarray(i * 9, i * 9 + 9);
    const [x1, y1, x2, y2, x3, y3] = [ax * scale + x0, y0 - ay * scale, bx * scale + x0, y0 - by * scale, cx * scale + x0, y0 - cy * scale];
    const area = (x2 - x1) * (y3 - y1) - (x3 - x1) * (y2 - y1);
    if (Math.abs(area) < 1e-9) continue;
    const n = unit(cross([bx - ax, by - ay, bz - az], [cx - ax, cy - ay, cz - az]));
    const shade = 0.55 + 0.45 * Math.abs(dot(n, unit([0.3, 0.6, 0.74])));
    for (let y = Math.max(0, Math.ceil(Math.min(y1, y2, y3) - 0.5)); y <= Math.min(size - 1, Math.floor(Math.max(y1, y2, y3) - 0.5)); y++) {
      for (let x = Math.max(0, Math.ceil(Math.min(x1, x2, x3) - 0.5)); x <= Math.min(size - 1, Math.floor(Math.max(x1, x2, x3) - 0.5)); x++) {
        const [px, py] = [x + 0.5, y + 0.5];
        const a = ((x2 - px) * (y3 - py) - (x3 - px) * (y2 - py)) / area;
        const b = ((x3 - px) * (y1 - py) - (x1 - px) * (y3 - py)) / area;
        const c = 1 - a - b;
        if (a < -1e-9 || b < -1e-9 || c < -1e-9) continue;
        const z = a * az + b * bz + c * cz;
        const at = y * size + x;
        if (z <= depth[at]) continue;
        depth[at] = z;
        for (let k = 0; k < 3; k++) image.pixels[at * 4 + k] = t.colors[i * 3 + k] * shade;
      }
    }
  }
  return image;
}
