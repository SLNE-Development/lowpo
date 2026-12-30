import { beforeAll, describe, expect, it } from 'vitest';
import { Bvh } from '../../bake/bvh';
import { boxObject, quadObject, stateOf } from '../agent/testing';
import { initModifiers } from '../modifiers/evaluate';
import type { DocState, Material, Texture, Vec3 } from '../types';
import { cardLayout, cardRect, cardSheet } from './cards';
import { eyeCamera, framed, insideCameras, orbitCameras, projectPoint, boxPoints } from './cameras';
import { dimensionLines, figureMeshes, figurePlace, metres, sizeWords } from './dimensions';
import { explode, partsOf } from './explode';
import { findingCamera, parseReport, resolveFile, worstFirst } from './findings';
import { flickerFindings, flickerPlaces, shiftedCameras } from './flicker';
import { encodeGif, lzw } from './gif';
import { categoryColor, heatmapColors, texelDensity } from './heatmap';
import { joinLoops, sectionCap } from './section';
import type { IdPicture } from './service';
import { areaVector, boundsOf, modelSoup, triangleArea } from './soup';

beforeAll(() => initModifiers());

const material = (id: string, maps: Material['maps'] = {}): Material => ({ id, name: id, baseColor: '#ff0000', metallic: 0, roughness: 1, emissive: '#000000', emissiveStrength: 1, normalScale: 1, maps }) as Material;
const withMaterials = (state: DocState, materials: Material[], textures: Texture[] = []): DocState => ({
  ...state,
  materials: Object.fromEntries(materials.map((m) => [m.id, m])),
  textures: Object.fromEntries(textures.map((t) => [t.id, t])),
});
const volume = (positions: ArrayLike<number>) => {
  let sum = 0;
  for (let t = 0; t < positions.length / 9; t++) {
    const n = areaVector(positions, t);
    sum += (n[0] * positions[t * 9] + n[1] * positions[t * 9 + 1] + n[2] * positions[t * 9 + 2]) / 6;
  }
  return sum;
};

describe('modelSoup', () => {
  it('puts every visible object into world space, front sides out', () => {
    const state = stateOf([
      boxObject('a', [2, 1, 1], [0, 0, 0]),
      boxObject('mirrored', [1, 1, 1], [5, 0, 0], { transform: { position: [5, 0, 0], rotation: [0, 30, 0], scale: [-2, 1, 1] } }),
      boxObject('hidden', [1, 1, 1], [0, 9, 0], { visible: false }),
    ]);
    const soup = modelSoup(state, { edges: true });
    expect(soup.count).toBe(24);
    expect(soup.objects.map((o) => o.id)).toEqual(['a', 'mirrored']);
    // 2 m³ each: a mirrored box turned inside out would count negative.
    expect(volume(soup.positions)).toBeCloseTo(4, 4);
    expect(soup.edgeTriangle.length).toBe(24);
    // Shading normals agree with the winding.
    for (let t = 0; t < soup.count; t++) {
      const n = areaVector(soup.positions, t);
      expect(n[0] * soup.normals[t * 9] + n[1] * soup.normals[t * 9 + 1] + n[2] * soup.normals[t * 9 + 2]).toBeGreaterThan(0);
    }
    expect(modelSoup(state, { onlyIds: ['a'] }).count).toBe(12);
    expect(modelSoup(state, { hideIds: ['a'] }).count).toBe(12);
    expect(modelSoup(stateOf([])).bounds).toBeNull();
  });

  it('keeps the material of each face', () => {
    const box = boxObject('a', [1, 1, 1], [0, 0, 0], { materialId: 'wood' });
    const state = withMaterials(stateOf([{ ...box, mesh: { ...box.mesh, faceMaterials: ['steel', null, null, null, null, null] } }]), [material('wood'), material('steel')]);
    const soup = modelSoup(state);
    const names = [...soup.surface].map((s) => soup.surfaces[s].material?.name);
    expect(names.filter((n) => n === 'steel')).toHaveLength(2);
    expect(names.filter((n) => n === 'wood')).toHaveLength(10);
  });
});

