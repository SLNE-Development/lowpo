// Pictures of findings: reading the report of model.check and choosing where to look from. DOM-free.
import { z } from 'zod';
import type { Bvh } from '../../bake/bvh';
import { checkRules, severities, type Finding } from '../check/finding';
import type { Vec3 } from '../types';
import { framed, type Camera } from './cameras';
import { areaVector, boundsOf } from './soup';

const vec3 = z.tuple([z.number(), z.number(), z.number()]);
const part = z.object({ object: z.string(), material: z.string().nullable().default(null), model: z.string().optional() });

/** One finding as model.check writes it; fields it does not know are dropped. */
export const findingSchema = z.object({
  file: z.string().min(1),
  rule: z.enum(checkRules),
  severity: z.enum(severities).default('medium'),
  area: z.number().optional(),
  position: vec3,
  a: part.optional(),
  b: part.optional(),
  camera: z.object({ position: vec3, target: vec3, fov: z.number().min(1).max(150).default(40) }).optional(),
  triangles: z.array(z.number()).optional(),
  message: z.string().optional(),
  fix: z.string().optional(),
});

const folderOf = (path: string) => path.replace(/\\/g, '/').replace(/\/[^/]*$/, '');
export const isAbsolutePath = (path: string) => /^([a-z]:[\\/]|[\\/])/i.test(path);

/** The findings of a JSON report ({ findings: [...] } or the bare list), with a folder that relative file names count from. */
export function parseReport(text: string, reportPath: string): { findings: Finding[]; root: string } {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch (error) {
    throw new Error(`"${reportPath}" is not a JSON report: ${error instanceof Error ? error.message : String(error)}`);
  }
  const report = Array.isArray(data) ? { findings: data } : (data as { findings?: unknown; root?: unknown } | null);
  if (!report || !Array.isArray(report.findings)) throw new Error(`"${reportPath}" has no list "findings": pass a JSON report of model_check.`);
  const findings = report.findings.map((entry, i) => {
    const parsed = findingSchema.safeParse(entry);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      throw new Error(`"${reportPath}": findings[${i}].${issue.path.join('.')}: ${issue.message}`);
    }
    return parsed.data as Finding;
  });
  const root = (report as { root?: unknown }).root;
  return { findings, root: typeof root === 'string' && isAbsolutePath(root) ? root : folderOf(reportPath) };
}

export const resolveFile = (file: string, root: string | null): string => (isAbsolutePath(file) || root === null ? file : `${root.replace(/[\\/]+$/, '')}/${file}`).replace(/\\/g, '/');

/** The worst first: severity, then area, then file and place, so the order never changes by itself. */
export function worstFirst(findings: readonly Finding[]): Finding[] {
  return [...findings].sort(
    (a, b) =>
      severities.indexOf(b.severity) - severities.indexOf(a.severity) ||
      (b.area ?? 0) - (a.area ?? 0) ||
      (a.file < b.file ? -1 : a.file > b.file ? 1 : 0) ||
      a.position[0] - b.position[0] || a.position[1] - b.position[1] || a.position[2] - b.position[2],
  );
}

/**
 * Where the picture is taken from: the camera of the finding, else the first of some directions around its place from
 * which most of it can be seen past the model (`bvh`), in front of its faces first.
 */
export function findingCamera(finding: Finding, aspect: number, bvh?: Bvh): Camera {
  if (finding.camera) return finding.camera;
  const triangles = finding.triangles ?? [];
  const count = Math.floor(triangles.length / 9);
  const box = boundsOf(count ? triangles : finding.position)!;
  const directions: Vec3[] = [];
  if (count) {
    // The way the largest face looks; what several faces add up to can cancel out.
    let normal: Vec3 = [0, 0, 0];
    for (let t = 0; t < count; t++) {
      const n = areaVector(triangles, t);
      if (Math.hypot(...n) > Math.hypot(...normal)) normal = n;
    }
    const length = Math.hypot(...normal);
    // A little from the side, so that depth can be seen.
    if (length > 1e-12) for (const s of [1, -1]) for (const [x, y, z] of [[0.35, 0.3, 0.25], [-0.35, 0.3, -0.25]]) directions.push([(s * normal[0]) / length + x, (s * normal[1]) / length + y, (s * normal[2]) / length + z]);
  }
  for (const y of [0.8, 0.25, -0.6]) for (const [x, z] of [[1, 1], [-1, 1], [-1, -1], [1, -1]]) directions.push([x, y, z]);
  // Enough around it to recognise the place.
  const pad = Math.max(0.25, Math.max(...box.max.map((v, i) => v - box.min[i])) * 0.35);
  const around = { min: box.min.map((v) => v - pad) as Vec3, max: box.max.map((v) => v + pad) as Vec3 };
  if (!bvh) return framed(around, directions[0], 40, aspect);

  const step = Math.max(1, Math.floor(count / 16));
  const points: Vec3[] = count ? [] : [finding.position];
  for (let t = 0; t < count; t += step) points.push([0, 1, 2].map((i) => (triangles[t * 9 + i] + triangles[t * 9 + 3 + i] + triangles[t * 9 + 6 + i]) / 3) as Vec3);
  let best: { camera: Camera; seen: number } | null = null;
  // Closer up where something is in the way, as it is indoors.
  for (const near of [1, 0.55]) {
    for (const direction of directions) {
      const whole = framed(around, direction, 40, aspect);
      const camera: Camera = near === 1 ? whole : { ...whole, position: whole.target.map((v, i) => v + (whole.position[i] - v) * near) as Vec3, fov: 65 };
      let seen = 0;
      for (const point of points) {
        const to = point.map((v, i) => v - camera.position[i]);
        const distance = Math.hypot(...to);
        if (!bvh.occluded(...camera.position, to[0] / distance, to[1] / distance, to[2] / distance, 0, distance - Math.max(0.01, distance * 1e-3))) seen++;
      }
      if (seen === points.length) return camera;
      if (!best || seen > best.seen) best = { camera, seen };
    }
  }
  return best!.camera;
}

/** "3. coplanar high 148.8 m²" and "Deck/MachinePaint - Hull/WayHullWhite". */
export function findingCaption(finding: Finding, rank: number): [string, string] {
  const area = finding.area !== undefined ? ` ${Number(finding.area.toPrecision(4))} m²` : '';
  const name = finding.file.replace(/^.*[\\/]/, '');
  const words = [finding.a, finding.b].flatMap((p) => (p ? [`${p.model ? `${p.model}:` : ''}${p.object}${p.material ? `/${p.material}` : ''}`] : []));
  return [`${rank}. ${name} | ${finding.rule} ${finding.severity}${area}`, words.join(' - ') || finding.message || `at ${finding.position.map((v) => Number(v.toFixed(2))).join(', ')}`];
}
