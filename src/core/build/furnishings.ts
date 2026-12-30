// Fences, shelves and wheels.
import type { Vec3 } from '../types';
import type { Vec2 } from '../mesh/outline2d';
import { add3, allSlots, joinSolids, length3, mapSolid, scale3, Solid, sub3, type SlotMesh } from '../mesh/solid';
import { createLathe } from '../mesh/sweep';
import type { Block, BuildPart } from './assembly';

export const fenceStyles = ['pickets', 'rails', 'boards'] as const;

export interface FenceSpec {
  /** Foot of the fence, relative to its first point; heights may differ (slopes). */
  points: readonly Vec3[];
  closed: boolean;
  height: number;
  style: (typeof fenceStyles)[number];
  /** Largest distance of the posts. */
  postSpacing: number;
  postSize: number;
  rails: number;
  picketWidth: number;
  picketGap: number;
  pointed: boolean;
  /** Clear distance of rails and pickets from the ground. */
  clearance: number;
}

export function fenceBlock(f: FenceSpec): Block {
  const n = f.points.length;
  if (n < (f.closed ? 3 : 2)) throw new Error(`A ${f.closed ? 'closed ' : ''}fence needs at least ${f.closed ? 3 : 2} points`);
  const [railWidth, railHeight, picketDepth] = [0.04, 0.08, 0.02];
  if (f.height - f.clearance < f.rails * (railHeight + 0.02) + 0.1) throw new Error(`${f.rails} rails do not fit into a fence ${f.height} m high`);
  const posts: SlotMesh[] = [];
  const rails: SlotMesh[] = [];
  const pickets: SlotMesh[] = [];
  let length = 0;
  let fields = 0;
  const size = f.postSize;
  const boards = f.style === 'boards';
  const gap = boards ? 0 : f.picketGap;

  const postAt = (p: Vec3, dir: Vec3) => {
    const side: Vec3 = [-dir[2], 0, dir[0]];
    const corner = (a: number, b: number) => add3(add3(p, scale3(dir, (a * size) / 2)), scale3(side, (b * size) / 2));
    const outline = [corner(-1, 1), corner(1, 1), corner(1, -1), corner(-1, -1)];
    const lift = (list: Vec3[], by: number) => list.map(([x, y, z]): Vec3 => [x, y + by, z]);
    const solid = new Solid('post');
    // Stands above the rails and pickets, with a low point that sheds the rain.
    const [low, high] = [outline, lift(outline, f.height + 0.05)];
    solid.face([...low].reverse());
    for (let k = 0; k < 4; k++) {
      solid.face([low[k], low[(k + 1) % 4], high[(k + 1) % 4], high[k]]);
      solid.face([high[k], high[(k + 1) % 4], [p[0], p[1] + f.height + 0.05 + size * 0.3, p[2]]]);
    }
    posts.push(solid.build());
  };

  const segments = f.closed ? n : n - 1;
  for (let s = 0; s < segments; s++) {
    const [a, b] = [f.points[s], f.points[(s + 1) % n]];
    const flat: Vec3 = [b[0] - a[0], 0, b[2] - a[2]];
    const run = length3(flat);
    if (run < size * 2) throw new Error(`Points ${s} and ${(s + 1) % n} of the fence are too close to each other`);
    const dir = scale3(flat, 1 / run);
    const slope = (b[1] - a[1]) / run;
    length += length3(sub3(b, a));
    const count = Math.max(1, Math.ceil(run / f.postSpacing - 1e-9));
    fields += count;
    const at = (d: number, up: number): Vec3 => [a[0] + dir[0] * d, a[1] + slope * d + up, a[2] + dir[2] * d];
    for (let i = 0; i < count; i++) postAt(at((run * i) / count, 0), dir);
    if (!f.closed && s === segments - 1) postAt(b, dir);

    const side: Vec3 = [-dir[2], 0, dir[0]];
    for (let i = 0; i < count; i++) {
      const [from, to] = [(run * i) / count, (run * (i + 1)) / count];
      for (let r = 0; r < f.rails; r++) {
        // Spread between a little above the lower and a little below the upper edge.
        const [low, high] = [f.clearance + 0.05 + railHeight / 2, f.height - 0.05 - railHeight / 2];
        const y = f.rails === 1 ? (low + high) / 2 : low + ((high - low) * r) / (f.rails - 1);
        // Ends inside the posts, short of their middle, so that rails at a corner stay clear of each other.
        rails.push(new Solid('rail').bar(at(from + size / 4, y), at(to - size / 4, y), railWidth, railHeight).build());
      }
      if (f.style === 'rails') continue;
      const free = to - from - size;
      const number = Math.max(1, Math.floor((free - gap) / (f.picketWidth + gap) + 1e-9));
      // Boards share the field without gaps, pickets keep their width and share the rest.
      const width = boards ? free / number : Math.min(f.picketWidth, free);
      const space = boards ? 0 : (free - number * width) / (number + 1);
      for (let k = 0; k < number; k++) {
        const d0 = from + size / 2 + space + k * (width + space);
        const d1 = d0 + width;
        const mid = (d0 + d1) / 2;
        const tip = f.pointed && !boards ? Math.min(width * 0.6, 0.06) : 0;
        const outline: Vec2[] = [[d0, slope * d0 + f.clearance], [d1, slope * d1 + f.clearance], [d1, slope * d1 + f.height - tip], ...(tip > 0 ? [[mid, slope * mid + f.height] as Vec2] : []), [d0, slope * d0 + f.height - tip]];
        // On the right side of the rails (+Z for a fence along +X).
        const origin = add3([a[0], a[1], a[2]], scale3(side, railWidth / 2));
        pickets.push(new Solid('picket').extrude({ outer: outline, holes: [] }, { origin, x: dir, y: [0, 1, 0] }, 0, picketDepth).build());
      }
    }
  }
  const parts: BuildPart[] = [
    { name: 'Zaunpfosten', solid: joinSolids(posts) },
    { name: 'Zaunriegel', solid: joinSolids(rails) },
    ...(pickets.length > 0 ? [{ name: boards ? 'Zaunbretter' : 'Zaunlatten', solid: joinSolids(pickets) }] : []),
  ];
  return { parts, info: { length: Number(length.toFixed(4)), posts: posts.length, fields, pickets: pickets.length } };
}