describe('sectionCap', () => {
  it('fills the cut of a box', () => {
    const soup = modelSoup(stateOf([boxObject('a', [2, 1, 3], [0, 0, 0])]));
    const cap = sectionCap(soup, { point: [0, 0.5, 0], normal: [0, 1, 0] });
    expect(cap.area).toBeCloseTo(6, 4);
    expect(cap.openLines).toBe(0);
    let area = 0;
    for (let t = 0; t < cap.triangles.length / 9; t++) {
      area += triangleArea(cap.triangles, t);
      expect(areaVector(cap.triangles, t)[1]).toBeGreaterThan(0);
      expect(cap.triangles[t * 9 + 1]).toBeCloseTo(0.5, 5);
    }
    expect(area).toBeCloseTo(6, 4);
  });

  it('cuts at an angle, and through corners', () => {
    const soup = modelSoup(stateOf([boxObject('a', [1, 1, 1], [0, 0, 0])]));
    // The diagonal plane goes exactly through four edges of the box.
    expect(sectionCap(soup, { point: [0, 0.5, 0], normal: [1, 1, 0] }).area).toBeCloseTo(Math.SQRT2, 4);
    expect(sectionCap(soup, { point: [0, 5, 0], normal: [0, 1, 0] }).lines).toHaveLength(0);
  });

  it('leaves hollows open and reports a mesh with holes', () => {
    const outer = boxObject('a', [4, 4, 4], [0, 0, 0]);
    const inner = boxObject('b', [2, 2, 2], [0, 1, 0]);
    const shift = outer.mesh.positions.length / 3;
    const hollow = {
      ...outer,
      mesh: {
        positions: [...outer.mesh.positions, ...inner.mesh.positions.map((v, i) => (i % 3 === 1 ? v + 1 : v))],
        faces: [...outer.mesh.faces, ...inner.mesh.faces.map((face) => [...face].reverse().map((v) => v + shift))],
      },
    };
    const plane = { point: [0, 2, 0] as Vec3, normal: [0, 1, 0] as Vec3 };
    expect(sectionCap(modelSoup(stateOf([hollow])), plane).area).toBeCloseTo(12, 4);
    const open = { ...outer, mesh: { ...outer.mesh, faces: outer.mesh.faces.slice(0, 5) } };
    const cap = sectionCap(modelSoup(stateOf([open])), plane);
    expect(cap.openLines).toBeGreaterThan(0);
    expect(cap.area).toBe(0);
  });

  it('joins loops that touch in one point', () => {
    const square = (x: number, y: number): [number, number, number, number][] => [[x, y, x + 1, y], [x + 1, y, x + 1, y + 1], [x + 1, y + 1, x, y + 1], [x, y + 1, x, y]];
    const { loops, open } = joinLoops([...square(0, 0), ...square(1, 1)], 1e-6);
    expect(loops.map((l) => l.length)).toEqual([4, 4]);
    expect(open).toEqual([]);
  });

  it('closes outlines across objects, and over a small gap', () => {
    const box = boxObject('a', [4, 1, 0.5], [0, 0, 0]);
    const plane = { point: [0, 0.5, 0] as Vec3, normal: [0, 1, 0] as Vec3 };
    const part = (id: string, faces: readonly (readonly number[])[]) => ({ ...box, id, name: id, mesh: { ...box.mesh, faces } });
    // The same box in two objects, as models split by material have it.
    const split = sectionCap(modelSoup(stateOf([part('a', box.mesh.faces.slice(0, 4)), part('b', box.mesh.faces.slice(4))])), plane);
    expect(split).toMatchObject({ openLines: 0, closedGaps: 0 });
    expect(split.area).toBeCloseTo(2, 4);
    // Without its left end, 0.5 m of a 9 m outline.
    const end = sectionCap(modelSoup(stateOf([part('a', box.mesh.faces.filter((f) => !f.every((v) => box.mesh.positions[v * 3] < 0)))])), plane);
    expect(end).toMatchObject({ openLines: 0, closedGaps: 1 });
    expect(end.area).toBeCloseTo(2, 4);
  });
});

