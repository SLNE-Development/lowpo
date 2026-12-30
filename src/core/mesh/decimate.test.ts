import { describe, expect, it } from 'vitest';
import { isClosedManifold, volume } from '../modifiers/testing';
import type { PolyMesh } from '../types';
import { decimate, dropSmallParts, looseParts, shareTriangles, triangleCount } from './decimate';
import { concatMeshes } from './attributes';
import { deviation, surfaceOf } from './nearest';
import { faceNormal } from './polymesh';
import { createPrimitive } from './primitives';
import { remesh } from './remesh';
import { edgeFaces } from './topology';

/** A wavy grid of n x n quads over 0..1 with UVs. */
function grid(n: number, height = 0): PolyMesh {
  const positions: number[] = [];
  const faces: number[][] = [];
  const uvs: number[][] = [];
  for (let j = 0; j <= n; j++) for (let i = 0; i <= n; i++) positions.push(i / n, height * Math.sin((i / n) * 6) * Math.cos((j / n) * 5), -j / n);
  for (let j = 0; j < n; j++) {
    for (let i = 0; i < n; i++) {
      const a = j * (n + 1) + i;
      faces.push([a, a + 1, a + n + 2, a + n + 1]);
      uvs.push([i, j, i + 1, j, i + 1, j + 1, i, j + 1].map((x) => x / n));
    }
  }
  return { positions, faces, uvs };
}

const area = (mesh: PolyMesh) => {
  let sum = 0;
  const p = mesh.positions;
  for (const face of mesh.faces) {
    for (let i = 1; i < face.length - 1; i++) {
      const [a, b, c] = [face[0] * 3, face[i] * 3, face[i + 1] * 3];
      const u = [p[b] - p[a], p[b + 1] - p[a + 1], p[b + 2] - p[a + 2]];
      const v = [p[c] - p[a], p[c + 1] - p[a + 1], p[c + 2] - p[a + 2]];
      sum += Math.hypot(u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]) / 2;
    }
  }
  return sum;
};

