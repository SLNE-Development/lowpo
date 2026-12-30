// Faces nobody can ever see because they lie inside a solid. A face counts only if every bit of it is inside: the
// triangle is divided where others cut through it, and each of the pieces is looked at. DOM-free.
import type { CheckContext } from './context';
import type { Finding } from './finding';
import type { CheckScene } from './scene';
import { planeBasis } from './visibility';

/** How far in front of a face (metres) the question "inside?" is asked: past faces that touch it. */
const OFF = 1e-4;
/** Beside a cut the two sides are looked at this far from it. */
const BESIDE = 3e-4;
/** A triangle cut into more pieces than this is left alone. */
const MAX_SAMPLES = 600;

const directions = (() => {
  const out: number[] = [];
  for (let i = 0; i < 12; i++) {
    const z = 0.97 - (0.85 * (i + 0.41)) / 12;
    const r = Math.sqrt(1 - z * z);
    const angle = i * 2.399963229728653 + 0.77;
    out.push(r * Math.cos(angle), r * Math.sin(angle), z);
  }
  return out;
})();

/** Whether the point is inside a solid: every ray leaves one before it has entered another. */
export function insideSolid(s: CheckScene, x: number, y: number, z: number, n: readonly number[], basis = planeBasis(n)): boolean {
  const { u, w } = basis;
  const { bvh, clear } = s;
  let back = 0;
  for (let i = 0; i < directions.length; i += 3) {
    const a = directions[i], b = directions[i + 1], c = directions[i + 2];
    const dx = u[0] * a + w[0] * b + n[0] * c;
    const dy = u[1] * a + w[1] * b + n[1] * c;
    const dz = u[2] * a + w[2] * b + n[2] * c;
    // The nearest face decides most cases.
    const hit = bvh.nearest(x, y, z, dx, dy, dz, 0, Infinity, clear);
    if (hit < 0) return false;
    if (s.n[hit * 3] * dx + s.n[hit * 3 + 1] * dy + s.n[hit * 3 + 2] * dz > 0) {
      back++;
      continue;
    }
    const hits = bvh.all(x, y, z, dx, dy, dz, 0, clear);
    let depth = 0;
    let left = false;
    for (let k = 0; k < hits.count && !left; k++) {
      const t = hits.triangle[k];
      depth += s.n[t * 3] * dx + s.n[t * 3 + 1] * dy + s.n[t * 3 + 2] * dz > 0 ? 1 : -1;
      left = depth > 0;
    }
    if (!left) return false;
  }
  return back * 2 >= directions.length / 3;
}

/**
 * Where triangle b cuts triangle a, which is moved by (mx, my, mz) first: writes the two ends to `out` and returns true.
 * Parallel triangles and mere contact in a point do not count.
 */