describe('heatmaps', () => {
  it('measures texture pixels per metre', () => {
    const texture = { id: 't', name: 't', mimeType: 'image/png', data: '', width: 512, height: 512 } as Texture;
    const quad = quadObject('q', 0, 2, 0, 2, 0, { materialId: 'm' });
    const state = withMaterials(stateOf([{ ...quad, mesh: { ...quad.mesh, uvs: [[0, 1, 0, 0, 1, 0, 1, 1]] } }, quadObject('plain', 5, 6, 0, 1, 0)]), [material('m', { baseColor: 't' })], [texture]);
    const density = texelDensity(modelSoup(state));
    expect(density[0]).toBeCloseTo(256, 3);
    expect(density[2]).toBeNaN();
    const { legend, range } = heatmapColors(modelSoup(state), 'texel_density', [128, 512]);
    expect(range).toEqual([128, 512]);
    expect(legend.entries.map((e) => e.label)).toEqual(['128 px/m', '181 px/m', '256 px/m', '362 px/m', '512 px/m', 'no texture']);
  });

  it('colours directions and materials', () => {
    const soup = modelSoup(withMaterials(stateOf([boxObject('a', [1, 1, 1], [0, 0, 0], { materialId: 'm' }), quadObject('q', 0, 10, 0, 1, 3)]), [material('m')]));
    const direction = heatmapColors(soup, 'direction');
    expect(new Set(Array.from({ length: 12 }, (_, t) => direction.colors.slice(t * 3, t * 3 + 3).join())).size).toBe(6);
    // The larger area first.
    expect(heatmapColors(soup, 'material').legend.entries.map((e) => e.label)).toEqual(['no material (10 m², 2)', 'm (6 m², 12)']);
    expect(new Set(Array.from({ length: 60 }, (_, i) => categoryColor(i))).size).toBe(60);
  });

  it('refuses a senseless range', () => {
    expect(() => heatmapColors(modelSoup(stateOf([])), 'triangle_density', [5, 5])).toThrow('0 < low < high');
  });
});

describe('explode', () => {
  it('moves parts away from the middle in proportion', () => {
    const soup = modelSoup(stateOf([boxObject('a', [1, 1, 1], [-2, 0, 0]), boxObject('b', [1, 1, 1], [2, 0, 0])]));
    const result = explode(soup, 1, 'objects');
    expect(result).toMatchObject({ parts: 2, moved: 2 });
    expect(result.soup.bounds).toEqual({ min: [-4.5, 0, -0.5], max: [4.5, 1, 0.5] });
    expect(soup.bounds!.min[0]).toBe(-2.5);
  });

  it('knows groups and connected pieces', () => {
    const [a, b] = [boxObject('a', [1, 1, 1], [0, 0, 0]), boxObject('b', [1, 1, 1], [3, 0, 0])];
    const both = { ...a, mesh: { positions: [...a.mesh.positions, ...b.mesh.positions.map((v, i) => (i % 3 === 0 ? v + 3 : v))], faces: [...a.mesh.faces, ...b.mesh.faces.map((f) => f.map((v) => v + 8))] } };
    expect(partsOf(modelSoup(stateOf([both])), 'pieces').count).toBe(2);
    expect(partsOf(modelSoup(stateOf([both])), 'objects').count).toBe(1);
    const grouped = stateOf([{ ...a, groupId: 'g' }, { ...b, groupId: 'g' }], [{ id: 'g', name: 'g', parentId: null } as never]);
    expect(partsOf(modelSoup(grouped), 'groups').count).toBe(1);
  });
});

