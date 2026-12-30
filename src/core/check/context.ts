// What the rules of one check share: the scene with its topology and visibility, the limits and the time. DOM-free.
import type { Vec3 } from '../types';
import type { CheckRule, Finding, FindingPart, Severity } from './finding';
import type { CheckOptions } from './options';
import { centroid, type CheckScene } from './scene';
import { buildTopology, type Topology } from './topology';
import { cameraFor, round3, Visibility, type View } from './visibility';

/** Triangles kept of a finding; harmless ones keep fewer. */
const TRIANGLES: Record<Severity, number> = { high: 64, medium: 32, low: 12 };

export class CheckContext {
  readonly visibility: Visibility;
  readonly incomplete = new Set<CheckRule>();
  readonly limits: CheckOptions['limits'];
  readonly between: boolean;
  private topology: Topology | undefined;
  private deadline = Infinity;

  constructor(
    readonly file: string,
    readonly s: CheckScene,
    private readonly options: CheckOptions,
    private readonly now: () => number = () => performance.now(),
  ) {
    this.visibility = new Visibility(s);
    this.limits = options.limits;
    this.between = options.between ?? false;
  }

  /** Starts the clock of the next rule. */
  begin(): void {
    this.deadline = this.options.timeLimit !== undefined ? this.now() + this.options.timeLimit : Infinity;
  }

  /** True once the current rule has used up its time. */
  readonly stop = (): boolean => this.deadline !== Infinity && this.now() > this.deadline;

  get topo(): Topology {
    return (this.topology ??= buildTopology(this.s));
  }

  modelOf(t: number): number {
    return this.s.objects[this.s.object[t]].model;
  }

  triangleCap(severity: Severity): number {
    return Math.min(this.options.triangles ?? 64, TRIANGLES[severity]);
  }

  readonly round = (v: number): number => Math.round(v * 1e4) / 1e4 + 0;
  readonly roundArea = (v: number): number => (v >= 1 ? Math.round(v * 100) / 100 : Math.round(v * 1e6) / 1e6);
  square(area: number): string {
    return area >= 0.01 ? `${Number(area.toFixed(2))} m²` : `${Number((area * 1e4).toPrecision(2))} cm²`;
  }

  part(object: number, material: number | null): FindingPart {
    const { s } = this;
    const o = s.objects[object];
    return {
      object: o.name,
      material: material === null || s.materials[material].id === null ? null : s.materials[material].name,
      ...(s.models.length > 1 ? { model: s.models[o.model] } : {}),
    };
  }

  partOf(t: number): FindingPart {
    return this.part(this.s.object[t], this.s.material[t]);
  }

  /** The triangles as numbers for a finding, the biggest first. */
  sample(list: Iterable<number>, severity: Severity): number[] {
    const { s } = this;
    const out: number[] = [];
    const sorted = [...list].sort((a, b) => s.area[b] - s.area[a] || a - b).slice(0, this.triangleCap(severity));
    for (const t of sorted) for (let i = 0; i < 9; i++) out.push(this.round(s.p[t * 9 + i]));
    return out;
  }

  /** The view onto the front (or with `side` -1 the back) of triangle t. */
  look(t: number, side: 1 | -1 = 1): { at: Vec3; normal: Vec3; view: View } {
    const { s } = this;
    const at = centroid(s, t);
    const normal: Vec3 = [s.n[t * 3] * side, s.n[t * 3 + 1] * side, s.n[t * 3 + 2] * side];
    return { at, normal, view: this.visibility.view(at[0], at[1], at[2], normal, 3e-4) };
  }

  /** The best view onto one of the triangles (the biggest few are tried). */
  bestLook(list: Iterable<number>, side: 1 | -1 = 1, tries = 8): { at: Vec3; normal: Vec3; view: View; triangle: number } {
    const { s } = this;
    const sorted = [...list].sort((a, b) => s.area[b] - s.area[a] || a - b).slice(0, tries);
    let best = { ...this.look(sorted[0], side), triangle: sorted[0] };
    for (const t of sorted.slice(1)) {
      if (best.view.open > 0.5) break;
      const next = this.look(t, side);
      if (next.view.open > best.view.open) best = { ...next, triangle: t };
    }
    return best;
  }

  /** Half the diagonal of the box around the triangles, within what makes a sensible picture. */
  radius(list: Iterable<number>, cap = 3): number {
    const { p } = this.s;
    const min = [Infinity, Infinity, Infinity];
    const max = [-Infinity, -Infinity, -Infinity];
    for (const t of list) {
      for (let i = 0; i < 9; i++) {
        const v = p[t * 9 + i];
        if (v < min[i % 3]) min[i % 3] = v;
        if (v > max[i % 3]) max[i % 3] = v;
      }
    }
    return Math.min(cap, Math.max(0.1, Math.hypot(max[0] - min[0], max[1] - min[1], max[2] - min[2]) / 2));
  }

  /** A finding about faces of one object. */
  faces(rule: CheckRule, severity: Severity, list: readonly number[], fields: Partial<Finding>, side: 1 | -1 = 1): Finding {
    const { at, normal, view, triangle } = this.bestLook(list, side);
    return {
      file: this.file,
      rule,
      severity,
      ...fields,
      position: round3(at),
      a: this.partOf(triangle),
      camera: cameraFor(at, this.radius([triangle]) * 1.5, view, normal),
      triangles: this.sample(list, severity),
    };
  }

  /** The triangles by object, in the order of the objects. */
  byObject(list: Iterable<number>): Map<number, number[]> {
    const out = new Map<number, number[]>();
    for (const t of list) {
      const o = this.s.object[t];
      const l = out.get(o);
      if (l) l.push(t);
      else out.set(o, [t]);
    }
    return new Map([...out].sort((a, b) => a[0] - b[0]));
  }

  areaOf(list: Iterable<number>): number {
    let sum = 0;
    for (const t of list) sum += this.s.area[t];
    return sum;
  }
}
