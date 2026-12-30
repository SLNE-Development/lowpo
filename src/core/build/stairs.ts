// A straight flight of stairs with treads, stringers and railings. Its foot is at z = 0, centred on x = 0; it climbs
// towards -Z, and the last tread lies level with the floor above.
import type { Vec3 } from '../types';
import type { Vec2 } from '../mesh/outline2d';
import { joinSolids, Solid, type SlotMesh } from '../mesh/solid';
import type { Block, BuildPart } from './assembly';

export interface StairsSpec {
  width: number;
  /** Height from floor to floor. */
  height: number;
  /** Absent: as many as `maxRise` needs. */
  steps?: number;
  maxRise: number;
  going: number;
  style: 'solid' | 'open';
  treadThickness: number;
  nosing: number;
  /** Seen going up. */
  railing: 'none' | 'left' | 'right' | 'both';
  railingHeight: number;
  /** Largest clear distance of the bars. */
  barSpacing: number;
}

/** Side view: x along the flight, y up. */
const SIDE = { x: [0, 0, -1] as Vec3, y: [0, 1, 0] as Vec3 };

export function stairsBlock(s: StairsSpec): Block {
  const steps = s.steps ?? Math.max(1, Math.ceil(s.height / s.maxRise - 1e-9));
  const rise = s.height / steps;
  const { going, nosing: n, treadThickness: t } = s;
  if (t >= rise) throw new Error(`The treads (${t} m) are thicker than one step is high (${rise.toFixed(3)} m)`);
  if (n >= going) throw new Error('nosing must be smaller than going');
  const length = steps * going;
  const half = s.width / 2;
  const parts: BuildPart[] = [];
  const side = (outer: readonly Vec2[], x0: number, x1: number, slot: string): SlotMesh => new Solid(slot).extrude({ outer, holes: [] }, SIDE, x0, x1).build();

  const stringer = 0.05;
  if (s.style === 'solid') {
    // Down to the floor; every tread lies on it as a board.
    const outer: Vec2[] = [[0, 0], [length, 0], [length, s.height - t]];
    for (let i = steps - 1; i >= 0; i--) {
      outer.push([i * going, (i + 1) * rise - t]);
      if (i > 0) outer.push([i * going, i * rise - t]);
    }
    parts.push({ name: 'Treppenlauf', solid: side(outer, -half, half, 'stairs') });
  } else {
    if (steps < 3) throw new Error('An open flight needs at least 3 steps');
    if (s.width < 0.3) throw new Error('An open flight is at least 0.3 m wide');
    // Boards on edge along both sides, cut level at the floor and at the top.
    const [above, below] = [0.04, t + 0.12 + rise * 0.5];
    const line = (x: number) => rise + (x * rise) / going;
    const at = (y: number) => ((y - rise) * going) / rise;
    const outer: Vec2[] = [[-n, 0], [at(below), 0], [length, line(length) - below], [length, s.height], [at(s.height - above), s.height], [-n, line(-n) + above]];
    if (at(below) <= -n || line(length) - below >= s.height) throw new Error('The steps are too flat for an open flight');
    parts.push({ name: 'Treppenwangen', solid: joinSolids([side(outer, -half, -half + stringer, 'stairs'), side(outer, half - stringer, half, 'stairs')]) });
  }
  const reach = s.style === 'open' ? half - stringer : half;
  // Every board ends at the riser of the next step.
  const boards = Array.from({ length: steps }, (_, i) => new Solid('tread').box([-reach, (i + 1) * rise - t, -(i + 1) * going], [reach, (i + 1) * rise, -(i * going - n)]).build());
  parts.push({ name: 'Trittstufen', solid: joinSolids(boards) });

  if (s.railing !== 'none') {
    if (steps < 2) throw new Error('A railing needs at least 2 steps');
    const post = 0.05;
    const bar = 0.02;
    const x = reach - post / 2 - 0.01;
    /** Middle of the handrail over a place of the flight, `railingHeight` above the front edges of the treads. */
    const rail = (along: number) => rise + (along * rise) / going + s.railingHeight - 0.025;
    const sides = [...(s.railing !== 'right' ? [-1] : []), ...(s.railing !== 'left' ? [1] : [])];
    for (const k of sides) {
      const name = k < 0 ? 'links' : 'rechts';
      const upright = (along: number, size: number, step: number) => new Solid('railing').box([k * x - size / 2, (step + 1) * rise, -along - size / 2], [k * x + size / 2, rail(along), -along + size / 2]).build();
      const [first, last] = [going / 2, length - going / 2];
      const list = [upright(first, post, 0), upright(last, post, steps - 1)];
      // Evenly on every tread, leaving out the two posts.
      const each = Math.max(1, Math.ceil(going / (s.barSpacing + bar) - 1e-9));
      for (let i = 0; i < steps; i++) for (let j = 0; j < each; j++) {
        const along = (i + (j + 0.5) / each) * going;
        if (along - first > post && last - along > post) list.push(upright(along, bar, i));
      }
      parts.push({ name: `Geländer ${name}`, solid: joinSolids(list) });
      const [from, to] = [first - 0.08, last + 0.08];
      parts.push({ name: `Handlauf ${name}`, solid: new Solid('handrail').bar([k * x, rail(from), -from], [k * x, rail(to), -to], 0.06, 0.05).build() });
    }
  }
  return {
    parts,
    info: { steps, rise: Number(rise.toFixed(4)), going, length: Number(length.toFixed(4)), slope: Number(((Math.atan2(rise, going) * 180) / Math.PI).toFixed(2)), stepRule: Number((2 * rise + going).toFixed(4)) },
  };
}
