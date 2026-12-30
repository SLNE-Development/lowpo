// Rules about texture coordinates and about the model as a whole: budget, size, origin, material names. DOM-free.
import type { Vec3 } from '../types';
import { Bvh } from './bvh';
import type { CheckContext } from './context';
import type { Finding, FindingPart, Severity } from './finding';
import { intersectPolygons, polygonArea } from './polygon';
import type { CheckScene } from './scene';
import { cameraFor, round3 } from './visibility';

/** Texture units per metre along the most and least stretched direction of a triangle, and whether it is mirrored. */
export function uvStretch(s: CheckScene, t: number): { most: number; least: number; mirrored: boolean } | null {
  const { p, uv, n } = s;
  const k = t * 9;
  const i = t * 6;
  if (Number.isNaN(uv[i]) || s.area[t] < 1e-10) return null;
  const e1 = [p[k + 3] - p[k], p[k + 4] - p[k + 1], p[k + 5] - p[k + 2]];
  const e2 = [p[k + 6] - p[k], p[k + 7] - p[k + 1], p[k + 8] - p[k + 2]];
  const l = Math.hypot(...e1);
  if (l < 1e-9) return null;
  const x = e1.map((v) => v / l);
  const normal = [n[t * 3], n[t * 3 + 1], n[t * 3 + 2]];
  const y = [normal[1] * x[2] - normal[2] * x[1], normal[2] * x[0] - normal[0] * x[2], normal[0] * x[1] - normal[1] * x[0]];
  const cx = e2[0] * x[0] + e2[1] * x[1] + e2[2] * x[2];
  const cy = e2[0] * y[0] + e2[1] * y[1] + e2[2] * y[2];
  if (Math.abs(cy) < 1e-9) return null;
  // d(uv)/dx and d(uv)/dy in the plane of the triangle.
  const ux = (uv[i + 2] - uv[i]) / l, vx = (uv[i + 3] - uv[i + 1]) / l;
  const uy = (uv[i + 4] - uv[i] - ux * cx) / cy, vy = (uv[i + 5] - uv[i + 1] - vx * cx) / cy;
  const a = ux * ux + vx * vx, b = ux * uy + vx * vy, c = uy * uy + vy * vy;
  const mid = (a + c) / 2;
  const off = Math.sqrt(Math.max(0, ((a - c) / 2) ** 2 + b * b));
  return { most: Math.sqrt(mid + off), least: Math.sqrt(Math.max(0, mid - off)), mirrored: ux * vy - uy * vx < 0 };
}

export function checkUv(ctx: CheckContext): Finding[] {
  const { s, limits } = ctx;
  const findings: Finding[] = [];
  const push = (list: number[], severity: Severity, message: (name: string, share: string) => string, fix: string) => {
    for (const [object, triangles] of ctx.byObject(list)) {
      const o = s.objects[object];
      let total = 0;
      for (let t = o.triangleStart; t < o.triangleStart + o.triangleCount; t++) total += s.area[t];
      const area = ctx.areaOf(triangles);
      // Slivers at bends are always a little off.
      if (area < 1e-4 || area < total * 0.005) continue;
      findings.push(ctx.faces('uv', severity, triangles, {
        area: ctx.roundArea(area),
        count: triangles.length,
        message: message(o.name, `${Math.max(1, Math.round((area / (total || 1)) * 100))} %`),
        fix,
      }));
    }
  };
  const missing: number[] = [];
  const distorted: number[] = [];
  const dense: number[] = [];
  const sparse: number[] = [];
  const mirrored: number[] = [];
  const plain: number[] = [];
  for (let t = 0; t < s.count; t++) {
    if (Number.isNaN(s.uv[t * 6])) {
      missing.push(t);
      continue;
    }
    const f = uvStretch(s, t);
    // One spot of the texture for the whole face is a colour from a palette.
    if (!f || f.most < 1e-6) continue;
    if (f.least * limits.uvStretch < f.most) distorted.push(t);
    const density = Math.sqrt(f.most * f.least);
    if (limits.uvDensityMax !== undefined && density > limits.uvDensityMax) dense.push(t);
    if (limits.uvDensityMin !== undefined && density < limits.uvDensityMin) sparse.push(t);
    (f.mirrored ? mirrored : plain).push(t);
  }
  const textured = missing.filter((t) => s.materials[s.material[t]].textured);
  push(textured, 'medium', (name) => `"${name}" has a texture but no texture coordinates`, 'unwrap it (uv.unwrap)');
  push(missing.filter((t) => !s.materials[s.material[t]].textured), 'low', (name) => `"${name}" has no texture coordinates`, 'unwrap it (uv.unwrap)');
  push(distorted, 'low', (name, share) => `The texture is stretched on ${share} of "${name}"`, 'project the texture anew');
  push(dense, 'medium', (name, share) => `The texture repeats too often on ${share} of "${name}" (more than ${limits.uvDensityMax} per metre)`, 'scale the texture coordinates');
  push(sparse, 'medium', (name, share) => `The texture is too coarse on ${share} of "${name}" (fewer than ${limits.uvDensityMin} repeats per metre)`, 'scale the texture coordinates');
  // Mirrored throughout is a convention, a few mirrored faces among others are an accident.
  const byObject = ctx.byObject(plain);
  push(
    [...ctx.byObject(mirrored)].flatMap(([o, list]) => (ctx.areaOf(list) < ctx.areaOf(byObject.get(o) ?? []) * 0.5 ? list : [])),
    'low',
    (name, share) => `The texture is mirrored on ${share} of "${name}"`,
    'mirror the texture coordinates of these faces if they carry writing',
  );
  if (limits.uvOverlap) push(uvOverlaps(ctx), 'low', (name, share) => `${share} of "${name}" shares its texture space with other faces`, 'unwrap it (uv.unwrap)');
  return findings;
}

