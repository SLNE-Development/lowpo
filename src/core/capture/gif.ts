// A small encoder for animated GIFs (GIF89a, one palette for all frames, LZW). DOM-free.

const COLORS = 256;

/** Up to 256 colours for the frames: the colour cube is halved again and again where most pixels differ most (median cut). */
export function gifPalette(frames: readonly ArrayLike<number>[]): Uint8Array {
  // Counted on 5 bits per channel, that is 32768 cells.
  const counts = new Float64Array(32768);
  const sums = new Float64Array(32768 * 3);
  for (const frame of frames) {
    for (let i = 0; i < frame.length; i += 4) {
      const cell = ((frame[i] >> 3) << 10) | ((frame[i + 1] >> 3) << 5) | (frame[i + 2] >> 3);
      counts[cell]++;
      sums[cell * 3] += frame[i];
      sums[cell * 3 + 1] += frame[i + 1];
      sums[cell * 3 + 2] += frame[i + 2];
    }
  }
  const cells: number[] = [];
  counts.forEach((n, cell) => n > 0 && cells.push(cell));
  const channel = (cell: number, c: number) => (cell >> (10 - 5 * c)) & 31;
  interface Box {
    cells: number[];
    axis: number;
    weight: number;
  }
  const boxOf = (list: number[]): Box => {
    let axis = 0;
    let spread = -1;
    let total = 0;
    for (const cell of list) total += counts[cell];
    for (let c = 0; c < 3; c++) {
      let low = 31;
      let high = 0;
      for (const cell of list) {
        low = Math.min(low, channel(cell, c));
        high = Math.max(high, channel(cell, c));
      }
      if (high - low > spread) {
        spread = high - low;
        axis = c;
      }
    }
    // The root keeps large flat areas from taking all colours.
    return { cells: list, axis, weight: list.length < 2 ? -1 : spread * Math.sqrt(total) };
  };
  const boxes = cells.length ? [boxOf(cells)] : [];
  while (boxes.length && boxes.length < COLORS) {
    let widest = 0;
    boxes.forEach((box, i) => box.weight > boxes[widest].weight && (widest = i));
    const box = boxes[widest];
    if (box.weight < 0) break;
    const sorted = [...box.cells].sort((a, b) => channel(a, box.axis) - channel(b, box.axis) || a - b);
    const half = sorted.reduce((n, cell) => n + counts[cell], 0) / 2;
    let at = 0;
    for (let n = 0; at < sorted.length - 1; at++) {
      n += counts[sorted[at]];
      if (n >= half) break;
    }
    at = Math.min(sorted.length - 1, at + 1);
    boxes.splice(widest, 1, boxOf(sorted.slice(0, at)), boxOf(sorted.slice(at)));
  }
  const palette = new Uint8Array(COLORS * 3);
  boxes.forEach((box, i) => {
    const total = box.cells.reduce((n, cell) => n + counts[cell], 0);
    for (let c = 0; c < 3; c++) palette[i * 3 + c] = Math.round(box.cells.reduce((n, cell) => n + sums[cell * 3 + c], 0) / total);
  });
  return palette;
}

/** Index of the nearest palette colour per pixel. */
function indexed(frame: ArrayLike<number>, palette: Uint8Array, cache: Int16Array): Uint8Array {
  const out = new Uint8Array(frame.length / 4);
  for (let i = 0; i < out.length; i++) {
    const [r, g, b] = [frame[i * 4], frame[i * 4 + 1], frame[i * 4 + 2]];
    const cell = ((r >> 3) << 10) | ((g >> 3) << 5) | (b >> 3);
    if (cache[cell] < 0) {
      const [cr, cg, cb] = [(r & 248) + 4, (g & 248) + 4, (b & 248) + 4];
      let best = 0;
      let distance = Infinity;
      for (let c = 0; c < COLORS; c++) {
        const d = (palette[c * 3] - cr) ** 2 + (palette[c * 3 + 1] - cg) ** 2 + (palette[c * 3 + 2] - cb) ** 2;
        if (d < distance) {
          distance = d;
          best = c;
        }
      }
      cache[cell] = best;
    }
    out[i] = cache[cell];
  }
  return out;
}

