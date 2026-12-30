import { beforeEach, describe, expect, it } from 'vitest';
import { solidVolume } from '../mesh/solid';
import { expectSolid, faceArea, faceVector, flickeringFaces } from '../mesh/solidTesting';
import { transformMatrix } from '../modifiers/boolean';
import { applyMat } from '../transformMath';
import type { PolyMesh, SceneObject } from '../types';
import { testContext } from './testContext';

let t: ReturnType<typeof testContext>;
beforeEach(() => {
  t = testContext();
});

/** The separate bodies of a mesh. */
function shells(mesh: PolyMesh): PolyMesh[] {
  const root = Array.from({ length: mesh.positions.length / 3 }, (_, i) => i);
  const find = (v: number): number => (root[v] === v ? v : (root[v] = find(root[v])));
  for (const f of mesh.faces) for (const v of f) root[find(v)] = find(f[0]);
  const by = new Map<number, number[]>();
  mesh.faces.forEach((f, i) => by.set(find(f[0]), [...(by.get(find(f[0])) ?? []), i]));
  return [...by.values()].map((list) => ({ positions: mesh.positions, faces: list.map((i) => mesh.faces[i]) }));
}

function inWorld(o: SceneObject): PolyMesh {
  const m = transformMatrix(o.transform);
  const positions: number[] = [];
  const p = o.mesh.positions;
  for (let i = 0; i < p.length; i += 3) positions.push(...applyMat(m, p[i], p[i + 1], p[i + 2]));
  return { ...o.mesh, positions };
}

/** Runs a build command and checks what holds for all of them; returns result and objects. */
async function build(id: string, params: Record<string, unknown>) {
  const r = await t.run(id, params);
  const objects: SceneObject[] = r.objects.map((o: { id: string }) => t.object(o.id));
  for (const o of objects) {
    expectSolid(o.mesh);
    // Every body for itself is closed and faces outwards.
    for (const shell of shells(o.mesh)) {
      expectSolid(shell);
      expect(solidVolume(shell)).toBeGreaterThan(1e-9);
    }
    expect(o.materialId).not.toBeNull();
  }
  expect(flickeringFaces(objects.map(inWorld))).toEqual([]);
  expect(r.closed).toBe(true);
  return { r, objects, part: (name: string) => objects.find((o) => o.name === name)! };
}
const volume = (o: SceneObject) => solidVolume(o.mesh);

/** Area of the faces with a material. */
const areaOf = (o: SceneObject, material: string) => {
  const id = Object.values(t.state.materials).find((m) => m.name === material)!.id;
  return o.mesh.faces.reduce((sum, f, i) => sum + ((o.mesh.faceMaterials?.[i] ?? o.materialId) === id ? faceArea(o.mesh, f) : 0), 0);
};

