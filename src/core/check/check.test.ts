// The rules on small models whose errors are known in square metres, the repair of each, and models placed together.
import { beforeAll, describe, expect, it } from 'vitest';
import { boxObject, quadObject, stateOf } from '../agent/testing';
import { defaultMaterial } from '../materials';
import { initModifiers } from '../modifiers/evaluate';
import type { DocState, PolyMesh, SceneObject, Vec3 } from '../types';
import { checkAssembly, assemblyRules, type AssemblyModel } from './assembly';
import { Exceptions, parseExceptions } from './exceptions';
import type { CheckRule, Finding } from './finding';
import { fixDocument, fixRules, type FixOptions, type FixRule } from './fix';
import { defaultLimits, limitsSchema, modelRules, type CheckLimits, type ModelRule } from './options';
import { intersectPolygons, polygonArea, subtractPolygon } from './polygon';
import { checkDocument } from './run';
import { buildScene } from './scene';
import { cameraFor, Visibility } from './visibility';

beforeAll(() => initModifiers());

const materials = { red: { ...defaultMaterial, id: 'red', name: 'Red', baseColor: '#ff0000' }, blue: { ...defaultMaterial, id: 'blue', name: 'Blue', baseColor: '#0000ff' } };
const scene = (...objects: SceneObject[]): DocState => ({ ...stateOf(objects), materials });
const check = (state: DocState, rules: readonly ModelRule[] = modelRules, limits: Partial<CheckLimits> = {}): Finding[] =>
  checkDocument(state, 'm.lowpo', { rules, limits: { ...defaultLimits, ...limits } }).findings;
const only = (state: DocState, rule: ModelRule, limits?: Partial<CheckLimits>) => check(state, [rule], limits);
const area = (findings: readonly Finding[]) => findings.reduce((sum, f) => sum + (f.area ?? 0), 0);

/** A floor of 4 x 4 m with a carpet of 2 x 3 m `above` it. */
const carpet = (above: number, material = 'blue') =>
  scene(quadObject('Floor', -2, 2, -2, 2, 0, { materialId: 'red' }), quadObject('Carpet', -1, 1, -1.5, 1.5, above, { materialId: material }));
const meshObject = (id: string, mesh: PolyMesh, extra: Partial<SceneObject> = {}): SceneObject => ({ ...boxObject(id, [1, 1, 1], [0, 0, 0], extra), mesh });
const without = (object: SceneObject, ...faces: number[]): SceneObject => ({ ...object, mesh: { ...object.mesh, faces: object.mesh.faces.filter((_, f) => !faces.includes(f)) } });
/** Index of the face whose corners all have this value on the axis. */
const faceAt = ({ mesh }: SceneObject, axis: number, value: number) => mesh.faces.findIndex((face) => face.every((v) => Math.abs(mesh.positions[v * 3 + axis] - value) < 1e-9));

describe('polygons', () => {
  const square = [0, 0, 4, 0, 4, 4, 0, 4];
  it('intersects and subtracts', () => {
    expect(polygonArea(intersectPolygons(square, [1, 1, 5, 1, 5, 3, 1, 3]))).toBeCloseTo(6, 12);
    expect(subtractPolygon(square, [1, 1, 3, 1, 3, 3, 1, 3]).reduce((sum, p) => sum + polygonArea(p), 0)).toBeCloseTo(12, 12);
    expect(intersectPolygons(square, [5, 5, 6, 5, 6, 6])).toEqual([]);
  });

  it('is not thrown off by a corner that is given twice', () => {
    const cutter = intersectPolygons(square, [4, 0, 4, 4, 0, 4, 0, 0]);
    expect(cutter).toHaveLength(8);
    const twice = intersectPolygons([0, 0, 2, 0, 2, 0, 2, 2, 0, 2], square);
    expect(polygonArea(twice)).toBeCloseTo(4, 12);
    expect(subtractPolygon(square, twice).reduce((sum, p) => sum + polygonArea(p), 0)).toBeCloseTo(12, 12);
  });
});

