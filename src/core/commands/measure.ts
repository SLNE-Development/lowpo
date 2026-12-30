// Measuring in metres: distances, clear openings, wall thickness, area and volume, stairs and ramps. All of these only read.
import { z } from 'zod';
import { describeBounds, unionBounds, objectWorldBounds } from '../bounds';
import { closestPoints } from '../measure/distance';
import { findOpenings, measureOpening, openingFrame, type Opening } from '../measure/opening';
import { addScaled, areaNormal, cross, dot, pointSoup, sub, unit, worldSoup, type Soup } from '../measure/soup';
import { measureRamps, measureStairs } from '../measure/stairs';
import { Bvh } from '../../bake/bvh';
import { checkMesh } from '../mesh/check';
import { shownFaceMaterial } from '../mesh/faceMaterials';
import { posedMesh } from '../rig/skinning';
import { resolveObjectId } from '../refs';
import type { DocState, Vec3 } from '../types';
import { groupsField, idsField, mm, mm3, num, objectsOf, point3, round2, settled, shortList, withDescendants } from './arrangeTargets';
import { defineCommand, type AnyCommand } from './registry';

const side = (what: string) =>
  z
    .union([z.string(), point3, z.object({ object: z.string(), faces: z.array(z.number().int().min(0)).min(1) }), z.object({ group: z.string() })])
    .describe(`${what}: an object (id or name; with everything attached to it), a world point [x, y, z], some faces of an object { object, faces } (indices of its evaluated mesh, as scene_raycast reports them), or { group }. An empty or anchor counts as its point.`);

type Side = string | Vec3 | { object: string; faces: number[] } | { group: string };

function soupOf(state: DocState, given: Side): { soup: Soup; label: string; ids: string[] } {
  if (typeof given !== 'string' && Array.isArray(given)) return { soup: pointSoup(given), label: 'point', ids: [] };
  if (typeof given === 'object' && 'group' in given) {
    const ids = objectsOf(state, undefined, [given.group], 'none');
    const soup = worldSoup(state, ids);
    if (soup.owner.length === 0) throw new Error(`The group "${given.group}" has no geometry`);
    return { soup, label: given.group, ids };
  }
  const id = resolveObjectId(state, typeof given === 'string' ? given : given.object);
  const { name, transform } = state.objects[id];
  if (typeof given === 'object') {
    const count = posedMesh(state, id).faces.length;
    const bad = given.faces.find((f) => f >= count);
    if (bad !== undefined) throw new Error(`"${name}" has ${count} faces, so face ${bad} does not exist`);
    return { soup: worldSoup(state, [id], new Map([[id, new Set(given.faces)]])), label: name, ids: [id] };
  }
  const ids = withDescendants(state, [id]);
  const soup = worldSoup(state, ids);
  return soup.owner.length > 0 ? { soup, label: name, ids } : { soup: pointSoup(transform.position, id), label: name, ids };
}

/** Whether a point is inside a closed surface: an odd number of crossings along two unrelated directions. */
function enclosed(soup: Soup, point: Vec3): boolean {
  const bvh = new Bvh(soup.positions);
  return [unit([0.267, 0.801, 0.535]), unit([-0.683, 0.371, -0.629])].every((d) => {
    let crossings = 0;
    let from = 0;
    while (crossings < 1000 && bvh.closest(...point, ...d, from, 1e300)) {
      crossings++;
      from = bvh.hitT + 1e-7;
    }
    return crossings % 2 === 1;
  });
}

const figureParam = z.object({ width: num.positive().default(0.6), height: num.positive().default(1.9) });

function describeOpening(o: Opening) {
  const at = (x: number, y: number) => mm3(addScaled(addScaled(o.point, o.frame.right, x), o.frame.up, y));
  const { rect, figure } = o;
  return {
    width: mm(rect.right - rect.left),
    height: mm(rect.top - rect.bottom),
    bottomLeft: at(rect.left, rect.bottom),
    topRight: at(rect.right, rect.top),
    point: mm3(o.point),
    direction: mm3(o.frame.direction),
    atPoint: {
      width: o.left === null || o.right === null ? null : mm(o.left + o.right),
      height: o.below === null || o.above === null ? null : mm(o.below + o.above),
    },
    ...(figure
      ? { fits: figure.fits, clearFor: { widthAtFigureHeight: mm(figure.width), heightAtFigureWidth: mm(figure.height) }, ...(figure.bottom === null ? {} : { standsAt: at(0, figure.bottom) }) }
      : {}),
  };
}