describe('cameras', () => {
  const bounds = { min: [-3, 0, -2] as Vec3, max: [3, 12, 2] as Vec3 };
  const inFrame = (camera: ReturnType<typeof eyeCamera>) => boxPoints(bounds).every((p) => {
    const at = projectPoint(p, camera, 400, 300)!;
    return at[0] >= 0 && at[0] <= 400 && at[1] >= 0 && at[1] <= 300;
  });

  it('show the whole box, always the same way', () => {
    expect(inFrame(framed(bounds, [0, 0, 1], 40, 4 / 3))).toBe(true);
    const eye = eyeCamera(bounds, 1.62, 4 / 3);
    expect(eye.position[1]).toBe(1.62);
    expect(inFrame(eye)).toBe(true);
    const orbit = orbitCameras(bounds, 8, 20, 4 / 3);
    expect(orbit.every(inFrame)).toBe(true);
    expect(orbit[2].position[0]).toBeGreaterThan(10);
    expect(orbit).toEqual(orbitCameras(bounds, 8, 20, 4 / 3));
  });

  it('stands inside the rooms of a building, not on its roof', () => {
    // Two closed rooms side by side: 8 x 6 and 4 x 6 m, 3 m high.
    const wall = (id: string, w: number, h: number, d: number, x: number, y: number, z: number) => boxObject(id, [w, h, d], [x, y, z]);
    const state = stateOf([
      wall('floor', 12.4, 0.2, 6.4, 2, -0.2, 0),
      wall('roof', 12.4, 0.2, 6.4, 2, 3, 0),
      wall('back', 12.4, 3, 0.2, 2, 0, -3.1),
      wall('front', 12.4, 3, 0.2, 2, 0, 3.1),
      wall('left', 0.2, 3, 6, -4.1, 0, 0),
      wall('between', 0.2, 3, 6, 4.1, 0, 0),
      wall('right', 0.2, 3, 6, 8.1, 0, 0),
    ]);
    const cameras = insideCameras(modelSoup(state), 1.62, 5);
    expect(cameras).toHaveLength(2);
    for (const { position } of cameras) {
      expect(position[1]).toBeCloseTo(1.62, 3);
      expect(Math.abs(position[2])).toBeLessThan(3);
    }
    expect(cameras[0].position[0]).toBeLessThan(4);
    expect(cameras[1].position[0]).toBeGreaterThan(4.2);
    expect(insideCameras(modelSoup(stateOf([boxObject('solid', [5, 5, 5], [0, 0, 0])])), 1.62, 3)).toEqual([]);
  });
});

describe('dimensions', () => {
  it('measures along the axes that can be seen', () => {
    const bounds = { min: [-1, 0, -0.5] as Vec3, max: [1, 0.75, 0.5] as Vec3 };
    const front = dimensionLines(bounds, framed(bounds, [0, 0, 1], 40, 4 / 3), 400, 300);
    expect(front.map((l) => [l.axis, l.label])).toEqual([['x', '2.00 m'], ['y', '0.75 m']]);
    expect(front[0].from[1]).toBeGreaterThan(front[0].edgeFrom[1]);
    expect(dimensionLines(bounds, framed(bounds, [1, 0.8, 1], 40, 4 / 3), 400, 300)).toHaveLength(3);
    expect(sizeWords(bounds)).toBe('2.00 × 0.75 × 1.00 m');
    expect([metres(0.045), metres(23.44), metres(148.2)]).toEqual(['0.045 m', '23.4 m', '148 m']);
  });

  it('has a closed figure 1.75 m tall beside the model', () => {
    const meshes = figureMeshes();
    expect(boundsOf(meshes.flatMap((m) => [...m.positions]))).toMatchObject({ min: [expect.any(Number), 0, expect.any(Number)], max: [expect.any(Number), 1.75, expect.any(Number)] });
    for (const mesh of meshes) expect(volume(modelSoup(stateOf([{ ...boxObject('m', [1, 1, 1], [0, 0, 0]), mesh }])).positions)).toBeGreaterThan(0);
    const place = figurePlace({ min: [0, 2, 0], max: [4, 5, 4] });
    expect(place.position[0]).toBeGreaterThan(4.3);
    expect(place.position[1]).toBe(2);
  });
});

describe('cards', () => {
  it('lays models out with their views side by side', () => {
    const layout = cardLayout(100, 2, 300, 200);
    expect(layout.columns * layout.rows).toBeGreaterThanOrEqual(12);
    expect(layout.columns * 604).toBeLessThanOrEqual(2404);
    const sheet = cardSheet({ ...layout, columns: 2 }, Array.from({ length: 3 }, (_, i) => ({ caption: [`m${i}`, 'x'] as const, pictures: [{ base64: 'A' }, { base64: 'B' }] })));
    expect(sheet.width).toBe(2 * 602 + 2);
    expect(sheet.tiles).toHaveLength(6);
    expect(sheet.tiles[5].image).toEqual(cardRect({ ...layout, columns: 2 }, 2, 1).image);
    expect(sheet.tiles[0].label).toBe('m0\nx');
    expect(() => cardLayout(10, 8, 2048, 1000)).toThrow('largest side');
  });
});