export interface ShelfSpec {
  width: number;
  height: number;
  depth: number;
  /** Boards including the lowest and the topmost. */
  boards: number;
  columns: number;
  thickness: number;
  back: boolean;
  plinth: number;
}

/** A shelf standing on the floor, centred on the origin; its open side looks to +Z. */
export function shelfBlock(s: ShelfSpec): Block {
  const t = s.thickness;
  const [x, z] = [s.width / 2, s.depth / 2];
  const compartment = (s.width - t * (s.columns + 1)) / s.columns;
  const clear = (s.height - s.plinth - t * s.boards) / (s.boards - 1);
  if (compartment < 0.02 || clear < 0.02) throw new Error(`${s.boards} boards and ${s.columns} column(s) of ${t} m do not fit into a shelf of ${s.width} x ${s.height} m`);
  const backDepth = s.back ? Math.min(0.008, s.depth / 4) : 0;
  const zBack = -z + backDepth;
  const wood = [new Solid('board').box([-x, 0, -z], [-x + t, s.height, z]).build(), new Solid('board').box([x - t, 0, -z], [x, s.height, z]).build()];
  const level = (i: number) => s.plinth + i * (clear + t);
  for (let i = 0; i < s.boards; i++) wood.push(new Solid('board').box([-x + t, level(i), zBack], [x - t, i === s.boards - 1 ? s.height : level(i) + t, z]).build());
  for (let c = 1; c < s.columns; c++) {
    const left = -x + c * (compartment + t);
    for (let i = 0; i + 1 < s.boards; i++) wood.push(new Solid('board').box([left, level(i) + t, zBack], [left + t, level(i + 1), z]).build());
  }
  const setBack = Math.min(0.03, s.depth / 4);
  if (s.plinth > 0) wood.push(new Solid('board').box([-x + t, 0, z - setBack - Math.min(t, s.depth / 4)], [x - t, s.plinth, z - setBack]).build());
  const parts: BuildPart[] = [{ name: 'Regal', solid: joinSolids(wood) }];
  if (s.back) parts.push({ name: 'Rückwand', solid: new Solid('back').box([-x + t, s.plinth, -z], [x - t, s.height, zBack]).build() });
  return { parts, info: { compartments: (s.boards - 1) * s.columns, compartment: [compartment, clear, s.depth - backDepth].map((v) => Number(v.toFixed(4))) } };
}

export interface WheelSpec {
  /** Outer radius with the tread. */
  radius: number;
  width: number;
  rimRadius: number;
  style: 'spokes' | 'disc';
  spokes: number;
  bolts: number;
  /** Blocks around the wheel in every row; 0 = a smooth tyre. */
  treadBlocks: number;
  treadDepth: number;
  segments: number;
}