describe('build.wall', () => {
  it('cuts openings with reveals out of a straight wall', async () => {
    const { r, objects } = await build('build.wall', {
      points: [[2, 1], [7, 1]], height: 2.5, thickness: 0.2,
      openings: [{ type: 'hole', position: 1, width: 1, height: 2 }, { type: 'hole', position: 3.5, width: 1.2, height: 1, sill: 0.9 }],
    });
    expect(objects).toHaveLength(1);
    expect(r).toMatchObject({ length: 5, openings: 2, groupId: null, materials: { wall: 'Wand', inner: 'Innenwand', reveal: 'Laibung' } });
    expect(volume(objects[0])).toBeCloseTo((5 * 2.5 - 2 - 1.2) * 0.2, 6);
    expect(r.bounds).toMatchObject({ min: [2, 0, 0.9], max: [7, 2.5, 1.1] });
    // Two jambs and a head for the door, four sides for the window.
    expect(areaOf(objects[0], 'Laibung')).toBeCloseTo((2 + 2 + 1 + 2 * (1.2 + 1)) * 0.2, 6);
    expect(areaOf(objects[0], 'Innenwand')).toBeCloseTo(5 * 2.5 - 2 - 1.2, 6);
    await t.run('history.undo');
    expect(t.state.order).toEqual([]);
    expect(t.state.materials).toEqual({});
  });

  it('goes around corners, slopes, and takes arches', async () => {
    const corner = await build('build.wall', { points: [[0, 0], [4, 0], [4, 3]], thickness: 0.2, height: 2 });
    expect(volume(corner.objects[0])).toBeCloseTo((4 + 3) * 0.2 * 2, 6);
    const ring = await build('build.wall', { points: [[0, 0], [4, 0], [4, 3], [0, 3]], closed: true, align: 'left', thickness: 0.2, height: 2 });
    expect(volume(ring.objects[0])).toBeCloseTo((4 * 3 - 3.6 * 2.6) * 2, 6);
    const slope = await build('build.wall', { points: [[0, 0], [4, 0]], height: 2, endHeight: 3, thickness: 0.2 });
    expect(volume(slope.objects[0])).toBeCloseTo(4 * 2.5 * 0.2, 6);
    const gable = await build('build.wall', { points: [[0, 0], [4, 0]], height: 2, gableHeight: 1, thickness: 0.2, openings: [{ type: 'hole', position: 2, width: 1, height: 2, rise: 0.5 }] });
    // A 16-sided half circle over a rectangle.
    const arch = 1 * 1.5 + 0.5 * 16 * 0.25 * Math.sin(Math.PI / 16);
    expect(volume(gable.objects[0])).toBeCloseTo((4 * 2 + 2 - arch) * 0.2, 6);
  });

  it('hangs windows and doors in the openings', async () => {
    const { r, part } = await build('build.wall', {
      points: [[0, 0], [0, 6]],
      openings: [{ type: 'door', position: 1.5, open: 90 }, { type: 'window', position: 4, columns: 2, barsY: 1 }],
    });
    expect(r.objects.map((o: { name: string }) => o.name)).toEqual(['Wand', 'Tür 1 Zarge', 'Tür 1 Türblatt', 'Fenster 2 Fensterrahmen', 'Fenster 2 Fensterflügel 1', 'Fenster 2 Fensterflügel 2', 'Fenster 2 Fensterbank']);
    // Along +Z the right side is -X: the open leaf reaches to +X, the sill to -X.
    const leaf = inWorld(part('Tür 1 Türblatt')).positions.filter((_, i) => i % 3 === 0);
    expect(Math.max(...leaf)).toBeGreaterThan(0.75);
    expect(r.bounds.min[0]).toBeCloseTo(-0.16, 6);
    expect(t.state.groups[r.groupId].name).toBe('Wand');
  });

  it('explains openings that do not fit', async () => {
    const wall = (opening: object) => t.run('build.wall', { points: [[0, 0], [3, 0]], openings: [{ type: 'hole', ...opening }] });
    await expect(wall({ position: 0.2 })).rejects.toThrow('does not fit');
    await expect(wall({ position: 1.5, height: 2.6 })).rejects.toThrow('the wall ends at 2.500 m');
    await expect(wall({ position: 1.5, wall: 1 })).rejects.toThrow('only the walls 0 to 0');
    await expect(t.run('build.wall', { points: [[0, 0], [3, 0]], openings: [{ type: 'hole', position: 1 }, { type: 'hole', position: 1.5 }] })).rejects.toThrow('overlap');
    expect(t.state.order).toEqual([]);
  });
});

