/**
 * The sliding pill (board 43, "Move" of the gooey library): a selected part, such as the open icon
 * of the bottom bar, a tab, or the mode of the assistant, has a fill that flows from the spot of the
 * old pick to the spot of the new one like a drop.
 *
 *     const slide = useSlide<HTMLDivElement>({ selector: '[aria-selected="true"]', fill: 'var(--x)' });
 *     <div ref={slide.ref} {...slide.props}>{slide.layer}…the parts…</div>
 *
 * The hook reads the place of each part that `selector` finds, and the layer draws one pill under
 * each (behind the parts, over the background of the host). While the pill is live, the host has
 * `data-slide="on"`, and its CSS takes away the fill that the selected part has of its own. Without
 * the effect ("reduce motion", or the library not loaded yet) that fill stays, so the selection
 * never goes without a mark.
 */
import {
  type HTMLAttributes,
  type ReactNode,
  type RefObject,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';
import { useFx, useLib } from './env.ts';
import { gooey } from './libs.ts';

/** The place of a pill in its host, in pixels, and the corners of the part under it. */
export interface SlideBox {
  x: number;
  y: number;
  w: number;
  h: number;
  r: number;
}

/** A pixel, rounded to a quarter: a measure that did not change must not set the state again. */
const px = (n: number) => Math.round(n * 4) / 4;

function cornerOf(el: HTMLElement, w: number, h: number): number {
  const raw = getComputedStyle(el).borderTopLeftRadius;
  const n = Number.parseFloat(raw);
  if (!Number.isFinite(n)) return 0;
  return Math.min(raw.endsWith('%') ? (n / 100) * Math.min(w, h) : n, Math.min(w, h) / 2);
}

/** The place of an element in the host, from the layout (a scale or a move of an ancestor does not change it). */
function placeIn(el: HTMLElement, host: HTMLElement): { x: number; y: number } | null {
  let x = 0;
  let y = 0;
  let at: HTMLElement | null = el;
  while (at && at !== host) {
    x += at.offsetLeft;
    y += at.offsetTop;
    at = at.offsetParent as HTMLElement | null;
  }
  return at === host ? { x, y } : null;
}

/** The place of each part of the host that `selector` finds, from the top left of the host. */
export function measureSlides(host: HTMLElement, selector: string): SlideBox[] {
  const boxes: SlideBox[] = [];
  for (const el of host.querySelectorAll<HTMLElement>(selector)) {
    const at = placeIn(el, host);
    if (!at) continue;
    const w = el.offsetWidth;
    const h = el.offsetHeight;
    boxes.push({ x: px(at.x), y: px(at.y), w, h, r: px(cornerOf(el, w, h)) });
  }
  return boxes;
}

function same(a: readonly SlideBox[], b: readonly SlideBox[]): boolean {
  return (
    a.length === b.length &&
    a.every((x, i) => {
      const y = b[i] as SlideBox;
      return x.x === y.x && x.y === y.y && x.w === y.w && x.h === y.h && x.r === y.r;
    })
  );
}

export interface SlideOptions {
  /** The parts that carry the pill, for example `[aria-selected="true"]`. */
  selector: string;
  /** The color of the pill: any CSS color, `var()` included. */
  fill: string;
  /** How far two pills reach for each other, in pixels (the "blur" of the gooey group). */
  reach?: number;
  /** The shadow under the pills, in the syntax of box-shadow (a track gives its thumb a lift). */
  shadow?: string;
  /** Wait this long (ms) after the host shows before the pills take over: a host that grows in. */
  settle?: number;
}

export interface Slide<E extends HTMLElement> {
  ref: RefObject<E | null>;
  /** Spread on the host. */
  props: HTMLAttributes<E> & { 'data-slide-host': ''; 'data-slide'?: 'on' };
  /** The first child of the host: the pills, or null while the effect is off. */
  layer: ReactNode;
  /** True while the pills show (the host then has no fill of its own for the selected part). */
  live: boolean;
}

export function useSlide<E extends HTMLElement = HTMLElement>(opts: SlideOptions): Slide<E> {
  const { selector, fill, reach = 5, shadow, settle = 0 } = opts;
  const ref = useRef<E | null>(null);
  const fx = useFx();
  const lib = useLib(gooey, fx.goo);
  const [boxes, setBoxes] = useState<SlideBox[]>([]);
  const measure = useCallback(() => {
    const host = ref.current;
    if (!host) return;
    const next = measureSlides(host, selector);
    setBoxes((prev) => (same(prev, next) ? prev : next));
  }, [selector]);
  // After each render of the owner: a pick, a part that comes or goes.
  useLayoutEffect(measure);
  // A host that changes its size moves its parts.
  useEffect(() => {
    const host = ref.current;
    if (!host) return;
    const watcher = new ResizeObserver(measure);
    watcher.observe(host);
    void document.fonts?.ready.then(measure);
    return () => watcher.disconnect();
  }, [measure]);

  const [settled, setSettled] = useState(settle === 0);
  useEffect(() => {
    if (settle === 0) return;
    const t = window.setTimeout(() => setSettled(true), settle);
    return () => window.clearTimeout(t);
  }, [settle]);
  const live = fx.goo && settled && lib !== null && boxes.length > 0;
  const layer =
    live && lib ? (
      <lib.Liquid
        className="fx-slide"
        aria-hidden
        data-testid="slide"
        blur={reach}
        contrast={18}
        fill={fill}
        shadow={shadow}
        filterPadding={14}
        style={{ position: 'absolute', inset: 0, zIndex: -1, pointerEvents: 'none' }}
      >
        {boxes.map((b, i) => (
          <lib.Liquid.Item
            // biome-ignore lint/suspicious/noArrayIndexKey: the pill of a place keeps its drop as the pick moves
            key={i}
            effect="move"
            move={{ springiness: 0.55, wobble: 0.3, stretch: 0.3, trail: 0.5 }}
            radius={b.r}
          >
            <span
              className="fx-pill"
              style={{
                width: b.w,
                height: b.h,
                borderRadius: b.r,
                transform: `translate(${b.x}px, ${b.y}px)`,
              }}
            />
          </lib.Liquid.Item>
        ))}
      </lib.Liquid>
    ) : null;
  return {
    ref,
    props: { 'data-slide-host': '', 'data-slide': live ? 'on' : undefined },
    layer,
    live,
  };
}