export function triangleCut(p: Float64Array, n: Float64Array, a: number, b: number, mx: number, my: number, mz: number, out: Float64Array): boolean {
  const i = a * 9;
  const j = b * 9;
  const ax = n[a * 3], ay = n[a * 3 + 1], az = n[a * 3 + 2];
  const bx = n[b * 3], by = n[b * 3 + 1], bz = n[b * 3 + 2];
  const da = ax * (p[i] + mx) + ay * (p[i + 1] + my) + az * (p[i + 2] + mz);
  const db = bx * p[j] + by * p[j + 1] + bz * p[j + 2];
  // Heights of the corners of each over the plane of the other.
  const EPS = 1e-9;
  let hb0 = ax * p[j] + ay * p[j + 1] + az * p[j + 2] - da;
  let hb1 = ax * p[j + 3] + ay * p[j + 4] + az * p[j + 5] - da;
  let hb2 = ax * p[j + 6] + ay * p[j + 7] + az * p[j + 8] - da;
  if (Math.abs(hb0) < EPS) hb0 = 0;
  if (Math.abs(hb1) < EPS) hb1 = 0;
  if (Math.abs(hb2) < EPS) hb2 = 0;
  if ((hb0 >= 0 && hb1 >= 0 && hb2 >= 0) || (hb0 <= 0 && hb1 <= 0 && hb2 <= 0)) return false;
  let ha0 = bx * (p[i] + mx) + by * (p[i + 1] + my) + bz * (p[i + 2] + mz) - db;
  let ha1 = bx * (p[i + 3] + mx) + by * (p[i + 4] + my) + bz * (p[i + 5] + mz) - db;
  let ha2 = bx * (p[i + 6] + mx) + by * (p[i + 7] + my) + bz * (p[i + 8] + mz) - db;
  if (Math.abs(ha0) < EPS) ha0 = 0;
  if (Math.abs(ha1) < EPS) ha1 = 0;
  if (Math.abs(ha2) < EPS) ha2 = 0;
  if ((ha0 >= 0 && ha1 >= 0 && ha2 >= 0) || (ha0 <= 0 && ha1 <= 0 && ha2 <= 0)) return false;
  // The line both planes share.
  const lx = ay * bz - az * by, ly = az * bx - ax * bz, lz = ax * by - ay * bx;
  if (lx * lx + ly * ly + lz * lz < 1e-10) return false;
  const span = (k: number, h0: number, h1: number, h2: number, sx: number, sy: number, sz: number, at: number) => {
    let found = 0;
    const h = [h0, h1, h2];
    for (let c = 0; c < 3 && found < 2; c++) {
      const e = (c + 1) % 3;
      if (h[c] === 0 ? h[e] === 0 : h[c] > 0 === h[e] > 0 && h[e] !== 0) continue;
      if (h[c] !== 0 && h[e] === 0) continue; // Counted where the next edge starts.
      const t = h[c] === 0 ? 0 : h[c] / (h[c] - h[e]);
      const g = k + c * 3;
      const f = k + e * 3;
      spans[at + found * 3] = p[g] + t * (p[f] - p[g]) + sx;
      spans[at + found * 3 + 1] = p[g + 1] + t * (p[f + 1] - p[g + 1]) + sy;
      spans[at + found * 3 + 2] = p[g + 2] + t * (p[f + 2] - p[g + 2]) + sz;
      found++;
    }
    return found === 2;
  };
  if (!span(i, ha0, ha1, ha2, mx, my, mz, 0) || !span(j, hb0, hb1, hb2, 0, 0, 0, 6)) return false;
  const along = (at: number) => spans[at] * lx + spans[at + 1] * ly + spans[at + 2] * lz;
  let a0 = 0, a1 = 3, b0 = 6, b1 = 9;
  if (along(a0) > along(a1)) [a0, a1] = [a1, a0];
  if (along(b0) > along(b1)) [b0, b1] = [b1, b0];
  const from = along(a0) > along(b0) ? a0 : b0;
  const to = along(a1) < along(b1) ? a1 : b1;
  if (along(to) - along(from) < 1e-7 * Math.sqrt(lx * lx + ly * ly + lz * lz)) return false;
  for (let c = 0; c < 3; c++) {
    out[c] = spans[from + c];
    out[c + 3] = spans[to + c];
  }
  return true;
}
const spans = new Float64Array(12);

