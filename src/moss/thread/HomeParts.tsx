/**
 * The parts of Moss Home that each layout uses (thread/homeLayouts.tsx):
 *
 * - The set of an IDE: a picture of its layout, with the names of its panes.
 * - The Open of an IDE (test id moss-open-<id>), and the quiet row of an IDE
 *   that is not the best fit: its way of work and a short honest note.
 * - The commits of the last weeks of a row: bars, or a woven line (a thread
 *   with a stitch for each week with commits; the thread goes over and under).
 * - The envelope around the rows of the lit IDE, with its tag, and the
 *   thread from it to the lit card: it draws itself after the picks (520 ms).
 * - The tools of Moss, each with its ⓘ and the IDEs that have it in words;
 *   the tools of the lit IDE at full strength. Your VS Code and the env doctor.
 * - The repo chooser, the setting "Open each file in the IDE that fits it",
 *   and the choice of the layout of Home.
 */
import {
  type CSSProperties,
  type FocusEvent as ReactFocusEvent,
  type ReactNode,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';
import { Glyph } from '../../ui/icons.tsx';
import { openGauge } from '../Gauge.tsx';
import { IDES, type IdeId, ideDef } from '../ides.ts';
import { openRoom, setFit, setPref, useMoss } from '../moss.ts';
import { openStart } from '../start/actions.ts';
import { useCode } from '../store.ts';
import type { ThreadMode } from '../themes.ts';
import { useVsCodePrograms } from '../VsCode.tsx';
import { Icon, Mark, TOOLS } from './art.tsx';
import { roundedPath, threadPath, type Weeks } from './homeModel.ts';
import { InfoButton } from './Info.tsx';
import { hueVars } from './parts.tsx';

/** The key of an IDE: ⌃⌘1 for the first IDE, ⌃⌘2 for the second. */
export function ideKey(id: IdeId): string {
  return `⌃⌘${IDES.findIndex((d) => d.id === id) + 1}`;
}

/** The Open of an IDE. The main one is large, with its key. */
export function OpenIde({
  id,
  primary = false,
  withKey = primary,
  label,
}: {
  id: IdeId;
  primary?: boolean;
  /** Show the key of the IDE (⌃⌘2) in place of the chevron: always on the main Open. */
  withKey?: boolean;
  /** The words on the button: "Open" by default; "Open Atman" for the main one. */
  label?: string;
}) {
  const def = ideDef(id);
  return (
    <button
      type="button"
      className={`tw-home-open ${primary ? 'is-primary' : ''} ${withKey ? 'has-key' : ''}`}
      onClick={(e) => {
        e.stopPropagation();
        openRoom(id);
      }}
      aria-label={`Open ${def.name}${withKey ? ` (Control-Command-${ideKey(id).slice(2)})` : ''}`}
      data-testid={`moss-open-${id}`}
    >
      {label ?? 'Open'}
      {withKey ? <kbd className="tw-kbd">{ideKey(id)}</kbd> : <Icon name="chev" size={11} />}
    </button>
  );
}

/** The handlers of a card that lights when the pointer or the focus is on it. */
export function lightOn(id: IdeId, onPoint: (id: IdeId | null) => void) {
  return {
    onPointerEnter: () => onPoint(id),
    onPointerLeave: () => onPoint(null),
    onFocus: () => onPoint(id),
    onBlur: (e: ReactFocusEvent<HTMLElement>) => {
      if (!e.currentTarget.contains(e.relatedTarget as Node | null)) onPoint(null);
    },
  };
}

/** A calm card while Moss reads the names of the files. */
export function CalmCard({ text }: { text: string }) {
  return (
    <article className="tw-home-calmcard" role="status">
      <span className="tw-home-calmset" aria-hidden />
      <p>{text}</p>
    </article>
  );
}

/** An IDE that is not the best fit: quiet, with its way of work, a short honest note and Open. */
export function QuietRow({ id, note, mode }: { id: IdeId; note: string; mode: ThreadMode }) {
  const def = ideDef(id);
  return (
    <div className="tw-home-quietrow" style={hueVars(id, mode)}>
      <span className="tw-home-quietmark" aria-hidden>
        <Mark id={id} size={17} />
      </span>
      <span className="tw-home-quietwho">
        <b>{def.name}</b>
        <span className="tw-home-quietway">{def.way}</span>
        {note ? <span className="tw-home-quietnote">{note}</span> : null}
      </span>
      <OpenIde id={id} />
    </div>
  );
}

/** A panel of the IDEs that are not the best fit. */
export function QuietPanel({
  ids,
  notes,
  mode,
  className = '',
}: {
  ids: readonly IdeId[];
  notes: Readonly<Record<string, string>>;
  mode: ThreadMode;
  className?: string;
}) {
  return (
    <section className={`tw-panel tw-home-quiet ${className}`} aria-label="Other IDEs">
      <header className="tw-panel-head">
        <span className="tw-cap">
          <b>Other IDEs</b>
          <span className="tw-cap-meta"> · you can always choose</span>
        </span>
        <span className="tw-panel-tools">
          <span className="tw-key">{ids.length}</span>
        </span>
      </header>
      <div className="tw-home-quietlist">
        {ids.map((id) => (
          <QuietRow key={id} id={id} note={notes[id] ?? ''} mode={mode} />
        ))}
      </div>
    </section>
  );
}

// ---- The set of an IDE: a picture of its layout -------------------------------------------------------

const ln = (key: string, x: number, y: number, w: number, hot = false) => (
  <line
    key={key}
    className={hot ? 'tw-set-ln is-hot' : 'tw-set-ln'}
    x1={x}
    y1={y}
    x2={x + w}
    y2={y}
  />
);
const lb = (key: string, x: number, y: number, text: string) => (
  <text key={key} className="tw-set-lb" x={x} y={y}>
    {text}
  </text>
);
const pane = (key: string, x: number, y: number, w: number, h: number, on = false, rx = 8) => (
  <rect
    key={key}
    className={on ? 'tw-set-pane is-on' : 'tw-set-pane'}
    x={x}
    y={y}
    width={w}
    height={h}
    rx={rx}
  />
);
const prompt = (key: string, x: number, y: number) => (
  <path key={key} className="tw-set-st" d={`M${x} ${y} l6 4.5 -6 4.5`} />
);

/** The panes of each IDE, on a grid of 480 x 280. */
function setParts(id: IdeId): ReactNode[] {
  const s: ReactNode[] = [];
  if (id === 'atman') {
    s.push(pane('ed', 1, 1, 292, 182), lb('edl', 14, 20, 'EDITOR'));
    s.push(<rect key="cell" className="tw-set-fl" x="1" y="78" width="292" height="40" />);
    [70, 120, 92, 150, 104, 132, 60, 116, 84].forEach((w, i) => {
      s.push(ln(`e${i}`, 16, 40 + i * 15, w, i === 3 || i === 4));
    });
    s.push(pane('con', 1, 191, 292, 88), lb('conl', 14, 210, 'CONSOLE'));
    s.push(prompt('p1', 16, 226), ln('c1', 30, 230, 120), ln('c2', 16, 248, 84));
    s.push(prompt('p2', 16, 260), ln('c3', 30, 264, 40, true));
    s.push(pane('vars', 301, 1, 178, 128), lb('varsl', 314, 20, 'VARIABLES'));
    [62, 44, 70, 38, 56].forEach((w, i) => {
      s.push(ln(`vk${i}`, 314, 40 + i * 18, 34));
      s.push(
        <rect
          // biome-ignore lint/suspicious/noArrayIndexKey: a fixed picture; its parts never move
          key={`vv${i}`}
          className="tw-set-fl"
          x="356"
          y={35 + i * 18}
          width="26"
          height="10"
          rx="3"
        />,
      );
      s.push(ln(`vw${i}`, 392, 40 + i * 18, w, i === 1));
    });
    s.push(pane('plot', 301, 137, 178, 142, true), lb('plotl', 314, 156, 'PLOTS'));
    s.push(
      <path
        key="area"
        className="tw-set-fl"
        d="M316 262 L338 240 L360 247 L384 214 L408 222 L432 192 L462 178 L462 266 L316 266 Z"
      />,
      <path
        key="curve"
        className="tw-set-st"
        d="M316 262 L338 240 L360 247 L384 214 L408 222 L432 192 L462 178"
      />,
    );
  } else if (id === 'zeal') {
    s.push(pane('toc', 1, 1, 110, 278), lb('tocl', 14, 20, 'OUTLINE'));
    s.push(
      <line
        key="spine"
        className="tw-set-ln"
        x1="24"
        y1="44"
        x2="24"
        y2="252"
        strokeDasharray="2 5"
      />,
    );
    [0, 1, 2, 3, 4].forEach((i) => {
      s.push(
        <circle
          key={`dot${i}`}
          className={i === 1 ? 'tw-set-fl is-dot' : 'tw-set-pane'}
          cx="24"
          cy={48 + i * 50}
          r="5"
        />,
      );
      s.push(ln(`t${i}`, 38, 48 + i * 50, [44, 56, 38, 50, 30][i] as number, i === 1));
    });
    s.push(pane('md', 119, 1, 360, 70), lb('mdl', 132, 20, 'TEXT'));
    s.push(ln('m1', 132, 40, 210), ln('m2', 132, 56, 150));
    s.push(pane('code', 119, 79, 360, 128, true), lb('codel', 132, 98, 'CODE AND OUTPUT'));
    s.push(ln('k1', 132, 118, 120, true), ln('k2', 132, 134, 170));
    [24, 40, 30, 52, 36, 46].forEach((h, i) => {
      s.push(
        <rect
          // biome-ignore lint/suspicious/noArrayIndexKey: a fixed picture; its parts never move
          key={`bar${i}`}
          className="tw-set-fl"
          x={146 + i * 34}
          y={196 - h}
          width="20"
          height={h}
          rx="3"
        />,
      );
    });
    s.push(
      <rect
        key="next"
        className="tw-set-pane is-dashed"
        x="119"
        y="215"
        width="360"
        height="64"
        rx="8"
      />,
      lb('nextl', 132, 234, 'NEXT CELL'),
      prompt('np', 132, 250),
      ln('n1', 146, 254, 90),
    );
  } else if (id === 'gusto') {
    s.push(pane('rail', 1, 1, 22, 278, false, 7));
    [0, 1, 2].forEach((i) => {
      s.push(
        <rect
          key={`r${i}`}
          className="tw-set-fl"
          x="7"
          y={14 + i * 22}
          width="10"
          height="10"
          rx="3"
        />,
      );
    });
    s.push(pane('proj', 31, 1, 112, 186), lb('projl', 44, 20, 'PROJECT'));
    [
      [44, 54],
      [52, 62],
      [60, 46],
      [60, 58],
      [52, 40],
      [44, 50],
      [52, 56],
    ].forEach(([x, w], i) => {
      s.push(ln(`p${i}`, x as number, 40 + i * 19, w as number, i === 3));
    });
    s.push(pane('ed', 151, 1, 198, 186), lb('edl', 164, 20, 'EDITOR'));
    [110, 150, 92, 136, 120, 70, 128, 96].forEach((w, i) => {
      s.push(ln(`e${i}`, 164, 40 + i * 18, w, i === 2));
    });
    s.push(pane('bp', 357, 1, 122, 186, true), lb('bpl', 370, 20, 'BLUEPRINT'));
    s.push(<rect key="cls" className="tw-set-st" x="370" y="34" width="96" height="34" rx="5" />);
    [80, 56, 92, 40, 66].forEach((w, i) => {
      s.push(
        <rect
          // biome-ignore lint/suspicious/noArrayIndexKey: a fixed picture; its parts never move
          key={`m${i}`}
          className="tw-set-fl"
          x="370"
          y={84 + i * 19}
          width={w}
          height="9"
          rx="4"
        />,
      );
    });
    s.push(pane('run', 31, 195, 448, 84), lb('runl', 44, 214, 'RUN'));
    s.push(
      <path key="tri" className="tw-set-fl is-solid" d="M46 230 v14 l11 -7z" />,
      ln('o1', 66, 237, 160),
      ln('o2', 46, 258, 220, true),
    );
  } else {
    s.push(pane('rail', 1, 1, 22, 278, false, 7));
    [0, 1, 2, 3].forEach((i) => {
      s.push(
        <rect
          key={`r${i}`}
          className="tw-set-fl"
          x="7"
          y={14 + i * 22}
          width="10"
          height="10"
          rx="3"
        />,
      );
    });
    s.push(pane('files', 31, 1, 122, 278, true), lb('filesl', 44, 20, 'FILES'));
    [
      [44, 52],
      [52, 60],
      [60, 44],
      [60, 56],
      [52, 48],
      [44, 64],
      [52, 58],
      [52, 40],
      [44, 50],
      [52, 62],
      [52, 46],
      [44, 56],
    ].forEach(([x, w], i) => {
      s.push(ln(`f${i}`, x as number, 40 + i * 19, w as number, i === 3));
    });
    s.push(pane('ed', 161, 1, 318, 188), lb('edl', 174, 20, 'EDITOR'));
    s.push(
      <rect key="tab1" className="tw-set-fl" x="230" y="9" width="64" height="16" rx="5" />,
      <rect
        key="tab2"
        className="tw-set-fl is-faint"
        x="300"
        y="9"
        width="52"
        height="16"
        rx="5"
      />,
    );
    [110, 168, 140, 196, 124, 176, 92, 150].forEach((w, i) => {
      s.push(ln(`e${i}`, 176, 46 + i * 17, w, i === 2));
    });
    s.push(pane('term', 161, 197, 318, 82), lb('terml', 174, 216, 'TERMINAL'));
    s.push(prompt('t1', 176, 232), ln('t2', 190, 236, 150), ln('t3', 176, 254, 96));
    s.push(prompt('t4', 176, 264), ln('t5', 190, 268, 36, true));
  }
  return s;
}

/** The set of an IDE: a picture of its layout with the names of its panes (decorative). */
export function IdeSet({ id }: { id: IdeId }) {
  return (
    <svg className="tw-set" viewBox="0 0 480 280" preserveAspectRatio="xMidYMid meet" aria-hidden>
      {setParts(id)}
    </svg>
  );
}

// ---- The commits of the last weeks of a row -------------------------------------------------------------

/** The words of the weeks of a row, for a screen reader. */
function weeksLabel(weeks: Weeks): string {
  const known = weeks.filter((w): w is number => w !== null);
  const total = known.reduce((a, b) => a + b, 0);
  const busy = known.filter((w) => w > 0).length;
  const unknown = weeks.length - known.length;
  return `${total} ${total === 1 ? 'commit' : 'commits'} in ${busy} of the last ${weeks.length} weeks${unknown ? `; ${unknown} weeks not known` : ''}`;
}

/** The bars of the weeks: a bar for each week with commits, a short line for a week with none. */
export function WeekBars({ weeks }: { weeks: Weeks }) {
  return (
    <span className="tw-home-bars" role="img" aria-label={weeksLabel(weeks)}>
      {weeks.map((c, i) => (
        <i
          // biome-ignore lint/suspicious/noArrayIndexKey: one bar for each week, in order
          key={i}
          className={c === null ? 'is-unknown' : c === 0 ? 'is-none' : undefined}
          style={c ? { height: `${4 + Math.min(c, 4) * 4}px` } : undefined}
        />
      ))}
    </span>
  );
}

/**
 * The woven line of the weeks: the row is a thread, and each week with
 * commits is a stitch across it, longer for more commits. The thread goes
 * over one stitch and under the next, as in a cloth.
 */
export function WovenLine({ weeks, row }: { weeks: Weeks; row: number }) {
  const n = weeks.length;
  const cell = 150 / n;
  const mid = 12;
  const parts: ReactNode[] = [];
  // The thread: solid where Moss knows the weeks, dashed where it does not.
  let from = 0;
  for (let i = 0; i <= n; i++) {
    const unknown = i < n && weeks[i] === null;
    const before = i > 0 && weeks[i - 1] === null;
    if (i === n || unknown !== before) {
      if (i > from)
        parts.push(
          <line
            key={`w${from}`}
            className={before ? 'tw-woven-warp is-unknown' : 'tw-woven-warp'}
            x1={from * cell + 1}
            y1={mid}
            x2={i * cell - 1}
            y2={mid}
          />,
        );
      from = i;
    }
  }
  const under: ReactNode[] = [];
  const over: ReactNode[] = [];
  weeks.forEach((c, i) => {
    if (!c) return;
    const h = 10 + Math.min(c, 4) * 3;
    const x = i * cell + cell / 2 - 2.5;
    // The thread goes over one stitch and under the next, as in a cloth.
    const below = (i + row) % 2 === 1;
    const stitch = (
      <rect
        // biome-ignore lint/suspicious/noArrayIndexKey: one stitch for each week, in order
        key={`s${i}`}
        className={below ? 'tw-woven-stitch is-under' : 'tw-woven-stitch'}
        x={x}
        y={mid - h / 2}
        width="5"
        height={h}
        rx="2.5"
      />
    );
    if (below) under.push(stitch);
    else over.push(stitch);
  });
  return (
    <svg
      className="tw-woven"
      viewBox="0 0 150 24"
      preserveAspectRatio="none"
      role="img"
      aria-label={weeksLabel(weeks)}
    >
      {under}
      {/* Where the thread crosses over a stitch, a thin cut of the background shows. */}
      <g className="tw-woven-cut">{parts}</g>
      {parts}
      {over}
    </svg>
  );
}

/** The commits of the branch in each week, as a small spark of bars. */
export function WeekSpark({ weeks, label }: { weeks: Weeks; label: string }) {
  const max = Math.max(1, ...weeks.map((w) => w ?? 0));
  return (
    <span className="tw-home-spark" role="img" aria-label={label}>
      {weeks.map((c, i) => (
        <i
          // biome-ignore lint/suspicious/noArrayIndexKey: one bar for each week, in order
          key={i}
          className={c === null ? 'is-unknown' : c === 0 ? 'is-none' : undefined}
          style={c ? { height: `${Math.max(4, Math.round((c / max) * 20))}px` } : undefined}
        />
      ))}
    </span>
  );
}

// ---- The envelope and the thread ---------------------------------------------------------------------------

/** The tag of the envelope: the caption of the lit group, in its hue. */
export function EnvelopeTag({ ide, text }: { ide: IdeId; text: string }) {
  return (
    <span className="tw-home-env-tag">
      <Mark id={ide} size={12} />
      {text}
    </span>
  );
}

interface Drawn {
  d: string;
  a: { x: number; y: number };
  b: { x: number; y: number };
}

/** The visible part of an element in its scroll box (vertically), or null when it does not show. */
function visibleY(el: Element, r: DOMRect): { top: number; bottom: number } | null {
  const box = el.closest('.tw-home-scroll')?.getBoundingClientRect();
  const top = Math.max(r.top, box?.top ?? r.top);
  const bottom = Math.min(r.bottom, box?.bottom ?? r.bottom);
  return bottom - top > 4 ? { top, bottom } : null;
}

/**
 * The thread from the envelope of the lit rows to the lit card. It draws
 * itself after the picks (520 ms), once for each new lit card, and follows
 * the parts when the window or a pane changes its size or scrolls.
 *
 * - "side": from the left side of the envelope, along the channel between
 *   the cards and the rows, into the right side of the card (Stage).
 * - "down": from the top of the envelope straight up into the bottom of the
 *   card (Weave, the whole project).
 * - "up": from the right side of the envelope up its gap, along the caption
 *   of the cloth, into the bottom of the card (Weave, a part).
 * - "margin": from the left side of the envelope out into the left margin of
 *   the column, up or down the margin, into the left side of the entry (Margin).
 */
export function HomeThread({
  lit,
  count,
  mode,
  route,
  layout,
}: {
  /** The lit card while the pointer or the focus is on it; null: no thread. */
  lit: IdeId | null;
  /** The number of picked rows: the thread waits for their picks. */
  count: number;
  mode: ThreadMode;
  route: 'side' | 'down' | 'up' | 'margin';
  /** A key of the layout: a new key measures again. */
  layout: string;
}) {
  const svg = useRef<SVGSVGElement | null>(null);
  const [drawn, setDrawn] = useState<Drawn | null>(null);

  // biome-ignore lint/correctness/useExhaustiveDependencies: the layout key holds the parts to follow
  useLayoutEffect(() => {
    const el = svg.current;
    const body = el?.parentElement;
    if (!el || !body || !lit) {
      setDrawn(null);
      return;
    }
    let frame = 0;
    const measure = () => {
      frame = 0;
      const knob = body.querySelector<HTMLElement>('[data-tw-anchor="home-knob"]');
      const end = body.querySelector<HTMLElement>(`[data-tw-anchor="home-end-${lit}"]`);
      const env = knob?.parentElement;
      const card = end?.parentElement;
      if (!knob || !end || !env || !card) {
        setDrawn((d) => (d === null ? d : null));
        return;
      }
      const box = el.getBoundingClientRect();
      const k = knob.getBoundingClientRect();
      const e = end.getBoundingClientRect();
      const er = env.getBoundingClientRect();
      const cr = card.getBoundingClientRect();
      const seen = visibleY(env, er);
      const cardSeen = visibleY(card, cr);
      if (!seen || !cardSeen) {
        setDrawn((d) => (d === null ? d : null));
        return;
      }
      const x = (v: number) => v - box.left;
      const y = (v: number) => v - box.top;
      let pts: Array<readonly [number, number]>;
      if (route === 'side') {
        // The thread comes into the right side of the card, at the height of its end.
        const side = end.closest('[data-tw-card]')?.getBoundingClientRect().right ?? e.left;
        const ay = Math.min(Math.max(k.top, seen.top + 14), seen.bottom - 14);
        const by = Math.min(Math.max(e.top, cardSeen.top + 14), cardSeen.bottom - 14);
        const a = { x: x(k.left), y: y(ay) };
        const b = { x: x(side), y: y(by) };
        const d = threadPath(a, (a.x + b.x) / 2, b, 10);
        setDrawn((before) => (before?.d === d ? before : { d, a, b }));
        return;
      }
      if (route === 'margin') {
        const via = body.querySelector<HTMLElement>('[data-tw-anchor="home-via"]');
        const mx = (via?.getBoundingClientRect().left ?? er.left) - 54;
        const ay = Math.min(Math.max(k.top, seen.top + 10), seen.bottom - 10);
        const by = Math.min(Math.max(e.top, cardSeen.top + 8), cardSeen.bottom - 8);
        pts = [
          [x(k.left), y(ay)],
          [x(mx), y(ay)],
          [x(mx), y(by)],
          [x(e.left), y(by)],
        ];
      } else if (route === 'down') {
        const lo = Math.max(er.left + 28, cr.left + 28);
        const hi = Math.min(er.right - 28, cr.right - 28);
        if (lo <= hi) {
          const cx = Math.min(Math.max(e.left, lo), hi);
          pts = [
            [x(cx), y(er.top)],
            [x(cx), y(e.top)],
          ];
        } else {
          const mid = (er.top + e.top) / 2;
          pts = [
            [x(er.left + er.width / 2), y(er.top)],
            [x(er.left + er.width / 2), y(mid)],
            [x(e.left), y(mid)],
            [x(e.left), y(e.top)],
          ];
        }
      } else {
        const via = body.querySelector<HTMLElement>('[data-tw-anchor="home-via"]');
        const v = via?.getBoundingClientRect();
        const vy = v ? v.top + v.height / 2 : (k.top + e.top) / 2;
        const gx = k.left + 10;
        pts = [
          [x(k.left), y(k.top)],
          [x(gx), y(k.top)],
          [x(gx), y(vy)],
          [x(e.left), y(vy)],
          [x(e.left), y(e.top)],
        ];
      }
      const first = pts[0] as readonly [number, number];
      const last = pts[pts.length - 1] as readonly [number, number];
      const d = roundedPath(pts, 9, false);
      setDrawn((before) =>
        before?.d === d
          ? before
          : { d, a: { x: first[0], y: first[1] }, b: { x: last[0], y: last[1] } },
      );
    };
    const schedule = () => {
      if (!frame) frame = requestAnimationFrame(measure);
    };
    measure();
    const resize = new ResizeObserver(schedule);
    resize.observe(body);
    const mutate = new MutationObserver(schedule);
    mutate.observe(body, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: ['style'],
    });
    body.addEventListener('scroll', schedule, true);
    window.addEventListener('resize', schedule);
    return () => {
      if (frame) cancelAnimationFrame(frame);
      resize.disconnect();
      mutate.disconnect();
      body.removeEventListener('scroll', schedule, true);
      window.removeEventListener('resize', schedule);
    };
  }, [lit, layout, route]);

  const wait = { '--wait': `${count * 70 + 80}ms` } as CSSProperties;
  return (
    <svg
      ref={svg}
      className="tw-threads tw-home-thread"
      style={lit ? { ...hueVars(lit, mode), ...wait } : undefined}
      aria-hidden
    >
      {drawn && lit ? (
        <g key={lit}>
          <path className="tw-thread-path" d={drawn.d} pathLength={1} />
          <circle className="tw-thread-node" cx={drawn.a.x} cy={drawn.a.y} r={4} />
          <circle className="tw-thread-dot" cx={drawn.b.x} cy={drawn.b.y} r={3.5} />
        </g>
      ) : null}
    </svg>
  );
}

