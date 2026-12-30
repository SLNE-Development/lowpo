// New faces of one size for an existing surface: squares from a grid (one closed skin around everything that is inside), or
// triangles laid over the surface as it is (open edges stay open). Data of the old surface is taken over from the nearest
// place on it. DOM-free.
import type { PolyMesh, Vec3 } from '../types';
import { carry, type VertexSource } from './attributes';
import { extent } from './decimate';
import { latticeOf } from './lattice';
import { deviation, meshTriangles, NearestSurface } from './nearest';

export interface RemeshOptions {
  faces: 'quads' | 'triangles';
  /** Length of an edge in units of the mesh. */
  size: number;
  /** Edges with a larger angle between their faces (degrees) stay edges; 180: everything is rounded over. */
  sharpAngle: number;
  /** Rounds of evening out. */
  smooth: number;
}

export interface Remeshed {
  mesh: PolyMesh;
  /** Largest distance between the old and the new surface. */
  deviation: number;
  /** Mean length of an edge, and the share of edges between 2/3 and 3/2 of it. */
  edgeLength: number;
  even: number;
  /** Whether the UVs were taken over. */
  uvs: boolean;
}

export const MAX_REMESH_FACES = 500_000;

export function surfaceArea(mesh: PolyMesh): number {
  const { triangles } = meshTriangles(mesh);
  let area = 0;
  for (let t = 0; t < triangles.length; t += 3) area += Math.hypot(...normalOf(mesh.positions, triangles[t], triangles[t + 1], triangles[t + 2])) / 2;
  return area;
}

/** The edge length that gives about `count` faces. */
export const sizeForCount = (mesh: PolyMesh, faces: 'quads' | 'triangles', count: number): number => Math.sqrt((surfaceArea(mesh) / count) * (faces === 'quads' ? 0.92 : 2.31));

/** Not normalized: twice the area long. */
function normalOf(p: ArrayLike<number>, a: number, b: number, c: number): Vec3 {
  const ux = p[b * 3] - p[a * 3];
  const uy = p[b * 3 + 1] - p[a * 3 + 1];
  const uz = p[b * 3 + 2] - p[a * 3 + 2];
  const vx = p[c * 3] - p[a * 3];
  const vy = p[c * 3 + 1] - p[a * 3 + 1];
  const vz = p[c * 3 + 2] - p[a * 3 + 2];
  return [uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx];
}

const unit = (v: Vec3): Vec3 => {
  const l = Math.hypot(v[0], v[1], v[2]) || 1;
  return [v[0] / l, v[1] / l, v[2] / l];
};
const dot = (a: ArrayLike<number>, b: ArrayLike<number>) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];

export function remesh(mesh: PolyMesh, options: RemeshOptions): Remeshed {
  if (!(options.size > 0)) throw new Error('The size must be greater than 0');
  if (mesh.faces.length === 0) throw new Error('The mesh has no faces');
  const expected = surfaceArea(mesh) / options.size ** 2;
  if (expected * (options.faces === 'quads' ? 1 : 2.31) > MAX_REMESH_FACES) throw new Error(`An edge length of ${options.size} would give about ${Math.round(expected)} faces, more than ${MAX_REMESH_FACES}; use a larger size`);
  const bare = options.faces === 'quads' ? quads(mesh, options) : isotropic(mesh, options);
  const result = takeOver(mesh, bare);
  const lengths: number[] = [];
  for (const face of bare.faces) {
    face.forEach((v, i) => {
      const w = face[(i + 1) % face.length];
      if (v < w) lengths.push(Math.hypot(...[0, 1, 2].map((k) => bare.positions[v * 3 + k] - bare.positions[w * 3 + k])));
    });
  }
  const edgeLength = lengths.reduce((a, b) => a + b, 0) / Math.max(1, lengths.length);
  return {
    mesh: result,
    deviation: deviation(mesh, bare).max,
    edgeLength,
    even: lengths.filter((l) => l > edgeLength / 1.5 && l < edgeLength * 1.5).length / Math.max(1, lengths.length),
    uvs: mesh.uvs !== undefined,
  };
}

// ---------------------------------------------------------------------------------------------------------
// Data of the old surface