/** 1 for every triangle that lies completely inside solids. */
export function hiddenTriangles(s: CheckScene, stop: () => boolean = () => false): { hidden: Uint8Array; complete: boolean } {
  const { p, n, bvh, clear, area } = s;
  const hidden = new Uint8Array(s.count);
  const cut = new Float64Array(6);
  const near: number[] = [];
  for (let t = 0; t < s.count; t++) {
    if ((t & 63) === 0 && stop()) return { hidden, complete: false };
    if (area[t] < 1e-12) continue;
    const k = t * 9;
    const normal = [n[t * 3], n[t * 3 + 1], n[t * 3 + 2]];
    const mx = normal[0] * OFF, my = normal[1] * OFF, mz = normal[2] * OFF;
    const basis = planeBasis(normal);
    const inside = (a: number, b: number, c: number) =>
      insideSolid(s, a * p[k] + b * p[k + 3] + c * p[k + 6] + mx, a * p[k + 1] + b * p[k + 4] + c * p[k + 7] + my, a * p[k + 2] + b * p[k + 5] + c * p[k + 8] + mz, normal, basis);
    if (!inside(1 / 3, 1 / 3, 1 / 3) || !inside(0.96, 0.02, 0.02) || !inside(0.02, 0.96, 0.02) || !inside(0.02, 0.02, 0.96)) continue;
    // The cuts through it, in its plane.
    const { u, w } = basis;
    near.length = 0;
    bvh.query(
      Math.min(p[k], p[k + 3], p[k + 6]) - OFF, Math.min(p[k + 1], p[k + 4], p[k + 7]) - OFF, Math.min(p[k + 2], p[k + 5], p[k + 8]) - OFF,
      Math.max(p[k], p[k + 3], p[k + 6]) + OFF, Math.max(p[k + 1], p[k + 4], p[k + 7]) + OFF, Math.max(p[k + 2], p[k + 5], p[k + 8]) + OFF,
      (b) => {
        if (b !== t && !clear[b]) near.push(b);
      },
    );
    const cuts: number[] = [];
    for (const b of near) {
      if (!triangleCut(p, n, t, b, mx, my, mz, cut)) continue;
      for (const e of [0, 3]) cuts.push(cut[e] * u[0] + cut[e + 1] * u[1] + cut[e + 2] * u[2], cut[e] * w[0] + cut[e + 1] * w[1] + cut[e + 2] * w[2]);
      if (cuts.length > MAX_SAMPLES * 2) break;
    }
    if (cuts.length > MAX_SAMPLES * 2) continue;
    const corners = [0, 1, 2].map((c) => [
      p[k + c * 3] * u[0] + p[k + c * 3 + 1] * u[1] + p[k + c * 3 + 2] * u[2],
      p[k + c * 3] * w[0] + p[k + c * 3 + 1] * w[1] + p[k + c * 3 + 2] * w[2],
    ]);
    const height = p[k] * normal[0] + p[k + 1] * normal[1] + p[k + 2] * normal[2] + OFF;
    const within = (x: number, y: number) => corners.every(([ax, ay], c) => {
      const [bx, by] = corners[(c + 1) % 3];
      return (bx - ax) * (y - ay) - (by - ay) * (x - ax) >= 0;
    });
    let samples = 0;
    let all = true;
    for (let i = 0; i < cuts.length && all; i += 4) {
      const [ax, ay, bx, by] = [cuts[i], cuts[i + 1], cuts[i + 2], cuts[i + 3]];
      const dx = bx - ax, dy = by - ay;
      const length = Math.hypot(dx, dy);
      if (length < 1e-6) continue;
      // Between two crossings with other cuts nothing changes along a cut.
      const stops = [0, 1];
      for (let j = 0; j < cuts.length; j += 4) {
        if (j === i) continue;
        const ex = cuts[j + 2] - cuts[j], ey = cuts[j + 3] - cuts[j + 1];
        const det = dx * ey - dy * ex;
        if (Math.abs(det) < 1e-14) continue;
        const f = ((cuts[j] - ax) * ey - (cuts[j + 1] - ay) * ex) / det;
        const g = ((cuts[j] - ax) * dy - (cuts[j + 1] - ay) * dx) / det;
        if (f > 1e-6 && f < 1 - 1e-6 && g > -1e-6 && g < 1 + 1e-6) stops.push(f);
      }
      stops.sort((a, b) => a - b);
      for (let q = 0; q + 1 < stops.length && all; q++) {
        if ((stops[q + 1] - stops[q]) * length < BESIDE) continue;
        const f = (stops[q] + stops[q + 1]) / 2;
        for (const side of [BESIDE, -BESIDE]) {
          const x = ax + dx * f - (dy / length) * side;
          const y = ay + dy * f + (dx / length) * side;
          if (!within(x, y)) continue;
          if (++samples > MAX_SAMPLES || !insideSolid(s, x * u[0] + y * w[0] + height * normal[0], x * u[1] + y * w[1] + height * normal[1], x * u[2] + y * w[2] + height * normal[2], normal, basis)) {
            all = false;
            break;
          }
        }
      }
    }
    if (all) hidden[t] = 1;
  }
  return { hidden, complete: true };
}

export function checkHidden(ctx: CheckContext): Finding[] {
  const { s } = ctx;
  const { hidden, complete } = hiddenTriangles(s, ctx.stop);
  if (!complete) ctx.incomplete.add('hidden');
  const list: number[] = [];
  for (let t = 0; t < s.count; t++) if (hidden[t]) list.push(t);
  return [...ctx.byObject(list)].map(([object, triangles]) =>
    ctx.faces('hidden', triangles.length > 1000 && triangles.length > s.objects[object].triangleCount * 0.3 ? 'medium' : 'low', triangles, {
      area: ctx.roundArea(ctx.areaOf(triangles)),
      count: triangles.length,
      message: `${triangles.length} of ${s.objects[object].triangleCount} triangles of "${s.objects[object].name}" lie inside solid parts`,
      fix: 'remove them',
    }),
  );
}