/**
 * Bring the envelope of the lit rows into view in its scroll box, when a
 * card lights (a change of state): the shortest move, smooth unless the
 * person asks for less motion.
 */
export function revealLit(box: HTMLElement | null, axis: 'y' | 'x', inset = 16): void {
  const env = box?.querySelector<HTMLElement>('.tw-home-env');
  if (!box || !env) return;
  const b = box.getBoundingClientRect();
  const e = env.getBoundingClientRect();
  const [lo, hi, elo, ehi] =
    axis === 'y' ? [b.top, b.bottom, e.top, e.bottom] : [b.left, b.right, e.left, e.right];
  let d = 0;
  if (elo < lo + inset) d = elo - lo - inset;
  else if (ehi > hi - inset) d = Math.min(ehi - hi + inset, elo - lo - inset);
  if (Math.abs(d) < 2) return;
  const smooth = !window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  box.scrollBy({ [axis === 'y' ? 'top' : 'left']: d, behavior: smooth ? 'smooth' : 'auto' });
}

// ---- The tools of Moss, your VS Code and the env doctor -------------------------------------------------------

/** What a click on a tool does: it opens the IDE that has the tool, with the tool in view. */
export const TOOL_ACTIONS: Readonly<Record<string, { what: string; run: () => void }>> = {
  orbit: {
    what: 'Opens Soul with the orbit of the file in front on.',
    run: () => {
      setPref('soul', 'orbit', true);
      openRoom('soul');
    },
  },
  reach: {
    what: 'Opens Soul. Reach shows over each function: its uses, its tests and what a change reaches.',
    run: () => openRoom('soul'),
  },
  river: {
    what: 'Opens Atman with the river of the runs on.',
    run: () => {
      setPref('atman', 'river', true);
      openRoom('atman');
    },
  },
  'made-from': {
    what: 'Opens Atman. Pick a value in Values to see what it was made from.',
    run: () => openRoom('atman'),
  },
  loom: {
    what: 'Opens Zeal. The Loom ties each value of a notebook to its cells.',
    run: () => openRoom('zeal'),
  },
  blueprint: {
    what: 'Opens Gusto with its Blueprint view: the members, the uses and the tests of a class.',
    run: () => {
      useCode.setState({ sidebar: true, side: 'blueprint' });
      openRoom('gusto');
    },
  },
  lanes: {
    what: 'Opens Soul with the panel on its Tests tab: each test over the last runs.',
    run: () => {
      useCode.setState({ panel: true, panelTab: 'tests' });
      openRoom('soul');
    },
  },
  pulse: {
    what: 'Opens Pulse: the requests of the repo, their answers and their checks.',
    run: () => openRoom('pulse'),
  },
  gauge: {
    what: 'Opens Soul and Gauge: what the repo needs at scale.',
    run: () => {
      openRoom('soul');
      openGauge('load');
    },
  },
};