describe('findings', () => {
  const finding = (over: object) => ({ file: 'a.lowpo', rule: 'coplanar', severity: 'high', position: [0, 0, 0], ...over }) as never;

  it('reads a report and puts the worst first', () => {
    const text = JSON.stringify({ findings: [finding({ severity: 'low', area: 100 }), finding({ area: 1, extra: 1 }), finding({ area: 7, a: { object: 'Deck', material: 'M' } })] });
    const { findings, root } = parseReport(text, 'C:\\game\\check.json');
    expect(root).toBe('C:/game');
    expect(worstFirst(findings).map((f) => f.area)).toEqual([7, 1, 100]);
    expect(resolveFile('sub/a.lowpo', root)).toBe('C:/game/sub/a.lowpo');
    expect(resolveFile('D:\\x\\a.obj', root)).toBe('D:/x/a.obj');
    expect(parseReport(JSON.stringify({ root: 'D:/models', findings: [] }), 'C:/r.json').root).toBe('D:/models');
  });

  it('says what is wrong with a report', () => {
    expect(() => parseReport('nope', 'r.json')).toThrow('is not a JSON report');
    expect(() => parseReport('{}', 'r.json')).toThrow('no list "findings"');
    expect(() => parseReport(JSON.stringify([finding({ rule: 'odd' })]), 'r.json')).toThrow('findings[0].rule');
  });

  it('looks at the faces from their front', () => {
    const camera = findingCamera(finding({ triangles: [0, 0, 0, 0, 0, 1, 1, 0, 0] }), 1.5);
    expect(camera.position[1]).toBeGreaterThan(1);
    const given = { position: [9, 9, 9], target: [0, 0, 0], fov: 30 };
    expect(findingCamera(finding({ camera: given }), 1)).toEqual(given);
  });

  it('goes to a side from which the place can be seen', () => {
    // A face looking up, with a large roof 20 cm above it that covers every view from higher up.
    const roof = modelSoup(stateOf([boxObject('roof', [50, 0.1, 50], [0, 0.2, 0])]));
    const face = finding({ triangles: [0, 0, 0, 0, 0, 1, 1, 0, 0] });
    expect(findingCamera(face, 1.5).position[1]).toBeGreaterThan(0.3);
    expect(findingCamera(face, 1.5, new Bvh(roof.positions)).position[1]).toBeLessThan(0.2);
  });
});

