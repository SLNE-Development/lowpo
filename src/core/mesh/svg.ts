// Outlines from SVG: path data with all commands (lines, Bézier curves, arcs) and whole files with the basic shapes,
// nested transforms, <use> and inherited fill. A small parser of its own: no DOM. What it reads is untrusted text.
import type { FillRule, Vec2 } from './outline2d';

/** Largest text that is read. */
export const MAX_SVG_TEXT = 5_000_000;
/** Most points all outlines of a file may have together. */
const MAX_POINTS = 100_000;

/** Affine matrix [a b c d e f] as in SVG: x' = a x + c y + e, y' = b x + d y + f. */
type Matrix = readonly [number, number, number, number, number, number];
const IDENTITY: Matrix = [1, 0, 0, 1, 0, 0];
const multiply = (m: Matrix, n: Matrix): Matrix => [
  m[0] * n[0] + m[2] * n[1],
  m[1] * n[0] + m[3] * n[1],
  m[0] * n[2] + m[2] * n[3],
  m[1] * n[2] + m[3] * n[3],
  m[0] * n[4] + m[2] * n[5] + m[4],
  m[1] * n[4] + m[3] * n[5] + m[5],
];
const apply = (m: Matrix, [x, y]: Vec2): Vec2 => [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]];

export interface SubPath {
  points: Vec2[];
  closed: boolean;
}