/**
 * The IDEs of a tool in words: "Soul · Gusto", "all but Zeal" (one IDE short
 * of all: Gauge), or "all IDEs" (Pulse). Short, so that the words fit the line
 * under the name of a tile. `spoken`: the words of a label or a title
 * ("Soul, Gusto", "all IDEs but Zeal").
 */
export function idesInWords(ids: readonly string[], spoken = false): string {
  const missing = IDES.filter((d) => !ids.includes(d.id));
  if (missing.length === 0) return 'all IDEs';
  const only = missing[0];
  if (missing.length === 1 && only && ids.length > 1)
    return spoken ? `all IDEs but ${only.name}` : `all but ${only.name}`;
  return ids.map((id) => IDES.find((d) => d.id === id)?.name ?? id).join(spoken ? ', ' : ' · ');
}

/**
 * The tools of Moss: a place for each, with its ⓘ and the IDEs that have it
 * in words. The tools of the lit IDE stand at full strength, the others step back.
 */
export function ToolsRow({ lit }: { lit: IdeId | null }) {
  return (
    <nav className="tw-home-tools" aria-label="The tools of Moss">
      {TOOLS.map((t) => {
        const act = TOOL_ACTIONS[t.id];
        const dim = lit !== null && !t.ides.includes(lit);
        return (
          <div key={t.id} className={`tw-tool-wrap ${dim ? 'is-dim' : ''}`}>
            <button
              type="button"
              className="tw-tool"
              onClick={act?.run}
              title={act?.what}
              aria-label={`${t.name}, in ${idesInWords(t.ides, true)}. ${act?.what ?? ''}`}
              data-testid={`moss-home-tool-${t.id}`}
            >
              <svg
                className="tw-tool-art"
                width="64"
                height="40"
                viewBox="0 0 64 40"
                strokeWidth="1.5"
                strokeLinecap="round"
                aria-hidden
              >
                {t.art}
              </svg>
              <span className="tw-tool-name">{t.name}</span>
              <span className="tw-tool-ides" aria-hidden>
                {idesInWords(t.ides)}
              </span>
            </button>
            <InfoButton tool={t.id} className="tw-tool-info" />
          </div>
        );
      })}
    </nav>
  );
}