/** Triangles that lie on others of the same material in texture space. */
function uvOverlaps(ctx: CheckContext): number[] {
  const { s } = ctx;
  const flat = new Float64Array(s.count * 9);
  const use: number[] = [];
  for (let t = 0; t < s.count; t++) {
    const i = t * 6;
    const size = (s.uv[i + 2] - s.uv[i]) * (s.uv[i + 5] - s.uv[i + 1]) - (s.uv[i + 4] - s.uv[i]) * (s.uv[i + 3] - s.uv[i + 1]);
    if (!(Math.abs(size) > 1e-12)) continue;
    for (let c = 0; c < 3; c++) {
      // Counter-clockwise, as the intersection wants them.
      const from = size > 0 ? c : (3 - c) % 3;
      flat[t * 9 + c * 3] = s.uv[i + from * 2];
      flat[t * 9 + c * 3 + 1] = s.uv[i + from * 2 + 1];
    }
    use.push(t);
  }
  const bvh = new Bvh(flat, Uint32Array.from(use));
  const polygon = (t: number) => [flat[t * 9], flat[t * 9 + 1], flat[t * 9 + 3], flat[t * 9 + 4], flat[t * 9 + 6], flat[t * 9 + 7]];
  const found = new Set<number>();
  for (const t of use) {
    if (ctx.stop()) {
      ctx.incomplete.add('uv');
      break;
    }
    const a = polygon(t);
    const size = polygonArea(a);
    bvh.query(Math.min(a[0], a[2], a[4]), Math.min(a[1], a[3], a[5]), -1, Math.max(a[0], a[2], a[4]), Math.max(a[1], a[3], a[5]), 1, (o) => {
      if (o <= t || s.material[o] !== s.material[t] || (found.has(t) && found.has(o))) return;
      const shared = intersectPolygons(a, polygon(o));
      if (shared.length > 0 && polygonArea(shared) > 0.02 * Math.min(size, polygonArea(polygon(o)))) found.add(t).add(o);
    });
  }
  return [...found].sort((a, b) => a - b);
}

// ---- The model as a whole ------------------------------------------------------------------------

const WHOLE: Vec3 = [0.5774, 0.4619, 0.6733];

function whole(ctx: CheckContext, rule: Finding['rule'], severity: Severity, message: string, fix: string, a?: FindingPart, position?: Vec3): Finding {
  const { s } = ctx;
  const center: Vec3 = [0, 1, 2].map((i) => (s.min[i] + s.max[i]) / 2) as Vec3;
  const radius = Math.hypot(...s.max.map((v, i) => v - s.min[i])) / 2;
  return {
    file: ctx.file,
    rule,
    severity,
    position: position ?? round3(center),
    ...(a ? { a } : {}),
    camera: cameraFor(center, radius, { open: 0, direction: WHOLE, distance: 1000 }, WHOLE),
    message,
    fix,
  };
}