describe('build.room', () => {
  const l = [[0, 0], [6, 0], [6, 3], [3, 3], [3, 5], [0, 5]];
  it('builds an L-shaped room, whichever way its corners run', async () => {
    for (const points of [l, [...l].reverse()]) {
      const { r, part } = await build('build.room', { points, name: 'Küche', openings: [{ type: 'door', wall: 0, position: 1 }, { type: 'window', wall: 1, position: 1, width: 1 }] });
      expect(r).toMatchObject({ floorArea: 24, volume: 60, walls: 6 });
      expect(r.bounds.min[1]).toBeCloseTo(-0.2, 6);
      expect(r.bounds.max[1]).toBeCloseTo(2.7, 6);
      expect(volume(part('Wand'))).toBeCloseTo(((6.48 * 3.48 + 3.48 * 2) - 24) * 2.5 - 0.24 * (0.9 * 2.05 + 1.2), 5);
      t = testContext();
    }
  });

  it('keeps the numbers of the walls as given', async () => {
    for (const points of [[[0, 0], [4, 0], [4, 3], [0, 3]], [[0, 0], [0, 3], [4, 3], [4, 0]]]) {
      const [a, b] = points;
      const { part } = await build('build.room', { points, openings: [{ type: 'door', wall: 0, position: 1 }] });
      const leaf = part('Tür 1 Zarge').transform.position;
      const length = Math.hypot(b[0] - a[0], b[1] - a[1]);
      const along = [a[0] + (b[0] - a[0]) / length, a[1] + (b[1] - a[1]) / length];
      // Outside the footprint by half the wall.
      expect(Math.hypot(leaf[0] - along[0], leaf[2] - along[1])).toBeCloseTo(0.12, 6);
      expect(Math.min(leaf[0], leaf[2])).toBeCloseTo(-0.12, 6);
      t = testContext();
    }
  });
});

describe('build.window, build.door, build.frame', () => {
  it('builds windows whose casements hang on their hinges', async () => {
    const { r, part } = await build('build.window', { width: 1.2, height: 1.4, columns: 2, barsX: 1, barsY: 2, open: 45 });
    expect(r.bounds.max[1]).toBeCloseTo(1.4, 6);
    const [a, b] = [part('Fensterflügel 1'), part('Fensterflügel 2')];
    expect(a.transform.rotation[1]).toBe(45);
    expect(b.transform.rotation[1]).toBe(-45);
    expect(a.transform.position[0]).toBeCloseTo(-b.transform.position[0], 6);
    expect(volume(a)).toBeCloseTo(volume(b), 6);
    // The glass of both casements: what the result says, as volume.
    expect(r.glassArea).toBeGreaterThan(0.5);
    expect(t.state.materials[Object.keys(t.state.materials).find((id) => t.state.materials[id].name === 'Glas')!]).toMatchObject({ alphaMode: 'blend' });
    await build('build.window', { rise: 0.4, height: 1.6 });
    await build('build.window', { rise: 0.6, height: 1.2, open: 0 });
    await expect(t.run('build.window', { rise: 0.4, columns: 2 })).rejects.toThrow('arch');
  });

  it('builds doors that open clear of their lining', async () => {
    for (const p of [{ style: 'flat' }, { style: 'panels', open: 90 }, { style: 'glass', panels: 2, open: -90, hinge: 'right' }, { width: 1.6, leaves: 2, open: 30 }, { rise: 0.45, height: 2.3 }]) {
      const { r } = await build('build.door', p);
      expect(r.bounds.min[1]).toBe(0);
      t = testContext();
    }
    const { r, part } = await build('build.door', { open: 90 });
    expect(r).toMatchObject({ clearWidth: 0.84, clearHeight: 2.02 });
    const leaf = inWorld(part('Türblatt')).positions.filter((_, i) => i % 3 === 0);
    expect(Math.min(...leaf)).toBeGreaterThan(-0.42 - 0.07);
    expect(part('Türblatt').transform.position[0]).toBeCloseTo(-0.417, 6);
    await expect(t.run('build.door', { width: 0.2 })).rejects.toThrow('too narrow');
  });

  it('builds a mitred lining in one piece', async () => {
    const { objects } = await build('build.frame', { width: 1, height: 2, wallThickness: 0.2, lining: 0.03, casingWidth: 0, casingThickness: 0 });
    expect(volume(objects[0])).toBeCloseTo((1 * 2 - 0.94 * 1.97) * 0.2, 6);
    const cover = await build('build.frame', { width: 1, height: 2, wallThickness: 0.2 });
    expect(cover.r.bounds.size).toEqual([1.14, 2.07, 0.23]);
  });
});

