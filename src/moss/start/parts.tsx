/**
 * The small parts of the start screen, in the language of Threadwork:
 * line icons, keycaps, the IDE that fits (its mark and its name in its hue),
 * the hatch of a fact that is not known yet, the numbered picks, the threads,
 * the line that says what Rumi does now, and a measure of the parts that the
 * threads tie together.
 */

import {
  type CSSProperties,
  type ReactNode,
  type RefObject,
  useEffect,
  useRef,
  useState,
} from 'react';
import { Orb } from '../../ui/fx/index.ts';
import { ideDef } from '../ides.ts';
import { useMoss } from '../moss.ts';
import { Mark } from '../thread/art.tsx';
import { hueVars } from '../thread/parts.tsx';
import { agoText, type ProjectFacts } from './model.ts';
import { type Say, useStart } from './store.ts';

const line = {
  fill: 'none',
  stroke: 'currentColor',
  strokeLinecap: 'round',
  strokeLinejoin: 'round',
} as const;

const PATHS: Record<string, ReactNode> = {
  folder: (
    <path d="M2.5 4.5a1 1 0 0 1 1-1h3l1.5 1.5h4.5a1 1 0 0 1 1 1v6a1 1 0 0 1-1 1h-9a1 1 0 0 1-1-1z" />
  ),
  link: (
    <>
      <path d="M6.6 9.4l2.8-2.8" />
      <path d="M7.2 4.6l.9-.9a2.6 2.6 0 0 1 3.7 3.7l-.9.9M8.8 11.4l-.9.9a2.6 2.6 0 0 1-3.7-3.7l.9-.9" />
    </>
  ),
  plus: <path d="M8 3.5v9M3.5 8h9" />,
  check: <path d="m3.6 8.4 2.9 2.9 5.9-6.6" />,
  x: <path d="m4.5 4.5 7 7M11.5 4.5l-7 7" />,
  branch: (
    <>
      <circle cx="5" cy="3.5" r="1.5" />
      <circle cx="5" cy="12.5" r="1.5" />
      <circle cx="11" cy="6" r="1.5" />
      <path d="M5 5v6M11 7.5c0 2-6 1.5-6 3.5" />
    </>
  ),
  ask: (
    <>
      <rect x="2.5" y="3.5" width="11" height="9" rx="2" />
      <path d="M5 7h6M5 9.5h3.5" />
    </>
  ),
  wait: (
    <>
      <circle cx="8" cy="8" r="5.5" />
      <path d="M8 5v3.2l2 1.3" />
    </>
  ),
  warn: (
    <>
      <path d="M8 2.5 14 13H2z" />
      <path d="M8 6.5v3M8 11.3v.2" />
    </>
  ),
  // An open lock: no encryption.
  open: (
    <>
      <rect x="3.5" y="7.5" width="9" height="6" rx="1.5" />
      <path d="M5.5 7.5V5.2a2.5 2.5 0 0 1 4.8-1" />
    </>
  ),
};

/** A line icon of the start screen, on a grid of 16. */
export function StartIcon({
  name,
  size = 16,
  weight = 1.4,
}: {
  name: string;
  size?: number;
  weight?: number;
}) {
  // The wait of the start screen (the dialog of the system) is an orb.
  if (name === 'wait') return <Orb activity="signin" size={20} />;
  return (
    <svg
      className="mst-ico"
      width={size}
      height={size}
      viewBox="0 0 16 16"
      aria-hidden
      {...line}
      strokeWidth={weight}
    >
      {PATHS[name] ?? PATHS.folder}
    </svg>
  );
}

/** A quiet tag beside an http:// or git:// address: git gets the project with no encryption. */
export function PlainTag() {
  return (
    <span
      className="mst-plain"
      title="Git gets the project over the network with no encryption. Use https:// or ssh:// when the host has it."
      data-testid="moss-start-plain"
    >
      <StartIcon name="open" size={11} weight={1.5} />
      not encrypted
    </span>
  );
}

/** A keycap of a key: ⌘O, ↩, Esc. */
export function Kbd({ children, big = false }: { children: ReactNode; big?: boolean }) {
  return <kbd className={`tw-kbd mst-kbd ${big ? 'is-big' : ''}`}>{children}</kbd>;
}