/** Groups of faces whose texture is connected. */
function uvIslands(mesh: PolyMesh): Int32Array {
  const parent = Int32Array.from(mesh.faces, (_, f) => f);
  const root = (f: number) => {
    while (parent[f] !== f) f = parent[f] = parent[parent[f]];
    return f;
  };
  const edges = new Map<string, number>();
  mesh.faces.forEach((face, f) => {
    const uv = mesh.uvs![f];
    face.forEach((v, i) => {
      const j = (i + 1) % face.length;
      const ends = [[v, uv[i * 2], uv[i * 2 + 1]], [face[j], uv[j * 2], uv[j * 2 + 1]]].sort((a, b) => a[0] - b[0]);
      const key = ends.map(([w, x, y]) => `${w},${x.toFixed(5)},${y.toFixed(5)}`).join('|');
      const other = edges.get(key);
      if (other === undefined) edges.set(key, f);
      else parent[root(f)] = root(other);
    });
  });
  return Int32Array.from(parent, (_, f) => root(f));
}

function takeOver(before: PolyMesh, bare: PolyMesh): PolyMesh {
  if (!before.uvs && !before.weights && !before.faceMaterials && !before.shapes) return bare;
  const { triangles, faceOf } = meshTriangles(before);
  const surface = new NearestSurface(before.positions, triangles);
  const p = bare.positions;
  const normals = triangles.length > 0 ? Array.from({ length: triangles.length / 3 }, (_, t) => unit(normalOf(before.positions, triangles[t * 3], triangles[t * 3 + 1], triangles[t * 3 + 2]))) : [];
  /** The nearest place that faces the same way, or else the nearest one. */
  const find = (x: number, y: number, z: number, n: Vec3) => surface.find(x, y, z, Infinity, (t) => dot(normals[t], n) > 0.2) || surface.find(x, y, z);

  const pointNormals = new Float64Array(p.length);
  const faceNormals = bare.faces.map((face) => {
    const n: Vec3 = [0, 0, 0];
    for (let i = 2; i < face.length; i++) normalOf(p, face[0], face[i - 1], face[i]).forEach((v, k) => (n[k] += v));
    for (const v of face) for (let k = 0; k < 3; k++) pointNormals[v * 3 + k] += n[k];
    return unit(n);
  });
  const vertices: VertexSource[] = [];
  for (let v = 0; v < p.length / 3; v++) {
    find(p[v * 3], p[v * 3 + 1], p[v * 3 + 2], unit([pointNormals[v * 3], pointNormals[v * 3 + 1], pointNormals[v * 3 + 2]]));
    const { triangle, factors } = surface;
    vertices.push({ from: factors.map((f, k): [number, number] => [triangles[triangle * 3 + k], f]).filter(([, f]) => f > 1e-9), on: false });
  }
  const middles = bare.faces.map((face) => [0, 1, 2].map((k) => face.reduce((s, v) => s + p[v * 3 + k], 0) / face.length));
  const faces = bare.faces.map((_, f) => {
    find(middles[f][0], middles[f][1], middles[f][2], faceNormals[f]);
    return faceOf[surface.triangle];
  });
  let uvs: number[][] | undefined;
  if (before.uvs) {
    const old = before.uvs;
    const islands = uvIslands(before);
    uvs = bare.faces.map((face, f) => {
      const island = islands[faces[f]];
      return face.flatMap((v) => {
        surface.find(p[v * 3], p[v * 3 + 1], p[v * 3 + 2], Infinity, (t) => islands[faceOf[t]] === island);
        const g = faceOf[surface.triangle];
        const uv: [number, number] = [0, 0];
        surface.factors.forEach((factor, k) => {
          const corner = before.faces[g].indexOf(triangles[surface.triangle * 3 + k]);
          uv[0] += old[g][corner * 2] * factor;
          uv[1] += old[g][corner * 2 + 1] * factor;
        });
        return uv;
      });
    });
  }
  const { seams: _seams, sharp: _sharp, ...source } = before;
  return carry(source, uvs ? { ...bare, uvs } : bare, () => ({ vertices, faces }));
}

// ---------------------------------------------------------------------------------------------------------
// Squares: dual contouring of the grid, one vertex per sheet of the surface in a cell

