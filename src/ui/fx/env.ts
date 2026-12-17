/**
 * The page that the effects run in: what the person asked of the system (reduce motion, reduce
 * transparency), the finish of the part around the effect (Dark or Pastel), and the libraries,
 * which load by `import()` on first use so the first screen stays small.
 */
import {
  type RefObject,
  useCallback,
  useEffect,
  useLayoutEffect,
  useState,
  useSyncExternalStore,
} from 'react';
import { type FxChoice, type FxEnv, fxChoice, isDarkColor, surfaceColor } from './model.ts';

const REDUCE_MOTION = '(prefers-reduced-motion: reduce)';
const REDUCE_TRANSPARENCY = '(prefers-reduced-transparency: reduce)';

const subscribers = new Map<string, (fn: () => void) => () => void>();

/** One subscription for each query, so React keeps the same function between renders. */
function watch(query: string): (fn: () => void) => () => void {
  let sub = subscribers.get(query);
  if (!sub) {
    sub = (fn) => {
      const m = window.matchMedia?.(query);
      m?.addEventListener('change', fn);
      return () => m?.removeEventListener('change', fn);
    };
    subscribers.set(query, sub);
  }
  return sub;
}

function useMedia(query: string): boolean {
  return useSyncExternalStore(
    watch(query),
    () => window.matchMedia?.(query).matches ?? false,
    () => false,
  );
}

/** True when this page can adopt constructable stylesheets (Safari 16.4, Chrome 99). */
export function hasSheets(): boolean {
  return (
    typeof CSSStyleSheet !== 'undefined' &&
    typeof document !== 'undefined' &&
    'adoptedStyleSheets' in document &&
    'replaceSync' in CSSStyleSheet.prototype
  );
}

/** What the person asked of the system, live. */
export function useFxEnv(): FxEnv {
  const reduceMotion = useMedia(REDUCE_MOTION);
  const reduceTransparency = useMedia(REDUCE_TRANSPARENCY);
  return { reduceMotion, reduceTransparency, sheets: hasSheets() };
}

/** What each effect does for this person. */
export function useFx(): FxChoice & { env: FxEnv } {
  const env = useFxEnv();
  return { ...fxChoice(env), env };
}

/** The finish around an element: the Moss root says "is-dark"; outside it, the theme of the system. */
function darkAround(el: Element | null): boolean {
  const root = el?.closest('.rumi-moss');
  if (root) return root.classList.contains('is-dark');
  return document.documentElement.dataset.theme !== 'pastel';
}

/** True while the part around the element is Dark. It follows a change of finish. */
export function useDark(ref: RefObject<Element | null>): boolean {
  const [dark, setDark] = useState(true);
  useLayoutEffect(() => {
    const el = ref.current;
    const root = el?.closest('.rumi-moss') ?? document.documentElement;
    const read = () => setDark(darkAround(el));
    read();
    const watcher = new MutationObserver(read);
    watcher.observe(root, { attributes: true, attributeFilter: ['class', 'data-theme'] });
    return () => watcher.disconnect();
  }, [ref]);
  return dark;
}

/**
 * True while the surface right under the element is dark: the first background that is solid enough
 * on the way up (a button with a fill or a gradient, a card). Without one, the finish of the room says it. The
 * orb takes its ink from this, so it reads on a fill of the hue as well as on the page.
 */
export function useSurfaceDark(ref: RefObject<Element | null>): boolean {
  const room = useDark(ref);
  const [dark, setDark] = useState<boolean | null>(null);
  // After each render: a pick or a hover changes the fill under the orb.
  useLayoutEffect(() => {
    for (let at = ref.current?.parentElement ?? null; at; at = at.parentElement) {
      const style = getComputedStyle(at);
      const c = surfaceColor(style.backgroundColor, style.backgroundImage);
      if (c) {
        const next = isDarkColor(c);
        setDark((was) => (was === next ? was : next));
        return;
      }
    }
    setDark((was) => (was === null ? was : null));
  });
  return dark ?? room;
}

interface Slot {
  mod: unknown;
  started: boolean;
  listeners: Set<() => void>;
}

const slots = new Map<() => Promise<unknown>, Slot>();

function slotOf(load: () => Promise<unknown>): Slot {
  let slot = slots.get(load);
  if (!slot) {
    slot = { mod: null, started: false, listeners: new Set() };
    slots.set(load, slot);
  }
  return slot;
}

/** Start to load a library (once). A library that does not load leaves its effect off. */
export function warm(load: () => Promise<unknown>): void {
  const slot = slotOf(load);
  if (slot.started) return;
  slot.started = true;
  load().then(
    (mod) => {
      slot.mod = mod;
      for (const fn of slot.listeners) fn();
    },
    () => {},
  );
}

/** A library that loads on first use: null until it is there. */
export function useLib<T>(load: () => Promise<T>, enabled = true): T | null {
  const slot = slotOf(load);
  const subscribe = useCallback(
    (fn: () => void) => {
      slot.listeners.add(fn);
      return () => slot.listeners.delete(fn);
    },
    [slot],
  );
  useEffect(() => {
    if (enabled) warm(load);
  }, [enabled, load]);
  return useSyncExternalStore(
    subscribe,
    () => slot.mod as T | null,
    () => null,
  );
}