/** A wheel about the X axis with its centre at the origin; +X is the outside. */
export function wheelBlock(w: WheelSpec): Block {
  const rows = w.treadBlocks > 0 ? 3 : 0;
  const body = rows > 0 ? w.radius - w.treadDepth : w.radius;
  const rim = w.rimRadius;
  if (body - rim < w.radius * 0.04) throw new Error(`The tyre between the rim (${rim} m) and the radius (${w.radius} m) is too thin`);
  const half = w.width / 2;
  // Everything is turned about Y first: r outwards, y along the axle.
  const axle = (solid: SlotMesh): SlotMesh => mapSolid(solid, ([x, y, z]) => [y, -x + 0, z]);
  const ring = (profile: Vec2[], slot: string, profileClosed = true, segments = w.segments) => allSlots(createLathe(profile, { segments, profileClosed }), slot);

  const wall = body - rim;
  const bead = half * 0.8;
  const tyre = [ring([[rim, -bead], [rim + wall * 0.5, -half], [body - wall * 0.15, -half * 0.94], [body, -half * 0.75], [body, half * 0.75], [body - wall * 0.15, half * 0.94], [rim + wall * 0.5, half], [rim, bead]], 'tire')];
  for (let r = 0; r < rows; r++) {
    // Three rows of blocks, the middle one turned by half a block; their feet sink into the tyre.
    const [y0, y1] = [(-0.72 + r * 0.5) * half, (-0.72 + r * 0.5 + 0.44) * half];
    const pitch = (2 * Math.PI) / w.treadBlocks;
    const foot = body * Math.cos(Math.PI / w.segments) * Math.cos(pitch * 0.35) - w.treadDepth * 0.1;
    for (let i = 0; i < w.treadBlocks; i++) {
      const [a0, a1] = [(i + (r % 2) * 0.5) * pitch, (i + (r % 2) * 0.5 + 0.7) * pitch];
      const at = (radius: number, a: number, y: number): Vec3 => [radius * Math.cos(a), y, -radius * Math.sin(a)];
      const [i0, i1, o0, o1] = [(y: number) => at(foot, a0, y), (y: number) => at(foot, a1, y), (y: number) => at(w.radius, a0, y), (y: number) => at(w.radius, a1, y)];
      tyre.push(
        new Solid('tire')
          .face([o0(y0), o1(y0), o1(y1), o0(y1)])
          .face([i1(y0), i0(y0), i0(y1), i1(y1)])
          .face([i0(y0), o0(y0), o0(y1), i0(y1)])
          .face([o1(y0), i1(y0), i1(y1), o1(y1)])
          .face([i0(y1), o0(y1), o1(y1), i1(y1)])
          .face([i0(y0), i1(y0), o1(y0), o0(y0)])
          .build(),
      );
    }
  }

  const shell = Math.max(0.004, rim * 0.05);
  const lip = Math.min(wall * 0.12, rim * 0.08);
  const flange = half * 0.06;
  const hub = rim * 0.24;
  const metal = [
    // A tub with a flange at both edges that holds the tyre.
    ring([[rim - shell, -bead - flange], [rim + lip, -bead - flange], [rim + lip, -bead], [rim, -bead], [rim, bead], [rim + lip, bead], [rim + lip, bead + flange], [rim - shell, bead + flange]], 'rim'),
    ring([[hub, -bead * 0.5], [hub, bead * 0.72]], 'rim', false, Math.max(12, Math.round(w.segments / 2))),
  ];
  const [z0, z1] = [bead * 0.35, bead * 0.6];
  if (w.style === 'disc') metal.push(ring([[hub * 0.8, z0], [rim - shell * 0.5, z0], [rim - shell * 0.5, z1], [hub * 0.8, z1]], 'rim'));
  else {
    const thick = Math.min(hub * 1.1, (Math.PI * hub * 1.2) / w.spokes);
    for (let i = 0; i < w.spokes; i++) {
      const a = (2 * Math.PI * i) / w.spokes;
      const at = (radius: number, across: number, y: number): Vec3 => [radius * Math.cos(a) - across * Math.sin(a), y, -radius * Math.sin(a) - across * Math.cos(a)];
      const [r0, r1, h0, h1] = [hub * 0.7, rim - shell * 0.5, thick / 2, thick * 0.35];
      const outline: Vec3[][] = [z0, z1].map((y) => [at(r0, -h0, y), at(r1, -h1, y), at(r1, h1, y), at(r0, h0, y)]);
      const solid = new Solid('rim').face([...outline[0]].reverse()).face(outline[1]);
      for (let k = 0; k < 4; k++) solid.face([outline[0][k], outline[0][(k + 1) % 4], outline[1][(k + 1) % 4], outline[1][k]]);
      metal.push(solid.build());
    }
  }
  const size = hub * 0.13;
  for (let i = 0; i < w.bolts; i++) {
    const a = (2 * Math.PI * (i + 0.5)) / w.bolts;
    const bolt = ring([[size, bead * 0.6], [size, bead * 0.72 + size]], 'rim', false, 6);
    metal.push(mapSolid(bolt, (p) => add3(p, [Math.cos(a) * hub * 0.62, 0, -Math.sin(a) * hub * 0.62])));
  }
  return {
    parts: [
      { name: 'Reifen', solid: axle(joinSolids(tyre)), smooth: true },
      { name: 'Felge', solid: axle(joinSolids(metal)), smooth: true },
    ],
    info: { circumference: Number((2 * Math.PI * w.radius).toFixed(4)), treadBlocks: rows * w.treadBlocks },
  };
}