describe('build.roof', () => {
  it('builds gable, hip, shed, flat and mansard roofs', async () => {
    const base = { width: 8, depth: 6, overhang: 0, gableOverhang: 0, thickness: 0.2, gableWall: 0 };
    const t45 = 0.2 / Math.cos(Math.PI / 4);
    const gable = await build('build.roof', { ...base, type: 'gable', pitch: 45 });
    expect(gable.r).toMatchObject({ ridge: 'x', ridgeHeight: Number((3 + t45).toFixed(4)), eavesHeight: 0 });
    expect(volume(gable.objects[0])).toBeCloseTo(8 * 6 * t45, 6);
    expect(areaOf(gable.objects[0], 'Dachdeckung')).toBeCloseTo(8 * 6 * Math.SQRT2, 6);
    const hip = await build('build.roof', { ...base, type: 'hip', pitch: 45 });
    expect(volume(hip.objects[0])).toBeCloseTo(8 * 6 * t45, 6);
    expect(areaOf(hip.objects[0], 'Dachdeckung')).toBeCloseTo(8 * 6 * Math.SQRT2, 6);
    const pyramid = await build('build.roof', { ...base, width: 6, type: 'hip' });
    expect(pyramid.objects[0].mesh.faces).toHaveLength(12);
    const shed = await build('build.roof', { ...base, type: 'shed', pitch: 30 });
    expect(volume(shed.objects[0])).toBeCloseTo((8 * 6 * 0.2) / Math.cos(Math.PI / 6), 6);
    const flat = await build('build.roof', { ...base, type: 'flat', parapetHeight: 0.5 });
    expect(volume(flat.part('Dach') ?? flat.objects[0])).toBeCloseTo(8 * 6 * 0.2, 6);
    expect(flat.r.ridgeHeight).toBe(0.73);
    for (const ends of ['hip', 'gable']) {
      const mansard = await build('build.roof', { type: 'mansard', ends });
      expect(mansard.r.ridgeHeight).toBeGreaterThan(2.9);
    }
  });

  it('closes the ends and turns with the longer side', async () => {
    const walls = await build('build.roof', { type: 'gable', width: 6, depth: 8, pitch: 45, gableWall: 0.2 });
    expect(walls.r).toMatchObject({ ridge: 'z', bounds: { min: [-3.4, expect.any(Number), -4.3] } });
    expect(volume(walls.part('Giebel 1'))).toBeCloseTo(9 * 0.2, 6);
    const shed = await build('build.roof', { type: 'shed', width: 4, depth: 3, pitch: 45, gableWall: 0.2, name: 'Pultdach' });
    // Low at the front, high at the back.
    const back = inWorld(shed.part('Hohe Seite')).positions.filter((_, i) => i % 3 === 2);
    expect([Math.min(...back), Math.max(...back)].map((v) => Number(v.toFixed(6)))).toEqual([-1.5, -1.3]);
    await expect(t.run('build.roof', { type: 'mansard', pitch: 75 })).rejects.toThrow('steeper');
    await expect(t.run('build.roof', { type: 'hip', ridge: 'z' })).rejects.toThrow('longer side');
  });

  it('looks up with its tiles', async () => {
    const { objects } = await build('build.roof', { type: 'hip', overhang: 0.5 });
    const id = Object.values(t.state.materials).find((m) => m.name === 'Dachdeckung')!.id;
    objects[0].mesh.faces.forEach((f, i) => {
      if ((objects[0].mesh.faceMaterials?.[i] ?? objects[0].materialId) === id) expect(faceVector(objects[0].mesh, f)[1]).toBeGreaterThan(0);
    });
  });
});

describe('build.stairs', () => {
  it('reaches the floor above and reports its steps', async () => {
    const { r, part } = await build('build.stairs', { width: 1, height: 2.8, going: 0.28, railing: 'none', nosing: 0, treadThickness: 0.04 });
    expect(r).toMatchObject({ steps: 16, rise: 0.175, length: 4.48, stepRule: 0.63 });
    expect(r.bounds.max[1]).toBeCloseTo(2.8, 6);
    expect(r.bounds.min[2]).toBeCloseTo(-4.48, 6);
    expect(volume(part('Trittstufen'))).toBeCloseTo(16 * 0.28 * 0.04, 6);
    expect(volume(part('Treppenlauf')) + volume(part('Trittstufen'))).toBeCloseTo(0.28 * 0.175 * (16 * 17) / 2, 6);
  });

  it('builds open flights and railings', async () => {
    const { r, part } = await build('build.stairs', { style: 'open', railing: 'both' });
    expect(part('Handlauf links').name).toBe('Handlauf links');
    expect(r.bounds.min[1]).toBe(0);
    const left = await build('build.stairs', { railing: 'left', width: 1.2 });
    const xs = inWorld(left.part('Geländer links 2') ?? left.objects.find((o) => o.name.startsWith('Geländer'))!).positions.filter((_, i) => i % 3 === 0);
    // Going up towards -Z, left is -X.
    expect(Math.max(...xs)).toBeLessThan(-0.5);
    await expect(t.run('build.stairs', { style: 'open', steps: 2, height: 0.3 })).rejects.toThrow('at least 3 steps');
  });
});