/** Corner pairs of the 12 edges of a cell (corner = x + 2y + 4z), and per face its corners in a circle. */
const CELL_EDGES = [[0, 1], [2, 3], [4, 5], [6, 7], [0, 2], [1, 3], [4, 6], [5, 7], [0, 4], [1, 5], [2, 6], [3, 7]];
const CELL_FACES = [[0, 2, 6, 4], [1, 3, 7, 5], [0, 1, 5, 4], [2, 3, 7, 6], [0, 1, 3, 2], [4, 5, 7, 6]];
const edgeBetween = (a: number, b: number) => CELL_EDGES.findIndex(([x, y]) => (x === a && y === b) || (x === b && y === a));

/** Per combination of inside corners: the sheet number of every crossed edge (-1: not crossed), found once each. */
const sheetTable: (readonly number[] | undefined)[] = [];
function sheets(config: number): readonly number[] {
  const known = sheetTable[config];
  if (known) return known;
  const inside = (c: number) => (config >> c) & 1;
  const parent = CELL_EDGES.map((_, e) => e);
  const root = (e: number): number => (parent[e] === e ? e : root(parent[e]));
  const crossed = CELL_EDGES.map(([a, b]) => inside(a) !== inside(b));
  for (const circle of CELL_FACES) {
    const edges = circle.map((c, i) => edgeBetween(c, circle[(i + 1) % 4]));
    const cut = edges.filter((e) => crossed[e]);
    if (cut.length === 2) parent[root(cut[0])] = root(cut[1]);
    // Two inside corners across from each other are kept apart: the surface goes around each of them.
    if (cut.length === 4) circle.forEach((c, i) => inside(c) && (parent[root(edges[i])] = root(edges[(i + 3) % 4])));
  }
  const numbers = new Map<number, number>();
  const table = CELL_EDGES.map((_, e) => {
    if (!crossed[e]) return -1;
    const r = root(e);
    if (!numbers.has(r)) numbers.set(r, numbers.size);
    return numbers.get(r)!;
  });
  return (sheetTable[config] = table);
}