describe('coplanar', () => {
  it('gives the m² both faces share, both materials and a camera on the side it is seen from', () => {
    const [f, ...more] = only(carpet(0.001), 'coplanar');
    expect(more).toEqual([]);
    expect(f).toMatchObject({ rule: 'coplanar', severity: 'high', area: 6, visibleArea: 6 });
    expect([f.a!.material, f.b!.material].sort()).toEqual(['Blue', 'Red']);
    expect([f.a!.object, f.b!.object].sort()).toEqual(['Carpet', 'Floor']);
    expect(f.camera!.position[1]).toBeGreaterThan(0.5);
    expect(f.triangles!.length % 9).toBe(0);
    expect(f.triangles!.length).toBeGreaterThan(0);
  });

  it('takes the distance from the limits, 1.5 mm by default', () => {
    expect(only(carpet(0.0015), 'coplanar')).toHaveLength(1);
    expect(only(carpet(0.0016), 'coplanar')).toHaveLength(0);
    expect(only(carpet(0.004), 'coplanar', { coplanarGap: 5 })).toHaveLength(1);
  });

  it('is not high for one material, out of sight or back to back', () => {
    expect(only(carpet(0, 'red'), 'coplanar').map((f) => f.severity)).not.toContain('high');
    // A third face 1 cm above covers both.
    const covered = carpet(0);
    const lid = boxObject('Lid', [6, 1, 6], [0, 0.0001, 0], { materialId: 'red' });
    const box = boxObject('Under', [6, 1, 6], [0, -1.0001, 0], { materialId: 'red' });
    const found = only({ ...covered, objects: { ...covered.objects, Lid: lid, Under: box }, order: [...covered.order, 'Lid', 'Under'] }, 'coplanar');
    expect(found.filter((f) => f.severity === 'high')).toEqual([]);
    const back = quadObject('Back', -1, 1, -1, 1, 0, { materialId: 'blue' });
    const turned = { ...back, mesh: { ...back.mesh, faces: [[3, 2, 1, 0]] } };
    expect(only(scene(quadObject('Front', -1, 1, -1, 1, 0, { materialId: 'red' }), turned), 'coplanar')).toEqual([]);
  });

  it('finds overlaps within one object by the materials of its faces and counts no m² twice', () => {
    const quad = (x0: number, x1: number): number[] => [x0, 0, 0, x0, 0, 2, x1, 0, 2, x1, 0, 0];
    // Three layers over the same square: 2 x 2 m² of floor are covered, not 3 pairs of 4 m².
    const mesh: PolyMesh = { positions: [...quad(0, 2), ...quad(0, 2), ...quad(0, 2)], faces: [[0, 1, 2, 3], [4, 5, 6, 7], [8, 9, 10, 11]], faceMaterials: ['red', 'blue', 'blue'] };
    const found = only(scene(meshObject('Mixed', mesh)), 'coplanar');
    expect(found[0]).toMatchObject({ severity: 'high', area: 4, a: { object: 'Mixed' }, b: { object: 'Mixed' } });
    expect(found.every((f) => f.area! <= 4 + 1e-9)).toBe(true);
  });
});