describe('flicker', () => {
  const [w, h] = [40, 30];
  const picture = (id: (i: number) => number, color: (id: number) => number): IdPicture => {
    const ids = Uint32Array.from({ length: w * h }, (_, i) => id(i));
    const colors = new Uint8ClampedArray(w * h * 4);
    ids.forEach((v, i) => colors.set([color(v), 0, 0, 255], i * 4));
    return { ids, colors };
  };
  const camera = { position: [0, 5, 0.001] as Vec3, target: [0, 0, 0] as Vec3, fov: 40 };
  const depth = { near: 0.3, far: 1000 };

  it('reports faces in one plane, not outlines', () => {
    // Two quads in the plane y = 0 and one 1 m above it.
    const same = modelSoup(stateOf([quadObject('a', -2, 2, -2, 2, 0), quadObject('b', -2, 2, -2, 2, 0)]));
    const apart = modelSoup(stateOf([quadObject('a', -2, 2, -2, 2, 0), quadObject('b', -2, 2, -2, 2, 1)]));
    // Triangle 1 in front everywhere, in the second picture triangle 3 (of the other quad, same half) in some pixels.
    const p = same.positions;
    const half = (t: number) => (p[t * 9] + p[t * 9 + 3] + p[t * 9 + 6]) / 3;
    const [first, second] = half(0) < 0 ? [0, 1] : [1, 0];
    const at = (i: number) => (i % w < 14 ? first : second);
    const strip = (i: number) => i % w < 10 && i % 2 === 0;
    const before = picture((i) => at(i) + 1, (id) => (id > 2 ? 200 : 0));
    const after = picture((i) => at(i) + 1 + (strip(i) ? 2 : 0), (id) => (id > 2 ? 200 : 0));
    const places = flickerPlaces(same, 'top', camera, w, h, [before, after], depth);
    expect(places.length).toBeGreaterThan(0);
    expect(places.reduce((n, place) => n + place.pixels, 0)).toBeGreaterThan(20);
    expect(places[0]).toMatchObject({ a: { object: 'a' }, b: { object: 'b' }, view: 'top' });
    expect(places[0].position[1]).toBeCloseTo(0, 2);
    const [found] = flickerFindings(same, places, 'x.lowpo', { minPixels: 3, sameColor: false });
    expect(found.finding).toMatchObject({ rule: 'coplanar', file: 'x.lowpo' });
    expect(found.finding.triangles!.length % 9).toBe(0);
    expect(flickerPlaces(apart, 'top', camera, w, h, [before, after], depth)).toEqual([]);
    // One colour: only on request.
    const grey = [before, after].map((q) => ({ ...q, colors: new Uint8ClampedArray(w * h * 4) }));
    const quiet = flickerPlaces(same, 'top', camera, w, h, grey, depth);
    expect(flickerFindings(same, quiet, 'x', { minPixels: 3, sameColor: false })).toEqual([]);
    expect(flickerFindings(same, quiet, 'x', { minPixels: 3, sameColor: true })[0].finding.severity).toBe('low');
  });

  it('moves the cameras by less than a pixel', () => {
    const cameras = shiftedCameras(camera, 720);
    expect(cameras).toHaveLength(9);
    const from = projectPoint([0, 0, 0], cameras[0], 1280, 720)!;
    for (const moved of cameras.slice(1)) {
      const to = projectPoint([0, 0, 0], { ...moved, target: moved.target }, 1280, 720)!;
      expect(Math.hypot(to[0] - from[0], to[1] - from[1])).toBeLessThan(1);
    }
  });
});

describe('gif', () => {
  /** A plain LZW decoder, written from the GIF specification. */
  function unlzw(data: Uint8Array): number[] {
    const out: number[] = [];
    let table: number[][] = [];
    const reset = () => (table = [...Array(258).keys()].map((i) => (i < 256 ? [i] : [])));
    reset();
    let size = 9;
    let bit = 0;
    let last: number[] | null = null;
    for (;;) {
      let code = 0;
      for (let i = 0; i < size; i++, bit++) code |= ((data[bit >> 3] >> (bit & 7)) & 1) << i;
      if (code === 256) {
        reset();
        size = 9;
        last = null;
        continue;
      }
      if (code === 257) return out;
      const entry: number[] = table[code] ?? [...last!, last![0]];
      for (const v of entry) out.push(v);
      if (last && table.length < 4096) table.push([...last, entry[0]]);
      last = entry;
      if (table.length === 1 << size && size < 12) size++;
    }
  }

  it('compresses without loss, also past the end of the table', () => {
    let seed = 7;
    const noise = Uint8Array.from({ length: 60000 }, (_, i) => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff), i % 5000 < 2500 ? (seed >> 16) & 255 : i % 7));
    expect(unlzw(lzw(noise))).toEqual([...noise]);
    for (const n of [1, 2, 255, 256, 257, 258, 511, 512, 513, 1000]) {
      const steps = Uint8Array.from({ length: n }, (_, i) => (i * 31) & 255);
      expect(unlzw(lzw(steps))).toEqual([...steps]);
    }
  });

  it('writes frames of the size asked for', () => {
    const frame = (r: number) => Uint8ClampedArray.from({ length: 8 * 4 * 4 }, (_, i) => (i % 4 === 0 ? r : i % 4 === 3 ? 255 : 10));
    const gif = encodeGif([frame(250), frame(20)], 8, 4, 0.1);
    expect(String.fromCharCode(...gif.slice(0, 6))).toBe('GIF89a');
    expect([gif[6], gif[8], gif[gif.length - 1]]).toEqual([8, 4, 0x3b]);
    expect(() => encodeGif([frame(1)], 9, 4, 0.1)).toThrow('9 x 4');
  });
});