function quads(mesh: PolyMesh, { size: step, sharpAngle, smooth }: RemeshOptions): PolyMesh {
  const lattice = latticeOf(mesh, step);
  const { origin, size, inside, lines, triangles } = lattice;
  const [nx, ny, nz] = size;
  if (!inside.includes(1)) throw new Error('No point of the grid is inside the mesh: it encloses no volume (open surface), or the size is larger than the model is thick. Use a smaller size, or faces "triangles", which works on open surfaces');
  const strides = [1, nx, nx * ny];
  const cosSharp = Math.cos((sharpAngle * Math.PI) / 180);

  for (let attempt = 0; ; attempt++) {
    const positions: number[] = [];
    /** Vertices on an edge or corner of the old surface: they stay where they are. */
    const fixed: boolean[] = [];
    const cellOf: number[] = [];
    const firstVertex = new Map<number, number>();
    const configs = new Map<number, number>();

    /** Where the surface crosses the grid edge from `point` along `axis`. */
    const crossing = (point: number, axis: number): { at: Vec3; normal: Vec3 | null } => {
      const c = [point % nx, Math.floor(point / nx) % ny, Math.floor(point / (nx * ny))];
      const at = c.map((v, a) => origin[a] + v * step) as Vec3;
      const [a, b] = [(axis + 1) % 3, (axis + 2) % 3];
      const side = inside[point] ? 1 : -1;
      const hits = (lines[axis][c[a] + size[a] * c[b]] ?? []).filter((h) => h.side === side && h.at >= at[axis] && h.at <= at[axis] + step);
      // Out of the solid the last wall counts, into it the first.
      const hit = side === 1 ? hits[hits.length - 1] : hits[0];
      if (!hit) {
        at[axis] += step / 2;
        return { at, normal: null };
      }
      at[axis] = hit.at;
      const t = hit.triangle * 3;
      return { at, normal: unit(normalOf(mesh.positions, triangles[t], triangles[t + 1], triangles[t + 2])) };
    };

    for (let z = 0; z + 1 < nz; z++) {
      for (let y = 0; y + 1 < ny; y++) {
        for (let x = 0; x + 1 < nx; x++) {
          const cell = x + nx * (y + ny * z);
          let config = 0;
          for (let c = 0; c < 8; c++) if (inside[cell + (c & 1) + ((c >> 1) & 1) * strides[1] + ((c >> 2) & 1) * strides[2]]) config |= 1 << c;
          if (config === 0 || config === 255) continue;
          configs.set(cell, config);
          firstVertex.set(cell, positions.length / 3);
          const table = sheets(config);
          const count = Math.max(...table) + 1;
          const low = [origin[0] + x * step, origin[1] + y * step, origin[2] + z * step];
          for (let s = 0; s < count; s++) {
            const found = table.flatMap((n, e) => {
              if (n !== s) return [];
              const from = CELL_EDGES[e][0];
              return [crossing(cell + (from & 1) + ((from >> 1) & 1) * strides[1] + ((from >> 2) & 1) * strides[2], e >> 2)];
            });
            const mean = [0, 1, 2].map((k) => found.reduce((t, f) => t + f.at[k], 0) / found.length) as Vec3;
            const normals = found.flatMap((f) => (f.normal ? [f.normal] : []));
            const sharp = normals.some((n, i) => normals.slice(i + 1).some((m) => dot(n, m) < cosSharp));
            const q = sharp ? onPlanes(found, mean) : mean;
            const within = q.every((v, k) => v >= low[k] - step * 0.01 && v <= low[k] + step * 1.01);
            positions.push(...(within ? q : q.map((v, k) => Math.min(low[k] + step, Math.max(low[k], v)))));
            fixed.push(sharp);
            cellOf.push(cell);
          }
        }
      }
    }

    const faces: number[][] = [];
    for (let axis = 0; axis < 3; axis++) {
      const [a, b] = [(axis + 1) % 3, (axis + 2) % 3];
      for (let point = 0; point < inside.length; point++) {
        const next = point + strides[axis];
        const c = [point % nx, Math.floor(point / nx) % ny, Math.floor(point / (nx * ny))];
        if (c[axis] + 1 >= size[axis] || inside[point] === inside[next]) continue;
        const loop = [[1, 1], [0, 1], [0, 0], [1, 0]].map(([u, v]) => {
          const cell = point - u * strides[a] - v * strides[b];
          const corner = (u << a) | (v << b);
          return firstVertex.get(cell)! + sheets(configs.get(cell)!)[edgeBetween(corner, corner | (1 << axis))];
        });
        faces.push(inside[point] ? loop : loop.reverse());
      }
    }

    // Two sheets that meet in two cells side by side share an edge: filling a corner between them removes that.
    const uses = new Map<number, number>();
    const total = positions.length / 3;
    for (const face of faces) face.forEach((v, i) => {
      const w = face[(i + 1) % 4];
      const key = Math.min(v, w) * total + Math.max(v, w);
      uses.set(key, (uses.get(key) ?? 0) + 1);
    });
    const bad = [...uses].filter(([, n]) => n > 2);
    if (bad.length > 0 && attempt < 12) {
      for (const [key] of bad) {
        const cells = [cellOf[Math.floor(key / total)], cellOf[key % total]].sort((m, n) => m - n);
        const axis = strides.indexOf(cells[1] - cells[0]);
        const [a, b] = [(axis + 1) % 3, (axis + 2) % 3];
        const empty = [0, strides[a], strides[b], strides[a] + strides[b]].map((o) => cells[1] + o).find((o) => !inside[o]);
        if (empty !== undefined) inside[empty] = 1;
      }
      continue;
    }

    relax(positions, faces, fixed, smooth, new NearestSurface(mesh.positions, triangles), step);
    return { positions, faces };
  }
}

/** The point that fits the planes of all crossings best; along directions they say nothing about, the middle. */
function onPlanes(found: readonly { at: Vec3; normal: Vec3 | null }[], mean: Vec3): Vec3 {
  const m = [1e-3, 0, 0, 0, 1e-3, 0, 0, 0, 1e-3];
  const r = [0, 0, 0];
  for (const { at, normal } of found) {
    if (!normal) continue;
    const d = normal[0] * (at[0] - mean[0]) + normal[1] * (at[1] - mean[1]) + normal[2] * (at[2] - mean[2]);
    for (let i = 0; i < 3; i++) {
      r[i] += normal[i] * d;
      for (let j = 0; j < 3; j++) m[i * 3 + j] += normal[i] * normal[j];
    }
  }
  const det3 = (a: readonly number[]) => a[0] * (a[4] * a[8] - a[5] * a[7]) - a[1] * (a[3] * a[8] - a[5] * a[6]) + a[2] * (a[3] * a[7] - a[4] * a[6]);
  const det = det3(m);
  return mean.map((v, c) => v + det3(m.map((x, i) => (i % 3 === c ? r[Math.floor(i / 3)] : x))) / det) as Vec3;
}