/** The colors of a hue, for a part in the hue of an IDE (or of Moss Home). */
export function useHue(ide: string | null | undefined): CSSProperties {
  const mode = useMoss((s) => s.desktop);
  return hueVars(ide ?? 'home', mode);
}

/** The IDE that fits: its mark and its name, in its hue. */
export function Fits({ ide, size = 14 }: { ide: string; size?: number }) {
  const style = useHue(ide);
  return (
    <span className="mst-fits is-hue" style={style}>
      <Mark id={ide} size={size} />
      {ideDef(ide).name}
    </span>
  );
}

/** A fact that Moss reads now: the hatch. */
export function Unknown({ wide = false }: { wide?: boolean }) {
  return (
    <span className={`mst-unk ${wide ? 'is-wide' : ''}`} role="img" aria-label="Not known yet" />
  );
}

/** A fact of a project: the hatch while Moss reads it, nothing when Moss could not read it. */
export function Fact({
  value,
  children,
}: {
  value: unknown;
  children: (v: NonNullable<typeof value>) => ReactNode;
}) {
  if (value === undefined) return <Unknown />;
  if (value === null) return null;
  return <span className="mst-fact">{children(value as NonNullable<typeof value>)}</span>;
}

/** The facts of a project in words, for its accessible description. */
export function factsText(facts: ProjectFacts, folder: string): string {
  const parts = [`in ${folder}`];
  if (facts.branch) parts.push(`branch ${facts.branch}`);
  if (facts.lang) parts.push(facts.lang);
  if (facts.ide) parts.push(`opens in ${ideDef(facts.ide).name}`);
  const ago = facts.lastChange ? agoText(facts.lastChange) : null;
  if (ago) parts.push(`last change ${ago}`);
  return parts.join(', ');
}

/** A numbered pick: a ring at rest, the pastel fill of the hue when lit. */
export function Pick({
  n,
  on = false,
  dashed = false,
}: {
  n: ReactNode;
  on?: boolean;
  dashed?: boolean;
}) {
  return (
    <span className={`mst-rp ${on ? 'is-on' : ''} ${dashed ? 'is-dashed' : ''}`} aria-hidden>
      {n}
    </span>
  );
}

// ---- Threads ------------------------------------------------------------------------------------------

export type Point = readonly [number, number];

/** A path through points, with round corners. */
export function route(pts: readonly Point[], r = 12): string {
  const first = pts[0];
  if (!first) return '';
  let d = `M${first[0]} ${first[1]}`;
  for (let i = 1; i < pts.length - 1; i++) {
    const [x0, y0] = pts[i - 1] as Point;
    const [x1, y1] = pts[i] as Point;
    const [x2, y2] = pts[i + 1] as Point;
    const l1 = Math.hypot(x1 - x0, y1 - y0) || 1;
    const l2 = Math.hypot(x2 - x1, y2 - y1) || 1;
    const rr = Math.min(r, l1 / 2, l2 / 2);
    const ax = x1 - ((x1 - x0) / l1) * rr;
    const ay = y1 - ((y1 - y0) / l1) * rr;
    const bx = x1 + ((x2 - x1) / l2) * rr;
    const by = y1 + ((y2 - y1) / l2) * rr;
    d += ` L${ax} ${ay} Q${x1} ${y1} ${bx} ${by}`;
  }
  const last = pts[pts.length - 1] as Point;
  return `${d} L${last[0]} ${last[1]}`;
}

/** A thread: a ring where it starts, a dot where it ends. It draws itself (520 ms) when it mounts. */
export function Thread({
  pts,
  ide,
  radius = 12,
  testId,
}: {
  pts: readonly Point[];
  ide: string;
  radius?: number;
  testId?: string;
}) {
  const style = useHue(ide);
  const a = pts[0];
  const b = pts[pts.length - 1];
  if (!a || !b) return null;
  return (
    <g className="mst-thread is-hue" style={style} data-testid={testId}>
      <path className="tw-thread-path" d={route(pts, radius)} pathLength={1} />
      <circle className="tw-thread-node" cx={a[0]} cy={a[1]} r={4.5} />
      <circle className="tw-thread-dot mst-thread-dot" cx={b[0]} cy={b[1]} r={3.5} />
    </g>
  );
}

