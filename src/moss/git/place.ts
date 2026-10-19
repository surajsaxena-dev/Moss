/**
 * Where a card goes: next to the thing that it belongs to, inside the sheet,
 * with an arrow that points at that thing. A pure function, so a test can
 * check the edges.
 */
export interface Box {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface Placed {
  x: number;
  y: number;
  /** The place of the arrow, from the left edge of the card. */
  ax: number;
  /** The card is above the anchor (the arrow is at its bottom). */
  over: boolean;
}

const clamp = (n: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, n));

export function placeCard(
  anchor: Box,
  card: { w: number; h: number },
  bounds: { w: number; h: number },
  gap = 12,
  margin = 12,
): Placed {
  const center = anchor.x + anchor.w / 2;
  const x = clamp(center - card.w / 2, margin, Math.max(margin, bounds.w - card.w - margin));
  const below = anchor.y + anchor.h + gap;
  const above = anchor.y - gap - card.h;
  const fitsBelow = below + card.h <= bounds.h - margin;
  const over = !fitsBelow && above >= margin;
  const y = over ? above : clamp(below, margin, Math.max(margin, bounds.h - card.h - margin));
  return { x, y, ax: clamp(center - x - 7, 18, Math.max(18, card.w - 32)), over };
}
