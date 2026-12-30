// What is written on top of a snapshot: dimension lines and the legend of a heatmap.
import type { DimensionLine } from '../core/capture/dimensions';
import type { Legend } from '../core/capture/service';

const TEXT = '#f1efe9';
const PLATE = 'rgba(14, 17, 19, 0.8)';
const LINE = '#0f1416';

const fontSizeFor = (height: number) => Math.max(10, Math.min(18, Math.round(height * 0.026)));

export function drawDimensions(context: CanvasRenderingContext2D, lines: readonly DimensionLine[], height: number): void {
  const size = fontSizeFor(height);
  context.save();
  context.font = `600 ${size}px system-ui, "Segoe UI", sans-serif`;
  context.textAlign = 'center';
  context.textBaseline = 'middle';
  for (const { from, to, edgeFrom, edgeTo, label } of lines) {
    const stroke = (color: string, width: number) => {
      context.strokeStyle = color;
      context.lineWidth = width;
      context.beginPath();
      for (const [a, b] of [[from, to], [edgeFrom, from], [edgeTo, to]] as const) {
        context.moveTo(a[0], a[1]);
        context.lineTo(b[0], b[1]);
      }
      const length = Math.hypot(to[0] - from[0], to[1] - from[1]);
      const [dx, dy] = [(to[0] - from[0]) / length, (to[1] - from[1]) / length];
      for (const [end, s] of [[from, 1], [to, -1]] as const) {
        for (const w of [1, -1]) {
          context.moveTo(end[0], end[1]);
          context.lineTo(end[0] + s * dx * 7 - w * dy * 3, end[1] + s * dy * 7 + w * dx * 3);
        }
      }
      context.stroke();
    };
    // Readable on light and dark.
    stroke('rgba(255, 255, 255, 0.65)', 3.5);
    stroke(LINE, 1.4);
    const [x, y] = [(from[0] + to[0]) / 2, (from[1] + to[1]) / 2];
    const width = context.measureText(label).width + 10;
    context.fillStyle = PLATE;
    context.beginPath();
    context.roundRect(x - width / 2, y - size / 2 - 4, width, size + 8, 4);
    context.fill();
    context.fillStyle = TEXT;
    context.fillText(label, x, y + 1);
  }
  context.restore();
}

export function drawLegend(context: CanvasRenderingContext2D, legend: Legend, width: number, height: number): void {
  const size = fontSizeFor(height);
  const row = size + 5;
  const pad = 7;
  // As many entries as fit; the last line then says how many are left out.
  const room = Math.max(1, Math.floor((height * 0.9 - 2 * pad) / row) - 1);
  const entries = legend.entries.length <= room ? legend.entries : [...legend.entries.slice(0, room - 1), { color: '#6b7075', label: `+ ${legend.entries.length - room + 1} more` }];
  context.save();
  context.font = `500 ${size}px system-ui, "Segoe UI", sans-serif`;
  context.textBaseline = 'middle';
  const longest = Math.max(context.measureText(legend.title).width, ...entries.map((e) => context.measureText(e.label).width + size + 7));
  const w = Math.min(width - 12, longest + 2 * pad);
  const h = (entries.length + 1) * row + 2 * pad;
  const [x, y] = [6, height - h - 6];
  context.fillStyle = PLATE;
  context.beginPath();
  context.roundRect(x, y, w, h, 5);
  context.fill();
  context.clip();
  context.fillStyle = TEXT;
  context.fillText(legend.title, x + pad, y + pad + row / 2);
  entries.forEach((entry, i) => {
    const middle = y + pad + (i + 1.5) * row;
    context.fillStyle = entry.color;
    context.fillRect(x + pad, middle - size / 2, size, size);
    context.fillStyle = TEXT;
    context.fillText(entry.label, x + pad + size + 7, middle);
  });
  context.restore();
}