describe('build.fence, build.shelf, build.wheel', () => {
  it('fences a sloping corner', async () => {
    const { r } = await build('build.fence', { points: [[0, 0, 0], [4, 1, 0], [4, 1, 3]], postSpacing: 2 });
    expect(r).toMatchObject({ posts: 5, fields: 4, length: Number((Math.hypot(4, 1) + 3).toFixed(4)) });
    expect(r.pickets).toBeGreaterThan(40);
    const ring = await build('build.fence', { points: [[0, 0], [3, 0], [3, 3], [0, 3]], closed: true, style: 'boards' });
    expect(ring.r).toMatchObject({ posts: 8 });
    const rails = await build('build.fence', { points: [[0, 0], [3, 0]], style: 'rails', rails: 3 });
    expect(rails.objects).toHaveLength(2);
  });

  it('builds shelves with even compartments', async () => {
    const { r, objects } = await build('build.shelf', { width: 1, height: 2, depth: 0.3, boards: 5, columns: 2, thickness: 0.02, plinth: 0, back: false });
    expect(r).toMatchObject({ compartments: 8, compartment: [0.47, 0.475, 0.3] });
    expect(volume(objects[0])).toBeCloseTo(0.3 * (2 * 2 * 0.02 + 5 * 0.96 * 0.02 + 4 * 0.475 * 0.02), 6);
    await build('build.shelf', {});
    await expect(t.run('build.shelf', { boards: 100 })).rejects.toThrow('do not fit');
  });

  it('builds wheels', async () => {
    for (const p of [{}, { style: 'disc', treadBlocks: 0 }, { spokes: 12, radius: 0.5, width: 0.3, segments: 48 }]) {
      const { r } = await build('build.wheel', p);
      const radius = (p as { radius?: number }).radius ?? 0.32;
      expect(r.bounds.max[1]).toBeLessThanOrEqual(radius + 1e-6);
      expect(r.bounds.max[1]).toBeGreaterThan(radius * 0.985);
      expect(r.circumference).toBeCloseTo(2 * Math.PI * radius, 3);
      t = testContext();
    }
  });
});

describe('all building blocks', () => {
  it('use materials again, take others, merge, and change nothing in a dry run', async () => {
    const dry = await t.run('build.door', { dryRun: true });
    expect(dry).toMatchObject({ dryRun: true, closed: true, materials: { door: 'Türblatt' } });
    expect(t.state.order).toEqual([]);
    expect(t.state.materials).toEqual({});
    await t.run('build.door', {});
    const count = Object.keys(t.state.materials).length;
    const oak = await t.run('material.create', { name: 'Eiche' });
    const r = await t.run('build.door', { materials: { door: 'Eiche' }, merge: true, name: 'Haustür', position: [3, 1, 0], rotation: 90 });
    expect(Object.keys(t.state.materials)).toHaveLength(count + 1);
    expect(r).toMatchObject({ groupId: null, materials: { door: 'Eiche', casing: 'Zarge' } });
    const door = t.object('Haustür');
    expect(door.transform).toMatchObject({ position: [3, 1, 0], rotation: [0, 90, 0] });
    expect([door.materialId, ...(door.mesh.faceMaterials ?? [])]).toContain(oak.id);
    expectSolid(door.mesh);
    await expect(t.run('build.door', { materials: { wall: 'Eiche' } })).rejects.toThrow('this block has casing, door, handle');
  });
});