describe('decimate', () => {
  it('takes a sphere to a target count: closed, outward and close to the original', () => {
    const sphere = createPrimitive('uv_sphere', { segments: 64, rings: 32 });
    const before = triangleCount(sphere);
    const { mesh, triangles, reached } = decimate(sphere, { ratio: 0.2 });
    expect(reached).toBe(true);
    expect(triangles).toBeLessThanOrEqual(Math.round(before * 0.2));
    expect(triangles).toBeGreaterThan(before * 0.2 - 3);
    expect(isClosedManifold(mesh)).toBe(true);
    expect(volume(mesh) / volume(sphere)).toBeGreaterThan(0.98);
    expect(volume(mesh) / volume(sphere)).toBeLessThan(1.01);
    expect(deviation(sphere, mesh).max).toBeLessThan(0.03);
    // No face looks inwards.
    const p = mesh.positions;
    for (const face of mesh.faces) {
      const n = faceNormal(mesh, face);
      const v = face[0] * 3;
      expect(n[0] * p[v] + n[1] * p[v + 1] + n[2] * p[v + 2]).toBeGreaterThan(0);
    }
  });

  it('gives the same result every time and the mesh itself when nothing is to do', () => {
    const sphere = createPrimitive('uv_sphere');
    expect(decimate(sphere, { triangles: 60 }).mesh).toEqual(decimate(sphere, { triangles: 60 }).mesh);
    expect(decimate(sphere, { ratio: 1 }).mesh).toBe(sphere);
  });

  it('empties a flat plate down to its outline with the UVs still exact', () => {
    const plate = grid(20);
    const { mesh } = decimate(plate, { maxError: 0.0001 });
    expect(triangleCount(mesh)).toBeLessThan(20);
    expect(area(mesh)).toBeCloseTo(1, 9);
    mesh.faces.forEach((face, f) =>
      face.forEach((v, c) => {
        expect(mesh.uvs![f][c * 2]).toBeCloseTo(mesh.positions[v * 3], 6);
        expect(mesh.uvs![f][c * 2 + 1]).toBeCloseTo(-mesh.positions[v * 3 + 2], 6);
      }),
    );
  });

  it('keeps the largest deviation below the limit', () => {
    const wave = grid(40, 0.1);
    const { mesh, triangles } = decimate(wave, { maxError: 0.004 });
    expect(triangles).toBeLessThan(900);
    expect(deviation(wave, mesh).max).toBeLessThanOrEqual(0.004);
  });

  it('keeps material borders, marked edges and UV seams where they are', () => {
    const base = grid(16);
    const left = (f: number) => f % 16 < 8;
    const seams: [number, number][] = [];
    for (let j = 0; j < 16; j++) seams.push([j * 17 + 8, (j + 1) * 17 + 8]);
    const mesh: PolyMesh = {
      ...base,
      // The right half lies elsewhere in the texture.
      uvs: base.uvs!.map((uv, f) => (left(f) ? uv : uv.map((x, i) => (i % 2 === 0 ? x + 3 : x)))),
      faceMaterials: base.faces.map((_, f) => (left(f) ? null : 'red')),
      seams,
      sharp: seams,
    };
    const out = decimate(mesh, { triangles: 8 }).mesh;
    expect(triangleCount(out)).toBeLessThanOrEqual(8);
    const half = (id: string | null) => area({ positions: out.positions, faces: out.faces.filter((_, f) => (out.faceMaterials?.[f] ?? null) === id) });
    expect(half(null)).toBeCloseTo(0.5, 9);
    expect(half('red')).toBeCloseTo(0.5, 9);
    for (const list of [out.seams!, out.sharp!]) {
      expect(list.length).toBeGreaterThan(0);
      for (const [a, b] of list) for (const v of [a, b]) expect(out.positions[v * 3]).toBeCloseTo(0.5, 9);
      expect(list.reduce((n, [a, b]) => n + Math.abs(out.positions[a * 3 + 2] - out.positions[b * 3 + 2]), 0)).toBeCloseTo(1, 9);
    }
    out.faces.forEach((face, f) =>
      face.forEach((v, c) => expect(out.uvs![f][c * 2]).toBeCloseTo(out.positions[v * 3] + (out.faceMaterials![f] === 'red' ? 3 : 0), 6)),
    );
  });

  it('mixes skin weights and keeps their sum', () => {
    const wave = grid(20, 0.05);
    const count = wave.positions.length / 3;
    const vertices = Array.from({ length: count }, (_, v) => {
      const t = wave.positions[v * 3];
      return t === 0 ? [0, 1] : t === 1 ? [1, 1] : t >= 0.5 ? [1, t, 0, 1 - t] : [0, 1 - t, 1, t];
    });
    const { mesh } = decimate({ ...wave, weights: { bones: ['a', 'b'], vertices } }, { triangles: 120 });
    expect(mesh.weights!.vertices).toHaveLength(mesh.positions.length / 3);
    mesh.weights!.vertices.forEach((list, v) => {
      const b = list.findIndex((x, i) => i % 2 === 0 && x === 1);
      expect(b === -1 ? 0 : list[b + 1]).toBeCloseTo(mesh.positions[v * 3], 1);
      expect(list.filter((_, i) => i % 2 === 1).reduce((s, x) => s + x, 0)).toBeCloseTo(1, 9);
    });
  });

  it('never closes a solid down to nothing', () => {
    const cube = createPrimitive('cube');
    const { mesh, reached } = decimate(cube, { triangles: 1 });
    expect(reached).toBe(false);
    expect(isClosedManifold(mesh)).toBe(true);
    expect(triangleCount(mesh)).toBeGreaterThanOrEqual(4);
  });

  it('is fast: 115,000 triangles in a few seconds', () => {
    const wave = grid(240, 0.1);
    const start = performance.now();
    const { mesh, triangles } = decimate(wave, { ratio: 0.1 });
    const ms = performance.now() - start;
    expect(triangles).toBeLessThanOrEqual(11520);
    expect([...edgeFaces(mesh).values()].every((list) => list.length <= 2)).toBe(true);
    expect(deviation(wave, mesh).max).toBeLessThan(0.003);
    expect(ms).toBeLessThan(15000);
    console.log(`115200 -> ${triangles} in ${Math.round(ms)} ms`);
  });

  it('leaves out small loose parts', () => {
    const big = createPrimitive('cube');
    const small: PolyMesh = { positions: big.positions.map((x, i) => x * 0.01 + (i % 3 === 0 ? 5 : 0)), faces: big.faces };
    const both = concatMeshes([small, big]);
    expect(looseParts(both)).toHaveLength(2);
    const out = dropSmallParts(both, 0.1);
    expect(out).toMatchObject({ parts: 2, dropped: 1 });
    expect(out.mesh.faces).toHaveLength(6);
    expect(volume(out.mesh)).toBeCloseTo(volume(big), 9);
  });
});

