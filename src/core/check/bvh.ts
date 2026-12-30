// A bounding volume hierarchy over triangles in typed arrays: box queries and rays for the model checks, which ask
// hundreds of thousands of them per model. DOM-free.

const BINS = 12;
const LEAF = 4;

export interface RayHits {
  /** Triangles hit, in no particular order until `sortHits`. */
  count: number;
  triangle: Uint32Array;
  distance: Float64Array;
}

export class Bvh {
  /** Triangles in the order of the leaves. */
  readonly order: Uint32Array;
  /** min xyz, max xyz per node. */
  private readonly box: Float64Array;
  /** Inner node: its first child, the second one comes right after it. Leaf: first entry of `order`. */
  private readonly link: Uint32Array;
  /** Triangles of a leaf, 0 for an inner node. */
  private readonly size: Uint32Array;
  private readonly stack = new Uint32Array(1024);
  private hits: RayHits = { count: 0, triangle: new Uint32Array(64), distance: new Float64Array(64) };

  /** `p`: 9 numbers per triangle. `use`: the triangles to hold (default all). */
  constructor(
    private readonly p: Float64Array,
    use?: Uint32Array,
  ) {
    const count = use ? use.length : p.length / 9;
    this.order = use ? use.slice() : Uint32Array.from({ length: count }, (_, i) => i);
    const nodes = Math.max(1, count * 2);
    this.box = new Float64Array(nodes * 6);
    this.link = new Uint32Array(nodes);
    this.size = new Uint32Array(nodes);
    this.build();
  }

  private build(): void {
    const { p, order, box, link, size } = this;
    const count = order.length;
    if (count === 0) {
      box.set([Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity]);
      return;
    }
    // Boxes per triangle, looked up by its place in `order` while that is being sorted.
    const total = p.length / 9;
    const low = new Float64Array(total * 3);
    const high = new Float64Array(total * 3);
    for (const t of order) {
      for (let a = 0; a < 3; a++) {
        const x = p[t * 9 + a];
        const y = p[t * 9 + 3 + a];
        const z = p[t * 9 + 6 + a];
        low[t * 3 + a] = Math.min(x, y, z);
        high[t * 3 + a] = Math.max(x, y, z);
      }
    }
    let used = 1;
    // Work left: node, start, end.
    const todo: number[] = [0, 0, count];
    const binCount = new Uint32Array(BINS);
    const binBox = new Float64Array(BINS * 6);
    const rightArea = new Float64Array(BINS);
    while (todo.length > 0) {
      const end = todo.pop()!;
      const start = todo.pop()!;
      const node = todo.pop()!;
      const at = node * 6;
      let x0 = Infinity, y0 = Infinity, z0 = Infinity, x1 = -Infinity, y1 = -Infinity, z1 = -Infinity;
      const c0 = [Infinity, Infinity, Infinity];
      const c1 = [-Infinity, -Infinity, -Infinity];
      for (let i = start; i < end; i++) {
        const t = order[i] * 3;
        if (low[t] < x0) x0 = low[t];
        if (low[t + 1] < y0) y0 = low[t + 1];
        if (low[t + 2] < z0) z0 = low[t + 2];
        if (high[t] > x1) x1 = high[t];
        if (high[t + 1] > y1) y1 = high[t + 1];
        if (high[t + 2] > z1) z1 = high[t + 2];
        for (let a = 0; a < 3; a++) {
          const c = low[t + a] + high[t + a];
          if (c < c0[a]) c0[a] = c;
          if (c > c1[a]) c1[a] = c;
        }
      }
      box[at] = x0;
      box[at + 1] = y0;
      box[at + 2] = z0;
      box[at + 3] = x1;
      box[at + 4] = y1;
      box[at + 5] = z1;
      const n = end - start;
      let axis = 0;
      for (let a = 1; a < 3; a++) if (c1[a] - c0[a] > c1[axis] - c0[axis]) axis = a;
      const extent = c1[axis] - c0[axis];
      if (n <= LEAF || !(extent > 0)) {
        // Many triangles on one spot stay one leaf: nothing separates them.
        link[node] = start;
        size[node] = n;
        continue;
      }
      // The cheapest of a few planes (surface area heuristic).
      binCount.fill(0);
      for (let b = 0; b < BINS; b++) {
        binBox.fill(Infinity, b * 6, b * 6 + 3);
        binBox.fill(-Infinity, b * 6 + 3, b * 6 + 6);
      }
      const scale = (BINS * 0.999999) / extent;
      const binOf = (t: number) => Math.min(BINS - 1, Math.floor((low[t * 3 + axis] + high[t * 3 + axis] - c0[axis]) * scale));
      for (let i = start; i < end; i++) {
        const t = order[i];
        const b = binOf(t);
        binCount[b]++;
        for (let a = 0; a < 3; a++) {
          if (low[t * 3 + a] < binBox[b * 6 + a]) binBox[b * 6 + a] = low[t * 3 + a];
          if (high[t * 3 + a] > binBox[b * 6 + 3 + a]) binBox[b * 6 + 3 + a] = high[t * 3 + a];
        }
      }
      const area = (b: number[]) => {
        const dx = b[3] - b[0];
        const dy = b[4] - b[1];
        const dz = b[5] - b[2];
        return dx < 0 ? 0 : dx * dy + dy * dz + dz * dx;
      };
      const grow = (b: number[], k: number) => {
        for (let a = 0; a < 3; a++) {
          if (binBox[k * 6 + a] < b[a]) b[a] = binBox[k * 6 + a];
          if (binBox[k * 6 + 3 + a] > b[a + 3]) b[a + 3] = binBox[k * 6 + 3 + a];
        }
      };
      let run = [Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity];
      let sum = 0;
      for (let b = BINS - 1; b > 0; b--) {
        grow(run, b);
        sum += binCount[b];
        rightArea[b] = area(run) * sum;
      }
      run = [Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity];
      sum = 0;
      let best = -1;
      let cost = Infinity;
      for (let b = 1; b < BINS; b++) {
        grow(run, b - 1);
        sum += binCount[b - 1];
        if (sum === 0 || sum === n) continue;
        const c = area(run) * sum + rightArea[b];
        if (c < cost) {
          cost = c;
          best = b;
        }
      }
      let mid = start;
      if (best > 0) {
        let j = end - 1;
        while (mid <= j) {
          if (binOf(order[mid]) < best) mid++;
          else {
            const swap = order[mid];
            order[mid] = order[j];
            order[j] = swap;
            j--;
          }
        }
      }
      if (mid <= start || mid >= end) mid = (start + end) >> 1;
      size[node] = 0;
      const left = used++;
      const right = used++;
      link[node] = left;
      todo.push(right, mid, end, left, start, mid);
    }
  }