/** LZW with 8-bit symbols, as GIF wants it: codes grow from 9 to 12 bits, then the table starts anew. */
export function lzw(pixels: Uint8Array): Uint8Array {
  const clear = 256;
  const end = 257;
  let out = new Uint8Array(Math.max(64, pixels.length));
  let length = 0;
  let bits = 0;
  let held = 0;
  let size = 9;
  const emit = (code: number) => {
    held |= code << bits;
    bits += size;
    while (bits >= 8) {
      if (length === out.length) {
        const bigger = new Uint8Array(out.length * 2);
        bigger.set(out);
        out = bigger;
      }
      out[length++] = held & 255;
      held >>>= 8;
      bits -= 8;
    }
  };
  // Table of (prefix code, next symbol) -> code; 0 = none, since a code is never 0 here.
  const table = new Uint16Array(4096 * 256);
  let next = 258;
  emit(clear);
  let prefix = pixels[0];
  for (let i = 1; i < pixels.length; i++) {
    const key = prefix * 256 + pixels[i];
    const known = table[key];
    if (known) {
      prefix = known;
      continue;
    }
    emit(prefix);
    if (next < 4096) {
      table[key] = next++;
      // The decoder is one entry behind: it needs the wider codes from here on.
      if (next - 1 === 1 << size && size < 12) size++;
    } else {
      emit(clear);
      table.fill(0);
      next = 258;
      size = 9;
    }
    prefix = pixels[i];
  }
  emit(prefix);
  // The decoder adds one more entry after that code.
  if (next === 1 << size && size < 12) size++;
  emit(end);
  if (bits > 0) {
    size = 8 - bits;
    emit(0);
  }
  return out.slice(0, length);
}

/** An endless animation of RGBA frames (alpha ignored), each shown for `delay` seconds. */
export function encodeGif(frames: readonly ArrayLike<number>[], width: number, height: number, delay: number): Uint8Array {
  if (frames.length === 0) throw new Error('A GIF needs at least one frame');
  const palette = gifPalette(frames);
  const cache = new Int16Array(32768).fill(-1);
  const parts: Uint8Array[] = [];
  const word = (v: number) => [v & 255, (v >> 8) & 255];
  const ascii = (text: string) => [...text].map((c) => c.charCodeAt(0));
  parts.push(Uint8Array.from([...ascii('GIF89a'), ...word(width), ...word(height), 0xf7, 0, 0]), palette);
  parts.push(Uint8Array.from([0x21, 0xff, 11, ...ascii('NETSCAPE2.0'), 3, 1, 0, 0, 0]));
  // Browsers slow down anything below 2 hundredths.
  const hundredths = Math.max(2, Math.round(delay * 100));
  for (const frame of frames) {
    if (frame.length !== width * height * 4) throw new Error(`A frame has ${frame.length / 4} pixels, not ${width} x ${height}`);
    parts.push(Uint8Array.from([0x21, 0xf9, 4, 0, ...word(hundredths), 0, 0, 0x2c, 0, 0, 0, 0, ...word(width), ...word(height), 0, 8]));
    const data = lzw(indexed(frame, palette, cache));
    const blocks = new Uint8Array(data.length + Math.ceil(data.length / 255) + 1);
    let at = 0;
    for (let i = 0; i < data.length; i += 255) {
      const block = data.subarray(i, i + 255);
      blocks[at++] = block.length;
      blocks.set(block, at);
      at += block.length;
    }
    parts.push(blocks);
  }
  parts.push(Uint8Array.from([0x3b]));
  const out = new Uint8Array(parts.reduce((n, part) => n + part.length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}