describe('stubborn meshes', () => {
  /** Cubes in a row, each sharing one edge with the next. */
  const chain = (n: number): PolyMesh => {
    const cube = createPrimitive('cube');
    const positions: number[] = [];
    const faces: number[][] = [];
    const known = new Map<string, number>();
    for (let c = 0; c < n; c++) {
      const at = Array.from({ length: 8 }, (_, v) => {
        const place = [0, 1, 2].map((k) => cube.positions[v * 3 + k] + (k < 2 ? c : 0));
        const key = place.map((x) => x.toFixed(6)).join();
        if (!known.has(key)) {
          known.set(key, positions.length / 3);
          positions.push(...place);
        }
        return known.get(key)!;
      });
      for (const face of cube.faces) faces.push(face.map((v) => at[v]));
    }
    return { positions, faces };
  };

  it('takes bodies that share an edge as parts of their own', () => {
    const mesh = chain(5);
    expect(looseParts(mesh)).toHaveLength(5);
    const out = decimate(mesh, { triangles: 40 });
    expect(out.triangles).toBe(40);
    expect(isClosedManifold(out.mesh)).toBe(true);
  });

  it('closes tunnels only when told to', () => {
    const torus = createPrimitive('torus');
    expect(decimate(torus, { triangles: 6 }).reached).toBe(false);
    const forced = decimate(torus, { triangles: 6, force: true });
    expect(forced.reached).toBe(true);
    expect(forced.triangles).toBeGreaterThan(0);
  });

  it('shares triangles out by the detail and leaves none without', () => {
    const plain = createPrimitive('uv_sphere', { segments: 48, rings: 24 });
    const wavy = grid(40, 0.2);
    const flat = grid(40);
    const [a, b, c] = shareTriangles([plain, wavy, flat], 1200, false);
    expect(a + b + c).toBeLessThanOrEqual(1200);
    expect(a + b + c).toBeGreaterThan(1100);
    expect(c).toBeLessThan(b);
    expect(Math.min(a, b, c)).toBeGreaterThan(50);
  });
});

describe('vertex colours', () => {
  const n = 24;
  const plain = grid(n);
  /** Red gets stronger along x; the half behind z = -0.5 is blue on top of that. */
  const at = (x: number, blue: boolean) => [x, 0, blue ? 1 : 0, 1];
  const mesh: PolyMesh = { ...plain, uvs: undefined, colors: plain.faces.map((face, f) => face.flatMap((v) => at(plain.positions[v * 3], f >= (n * n) / 2))) };
  const check = (result: PolyMesh, off: number) =>
    result.faces.forEach((face, f) => {
      const blue = result.colors![f][2] > 0.5;
      const depth = face.reduce((s, v) => s + result.positions[v * 3 + 2], 0) / face.length;
      if (Math.abs(depth + 0.5) > off) expect(blue).toBe(depth < -0.5);
      face.forEach((v, i) => {
        expect(result.colors![f][i * 4 + 2]).toBe(blue ? 1 : 0);
        expect(Math.abs(result.colors![f][i * 4] - result.positions[v * 3])).toBeLessThan(0.02 + off);
      });
    });

  it('keep their borders and gradients when triangles go', () => {
    const { mesh: result } = decimate(mesh, { triangles: 60 });
    expect(triangleCount(result)).toBeLessThanOrEqual(60);
    check(result, 1e-6);
  });

  it('are taken over by a remesh', () => {
    const { mesh: result } = remesh(mesh, { faces: 'triangles', size: 0.05, sharpAngle: 30, smooth: 3 });
    expect(result.colors).toHaveLength(result.faces.length);
    check(result, 0.05);
  });
});

describe('NearestSurface', () => {
  it('finds the nearest point like a search through all triangles', () => {
    const mesh = createPrimitive('uv_sphere');
    const surface = surfaceOf(mesh);
    for (let i = 0; i < 50; i++) {
      const [x, y, z] = [Math.sin(i) * 2, Math.cos(i * 1.7) * 2, Math.sin(i * 0.6 + 1) * 2];
      surface.find(x, y, z);
      const { distance, triangle } = surface;
      let best = Infinity;
      for (let t = 0; t < surface.triangles.length / 3; t++) {
        surface.find(x, y, z, Infinity, (u) => u === t);
        best = Math.min(best, surface.distance);
      }
      expect(distance).toBeCloseTo(best, 12);
      expect(triangle).toBeGreaterThanOrEqual(0);
    }
  });
});