/** Moves vertices to the middle of their neighbours and back onto the surface. */
function relax(positions: number[], faces: readonly (readonly number[])[], fixed: readonly boolean[], rounds: number, surface: NearestSurface, reach: number): void {
  const count = positions.length / 3;
  const { triangles } = surface;
  for (let round = 0; round <= rounds; round++) {
    const sum = new Float64Array(count * 3);
    const weight = new Float64Array(count);
    const normals = new Float64Array(count * 3);
    for (const face of faces) {
      const n = normalOf(positions, face[0], face[1], face[2]);
      face.forEach((v, i) => {
        const w = face[(i + 1) % face.length];
        weight[v]++;
        for (let k = 0; k < 3; k++) {
          sum[v * 3 + k] += positions[w * 3 + k];
          normals[v * 3 + k] += n[k];
        }
      });
    }
    for (let v = 0; v < count; v++) {
      if (fixed[v] || weight[v] === 0) continue;
      const o = v * 3;
      const n = [normals[o], normals[o + 1], normals[o + 2]];
      // The last round only puts the vertices onto the surface.
      const [x, y, z] = [0, 1, 2].map((k) => (round < rounds ? (positions[o + k] + sum[o + k] / weight[v]) / 2 : positions[o + k]));
      const facing = (t: number) => dot(normalOf(surface.positions,triangles[t * 3], triangles[t * 3 + 1], triangles[t * 3 + 2]), n) > 0;
      if (!surface.find(x, y, z, reach, facing)) continue;
      positions[o] = surface.x;
      positions[o + 1] = surface.y;
      positions[o + 2] = surface.z;
    }
  }
}

// ---------------------------------------------------------------------------------------------------------
// Triangles: split, collapse, flip and even out (Botsch and Kobbelt)