  /** Calls `found` for every triangle whose box may touch the box (given with its margin already added). */
  query(x0: number, y0: number, z0: number, x1: number, y1: number, z1: number, found: (triangle: number) => void): void {
    const { box, link, size, order } = this;
    // A stack of its own: `found` may start another query.
    const stack: number[] = [0];
    while (stack.length > 0) {
      const node = stack.pop()!;
      const b = node * 6;
      if (box[b] > x1 || box[b + 3] < x0 || box[b + 1] > y1 || box[b + 4] < y0 || box[b + 2] > z1 || box[b + 5] < z0) continue;
      const n = size[node];
      if (n > 0) {
        const s = link[node];
        for (let i = s; i < s + n; i++) found(order[i]);
      } else if (order.length > 0) stack.push(link[node], link[node] + 1);
    }
  }

  /** Whether the ray goes through the node's box before `limit`. */
  private enters(node: number, ox: number, oy: number, oz: number, ix: number, iy: number, iz: number, limit: number): boolean {
    const { box } = this;
    const b = node * 6;
    let a = (box[b] - ox) * ix;
    let c = (box[b + 3] - ox) * ix;
    let near = a < c ? a : c;
    let far = a < c ? c : a;
    a = (box[b + 1] - oy) * iy;
    c = (box[b + 4] - oy) * iy;
    near = Math.max(near, a < c ? a : c);
    far = Math.min(far, a < c ? c : a);
    a = (box[b + 2] - oz) * iz;
    c = (box[b + 5] - oz) * iz;
    near = Math.max(near, a < c ? a : c);
    far = Math.min(far, a < c ? c : a);
    return far >= Math.max(near, 0) && near <= limit;
  }