/** What Moss knows of Your VS Code: the words of its title, and whether it is on this computer. */
export function useVsCodeWords(): { title: string; missing: boolean } {
  const programs = useVsCodePrograms();
  const found = programs?.map((p) => `${p.label}${p.version ? ` ${p.version}` : ''}`) ?? [];
  return {
    title:
      programs === null
        ? 'Moss looks for a VS Code server on this computer…'
        : found.length > 0
          ? `Found: ${found.join(', ')}. It runs in a frame of its own.`
          : 'No VS Code server on this computer. Rumi downloads nothing.',
    missing: programs !== null && found.length === 0,
  };
}

/** The title of the env doctor. */
export const envWords = (repoName: string) =>
  `The tools that ${repoName} asks for, and the versions on this computer. Rumi installs nothing.`;

/** Your VS Code and the env doctor: what else Moss opens for the repo, in a quiet place. */
export function AlsoTiles({ repoName }: { repoName: string }) {
  const { title: vscode, missing } = useVsCodeWords();
  const env = envWords(repoName);
  return (
    <section className="tw-home-also" aria-label="Also on this computer">
      <button
        type="button"
        className="tw-also"
        onClick={() => openRoom('vscode')}
        title={vscode}
        data-testid="moss-open-vscode"
      >
        <span className="tw-also-mark" aria-hidden>
          <Glyph name="code" size={15} />
        </span>
        <span className="tw-also-text">
          <b className="tw-also-title">Your VS Code</b>
          <small className="tw-also-note">
            {missing ? 'Not on this computer' : 'Runs in a frame of its own'}
          </small>
        </span>
        <Icon name="chev" size={12} />
      </button>
      <button
        type="button"
        className="tw-also"
        onClick={() => useCode.setState({ sheet: 'env' })}
        title={env}
        data-testid="moss-home-env"
      >
        <span className="tw-also-mark" aria-hidden>
          <Glyph name="pulse" size={15} />
        </span>
        <span className="tw-also-text">
          <b className="tw-also-title">Env doctor</b>
          <small className="tw-also-note">The tools this repo needs</small>
        </span>
        <Icon name="chev" size={12} />
      </button>
    </section>
  );
}