describe('the other rules', () => {
  const cube = (extra?: Partial<SceneObject>) => boxObject('Cube', [2, 2, 2], [0, 0, 0], extra);

  it('leave a sound box alone', () => {
    expect(check(scene(cube()), modelRules.filter((r) => r !== 'uv'))).toEqual([]);
  });

  it('hidden: a box inside a box, m² of its surface', () => {
    const found = only(scene(cube(), boxObject('Core', [1, 1, 1], [0, 0.5, 0])), 'hidden');
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ area: 6, a: { object: 'Core' } });
    // With the lid off all but its underside can be seen.
    const open = without(cube(), faceAt(cube(), 1, 2));
    expect(only(scene(open, boxObject('Core', [1, 1, 1], [0, 0.5, 0])), 'hidden')).toMatchObject([{ area: 1, count: 2 }]);
  });

  it('intersect: deeper than 2 cm', () => {
    const post = (sunk: number) => scene(cube(), boxObject('Post', [0.5, 1, 0.5], [0, 2 - sunk, 0]));
    expect(only(post(0.015), 'intersect')).toEqual([]);
    const found = only(post(0.1), 'intersect');
    expect(found).toHaveLength(1);
    expect(found[0].message).toMatch(/10 cm|100 mm|0\.1 m/);
  });

  it('loose: a part that touches nothing', () => {
    const found = only(scene(cube(), boxObject('Lamp', [0.2, 0.2, 0.2], [0, 2.5, 0])), 'loose');
    expect(found).toHaveLength(1);
    expect(found[0].a!.object).toBe('Lamp');
    expect(only(scene(cube(), boxObject('Lamp', [0.2, 0.2, 0.2], [0, 2.003, 0])), 'loose')).toEqual([]);
  });

  it('flipped: a face that looks inwards, high because it can be seen', () => {
    const box = cube();
    const top = faceAt(box, 1, 2);
    const mesh = { ...box.mesh, faces: box.mesh.faces.map((face, f) => (f === top ? [...face].reverse() : face)) };
    const found = only(scene({ ...box, mesh }), 'flipped');
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ severity: 'high', area: 4 });
  });

  it('open_edge, non_manifold, degenerate, duplicate', () => {
    const box = cube();
    expect(only(scene(without(box, 0)), 'open_edge')).toHaveLength(1);
    const twice = { ...box, mesh: { ...box.mesh, faces: [...box.mesh.faces, box.mesh.faces[0]] } };
    expect(only(scene(twice), 'duplicate')[0]).toMatchObject({ area: 4 });
    const flat = { ...box, mesh: { ...box.mesh, positions: [...box.mesh.positions, 0, 5, 0, 0, 6, 0, 0, 7, 0], faces: [...box.mesh.faces, [8, 9, 10]] } };
    expect(only(scene(flat), 'degenerate')).toHaveLength(1);
    // Three sheets on one edge.
    const fan: PolyMesh = { positions: [0, 0, 0, 0, 1, 0, 1, 0, 0, -1, 0, 0, 0, 0, 1], faces: [[0, 1, 2], [0, 1, 3], [0, 1, 4]] };
    expect(only(scene(meshObject('Fan', fan)), 'non_manifold')).toHaveLength(1);
  });

  it('thin, budget, size, origin, naming, uv', () => {
    expect(only(scene(boxObject('Sheet', [2, 2, 0.001], [0, 0, 0])), 'thin')).toHaveLength(1);
    expect(only(scene(boxObject('Board', [2, 2, 0.01], [0, 0, 0])), 'thin')).toEqual([]);
    expect(only(scene(cube()), 'budget', { maxTriangles: 11 })).toHaveLength(1);
    expect(only(scene(cube()), 'budget', { maxTriangles: 12 })).toEqual([]);
    expect(only(scene(cube()), 'size', { maxSize: 1 })).toHaveLength(1);
    expect(only(scene(boxObject('High', [1, 1, 1], [0, 3, 0])), 'origin')).toHaveLength(1);
    expect(only(scene(cube({ materialId: 'red' })), 'naming', { materials: ['Bl*'] })).toHaveLength(1);
    expect(only(scene(cube({ materialId: 'red' })), 'naming', { materials: ['R?d'] })).toEqual([]);
    expect(only(scene(cube({ materialId: 'red' })), 'uv')).toHaveLength(1);
  });

  it('give the same findings every time and refuse limits that do not exist', () => {
    const state = scene(cube(), boxObject('Core', [1, 1, 1], [0, 0.5, 0]), quadObject('Top', -1, 1, -1, 1, 2, { materialId: 'blue' }));
    expect(check(state)).toEqual(check(state));
    expect(limitsSchema.safeParse({ gap: 1 }).success).toBe(false);
  });
});