const CHORDS = 180;

export const measureCommands: readonly AnyCommand[] = [
  defineCommand({
    id: 'measure.distance',
    title: 'Abstand messen',
    description:
      'The shortest distance in metres between two objects, faces, groups or points, measured on the real surfaces (after modifiers and pose), with the place on both sides. ' +
      'Returns `distance`, `a` and `b` ({ object, face, point }), `delta` (from a to b per world axis) and `boxGap` (gap of the bounding boxes per axis; negative = they overlap by that much). ' +
      'Distance 0 means that the surfaces touch or cross; `inside` tells that one lies entirely within the other. Changes nothing. Example: { a: "Shelf", b: "Wall" }.',
    params: z.object({ a: side('First side'), b: side('Second side') }),
    history: false,
    async run(ctx, p) {
      const state = await settled(ctx);
      const [a, b] = [soupOf(state, p.a as Side), soupOf(state, p.b as Side)];
      const shared = a.ids.find((id) => b.ids.includes(id));
      if (shared !== undefined && typeof p.a === 'string' && typeof p.b === 'string') throw new Error(`"${state.objects[shared].name}" belongs to both sides`);
      const hit = closestPoints(a.soup, b.soup)!;
      const place = (s: typeof a, t: number, point: Vec3) => ({
        ...(s.ids.length > 0 ? { object: state.objects[s.soup.ids[s.soup.owner[t]]]?.name ?? s.label, ...(state.objects[s.ids[0]].mesh.faces.length > 0 || s.ids.length > 1 ? { face: s.soup.face[t] } : {}) } : {}),
        point: mm3(point),
      });
      const box = (s: Soup) => [0, 1, 2].map((axis) => {
        let min = Infinity;
        let max = -Infinity;
        for (let i = axis; i < s.positions.length; i += 3) {
          min = Math.min(min, s.positions[i]);
          max = Math.max(max, s.positions[i]);
        }
        return [min, max] as const;
      });
      const [ba, bb] = [box(a.soup), box(b.soup)];
      const first = (s: Soup): Vec3 => [s.positions[0], s.positions[1], s.positions[2]];
      const within = hit.distance === 0 ? null : enclosed(b.soup, first(a.soup)) ? 'a is inside b' : enclosed(a.soup, first(b.soup)) ? 'b is inside a' : null;
      return {
        distance: mm(hit.distance),
        a: place(a, hit.triangleA, hit.a),
        b: place(b, hit.triangleB, hit.b),
        delta: mm3(sub(hit.b, hit.a)),
        boxGap: [0, 1, 2].map((i) => mm(Math.max(ba[i][0] - bb[i][1], bb[i][0] - ba[i][1]))),
        ...(within ? { inside: within } : {}),
      };
    },
  }),

  defineCommand({
    id: 'measure.opening',
    title: 'Lichte Öffnung messen',
    description:
      'The clear width and height of doors, windows and gaps, and whether a figure fits through. Give `object` (a wall or frame) to find and measure every opening in it, or `point` (a world point in the opening) to measure that one. ' +
      '`direction` is the way one goes through; default: across the thinnest side of the wall, or for a point across the narrowest passage there. ' +
      '`width` x `height` is the largest free rectangle around the point (an arch or a slanted reveal makes it smaller than the free size `atPoint`, which is measured straight through the point; null = open on a side). ' +
      '`figure` { width, height } (default 0.6 x 1.9 m) is tested standing upright at any height within the opening: `fits`, `standsAt` and `clearFor` (the clear width over its height and the clear height over its width). ' +
      'With `point`, `ids` limits what can be in the way (default: all visible objects) and `depth` how far before and behind the point it counts (default 1 m, unlimited when ids are given). Changes nothing. ' +
      'Example: { object: "Wall", figure: { width: 0.6, height: 1.9 } }.',
    params: z.object({
      object: z.string().optional().describe('The wall, frame or building part with the openings (with everything attached to it).'),
      point: point3.optional().describe('World point inside the opening.'),
      direction: point3.optional().describe('World direction one goes through, e.g. [0, 0, 1].'),
      ids: idsField('With point: the objects that count as obstacles'),
      depth: num.positive().optional().describe('With point: metres along the direction in which obstacles count, half on either side.'),
      figure: figureParam.default({ width: 0.6, height: 1.9 }),
      minSize: num.positive().default(0.1).describe('With object: smaller openings are left out (metres).'),
    }),
    history: false,
    async run(ctx, p) {
      if ((p.object === undefined) === (p.point === undefined)) throw new Error('Give either object (measure all its openings) or point (measure the opening there)');
      const state = await settled(ctx);
      if (p.object !== undefined) {
        const { soup, label, ids } = soupOf(state, p.object);
        const box = unionBounds(ids.map((id) => objectWorldBounds(state, id)));
        if (!box) throw new Error(`"${label}" has no geometry`);
        const { size } = describeBounds(box);
        let direction = p.direction;
        if (!direction) {
          // The thin side of the wall in its own axes, so that a turned wall is seen straight on.
          const own = wallNormal(soup);
          direction = own ?? (size[0] <= size[2] ? [1, 0, 0] : [0, 0, 1]);
        }
        const openings = findOpenings(soup, direction, p.minSize).flatMap((point) => {
          const o = measureOpening(soup, point, direction, { figure: p.figure });
          return o ? [describeOpening(o)] : [];
        });
        const { items, more } = shortList(openings, 20);
        return { object: label, direction: mm3(unit(direction)), count: openings.length, openings: items, ...(more ? { more } : {}) };
      }
      const ids = objectsOf(state, p.ids, undefined, 'visible');
      const soup = worldSoup(state, ids);
      if (soup.owner.length === 0) throw new Error('There is no geometry to measure against');
      const point = p.point!;
      const direction = p.direction ?? narrowestPassage(soup, point);
      const o = measureOpening(soup, point, direction, { depth: p.depth ?? (p.ids ? undefined : 1), figure: p.figure });
      if (!o) throw new Error(`Seen along ${JSON.stringify(mm3(unit(direction)))} the point ${JSON.stringify(point)} is covered by geometry; give a point in the free part of the opening, another direction, or a smaller depth`);
      return describeOpening(o);
    },
  }),

  defineCommand({
    id: 'measure.thickness',
    title: 'Wandstärke messen',
    description:
      'The thickness of the material of an object. With `point` (world): from the surface place nearest to it straight through to the other side; `direction` (into the material) replaces the way against the surface normal. ' +
      'Without a point: many places spread over the whole surface; returns the smallest, median and largest thickness and the thinnest places. The object must be closed there (an open sheet has no thickness: null). Changes nothing. ' +
      'Example: { object: "Vase" } or { object: "Wall", point: [1, 1.2, 0] }.',
    params: z.object({
      object: z.string().describe('The object (id or name).'),
      point: point3.optional().describe('World point near the surface.'),
      direction: point3.optional().describe('With point: world direction into the material.'),
      samples: z.number().int().min(10).max(20000).default(1000).describe('Without a point: number of places.'),
    }),
    history: false,
    async run(ctx, p) {
      const state = await settled(ctx);
      const id = resolveObjectId(state, p.object);
      const { name } = state.objects[id];
      const soup = worldSoup(state, [id]);
      if (soup.owner.length === 0) throw new Error(`"${name}" has no geometry`);
      const bvh = new Bvh(soup.positions);
      // From a hair below the surface to the first face seen from behind.
      const through = (from: Vec3, inward: Vec3): number | null => {
        const start = addScaled(from, inward, 1e-6);
        return bvh.closest(...start, ...inward, 0, 1e300, true, ...inward) ? bvh.hitT + 1e-6 : null;
      };
      if (p.point) {
        const hit = closestPoints(pointSoup(p.point), soup)!;
        const normal = unit(areaNormal(soup.positions, hit.triangleB), 'normal');
        const inward = p.direction ? unit(p.direction) : (normal.map((v) => -v + 0) as Vec3);
        const thickness = through(hit.b, inward);
        return { object: name, thickness: thickness === null ? null : mm(thickness), at: mm3(hit.b), face: soup.face[hit.triangleB], ...(thickness === null ? {} : { through: mm3(addScaled(hit.b, inward, thickness)) }), direction: mm3(inward) };
      }
      const areas = Array.from(soup.owner, (_, t) => Math.hypot(...areaNormal(soup.positions, t)) / 2);
      const total = areas.reduce((a, b) => a + b, 0);
      if (!(total > 0)) throw new Error(`"${name}" has no surface`);
      const found: { thickness: number; at: Vec3; face: number }[] = [];
      let open = 0;
      let sum = 0;
      let next = 0.5;
      for (let t = 0; t < areas.length; t++) {
        const end = sum + (areas[t] / total) * p.samples;
        // Every triangle is looked at in its middle, large ones at further places.
        const places: [number, number][] = areas[t] > 0 ? [[1 / 3, 1 / 3]] : [];
        for (; next < end; next++) {
          const a = (next * 0.754877666) % 1;
          const b = (next * 0.569840291) % 1;
          places.push(a + b > 1 ? [1 - a, 1 - b] : [a, b]);
        }
        sum = end;
        const o = t * 9;
        const p0: Vec3 = [soup.positions[o], soup.positions[o + 1], soup.positions[o + 2]];
        const e1: Vec3 = [soup.positions[o + 3] - p0[0], soup.positions[o + 4] - p0[1], soup.positions[o + 5] - p0[2]];
        const e2: Vec3 = [soup.positions[o + 6] - p0[0], soup.positions[o + 7] - p0[1], soup.positions[o + 8] - p0[2]];
        for (const [u, v] of places) {
          const at = addScaled(addScaled(p0, e1, u), e2, v);
          const thickness = through(at, unit(areaNormal(soup.positions, t)).map((x) => -x) as Vec3);
          if (thickness === null) open++;
          else found.push({ thickness, at, face: soup.face[t] });
        }
      }
      if (found.length === 0) return { object: name, thickness: null, message: 'Nothing lies behind any face: the surface is open or its faces look inwards.' };
      found.sort((a, b) => a.thickness - b.thickness);
      const thinnest: typeof found = [];
      for (const place of found) {
        if (thinnest.length === 5) break;
        if (!thinnest.some((o) => o.face === place.face)) thinnest.push(place);
      }
      return {
        object: name,
        min: mm(found[0].thickness),
        median: mm(found[found.length >> 1].thickness),
        max: mm(found.at(-1)!.thickness),
        places: found.length + open,
        ...(open > 0 ? { withoutOtherSide: open } : {}),
        thinnest: thinnest.map((o) => ({ thickness: mm(o.thickness), at: mm3(o.at), face: o.face })),
      };
    },
  }),

  defineCommand({
    id: 'measure.surface',
    title: 'Oberfläche und Volumen messen',
    description:
      'Surface area (m²), volume (m³), triangles and size of objects in world space, with modifiers, pose and scale; per object, per material and in total. ' +
      'The volume is only exact for a closed surface: `closed` tells, otherwise it is reported as null. Overlapping objects are counted separately. Changes nothing. Example: { ids: ["Bridge *"] }.',
    params: z.object({
      ids: idsField('Objects (with what is attached to them); default the selection, or all visible objects when nothing is selected'),
      groups: groupsField('Groups'),
      maxObjects: z.number().int().min(1).max(1000).default(30).describe('At most this many objects are listed (largest area first); the totals cover all.'),
    }),
    history: false,
    async run(ctx, p) {
      const state = await settled(ctx);
      const ids = objectsOf(state, p.ids, p.groups, state.selection.length > 0 ? 'selection' : 'visible').filter((id) => state.objects[id].mesh.faces.length > 0);
      const materials = new Map<string, number>();
      const objects = ids.map((id) => {
        const obj = state.objects[id];
        const mesh = posedMesh(state, id);
        const soup = worldSoup(state, [id]);
        let area = 0;
        let volume = 0;
        const origin = [soup.positions[0], soup.positions[1], soup.positions[2]];
        for (let t = 0; t < soup.owner.length; t++) {
          const n = areaNormal(soup.positions, t);
          const own = Math.hypot(...n) / 2;
          area += own;
          volume += dot([soup.positions[t * 9] - origin[0], soup.positions[t * 9 + 1] - origin[1], soup.positions[t * 9 + 2] - origin[2]], n) / 6;
          const material = shownFaceMaterial(mesh, soup.face[t], obj.materialId);
          const label = material === null ? 'none' : (state.materials[material]?.name ?? material);
          materials.set(label, (materials.get(label) ?? 0) + own);
        }
        const check = checkMesh(mesh);
        const closed = check.closed && check.flippedFaceCount === 0;
        const box = objectWorldBounds(state, id);
        return { name: obj.name, area, volume: closed ? volume : null, closed, openEdges: check.openEdges, triangles: soup.owner.length, size: box ? describeBounds(box).size : [0, 0, 0] };
      });
      const box = unionBounds(ids.map((id) => objectWorldBounds(state, id)));
      const byArea = [...objects].sort((a, b) => b.area - a.area);
      const { items, more } = shortList(byArea, p.maxObjects);
      const m2 = (v: number) => Math.round(v * 1e6) / 1e6;
      const m3 = (v: number) => Math.round(v * 1e9) / 1e9;
      return {
        area: m2(objects.reduce((s, o) => s + o.area, 0)),
        volume: objects.some((o) => o.volume === null) ? null : m3(objects.reduce((s, o) => s + o.volume!, 0)),
        triangles: objects.reduce((s, o) => s + o.triangles, 0),
        ...(box ? { bounds: describeBounds(box) } : {}),
        materials: shortList([...materials].sort((a, b) => b[1] - a[1]).map(([name, area]) => ({ name, area: m2(area) })), 30).items,
        objects: items.map((o) => ({ ...o, area: m2(o.area), volume: o.volume === null ? null : m3(o.volume), size: mm3(o.size), ...(o.openEdges > 0 ? {} : { openEdges: undefined }) })),
        ...(more ? { moreObjects: more } : {}),
      };
    },
  }),

  defineCommand({
    id: 'measure.stairs',
    title: 'Treppen und Rampen messen',
    description:
      'Reads steps and ramps off the faces one walks on. Steps: count, height (`rise`) and depth (`going`: from front edge to front edge) of every step with mean, smallest and largest, the clear width, the slope in degrees and `stepRule` = 2 x rise + going (comfortable: 0.59 to 0.65 m). ' +
      'The first step is measured from `base` (default: the lowest point of the given objects). `irregular` lists steps whose height or depth is off the usual one by more than 5 mm. ' +
      'Ramps: slope in degrees and percent, height, length and width per sloped surface between 1 and 60 degrees. Turning stairs are measured between the middles of the treads. Changes nothing. Example: { ids: ["Stairs"] }.',
    params: z.object({
      ids: idsField('The stairs or ramp; default the selection'),
      groups: groupsField('Groups'),
      base: num.optional().describe('World height of the floor the stairs start from.'),
      minWidth: num.positive().default(0.2).describe('Horizontal faces narrower than this (rails, caps) are no steps.'),
      maxSlope: num.positive().max(89).default(60).describe('Steeper faces are no ramps (degrees).'),
    }),
    history: false,
    async run(ctx, p) {
      const state = await settled(ctx);
      const soup = worldSoup(state, objectsOf(state, p.ids, p.groups, 'selection'));
      if (soup.owner.length === 0) throw new Error('The given objects have no geometry');
      const stairs = measureStairs(soup, { base: p.base, minWidth: p.minWidth });
      const ramps = measureRamps(soup, { maxSlope: p.maxSlope });
      if (!stairs && ramps.length === 0) return { steps: 0, ramps: [], message: 'No horizontal steps and no sloped surfaces found.' };
      const usual = (list: number[]) => [...list].sort((a, b) => a - b)[list.length >> 1];
      const result: Record<string, unknown> = { steps: stairs?.steps.length ?? 0 };
      if (stairs) {
        const { steps } = stairs;
        const rise = usual(steps.map((s) => s.rise));
        const going = usual((steps.length > 1 ? steps.slice(0, -1) : steps).map((s) => s.going));
        const irregular = steps.flatMap((s, i) =>
          Math.abs(s.rise - rise) > 0.005 || (i < steps.length - 1 && Math.abs(s.going - going) > 0.005) ? [{ step: i + 1, rise: mm(s.rise), going: mm(s.going), at: mm3(s.center) }] : [],
        );
        Object.assign(result, {
          rise: { mean: mm(stairs.rise), min: mm(stairs.minRise), max: mm(stairs.maxRise) },
          going: { mean: mm(stairs.going), min: mm(stairs.minGoing), max: mm(stairs.maxGoing) },
          slope: round2(stairs.slope),
          stepRule: mm(2 * rise + going),
          width: mm(Math.min(...steps.map((s) => s.width))),
          totalRise: mm(steps.at(-1)!.y - stairs.base),
          direction: stairs.direction ? mm3(stairs.direction) : null,
          ...(stairs.direction ? {} : steps.length > 1 ? { turning: true } : {}),
          irregular: shortList(irregular, 20).items,
        });
      }
      const { items, more } = shortList(ramps, 10);
      return {
        ...result,
        ramps: items.map((r) => ({ slope: round2(r.slope), percent: round2(r.percent), rise: mm(r.rise), run: mm(r.run), length: mm(Math.hypot(r.rise, r.run)), width: mm(r.width), direction: mm3(r.direction), center: mm3(r.center) })),
        ...(more ? { moreRamps: more } : {}),
      };
    },
  }),
];