/** A box of an element in the coordinates of a root. */
export interface Box {
  x: number;
  y: number;
  w: number;
  h: number;
}

export function boxOf(el: Element | null | undefined, root: Element): Box | null {
  if (!el) return null;
  const a = el.getBoundingClientRect();
  const b = root.getBoundingClientRect();
  return { x: a.left - b.left, y: a.top - b.top, w: a.width, h: a.height };
}

/**
 * Measure parts of the start screen for its threads, again when the window,
 * a part or the scroll changes. `key` names the layout: a new key measures at once.
 */
export function useMeasure<T>(
  root: RefObject<HTMLElement | null>,
  measure: (root: HTMLElement) => T | null,
  key: string,
): T | null {
  const [value, setValue] = useState<T | null>(null);
  const fn = useRef(measure);
  fn.current = measure;
  // An effect, not a layout effect: the ref of the frame (a parent) is there only when all of the
  // commit is done.
  // biome-ignore lint/correctness/useExhaustiveDependencies: the key names the layout to measure
  useEffect(() => {
    const el = root.current;
    if (!el) return;
    let frame = 0;
    let last = '';
    const run = () => {
      frame = 0;
      const v = fn.current(el);
      const text = JSON.stringify(v);
      if (text === last) return;
      last = text;
      setValue(v);
    };
    const soon = () => {
      if (!frame) frame = requestAnimationFrame(run);
    };
    run();
    // Once more after the fonts and the motion of the parts settle.
    const late = window.setTimeout(soon, 260);
    const size = new ResizeObserver(soon);
    size.observe(el);
    for (const child of el.querySelectorAll('[data-mst-measure]')) size.observe(child);
    const change = new MutationObserver(soon);
    change.observe(el, { subtree: true, childList: true, characterData: true });
    el.addEventListener('scroll', soon, true);
    window.addEventListener('resize', soon);
    void document.fonts?.ready.then(soon);
    return () => {
      if (frame) cancelAnimationFrame(frame);
      window.clearTimeout(late);
      size.disconnect();
      change.disconnect();
      el.removeEventListener('scroll', soon, true);
      window.removeEventListener('resize', soon);
    };
  }, [root, key]);
  return value;
}

// ---- What Rumi does now ---------------------------------------------------------------------------------

/** The words of the line for an action now. `rest` is the line before an action. */
export function sayWords(say: Say, rest: string): { icon: string; words: string; tone: string } {
  if (say.kind === 'waiting')
    return {
      icon: 'wait',
      words: 'Waiting for your answer in the dialog',
      tone: 'is-waiting',
    };
  if (say.kind === 'working') return { icon: 'check', words: 'You said yes.', tone: 'is-yes' };
  if (say.kind === 'answer') {
    const k = say.answer.kind;
    return {
      icon: k === 'no' || k === 'stopped' ? 'x' : 'warn',
      words: say.answer.words,
      tone: k === 'no' || k === 'stopped' ? 'is-no' : 'is-bad',
    };
  }
  return { icon: 'ask', words: rest, tone: 'is-rest' };
}

/** The line that says what Rumi does now: "Rumi asks you first", the dialog, the answer. */
export function SayLine({
  rest = 'Moss asks you first.',
  className = '',
  only,
}: {
  rest?: string;
  className?: string;
  /** Show only the words of these actions; the other actions show the rest. */
  only?: ReadonlyArray<string>;
}) {
  const say = useStart((s) => s.say);
  const shown =
    only && say.kind !== 'rest' && !only.includes(say.action) ? ({ kind: 'rest' } as Say) : say;
  const w = sayWords(shown, rest);
  return (
    <p
      className={`mst-say ${w.tone} ${className}`}
      role="status"
      aria-live="polite"
      data-testid="moss-start-say"
    >
      <StartIcon name={w.icon} size={14} weight={w.icon === 'check' ? 1.7 : 1.4} />
      <span key={w.words}>{w.words}</span>
    </p>
  );
}