it('has a camera for parts whose faces have no area', () => {
  // Their normal is zero: there is no direction to look from.
  const none = [0, 0, 0];
  const view = new Visibility(buildScene([{ name: 'm', state: scene(boxObject('Box', [1, 1, 1], [0, 0, 0])) }])).view(0, 3, 0, none, 3e-4);
  for (const v of [view, { ...view, open: 0 }]) {
    const { position, target } = cameraFor([0, 3, 0], 1, v, none);
    expect(position.every(Number.isFinite)).toBe(true);
    expect(Math.hypot(position[0] - target[0], position[1] - target[1], position[2] - target[2])).toBeGreaterThan(1);
  }
});

describe('exceptions', () => {
  const findings = only(carpet(0), 'coplanar');
  const entry = { model: 'm', rule: 'coplanar' as const, objects: ['Floor', 'Carpet'], reason: 'baked shadow' };

  it('hide exactly the finding they name', () => {
    const list = new Exceptions([entry, { ...entry, objects: ['Floor'] }, { ...entry, model: 'other' }, { ...entry, area: 3 }]);
    expect(list.apply('C:/x/m.lowpo', findings)).toEqual([]);
    expect(list.hidden).toBe(1);
    // The model `other` was not checked, so its exception is not called unused.
    expect(list.unused(['C:/x/m.lowpo'], ['coplanar'])).toEqual([{ ...entry, objects: ['Floor'] }, { ...entry, area: 3 }]);
  });

  it('show it again when it has grown, and hide none of several', () => {
    expect(new Exceptions([{ ...entry, area: 3 }]).apply('m.obj', findings)).toHaveLength(1);
    const list = new Exceptions([entry]);
    expect(list.apply('m.obj', [...findings, { ...findings[0], position: [9, 9, 9] }])).toHaveLength(2);
    expect(list.ambiguous()).toEqual([{ exception: entry, findings: 2 }]);
  });

  it('name the entry of the file that is wrong', () => {
    expect(parseExceptions(JSON.stringify({ exceptions: [entry] }), 'e.json')).toEqual([entry]);
    expect(() => parseExceptions(JSON.stringify([entry, { ...entry, reason: ' ' }]), 'e.json')).toThrow(/entry 2: reason/);
    expect(() => parseExceptions('{', 'e.json')).toThrow(/not valid JSON/);
  });
});