// ---- The status line and the top bar -----------------------------------------------------------------------

/** The setting "Open each file in the IDE that fits it", as a small switch. */
export function FitSwitch() {
  const on = useMoss((s) => s.fit);
  return (
    <button
      type="button"
      role="switch"
      aria-checked={on}
      className="tw-home-fitswitch"
      onClick={() => setFit(!on)}
      title="A notebook opens in Zeal, a Java file in Gusto."
      data-testid="moss-home-fit"
    >
      <span className={`tw-switch ${on ? 'is-on' : ''}`} aria-hidden />
      Open each file in the IDE that fits it
    </button>
  );
}

/** A layout of Home in the menu of the layouts. */
export interface LayoutChoice {
  id: string;
  name: string;
  /** One line: what the layout shows. */
  note: string;
  /** A small picture of the layout (decorative). */
  thumb: ReactNode;
}

/**
 * The choice of the layout of Home: a small button in the status line with
 * the name of the layout; a menu of the layouts opens above it. The arrows
 * move in the menu, Return chooses, Escape closes.
 */
export function LayoutMenu({
  layouts,
  current,
  onChoose,
}: {
  layouts: readonly LayoutChoice[];
  current: string;
  onChoose: (id: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLSpanElement | null>(null);
  const button = useRef<HTMLButtonElement | null>(null);
  const menuId = useId();
  const now = layouts.find((l) => l.id === current) ?? layouts[0];

  useEffect(() => {
    if (!open) return;
    const items = () => [
      ...(box.current?.querySelectorAll<HTMLElement>('[role="menuitemradio"]') ?? []),
    ];
    (items().find((i) => i.getAttribute('aria-checked') === 'true') ?? items()[0])?.focus();
    const down = (e: PointerEvent) => {
      if (!box.current?.contains(e.target as Node)) setOpen(false);
    };
    const key = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        setOpen(false);
        button.current?.focus();
        return;
      }
      if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp' && e.key !== 'Home' && e.key !== 'End')
        return;
      const list = items();
      const i = list.indexOf(document.activeElement as HTMLElement);
      e.preventDefault();
      const j =
        e.key === 'Home'
          ? 0
          : e.key === 'End'
            ? list.length - 1
            : (i + (e.key === 'ArrowDown' ? 1 : -1) + list.length) % list.length;
      list[j]?.focus();
    };
    // The focus leaves the menu (Tab): it closes.
    const out = (e: FocusEvent) => {
      if (!box.current?.contains(e.relatedTarget as Node | null)) setOpen(false);
    };
    const el = box.current;
    document.addEventListener('pointerdown', down, true);
    document.addEventListener('keydown', key, true);
    el?.addEventListener('focusout', out);
    return () => {
      document.removeEventListener('pointerdown', down, true);
      document.removeEventListener('keydown', key, true);
      el?.removeEventListener('focusout', out);
    };
  }, [open]);

  if (!now) return null;
  return (
    <span ref={box} className="tw-home-layout">
      <button
        ref={button}
        type="button"
        className="tw-home-layout-btn"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        aria-label={`Home layout: ${now.name}. Choose another layout`}
        title="The layout of Moss Home"
        onClick={() => setOpen((o) => !o)}
        data-testid="moss-home-layout"
      >
        <span className="tw-home-layout-thumb" aria-hidden>
          {now.thumb}
        </span>
        <span className="tw-home-layout-word">Layout</span>
        <b>{now.name}</b>
        <Glyph name="chevron-up" size={10} />
      </button>
      {open ? (
        <div id={menuId} className="tw-home-layout-menu" role="menu" aria-label="Home layout">
          <p className="tw-cap" aria-hidden>
            <b>Home layout</b>
          </p>
          {layouts.map((l) => (
            <button
              key={l.id}
              type="button"
              role="menuitemradio"
              aria-checked={l.id === now.id}
              className="tw-home-layout-item"
              onClick={() => {
                setOpen(false);
                onChoose(l.id);
                button.current?.focus();
              }}
              data-testid={`moss-home-layout-${l.id}`}
            >
              <span className="tw-home-layout-pic" aria-hidden>
                {l.thumb}
              </span>
              <span className="tw-home-layout-text">
                <b>{l.name}</b>
                <small>{l.note}</small>
              </span>
              <span className="tw-home-layout-check" aria-hidden>
                {l.id === now.id ? <Glyph name="check" size={12} /> : null}
              </span>
            </button>
          ))}
        </div>
      ) : null}
    </span>
  );
}