const NUMBER = /[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?/y;

/** Reads the numbers of path data one by one (flags of arcs may be written without separators). */
class Scanner {
  at = 0;
  constructor(readonly text: string) {}
  skip(): void {
    while (this.at < this.text.length && /[\s,]/.test(this.text[this.at])) this.at++;
  }
  command(): string | null {
    this.skip();
    const c = this.text[this.at];
    if (c === undefined || !/[a-zA-Z]/.test(c)) return null;
    this.at++;
    return c;
  }
  get more(): boolean {
    this.skip();
    return this.at < this.text.length && /[+\-.\d]/.test(this.text[this.at]);
  }
  get done(): boolean {
    this.skip();
    return this.at >= this.text.length;
  }
  number(): number {
    this.skip();
    NUMBER.lastIndex = this.at;
    const match = NUMBER.exec(this.text);
    if (!match) throw new Error(`Invalid SVG path data at character ${this.at}: a number is expected, found ${JSON.stringify(this.text.slice(this.at, this.at + 12))}`);
    this.at = NUMBER.lastIndex;
    return Number(match[0]);
  }
  flag(): boolean {
    this.skip();
    const c = this.text[this.at];
    if (c !== '0' && c !== '1') throw new Error(`Invalid SVG path data at character ${this.at}: an arc flag has to be 0 or 1`);
    this.at++;
    return c === '1';
  }
}

/**
 * Path data as polygons in the space of `matrix`. Curves are cut into as many pieces as keep the polygon within
 * `tolerance` (in that space) of the curve.
 */
export function flattenPath(data: string, tolerance: number, matrix: Matrix = IDENTITY): SubPath[] {
  const scan = new Scanner(data);
  const out: SubPath[] = [];
  let current: SubPath | null = null;
  let count = 0;
  let [x, y, startX, startY] = [0, 0, 0, 0];
  let control: Vec2 | null = null;
  let last = '';
  const steps = (bend: number, factor: number) => Math.min(256, Math.max(1, Math.ceil(Math.sqrt((factor * bend) / tolerance))));
  const add = (px: number, py: number) => {
    if (!Number.isFinite(px) || !Number.isFinite(py)) throw new Error('The SVG path has coordinates that are too large');
    if (++count > MAX_POINTS) throw new Error(`The SVG outlines have more than ${MAX_POINTS} points; use a larger tolerance or simplify the drawing`);
    if (!current) {
      current = { points: [apply(matrix, [x, y])], closed: false };
      out.push(current);
    }
    current.points.push(apply(matrix, [px, py]));
    [x, y] = [px, py];
  };
  const distance = (...p: Vec2[]) => {
    const [a, b, c] = p.map((q) => apply(matrix, q));
    return Math.hypot(a[0] - 2 * b[0] + c[0], a[1] - 2 * b[1] + c[1]);
  };
  const cubic = (x1: number, y1: number, x2: number, y2: number, ex: number, ey: number) => {
    const [sx, sy] = [x, y];
    const n = steps(Math.max(distance([sx, sy], [x1, y1], [x2, y2]), distance([x1, y1], [x2, y2], [ex, ey])), 0.75);
    for (let i = 1; i <= n; i++) {
      const t = i / n;
      const s = 1 - t;
      const [a, b, c, d] = [s * s * s, 3 * s * s * t, 3 * s * t * t, t * t * t];
      if (i === n) add(ex, ey);
      else add(a * sx + b * x1 + c * x2 + d * ex, a * sy + b * y1 + c * y2 + d * ey);
    }
  };
  const quadratic = (cx: number, cy: number, ex: number, ey: number) => {
    const [sx, sy] = [x, y];
    const n = steps(distance([sx, sy], [cx, cy], [ex, ey]), 0.25);
    for (let i = 1; i <= n; i++) {
      const t = i / n;
      const s = 1 - t;
      if (i === n) add(ex, ey);
      else add(s * s * sx + 2 * s * t * cx + t * t * ex, s * s * sy + 2 * s * t * cy + t * t * ey);
    }
  };
  const arc = (rxIn: number, ryIn: number, rotation: number, large: boolean, sweep: boolean, ex: number, ey: number) => {
    let [rx, ry] = [Math.abs(rxIn), Math.abs(ryIn)];
    if (rx === 0 || ry === 0 || (ex === x && ey === y)) {
      if (ex !== x || ey !== y) add(ex, ey);
      return;
    }
    // Centre form of the arc (SVG 1.1, appendix F.6).
    const phi = (rotation * Math.PI) / 180;
    const [cos, sin] = [Math.cos(phi), Math.sin(phi)];
    const [dx, dy] = [(x - ex) / 2, (y - ey) / 2];
    const [px, py] = [cos * dx + sin * dy, -sin * dx + cos * dy];
    const grow = Math.sqrt((px / rx) ** 2 + (py / ry) ** 2);
    if (grow > 1) [rx, ry] = [rx * grow, ry * grow];
    const under = Math.max(0, (rx * rx * ry * ry - rx * rx * py * py - ry * ry * px * px) / (rx * rx * py * py + ry * ry * px * px));
    const f = (large === sweep ? -1 : 1) * Math.sqrt(under);
    const [qx, qy] = [(f * rx * py) / ry, (-f * ry * px) / rx];
    const [cx, cy] = [cos * qx - sin * qy + (x + ex) / 2, sin * qx + cos * qy + (y + ey) / 2];
    const a0 = Math.atan2((py - qy) / ry, (px - qx) / rx);
    let turn = Math.atan2((-py - qy) / ry, (-px - qx) / rx) - a0;
    if (sweep && turn < 0) turn += 2 * Math.PI;
    if (!sweep && turn > 0) turn -= 2 * Math.PI;
    const scale = Math.max(Math.hypot(matrix[0], matrix[1]), Math.hypot(matrix[2], matrix[3]));
    const radius = Math.max(rx, ry) * scale;
    const step = 2 * Math.acos(Math.max(0, 1 - Math.min(1, tolerance / radius)));
    const n = Math.min(512, Math.max(1, Math.ceil(Math.abs(turn) / Math.max(step, 0.01) - 1e-9)));
    for (let i = 1; i < n; i++) {
      const a = a0 + (turn * i) / n;
      const [u, v] = [rx * Math.cos(a), ry * Math.sin(a)];
      add(cos * u - sin * v + cx, sin * u + cos * v + cy);
    }
    add(ex, ey);
  };

  while (!scan.done) {
    const letter = scan.command();
    if (letter === null) throw new Error(`Invalid SVG path data at character ${scan.at}: a command letter is expected, found ${JSON.stringify(data.slice(scan.at, scan.at + 12))}`);
    if (last === '' && !/[mM]/.test(letter)) throw new Error('SVG path data has to start with a move (M x y)');
    let op = letter;
    do {
      const relative = op === op.toLowerCase();
      const [ox, oy] = relative ? [x, y] : [0, 0];
      const next = (): Vec2 => {
        const px = scan.number() + ox;
        return [px, scan.number() + oy];
      };
      const kind = op.toUpperCase();
      let keep: Vec2 | null = null;
      switch (kind) {
        case 'M':
          [x, y] = next();
          [startX, startY] = [x, y];
          current = null;
          // Further pairs are lines.
          op = relative ? 'l' : 'L';
          break;
        case 'L':
          add(...next());
          break;
        case 'H':
          add(scan.number() + ox, y);
          break;
        case 'V':
          add(x, scan.number() + oy);
          break;
        case 'C': {
          const [a, b, e] = [next(), next(), next()];
          cubic(...a, ...b, ...e);
          keep = b;
          break;
        }
        case 'S': {
          const a: Vec2 = control && /[CS]/.test(last) ? [2 * x - control[0], 2 * y - control[1]] : [x, y];
          const [b, e] = [next(), next()];
          cubic(...a, ...b, ...e);
          keep = b;
          break;
        }
        case 'Q': {
          const [a, e] = [next(), next()];
          quadratic(...a, ...e);
          keep = a;
          break;
        }
        case 'T': {
          const a: Vec2 = control && /[QT]/.test(last) ? [2 * x - control[0], 2 * y - control[1]] : [x, y];
          quadratic(...a, ...next());
          keep = a;
          break;
        }
        case 'A': {
          const [rx, ry, rotation] = [scan.number(), scan.number(), scan.number()];
          const [large, sweep] = [scan.flag(), scan.flag()];
          arc(rx, ry, rotation, large, sweep, ...next());
          break;
        }
        case 'Z':
          if (current) (current as SubPath).closed = true;
          current = null;
          [x, y] = [startX, startY];
          break;
        default:
          throw new Error(`Unknown SVG path command "${letter}"`);
      }
      control = keep;
      last = kind;
    } while (last !== 'Z' && scan.more);
  }
  return out;
}

// ---- Files ---------------------------------------------------------------------------------------

interface Element {
  name: string;
  attributes: Record<string, string>;
  children: Element[];
}

const ENTITIES: Record<string, string> = { lt: '<', gt: '>', amp: '&', quot: '"', apos: "'" };
const decode = (text: string) =>
  text.replace(/&(#x[0-9a-fA-F]+|#\d+|\w+);/g, (whole, name: string) => {
    if (name[0] !== '#') return ENTITIES[name] ?? whole;
    const code = name[1] === 'x' ? Number.parseInt(name.slice(2), 16) : Number.parseInt(name.slice(1), 10);
    return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
  });

/** The elements of an XML text; text, comments, CDATA, processing instructions and the doctype are skipped. */
function parseXml(text: string): Element {
  const root: Element = { name: '', attributes: {}, children: [] };
  const stack = [root];
  let at = 0;
  const jump = (end: string) => {
    const to = text.indexOf(end, at);
    if (to < 0) throw new Error('The SVG file ends inside a tag');
    at = to + end.length;
  };
  while ((at = text.indexOf('<', at)) >= 0) {
    if (text.startsWith('<!--', at)) jump('-->');
    else if (text.startsWith('<![CDATA[', at)) jump(']]>');
    else if (text.startsWith('<?', at)) jump('?>');
    else if (text.startsWith('<!', at)) {
      // A doctype may hold declarations in [ ].
      const [close, bracket] = [text.indexOf('>', at), text.indexOf('[', at)];
      if (bracket >= 0 && bracket < close) jump(']');
      jump('>');
    } else if (text[at + 1] === '/') {
      jump('>');
      if (stack.length > 1) stack.pop();
    } else {
      const tag = /<([\w:.-]+)/y;
      tag.lastIndex = at;
      const open = tag.exec(text);
      if (!open) {
        at++;
        continue;
      }
      at = tag.lastIndex;
      const element: Element = { name: open[1].replace(/^.*:/, ''), attributes: {}, children: [] };
      const attribute = /\s*([\w:.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/y;
      for (;;) {
        attribute.lastIndex = at;
        const found = attribute.exec(text);
        if (!found) break;
        at = attribute.lastIndex;
        element.attributes[found[1]] = decode(found[2] ?? found[3]);
      }
      const end = text.indexOf('>', at);
      if (end < 0) throw new Error('The SVG file ends inside a tag');
      stack[stack.length - 1].children.push(element);
      if (text[end - 1] !== '/') {
        if (stack.length > 200) throw new Error('The SVG file is nested too deeply');
        stack.push(element);
      }
      at = end + 1;
    }
  }
  return root;
}

/** A `transform` attribute as one matrix. */
export function parseTransform(text: string | undefined): Matrix {
  let m = IDENTITY;
  for (const [, name, inner] of (text ?? '').matchAll(/(\w+)\s*\(([^)]*)\)/g)) {
    const v = inner.split(/[\s,]+/).filter(Boolean).map(Number);
    if (v.some((n) => !Number.isFinite(n))) throw new Error(`Invalid SVG transform "${name}(${inner})"`);
    const rad = ((v[0] ?? 0) * Math.PI) / 180;
    let t: Matrix;
    if (name === 'matrix' && v.length === 6) t = v as unknown as Matrix;
    else if (name === 'translate') t = [1, 0, 0, 1, v[0] ?? 0, v[1] ?? 0];
    else if (name === 'scale') t = [v[0] ?? 1, 0, 0, v[1] ?? v[0] ?? 1, 0, 0];
    else if (name === 'rotate') {
      const [c, s] = [Math.cos(rad), Math.sin(rad)];
      const [cx, cy] = [v[1] ?? 0, v[2] ?? 0];
      t = [c, s, -s, c, cx - c * cx + s * cy, cy - s * cx - c * cy];
    } else if (name === 'skewX') t = [1, 0, Math.tan(rad), 1, 0, 0];
    else if (name === 'skewY') t = [1, Math.tan(rad), 0, 1, 0, 0];
    else throw new Error(`Unknown SVG transform "${name}"`);
    m = multiply(m, t);
  }
  return m;
}

/** Meters per unit of a length with a physical unit, or null for px and plain numbers. */
const METERS: Record<string, number> = { mm: 0.001, cm: 0.01, in: 0.0254, pt: 0.0254 / 72, pc: 0.0254 / 6, m: 1 };

/** The outlines of one drawn element. y still points down. */
export interface SvgOutline {
  contours: Vec2[][];
  rule: FillRule;
}

export interface SvgDrawing {
  outlines: SvgOutline[];
  /** Meters per user unit when the file gives its size in mm, cm, in, ...; else null. */
  metersPerUnit: number | null;
  /** What was not read, in words. */
  skipped: string[];
}

interface Style {
  fill: string;
  rule: FillRule;
  hidden: boolean;
}

/** Whether the text is an SVG document (else it is taken for path data). */
export const isSvgDocument = (text: string): boolean => /<\s*(?:[\w-]+:)?svg[\s>]/i.test(text);

/**
 * The filled shapes of an SVG file. `tolerance` is how far a polygon may be off its curve, in user units. Elements without
 * a fill (only a stroke) are left out, as are text, images, clips and masks; they are named in `skipped`.
 */
export function parseSvg(text: string, tolerance?: number): SvgDrawing {
  if (text.length > MAX_SVG_TEXT) throw new Error(`The SVG text is larger than ${MAX_SVG_TEXT / 1e6} MB`);
  const root = parseXml(text);
  const svg = root.children.find((e) => e.name === 'svg');
  if (!svg) throw new Error('The text has no <svg> element');
  const box = svg.attributes.viewBox?.trim().split(/[\s,]+/).map(Number);
  const view = box && box.length === 4 && box.every(Number.isFinite) && box[2] > 0 && box[3] > 0 ? box : null;
  const size = /^\s*([\d.]+)\s*(\w+)\s*$/.exec(svg.attributes.width ?? '');
  const physical = size && Object.hasOwn(METERS, size[2]) ? Number(size[1]) * METERS[size[2]] : null;
  // Without a viewBox a unit is a CSS pixel.
  const metersPerUnit = physical === null || !(physical > 0) ? null : view ? physical / view[2] : 0.0254 / 96;
  const flatness = tolerance ?? (view ? Math.max(view[2], view[3]) : 100) / 1000;

  const byId = new Map<string, Element>();
  const index = (e: Element) => {
    if (e.attributes.id !== undefined && !byId.has(e.attributes.id)) byId.set(e.attributes.id, e);
    e.children.forEach(index);
  };
  index(root);

  const outlines: SvgOutline[] = [];
  const skipped = new Map<string, number>();
  const skip = (what: string): void => void skipped.set(what, (skipped.get(what) ?? 0) + 1);
  const num = (e: Element, key: string, fallback = 0) => {
    const v = Number.parseFloat(e.attributes[key] ?? '');
    return Number.isFinite(v) ? v : fallback;
  };
  const styleOf = (e: Element, parent: Style): Style => {
    const own: Record<string, string> = {};
    for (const key of ['fill', 'fill-rule', 'display', 'visibility']) if (e.attributes[key] !== undefined) own[key] = e.attributes[key];
    for (const part of (e.attributes.style ?? '').split(';')) {
      const [key, value] = part.split(':').map((s) => s.trim());
      if (value) own[key] = value;
    }
    return {
      fill: own.fill && own.fill !== 'inherit' ? own.fill : parent.fill,
      rule: own['fill-rule'] === 'evenodd' ? 'evenodd' : own['fill-rule'] === 'nonzero' ? 'nonzero' : parent.rule,
      hidden: own.display === 'none' || (own.visibility !== undefined ? own.visibility !== 'visible' : parent.hidden),
    };
  };
  const pathOf = (e: Element): string | null => {
    switch (e.name) {
      case 'path':
        return e.attributes.d ?? '';
      case 'rect': {
        const [x, y, w, h] = [num(e, 'x'), num(e, 'y'), num(e, 'width'), num(e, 'height')];
        if (!(w > 0 && h > 0)) return '';
        const [rx, ry] = [Math.min(num(e, 'rx', num(e, 'ry')), w / 2), Math.min(num(e, 'ry', num(e, 'rx')), h / 2)];
        if (!(rx > 0 && ry > 0)) return `M${x} ${y}h${w}v${h}h${-w}z`;
        return `M${x + rx} ${y}H${x + w - rx}A${rx} ${ry} 0 0 1 ${x + w} ${y + ry}V${y + h - ry}A${rx} ${ry} 0 0 1 ${x + w - rx} ${y + h}H${x + rx}A${rx} ${ry} 0 0 1 ${x} ${y + h - ry}V${y + ry}A${rx} ${ry} 0 0 1 ${x + rx} ${y}z`;
      }
      case 'circle':
      case 'ellipse': {
        const [cx, cy] = [num(e, 'cx'), num(e, 'cy')];
        const [rx, ry] = e.name === 'circle' ? [num(e, 'r'), num(e, 'r')] : [num(e, 'rx'), num(e, 'ry')];
        return rx > 0 && ry > 0 ? `M${cx + rx} ${cy}A${rx} ${ry} 0 0 1 ${cx - rx} ${cy}A${rx} ${ry} 0 0 1 ${cx + rx} ${cy}z` : '';
      }
      case 'polygon':
      case 'polyline':
        return e.attributes.points?.trim() ? `M${e.attributes.points}z` : '';
      default:
        return null;
    }
  };
  let visited = 0;
  const walk = (e: Element, matrix: Matrix, parent: Style, depth: number): void => {
    // A file can refer to itself through <use>.
    if (depth > 60 || ++visited > 200_000) throw new Error('The SVG file is nested too deeply');
    const style = styleOf(e, parent);
    if (e.attributes.style?.includes('display:none') || e.attributes.display === 'none') return;
    const m = multiply(matrix, parseTransform(e.attributes.transform));
    if (['g', 'svg', 'a', 'switch', 'symbol'].includes(e.name)) {
      for (const child of e.children) if (child.name !== 'symbol') walk(child, m, style, depth + 1);
      return;
    }
    if (e.name === 'use') {
      const target = byId.get((e.attributes.href ?? e.attributes['xlink:href'] ?? '').replace(/^#/, ''));
      if (!target) return skip('use without a target');
      return walk(target, multiply(m, [1, 0, 0, 1, num(e, 'x'), num(e, 'y')]), style, depth + 1);
    }
    const data = pathOf(e);
    if (data === null) {
      if (['text', 'image', 'line', 'foreignObject'].includes(e.name)) skip(e.name);
      return;
    }
    if (style.hidden) return;
    if (style.fill === 'none' || style.fill === 'transparent') return skip(`${e.name} without a fill`);
    if (e.attributes['clip-path'] || e.attributes.mask) skip('clip or mask (ignored)');
    const contours = flattenPath(data, flatness, m).map((s) => s.points);
    if (contours.length > 0) outlines.push({ contours, rule: style.rule });
  };
  walk(svg, IDENTITY, { fill: 'black', rule: 'nonzero', hidden: false }, 0);
  return { outlines, metersPerUnit, skipped: [...skipped].map(([what, n]) => `${n} x ${what}`) };
}