function isotropic(mesh: PolyMesh, { size, sharpAngle, smooth }: RemeshOptions): PolyMesh {
  // Vertices in the same place are one here: imported meshes are often cut along every seam.
  const p: number[] = [];
  const places = new Map<string, number>();
  const weld = Array.from({ length: mesh.positions.length / 3 }, (_, v) => {
    const at = mesh.positions.slice(v * 3, v * 3 + 3);
    const key = at.map((x) => Math.round(x / (extent(mesh) * 1e-7 || 1))).join();
    let to = places.get(key);
    if (to === undefined) {
      to = p.length / 3;
      places.set(key, to);
      p.push(...at);
    }
    return to;
  });
  const { triangles, faceOf } = meshTriangles(mesh);
  const surface = new NearestSurface(mesh.positions, triangles);
  const tris: [number, number, number][] = [];
  const material: (string | null)[] = [];
  for (let t = 0; t < triangles.length; t += 3) {
    const face = [weld[triangles[t]], weld[triangles[t + 1]], weld[triangles[t + 2]]] as [number, number, number];
    if (face[0] === face[1] || face[1] === face[2] || face[2] === face[0]) continue;
    tris.push(face);
    material.push(mesh.faceMaterials?.[faceOf[t / 3]] ?? null);
  }
  const alive: boolean[] = tris.map(() => true);
  const at: Set<number>[] = Array.from({ length: p.length / 3 }, () => new Set());
  tris.forEach((face, t) => face.forEach((v) => at[v].add(t)));

  const M = 2 ** 26;
  const key = (a: number, b: number) => (a < b ? a * M + b : b * M + a);
  const shared = (a: number, b: number) => [...at[a]].filter((t) => at[b].has(t));
  const normal = (t: number) => normalOf(p, tris[t][0], tris[t][1], tris[t][2]);
  const length = (a: number, b: number) => Math.hypot(p[a * 3] - p[b * 3], p[a * 3 + 1] - p[b * 3 + 1], p[a * 3 + 2] - p[b * 3 + 2]);
  const cosSharp = Math.cos((sharpAngle * Math.PI) / 180);

  /** Edges that stay where they are: open ones, sharp ones, material borders. */
  const lines = new Set<number>();
  const allEdges = () => {
    const out = new Set<number>();
    tris.forEach(([a, b, c], t) => alive[t] && out.add(key(a, b)).add(key(b, c)).add(key(c, a)));
    return [...out];
  };
  for (const e of allEdges()) {
    const [a, b] = [Math.floor(e / M), e % M];
    const both = shared(a, b);
    if (both.length !== 2 || material[both[0]] !== material[both[1]] || dot(unit(normal(both[0])), unit(normal(both[1]))) < cosSharp) lines.add(e);
  }
  const linesAt = (v: number) => {
    const ends = new Set<number>();
    for (const t of at[v]) for (const w of tris[t]) if (w !== v && lines.has(key(v, w))) ends.add(w);
    return [...ends];
  };

  const split = (a: number, b: number) => {
    const m = p.length / 3;
    for (let k = 0; k < 3; k++) p.push((p[a * 3 + k] + p[b * 3 + k]) / 2);
    at.push(new Set());
    for (const t of shared(a, b)) {
      const old = tris[t];
      const n = tris.length;
      tris[t] = old.map((v) => (v === b ? m : v)) as [number, number, number];
      tris.push(old.map((v) => (v === a ? m : v)) as [number, number, number]);
      alive.push(true);
      material.push(material[t]);
      at[b].delete(t);
      at[m].add(t);
      for (const v of tris[n]) at[v].add(n);
    }
    if (lines.delete(key(a, b))) lines.add(key(a, m)).add(key(m, b));
  };

  /** Takes vertex a away into b; false when that would damage the surface or something that has to stay. */
  const collapse = (a: number, b: number, longest: number): boolean => {
    const mine = linesAt(a);
    if (mine.length > 0) {
      if (mine.length !== 2 || !lines.has(key(a, b))) return false;
      const other = mine[0] === b ? mine[1] : mine[0];
      // A line may only lose vertices where it runs nearly straight.
      const u = unit([0, 1, 2].map((k) => p[a * 3 + k] - p[other * 3 + k]) as Vec3);
      const w = unit([0, 1, 2].map((k) => p[b * 3 + k] - p[a * 3 + k]) as Vec3);
      if (dot(u, w) < 0.98) return false;
    }
    const both = shared(a, b);
    const around = (v: number) => new Set([...at[v]].flatMap((t) => tris[t]).filter((w) => w !== v));
    const [ringA, ringB] = [around(a), around(b)];
    const common = [...ringA].filter((v) => ringB.has(v));
    if (common.length !== both.length || both.length > 2) return false;
    for (const v of ringA) if (v !== b && length(v, b) > longest) return false;
    // A thin pillar would close up.
    if (ringA.size + ringB.size - common.length - 2 < 3) return false;
    for (const t of at[a]) {
      if (both.includes(t)) continue;
      const n = unit(normal(t));
      const [x, y, z] = tris[t].map((v) => (v === a ? b : v));
      const m = normalOf(p, x, y, z);
      if (Math.hypot(...m) < 1e-4 * size * size || dot(unit(m), n) < 0.7) return false;
    }
    for (const v of mine) {
      lines.delete(key(a, v));
      if (v !== b) lines.add(key(b, v));
    }
    for (const t of [...at[a]]) {
      if (both.includes(t)) {
        alive[t] = false;
        for (const v of tris[t]) at[v].delete(t);
      } else {
        tris[t] = tris[t].map((v) => (v === a ? b : v)) as [number, number, number];
        at[b].add(t);
      }
    }
    at[a].clear();
    return true;
  };

  const flip = (a: number, b: number) => {
    const both = shared(a, b);
    if (both.length !== 2) return;
    let [s, t] = both;
    // s runs a -> b, t runs b -> a.
    if (tris[s][(tris[s].indexOf(a) + 1) % 3] !== b) [s, t] = [t, s];
    if (tris[s][(tris[s].indexOf(a) + 1) % 3] !== b || tris[t][(tris[t].indexOf(b) + 1) % 3] !== a) return;
    const c = tris[s].find((v) => v !== a && v !== b)!;
    const d = tris[t].find((v) => v !== a && v !== b)!;
    if (c === d || shared(c, d).length > 0) return;
    const goal = (v: number) => (linesAt(v).length > 0 ? 4 : 6);
    const off = (v: number, change: number) => (at[v].size + change - goal(v)) ** 2;
    if (off(a, -1) + off(b, -1) + off(c, 1) + off(d, 1) >= off(a, 0) + off(b, 0) + off(c, 0) + off(d, 0)) return;
    const [n, m] = [unit(normal(s)), unit(normal(t))];
    const [x, y] = [normalOf(p, a, d, c), normalOf(p, d, b, c)];
    const least = 1e-3 * size * size;
    if (Math.hypot(...x) < least || Math.hypot(...y) < least) return;
    if (dot(unit(x), n) < 0.9 || dot(unit(y), n) < 0.9 || dot(unit(x), m) < 0.9 || dot(unit(y), m) < 0.9) return;
    tris[s] = [a, d, c];
    tris[t] = [d, b, c];
    at[a].delete(t);
    at[b].delete(s);
    at[c].add(t);
    at[d].add(s);
  };

  const even = () => {
    for (let v = 0; v < at.length; v++) {
      if (at[v].size === 0) continue;
      const ends = linesAt(v);
      const o = v * 3;
      if (ends.length > 0) {
        if (ends.length !== 2) continue;
        const [a, b] = ends;
        const u = unit([0, 1, 2].map((k) => p[o + k] - p[a * 3 + k]) as Vec3);
        const w = unit([0, 1, 2].map((k) => p[b * 3 + k] - p[o + k]) as Vec3);
        if (dot(u, w) > 0.9999) for (let k = 0; k < 3; k++) p[o + k] = (p[a * 3 + k] + p[b * 3 + k]) / 2;
        continue;
      }
      const n: Vec3 = [0, 0, 0];
      const to = [0, 0, 0];
      let weight = 0;
      for (const t of at[v]) {
        const m = normal(t);
        const area = Math.hypot(...m);
        weight += area;
        for (let k = 0; k < 3; k++) {
          n[k] += m[k];
          to[k] += (area * (p[tris[t][0] * 3 + k] + p[tris[t][1] * 3 + k] + p[tris[t][2] * 3 + k])) / 3;
        }
      }
      if (weight === 0 || Math.hypot(...n) === 0) continue;
      const m = unit(n);
      const move = to.map((x, k) => x / weight - p[o + k]);
      const off = dot(move, m);
      const old = [p[o], p[o + 1], p[o + 2]];
      const facing = (t: number) => dot(normalOf(mesh.positions, triangles[t * 3], triangles[t * 3 + 1], triangles[t * 3 + 2]), m) > 0;
      if (!surface.find(old[0] + move[0] - off * m[0], old[1] + move[1] - off * m[1], old[2] + move[2] - off * m[2], size * 2, facing)) continue;
      const before = [...at[v]].map((t) => unit(normal(t)));
      p[o] = surface.x;
      p[o + 1] = surface.y;
      p[o + 2] = surface.z;
      // Not where it would turn a triangle over.
      if ([...at[v]].some((t, i) => dot(unit(normal(t)), before[i]) < 0.5)) for (let k = 0; k < 3; k++) p[o + k] = old[k];
    }
  };

  const [longest, shortest] = [(size * 4) / 3, (size * 4) / 5];
  for (let round = 0; round < 4 + smooth; round++) {
    for (let again = 0; again < 12; again++) {
      const long = allEdges().filter((e) => length(Math.floor(e / M), e % M) > longest);
      if (long.length === 0) break;
      long.sort((x, y) => length(Math.floor(y / M), y % M) - length(Math.floor(x / M), x % M) || x - y);
      for (const e of long) split(Math.floor(e / M), e % M);
      if (tris.length > MAX_REMESH_FACES * 3) throw new Error('This size gives too many triangles; use a larger one');
    }
    for (const e of allEdges()) {
      const [a, b] = [Math.floor(e / M), e % M];
      if (at[a].size === 0 || at[b].size === 0 || shared(a, b).length === 0 || length(a, b) >= shortest) continue;
      if (!collapse(a, b, longest)) collapse(b, a, longest);
    }
    for (const e of allEdges()) if (!lines.has(e)) flip(Math.floor(e / M), e % M);
    even();
  }
  const used = new Map<number, number>();
  const positions: number[] = [];
  const faces = tris.flatMap((face, t) =>
    alive[t]
      ? [
          face.map((v) => {
            let n = used.get(v);
            if (n === undefined) {
              n = positions.length / 3;
              used.set(v, n);
              positions.push(p[v * 3], p[v * 3 + 1], p[v * 3 + 2]);
            }
            return n;
          }),
        ]
      : [],
  );
  return { positions, faces };
}
