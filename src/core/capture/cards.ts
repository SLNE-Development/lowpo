// Contact sheets made of cards: one model or finding each, a caption of two lines over its views side by side. DOM-free.
import type { ComposeRequest, PixelRect, SheetAnnotation } from '../agent/service';
import { SHEET_GAP } from '../screenshotViews';

/** What an unasked for sheet measures at most, so that captions stay readable when it is looked at as a whole. */
export const SHEET_SIDE = 2400;
/** What browsers still draw on one canvas. */
const MAX_SIDE = 8192;

export interface CardPicture {
  /** PNG base64, null = could not be drawn. */
  base64: string | null;
  annotations?: readonly SheetAnnotation[];
}

export interface Card {
  caption: readonly [string, string];
  pictures: readonly CardPicture[];
}

export interface CardLayout {
  tileWidth: number;
  tileHeight: number;
  /** Views per card. */
  views: number;
  columns: number;
  rows: number;
  fontSize: number;
  labelHeight: number;
}

/** The grid for `count` cards of `views` pictures; more cards than `columns` x `rows` go on further sheets. */
export function cardLayout(count: number, views: number, tileWidth: number, tileHeight: number, columns?: number, rows?: number): CardLayout {
  const fontSize = Math.max(11, Math.min(16, Math.round(tileHeight * 0.05)));
  const labelHeight = 2 * (fontSize + 5);
  const cardWidth = views * (tileWidth + SHEET_GAP);
  const cardHeight = tileHeight + labelHeight + SHEET_GAP;
  const across = columns ?? Math.max(1, Math.min(Math.floor((SHEET_SIDE + SHEET_GAP) / cardWidth), Math.ceil(Math.sqrt((count * cardHeight) / cardWidth))));
  const down = rows ?? Math.max(1, Math.floor((SHEET_SIDE + SHEET_GAP) / cardHeight));
  if (across * cardWidth > MAX_SIDE + SHEET_GAP || down * cardHeight > MAX_SIDE + SHEET_GAP) {
    throw new Error(`A sheet of ${across} x ${down} cards with ${views} view${views === 1 ? '' : 's'} of ${tileWidth} x ${tileHeight} pixels would be ${across * cardWidth} x ${down * cardHeight}; the largest side is ${MAX_SIDE}. Use fewer columns / rows, fewer views or smaller tiles.`);
  }
  return { tileWidth, tileHeight, views, columns: across, rows: down, fontSize, labelHeight };
}

/** Pixel rectangle of picture `view` of card `index` on its sheet. */
export function cardRect(layout: CardLayout, index: number, view: number): { card: PixelRect; image: PixelRect } {
  const width = layout.views * layout.tileWidth + (layout.views - 1) * SHEET_GAP;
  const height = layout.tileHeight + layout.labelHeight;
  const x = (index % layout.columns) * (width + SHEET_GAP);
  const y = Math.floor(index / layout.columns) * (height + SHEET_GAP);
  return { card: { x, y, width, height }, image: { x: x + view * (layout.tileWidth + SHEET_GAP), y: y + layout.labelHeight, width: layout.tileWidth, height: layout.tileHeight } };
}

/** One sheet of at most columns x rows cards. Annotations are given in pixels of their picture. */
export function cardSheet(layout: CardLayout, cards: readonly Card[]): ComposeRequest {
  const across = Math.min(cards.length, layout.columns);
  const down = Math.ceil(cards.length / layout.columns);
  const { card } = cardRect(layout, 0, 0);
  return {
    width: across * card.width + (across - 1) * SHEET_GAP,
    height: down * card.height + (down - 1) * SHEET_GAP,
    labelHeight: layout.labelHeight,
    fontSize: layout.fontSize,
    tiles: cards.flatMap(({ caption, pictures }, index) => {
      const shown = pictures.length ? pictures : [{ base64: null } as CardPicture];
      return shown.map((picture, view) => {
        const rect = cardRect(layout, index, view);
        return {
          base64: picture.base64,
          tile: rect.card,
          image: rect.image,
          label: caption.join('\n'),
          ...(picture.annotations ? { annotations: picture.annotations.map((note) => ({ ...note, x: note.x + rect.image.x, y: note.y + rect.image.y })) } : {}),
        };
      });
    }),
  };
}