  /** Distance along the ray to triangle `t`, or -1. Both sides count. */
  private distance(t: number, ox: number, oy: number, oz: number, dx: number, dy: number, dz: number): number {
    const { p } = this;
    const k = t * 9;
    const ax = p[k];
    const ay = p[k + 1];
    const az = p[k + 2];
    const e1x = p[k + 3] - ax;
    const e1y = p[k + 4] - ay;
    const e1z = p[k + 5] - az;
    const e2x = p[k + 6] - ax;
    const e2y = p[k + 7] - ay;
    const e2z = p[k + 8] - az;
    const hx = dy * e2z - dz * e2y;
    const hy = dz * e2x - dx * e2z;
    const hz = dx * e2y - dy * e2x;
    const det = e1x * hx + e1y * hy + e1z * hz;
    if (det > -1e-14 && det < 1e-14) return -1;
    const f = 1 / det;
    const sx = ox - ax;
    const sy = oy - ay;
    const sz = oz - az;
    const u = f * (sx * hx + sy * hy + sz * hz);
    // A hair wider than the triangle, so that rays do not slip through between two of them.
    if (u < -1e-9 || u > 1 + 1e-9) return -1;
    const qx = sy * e1z - sz * e1y;
    const qy = sz * e1x - sx * e1z;
    const qz = sx * e1y - sy * e1x;
    const v = f * (dx * qx + dy * qy + dz * qz);
    if (v < -1e-9 || u + v > 1 + 1e-9) return -1;
    return f * (e2x * qx + e2y * qy + e2z * qz);
  }

  /** The nearest triangle hit at a distance in (`min`, `max`), or -1; `skip` leaves triangles out. The distance is in `lastDistance`. */
  nearest(ox: number, oy: number, oz: number, dx: number, dy: number, dz: number, min: number, max: number, skip?: Uint8Array): number {
    const { stack, size, link, order } = this;
    const ix = 1 / (dx || 1e-300);
    const iy = 1 / (dy || 1e-300);
    const iz = 1 / (dz || 1e-300);
    let top = 0;
    let best = -1;
    let limit = max;
    if (order.length === 0) return -1;
    stack[top++] = 0;
    while (top > 0) {
      const node = stack[--top];
      if (!this.enters(node, ox, oy, oz, ix, iy, iz, limit)) continue;
      const n = size[node];
      if (n > 0) {
        const s = link[node];
        for (let i = s; i < s + n; i++) {
          const t = order[i];
          if (skip && skip[t]) continue;
          const d = this.distance(t, ox, oy, oz, dx, dy, dz);
          if (d > min && d < limit) {
            limit = d;
            best = t;
          }
        }
      } else {
        stack[top++] = link[node];
        stack[top++] = link[node] + 1;
      }
    }
    this.lastDistance = limit;
    return best;
  }

  lastDistance = 0;

  /** Every triangle the ray goes through beyond `min`, nearest first. The result is reused by the next call. */
  all(ox: number, oy: number, oz: number, dx: number, dy: number, dz: number, min: number, skip?: Uint8Array): RayHits {
    const { stack, size, link, order } = this;
    const ix = 1 / (dx || 1e-300);
    const iy = 1 / (dy || 1e-300);
    const iz = 1 / (dz || 1e-300);
    let hits = this.hits;
    hits.count = 0;
    if (order.length === 0) return hits;
    let top = 0;
    stack[top++] = 0;
    while (top > 0) {
      const node = stack[--top];
      if (!this.enters(node, ox, oy, oz, ix, iy, iz, Infinity)) continue;
      const n = size[node];
      if (n > 0) {
        const s = link[node];
        for (let i = s; i < s + n; i++) {
          const t = order[i];
          if (skip && skip[t]) continue;
          const d = this.distance(t, ox, oy, oz, dx, dy, dz);
          if (d <= min) continue;
          if (hits.count === hits.triangle.length) {
            const triangle = new Uint32Array(hits.count * 2);
            const distance = new Float64Array(hits.count * 2);
            triangle.set(hits.triangle);
            distance.set(hits.distance);
            this.hits = hits = { count: hits.count, triangle, distance };
          }
          hits.triangle[hits.count] = t;
          hits.distance[hits.count++] = d;
        }
      } else {
        stack[top++] = link[node];
        stack[top++] = link[node] + 1;
      }
    }
    // Few hits per ray: insertion sort.
    const { triangle, distance } = hits;
    for (let i = 1; i < hits.count; i++) {
      const d = distance[i];
      const t = triangle[i];
      let j = i - 1;
      while (j >= 0 && distance[j] > d) {
        distance[j + 1] = distance[j];
        triangle[j + 1] = triangle[j];
        j--;
      }
      distance[j + 1] = d;
      triangle[j + 1] = t;
    }
    return hits;
  }
}