/** The horizontal direction most of the upright surface looks along: straight through a wall. */
function wallNormal(soup: Soup): Vec3 | null {
  const bins = new Map<number, { area: number; x: number; z: number }>();
  for (let t = 0; t < soup.owner.length; t++) {
    const n = areaNormal(soup.positions, t);
    const flat = Math.hypot(n[0], n[2]);
    if (flat < 1e-12 || Math.abs(n[1]) > flat * 0.2) continue;
    // Front and back count as one direction.
    const sign = n[0] > 1e-9 * flat || (Math.abs(n[0]) <= 1e-9 * flat && n[2] > 0) ? 1 : -1;
    const [x, z] = [n[0] * sign, n[2] * sign];
    const key = Math.round((Math.atan2(z, x) * 180) / Math.PI);
    const bin = bins.get(key) ?? { area: 0, x: 0, z: 0 };
    bins.set(key, { area: bin.area + flat, x: bin.x + x, z: bin.z + z });
  }
  const best = [...bins.values()].sort((a, b) => b.area - a.area)[0];
  return best ? unit([best.x, 0, best.z]) : null;
}

/** The way through at the narrowest horizontal passage at `point`. */
function narrowestPassage(soup: Soup, point: Vec3): Vec3 {
  const bvh = new Bvh(soup.positions);
  let best = Infinity;
  let across: Vec3 | null = null;
  for (let i = 0; i < CHORDS; i++) {
    const angle = (i * Math.PI) / CHORDS;
    const d: Vec3 = [Math.cos(angle), 0, Math.sin(angle)];
    if (!bvh.closest(...point, ...d, 0, 1e6)) continue;
    const forward = bvh.hitT;
    const n = areaNormal(soup.positions, bvh.hitTriangle);
    if (!bvh.closest(...point, -d[0], 0, -d[2], 0, 1e6)) continue;
    if (forward + bvh.hitT >= best - 1e-9) continue;
    best = forward + bvh.hitT;
    // Straight across the jamb, when it is hit nearly so.
    const flat = Math.hypot(n[0], n[2]);
    across = flat > 0 && Math.abs(dot(n, d)) > flat * 0.98 ? [n[0] / flat, 0, n[2] / flat] : d;
  }
  if (!across) throw new Error('Nothing limits the passage at this point to two opposite sides; give a direction');
  return openingFrame(cross(across, [0, 1, 0])).direction;
}