describe('fixDocument', () => {
  const options = (rules: readonly FixRule[], extra: Partial<FixOptions> = {}): FixOptions => ({ rules, lift: 0.003, mode: 'lift', hole: 0.05, limits: defaultLimits, ...extra });
  const top = (state: DocState, id: string) => {
    const ys = state.objects[id].mesh.positions.filter((_, i) => i % 3 === 1);
    return Math.max(...ys) + state.objects[id].transform.position[1];
  };

  it('lifts the smaller face 3 mm and leaves the larger one', () => {
    const before = carpet(0);
    const { state, report, look } = fixDocument(before, options(['coplanar']));
    expect(top(state, 'Carpet')).toBeCloseTo(0.003, 9);
    expect(state.objects.Floor).toBe(before.objects.Floor);
    expect(report).toMatchObject({ lifted: 1, largestLift: 3, objects: ['Carpet'] });
    // Only at the rim, for those who look along the floor.
    expect(look.changed).toBeLessThan(look.rays * 0.02);
    expect(only(state, 'coplanar')).toEqual([]);
  });

  it('cuts the covered part out of the lower face instead', () => {
    const { state } = fixDocument(carpet(0), options(['coplanar'], { mode: 'cut' }));
    expect(top(state, 'Carpet')).toBe(0);
    expect(only(state, 'coplanar')).toEqual([]);
    // 16 m² of floor less 6 m² under the carpet.
    const { mesh } = state.objects.Floor;
    const m2 = mesh.faces.reduce((sum, face) => sum + polygonArea(face.flatMap((v) => [mesh.positions[v * 3], mesh.positions[v * 3 + 2]])), 0);
    expect(Math.abs(m2)).toBeCloseTo(10, 6);
  });

  it('removes hidden, duplicate and degenerate faces and keeps what can be seen', () => {
    const cube = boxObject('Cube', [2, 2, 2], [0, 0, 0]);
    const mesh = { ...cube.mesh, positions: [...cube.mesh.positions, 0, 5, 0, 0, 6, 0, 0, 7, 0], faces: [...cube.mesh.faces, cube.mesh.faces[0], [8, 9, 10]] };
    const { state, report, look } = fixDocument(scene({ ...cube, mesh }, boxObject('Core', [1, 1, 1], [0, 0.5, 0])), options(['degenerate', 'duplicate', 'hidden']));
    expect(report.removed).toEqual({ degenerate: 1, duplicate: 1, hidden: 6 });
    expect(state.objects.Cube.mesh.faces).toHaveLength(6);
    expect(state.objects.Core.mesh.faces).toHaveLength(0);
    expect(look.changed).toBe(0);
  });

  it('turns flipped faces and closes small holes only', () => {
    const box = boxObject('Cube', [2, 2, 2], [0, 0, 0]);
    const mesh = { ...box.mesh, faces: box.mesh.faces.map((face, f) => (f === 0 ? [...face].reverse() : face)) };
    const turned = fixDocument(scene({ ...box, mesh }), options(['flipped']));
    expect(turned.report.turned).toBe(1);
    expect(only(turned.state, 'flipped')).toEqual([]);
    const open = scene(without(box, faceAt(box, 1, 2)));
    expect(fixDocument(open, options(['open_edge'])).state).toBe(open);
    const closed = fixDocument(open, options(['open_edge'], { hole: 3 }));
    expect(closed.report.holesClosed).toBe(1);
    expect(only(closed.state, 'open_edge')).toEqual([]);
  });

  it('leaves objects with modifiers and those that were not asked for alone', () => {
    const base = carpet(0);
    const mirrored = { ...base, objects: { ...base.objects, Carpet: { ...base.objects.Carpet, modifiers: [{ id: 'x', type: 'mirror' as const, enabled: true, axes: { x: true, y: false, z: false }, mergeDistance: 0 }] } } };
    const { state, report } = fixDocument(mirrored, options(fixRules));
    expect(state.objects.Carpet).toBe(mirrored.objects.Carpet);
    expect(report.notes.join()).toContain('Carpet');
    const asked = fixDocument(base, options(['coplanar'], { ids: ['Floor'] }));
    expect(asked.state.objects.Carpet).toBe(base.objects.Carpet);
  });
});

