// Roofs over a rectangle: gable, hip, shed, flat and mansard. The footprint is centred on the origin, y = 0 is the top of
// the walls that carry the roof; its underside starts at their outer upper edge.
import type { Vec3 } from '../types';
import { polygonArea, rectPoints, type Vec2 } from '../mesh/outline2d';
import { Solid, type SlotMesh } from '../mesh/solid';
import type { Block, BuildPart } from './assembly';
import { slab } from './wall';

export const roofTypes = ['gable', 'hip', 'shed', 'flat', 'mansard'] as const;

export interface RoofSpec {
  type: (typeof roofTypes)[number];
  /** Along X. */
  width: number;
  /** Along Z. */
  depth: number;
  /** Degrees; mansard: of the upper part. */
  pitch: number;
  /** Mansard: the lower, steep part. */
  lowerPitch: number;
  /** Mansard: height of the lower part. */
  lowerHeight: number;
  /** Mansard: slopes on all four sides or walls at the ends. */
  ends: 'hip' | 'gable';
  ridge: 'x' | 'z' | 'auto';
  overhang: number;
  gableOverhang: number;
  thickness: number;
  /** Thickness of the walls that close the gables (shed: also the high side); 0 = none. */
  gableWall: number;
  parapetHeight: number;
  parapetWidth: number;
}

const rad = (degrees: number) => (degrees * Math.PI) / 180;
const num = (v: number) => Number(v.toFixed(4));

/** Side view, seen along the ridge: x is the distance from the eaves line, y the height. */
interface Slopes {
  under: Vec2[];
  over: Vec2[];
}

/** The line of the underside from the eaves to the middle, and the line of the top `t` above it, square to the slopes. */
function slopes(half: number, overhang: number, parts: readonly { pitch: number; to: number }[], t: number): Slopes {
  const under: Vec2[] = [];
  const over: Vec2[] = [];
  let [d, y] = [-overhang, -overhang * Math.tan(rad(parts[0].pitch))];
  under.push([d, y]);
  over.push([d, y + t / Math.cos(rad(parts[0].pitch))]);
  parts.forEach((part, i) => {
    y += (part.to - d) * Math.tan(rad(part.pitch));
    d = part.to;
    under.push([d, y]);
    const next = parts[i + 1];
    if (!next) over.push([half, y + t / Math.cos(rad(part.pitch))]);
    else {
      const [a, b] = [rad(part.pitch), rad(next.pitch)];
      const f = t / (1 + Math.cos(a - b));
      over.push([d - (Math.sin(a) + Math.sin(b)) * f, y + (Math.cos(a) + Math.cos(b)) * f]);
    }
  });
  return { under, over };
}

/** Slopes on all four sides of a w x d rectangle (w >= d), the ridge along X. */
function hipped(w: number, d: number, lines: Slopes): SlotMesh {
  const solid = new Solid('roof');
  const ring = ([inset, y]: Vec2): Vec3[] => {
    const [x, z] = [w / 2 - inset, d / 2 - inset];
    return [[-x, y, z], [x, y, z], [x, y, -z], [-x, y, -z]];
  };
  const skin = (line: readonly Vec2[], slot: string, flip: boolean) => {
    for (let i = 0; i + 1 < line.length; i++) {
      const [a, b] = [ring(line[i]), ring(line[i + 1])];
      for (let k = 0; k < 4; k++) {
        const loop = [a[k], a[(k + 1) % 4], b[(k + 1) % 4], b[k]];
        solid.face(flip ? loop.reverse() : loop, slot);
      }
    }
  };
  skin(lines.over, 'roof', false);
  skin(lines.under, 'trim', true);
  const [low, high] = [ring(lines.under[0]), ring(lines.over[0])];
  for (let k = 0; k < 4; k++) solid.face([low[k], low[(k + 1) % 4], high[(k + 1) % 4], high[k]], 'trim');
  return solid.build();
}

/** A cross-section (z to the left, y up, seen from +X) along the X axis. */
const along = (outline: readonly Vec2[], x0: number, x1: number, slot: string, sides?: (edge: number) => string): SlotMesh => {
  const reversed = polygonArea(outline) < 0;
  const outer = reversed ? [...outline].reverse() : outline;
  const n = outline.length;
  // Edge i of the reversed outline is edge n - 2 - i of the given one.
  const edge = (i: number) => (reversed ? (2 * n - 2 - i) % n : i);
  return new Solid(slot).extrude({ outer, holes: [] }, { x: [0, 0, -1], y: [0, 1, 0] }, x0, x1, sides ? { sides: (_, i) => sides(edge(i)) } : {}).build();
};

/** Turns a roof built with its ridge along X so that it runs along Z. */
const turned = (parts: BuildPart[], alongZ: boolean): BuildPart[] => (alongZ ? parts.map((p) => ({ ...p, turn: 90 })) : parts);