/** The last choice of the project chooser: the start screen of Moss (never the id of a repo). */
const ANOTHER = 'moss:another-project';

/**
 * The repo, in the place of the path of the IDEs (Moss Home has no Go to
 * File). It chooses the repo, or "Open another project…" (the start screen).
 */
export function RepoCrumb({
  repoId,
  islands,
}: {
  repoId: string;
  islands: ReadonlyArray<{ repoId: string; name: string }>;
}) {
  const known = islands.some((i) => i.repoId === repoId);
  return (
    <label className="tw-crumb tw-home-repo is-choice" title="Choose the project">
      <Glyph name="island" size={13} />
      <select
        value={repoId}
        aria-label="Repo"
        onChange={(e) => {
          if (e.target.value === ANOTHER) openStart();
          else useCode.setState({ repoId: e.target.value, selected: null });
        }}
        data-testid="moss-home-repo"
      >
        {/* A project that Rumi just mounted shows before the list of Rumi has it. */}
        {known ? null : <option value={repoId}>…</option>}
        {islands.map((i) => (
          <option key={i.repoId} value={i.repoId}>
            {i.name}
          </option>
        ))}
        <option value={ANOTHER}>Open another project…</option>
      </select>
      <Glyph name="chevron-down" size={10} />
    </label>
  );
}