describe('models placed together', () => {
  const at = (name: string, state: DocState, position: Vec3 = [0, 0, 0], extra: Partial<AssemblyModel> = {}): AssemblyModel => ({ name, state, position, rotation: [0, 0, 0], scale: [1, 1, 1], ...extra });
  const run = (models: AssemblyModel[], ...rules: CheckRule[]) =>
    checkAssembly(models, 'a.json', { rules: rules.length ? assemblyRules.filter((r) => rules.includes(r)) : assemblyRules, limits: defaultLimits }).findings;
  /** A wall 6 x 3 m, 0.2 m thick, with a doorway 1 x 2 m whose left side is at x = 0. */
  const wall = scene(boxObject('Left', [3, 3, 0.2], [-1.5, 0, 0], { materialId: 'red' }), boxObject('Right', [2, 3, 0.2], [2, 0, 0], { materialId: 'red' }), boxObject('Lintel', [1, 1, 0.2], [0.5, 2, 0], { materialId: 'red' }));
  /** A leaf that hangs at its left edge and leaves `slit` at the right and at the top. */
  const leaf = (slit: number) => scene(boxObject('Leaf', [1 - slit, 2 - slit, 0.05], [(1 - slit) / 2, 0, 0], { materialId: 'blue' }));

  it('reports only what is wrong between them', () => {
    const own = carpet(0);
    expect(run([at('House', own)], 'coplanar')).toEqual([]);
    const found = run([at('Floor', scene(quadObject('F', -2, 2, -2, 2, 0, { materialId: 'red' }))), at('Rug', scene(quadObject('R', -1, 1, -1, 1, 0, { materialId: 'blue' })), [0.5, 0, 0])], 'coplanar');
    expect(found).toHaveLength(1);
    expect(found[0].area).toBeCloseTo(4, 6);
    expect([found[0].a!.model, found[0].b!.model].sort()).toEqual(['Floor', 'Rug']);
  });

  it('gap: slits wider than allowed, by side', () => {
    expect(run([at('Wall', wall), at('Door', leaf(0.004), [0.002, 0, 0], { gap: { max: 5 } })], 'gap')).toEqual([]);
    const found = run([at('Wall', wall), at('Door', leaf(0.03), [0, 0, 0], { gap: { max: 5 } })], 'gap');
    expect(found.map((f) => f.message)).toEqual([expect.stringContaining('30 mm'), expect.stringContaining('30 mm')]);
    expect(found.map((f) => /at the (\w+)/.exec(f.message!)![1]).sort()).toEqual(['right', 'top']);
    expect(run([at('Wall', wall), at('Door', leaf(0), [0, 0, 5], { gap: { max: 5 } })], 'gap')[0].message).toContain('no frame');
  });

  it('sign: floating, stuck, over the edge, or right', () => {
    const sign = scene(boxObject('Board', [1, 0.5, 0.04], [0, 0, 0], { materialId: 'blue' }));
    const place = (x: number, z: number) => run([at('Wall', wall), at('Sign', sign, [x, 1, z], { sign: { maxDistance: 10, overhang: 0.02 } })], 'sign').map((f) => f.message);
    expect(place(-1.5, 0.122)).toEqual([]);
    expect(place(-1.5, 0.17)).toEqual([expect.stringMatching(/floats 50 mm/)]);
    expect(place(-1.5, 0.09)).toEqual([expect.stringMatching(/stuck/)]);
    expect(place(-2.8, 0.122)).toEqual([expect.stringMatching(/over the edge/)]);
    expect(place(-1.5, 3)).toEqual([expect.stringMatching(/Nothing is behind/)]);
  });

  it('sweep: the angle at which a door hits something', () => {
    const sweep = { axis: [0, 1, 0] as Vec3, pivot: [0, 0, 0] as Vec3, from: 0, to: -90, step: 2, clearance: 2 };
    // Turned by -90 degrees the leaf points to +z.
    const door = at('Door', leaf(0.01), [0.005, 0, 0.13], { sweep });
    expect(run([at('Wall', wall), door], 'sweep')).toEqual([]);
    const found = run([at('Wall', wall), at('Crate', scene(boxObject('Crate', [0.4, 0.5, 0.4], [0.2, 0, 0.9]))), door], 'sweep');
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ severity: 'high', b: { object: 'Crate', model: 'Crate' } });
    const angle = Number(/at -([\d.]+)°/.exec(found[0].message!)![1]);
    // The corner of the crate nearest to the leaf is at x 0.4, z 0.7.
    expect(angle).toBeGreaterThan(48);
    expect(angle).toBeLessThan(62);
  });

  it('loose and intersect between models', () => {
    const crate = scene(boxObject('Crate', [1, 1, 1], [0, 0, 0]));
    expect(run([at('Wall', wall), at('Crate', crate, [0, 5, 0])], 'loose').map((f) => f.message)).toEqual(['"Crate" touches no other model']);
    expect(run([at('Wall', wall), at('Crate', crate, [-1.5, 0, 0.4])], 'intersect')).toHaveLength(1);
  });
});