export function roofBlock(r: RoofSpec): Block {
  if (r.type === 'flat') return flatRoof(r);
  if (r.type === 'shed') return shedRoof(r);
  const ends = r.type === 'gable' ? 'gable' : r.type === 'hip' ? 'hip' : r.ends;
  const longer = r.depth > r.width ? 'z' : 'x';
  if (ends === 'hip' && r.ridge !== 'auto' && r.ridge !== longer && r.width !== r.depth) throw new Error(`The ridge of a roof with slopes on all sides runs along the longer side (${longer})`);
  const alongZ = (r.ridge === 'auto' ? longer : r.ridge) === 'z';
  const [w, d] = alongZ ? [r.depth, r.width] : [r.width, r.depth];
  const half = d / 2;
  const parts = [{ pitch: r.pitch, to: half }];
  if (r.type === 'mansard') {
    if (r.lowerPitch <= r.pitch) throw new Error(`The lower part of a mansard roof is steeper than the upper one: lowerPitch (${r.lowerPitch}) must be greater than pitch (${r.pitch})`);
    const knee = r.lowerHeight / Math.tan(rad(r.lowerPitch));
    if (knee >= half - 0.05) throw new Error(`The lower part (${r.lowerHeight} m high at ${r.lowerPitch} degrees) already reaches the middle of the roof`);
    parts.unshift({ pitch: r.lowerPitch, to: knee });
  }
  const lines = slopes(half, r.overhang, parts, r.thickness);
  if (lines.over.some((p, i) => i > 0 && p[0] <= lines.over[i - 1][0])) throw new Error(`The roof is too thick (${r.thickness} m) for its lower part`);
  const height = lines.over[lines.over.length - 1][1];
  const list: BuildPart[] = [];
  if (ends === 'hip') list.push({ name: 'Dach', solid: hipped(w, d, lines) });
  else {
    // From distances off the eaves to the whole width: one slope, and the other mirrored.
    const whole = (line: readonly Vec2[]): Vec2[] => [...line.map(([a, y]): Vec2 => [a - half, y]), ...line.slice(0, -1).reverse().map(([a, y]): Vec2 => [half - a, y])];
    const [under, over] = [whole(lines.under), whole(lines.over)];
    const x = w / 2 + r.gableOverhang;
    list.push({ name: 'Dach', solid: along([...over, ...[...under].reverse()], -x, x, 'trim', (edge) => (edge < over.length - 1 ? 'roof' : 'trim')) });
    if (r.gableWall > 0) {
      if (r.gableWall * 2 >= w) throw new Error('The gable walls are thicker than the roof is long');
      // Under the slopes, from the level of the walls up.
      const base: Vec2[] = [[-half, 0], ...under.filter(([z, y]) => y > 1e-9 && Math.abs(z) < half), [half, 0]];
      list.push({ name: 'Giebel 1', solid: along(base, -w / 2, -w / 2 + r.gableWall, 'gable') });
      list.push({ name: 'Giebel 2', solid: along(base, w / 2 - r.gableWall, w / 2, 'gable') });
    }
  }
  return { parts: turned(list, alongZ), info: { ridgeHeight: num(height), ridge: alongZ ? 'z' : 'x', eavesHeight: num(lines.under[0][1]) } };
}

/** One slope, low at +Z and high at -Z (ridge "z": low at +X, high at -X). */
function shedRoof(r: RoofSpec): Block {
  const alongZ = r.ridge === 'z';
  const [w, d] = alongZ ? [r.depth, r.width] : [r.width, r.depth];
  const slope = Math.tan(rad(r.pitch));
  const up = r.thickness / Math.cos(rad(r.pitch));
  const at = (s: number): Vec2 => [s - d / 2, s * slope];
  const [a, b] = [at(-r.overhang), at(d + r.overhang)];
  const x = w / 2 + r.gableOverhang;
  const parts: BuildPart[] = [{ name: 'Dach', solid: along([a, b, [b[0], b[1] + up], [a[0], a[1] + up]], -x, x, 'trim', (edge) => (edge === 2 ? 'roof' : 'trim')) }];
  const g = r.gableWall;
  if (g > 0) {
    if (g * 2 >= w || g * 2 >= d) throw new Error('The walls under the roof are thicker than it is wide');
    const [foot, inner, outer] = [-d / 2, at(d - g), at(d)];
    const side: Vec2[] = [[foot, 0], [inner[0], 0], inner];
    parts.push({ name: 'Giebel 1', solid: along(side, -w / 2, -w / 2 + g, 'gable') });
    parts.push({ name: 'Giebel 2', solid: along(side, w / 2 - g, w / 2, 'gable') });
    parts.push({ name: 'Hohe Seite', solid: along([[inner[0], 0], [outer[0], 0], outer, inner], -w / 2, w / 2, 'gable') });
  }
  return { parts: turned(parts, alongZ), info: { ridgeHeight: num(b[1] + up), eavesHeight: num(a[1]) } };
}

function flatRoof(r: RoofSpec): Block {
  const [x, z] = [r.width / 2 + r.overhang, r.depth / 2 + r.overhang];
  const rect = (by: number) => rectPoints(-x - by, -z - by, x + by, z + by);
  const top = new Solid('trim').extrude({ outer: rect(0), holes: [] }, { x: [1, 0, 0], y: [0, 0, -1] }, 0, r.thickness, { front: 'roof' }).build();
  const parts: BuildPart[] = [{ name: 'Dach', solid: top }];
  let height = r.thickness;
  if (r.parapetHeight > 0) {
    const p = r.parapetWidth;
    if (p * 2 >= Math.min(x, z) * 2 - 0.1) throw new Error('The parapet is too wide for the roof');
    parts.push({ name: 'Attika', solid: slab(rect(0), height, r.parapetHeight, 'gable', [rect(-p)]) });
    height += r.parapetHeight;
    // The coping stands out a little on both sides.
    const out = Math.min(0.03, p / 4);
    parts.push({ name: 'Attikaabdeckung', solid: slab(rect(out), height, 0.03, 'trim', [rect(-p - out)]) });
    height += 0.03;
  }
  return { parts, info: { ridgeHeight: num(height), eavesHeight: 0 } };
}