export function checkBudget(ctx: CheckContext): Finding[] {
  const { s, limits } = ctx;
  const out: Finding[] = [];
  const objects = new Set(s.objects.map((o) => `${o.model}|${o.id}`)).size;
  const materials = new Set(s.materials.filter((_, i) => s.material.includes(i)).map((m) => m.name)).size;
  if (s.count > limits.maxTriangles) {
    const biggest = s.objects.reduce((a, b, i) => (b.triangleCount > s.objects[a].triangleCount ? i : a), 0);
    out.push(whole(ctx, 'budget', 'medium', `${s.count} triangles, at most ${limits.maxTriangles} are allowed; "${s.objects[biggest].name}" has ${s.objects[biggest].triangleCount} of them`, 'reduce the model or add levels of detail', ctx.partOf(s.objects[biggest].triangleStart)));
  }
  if (materials > limits.maxMaterials) out.push(whole(ctx, 'budget', 'medium', `${materials} materials, at most ${limits.maxMaterials} are allowed`, 'merge materials'));
  if (objects > limits.maxObjects) out.push(whole(ctx, 'budget', 'medium', `${objects} objects, at most ${limits.maxObjects} are allowed`, 'join objects'));
  return out;
}

const metres = (v: number) => (v < 0.1 ? `${Number((v * 1000).toPrecision(3))} mm` : `${Number(v.toPrecision(4))} m`);

export function checkSize(ctx: CheckContext): Finding[] {
  const { s, limits } = ctx;
  const size = Math.max(...s.max.map((v, i) => v - s.min[i]));
  if (size > limits.maxSize) return [whole(ctx, 'size', 'medium', `The model is ${metres(size)} long, more than ${metres(limits.maxSize)}`, 'scale the model')];
  if (size < limits.minSize) return [whole(ctx, 'size', 'medium', `The model is only ${metres(size)} long, less than ${metres(limits.minSize)}`, 'scale the model')];
  return [];
}

export function checkOrigin(ctx: CheckContext): Finding[] {
  const { s, limits } = ctx;
  const tolerance = limits.originTolerance / 1000;
  const zero: Vec3 = [0, 0, 0];
  if (limits.origin === 'any') return [];
  if (limits.origin === 'bottom') {
    const off = s.min[1];
    if (Math.abs(off) <= tolerance) return [];
    return [whole(ctx, 'origin', 'low', `The origin is ${metres(Math.abs(off))} ${off > 0 ? 'below' : 'above'} the lowest point of the model`, 'set the origin to the bottom', undefined, zero)];
  }
  if (limits.origin === 'center') {
    const off = Math.hypot(...s.min.map((v, i) => (v + s.max[i]) / 2));
    return off <= tolerance ? [] : [whole(ctx, 'origin', 'low', `The origin is ${metres(off)} from the middle of the model`, 'set the origin to the middle', undefined, zero)];
  }
  // A hinge runs up one of the four edges, so the origin lies on one of the long sides' ends.
  const gap = (axis: number) => Math.min(Math.abs(s.min[axis]), Math.abs(s.max[axis]));
  const wide = s.max[0] - s.min[0] >= s.max[2] - s.min[2] ? 0 : 2;
  const thin = 2 - wide;
  const beside = Math.max(0, s.min[thin], -s.max[thin]);
  const off = Math.hypot(gap(wide), beside);
  return off <= tolerance ? [] : [whole(ctx, 'origin', 'low', `The origin is ${metres(off)} from the nearest upright edge, so the model would not turn about its hinge`, 'set the origin to the hinge', undefined, zero)];
}

export function checkNaming(ctx: CheckContext): Finding[] {
  const { s, limits } = ctx;
  if (!limits.materials) return [];
  const patterns = limits.materials.map((m) => new RegExp(`^${m.replace(/[.+^${}()|[\]\\]/g, '\\$&').replaceAll('*', '.*').replaceAll('?', '.')}$`));
  const first = new Map<number, number>();
  for (let t = 0; t < s.count; t++) if (!first.has(s.material[t])) first.set(s.material[t], t);
  const seen = new Set<string>();
  const out: Finding[] = [];
  for (const [material, t] of first) {
    const { name, id } = s.materials[material];
    if (id !== null && patterns.some((p) => p.test(name))) continue;
    if (seen.has(name)) continue;
    seen.add(name);
    out.push({
      ...ctx.faces('naming', 'medium', [t], { message: id === null ? `"${s.objects[s.object[t]].name}" has faces without a material` : `The material "${name}" is not in the list of allowed materials`, fix: 'use an allowed material' }),
      triangles: undefined,
    });
  }
  return out.map(({ triangles: _none, ...finding }) => finding);
}
