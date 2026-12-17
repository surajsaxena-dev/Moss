/**
 * The small parts of Threadwork: a panel with its caption, a numbered pick,
 * the fit ring, keycaps, the bars of the weeks, the dots of the files and a
 * sparkline. They take their colors from the custom properties of the
 * theme (--moss-*) and of the hue in front (--hue, --hue-fill, --hue-ink).
 */
import type { CSSProperties, KeyboardEvent, ReactNode } from 'react';
import { IDE_THEMES, type ThreadMode, threadTheme } from '../themes.ts';

/**
 * The colors of the hue of an IDE (or of Moss Home) in a finish, as custom
 * properties for an element: a plate of Moss Home, a bead of the switcher.
 */
export function hueVars(ide: string, mode: ThreadMode): CSSProperties {
  const c = IDE_THEMES[threadTheme(ide, mode)].chrome;
  return {
    '--hue': c.accent,
    '--hue-fill': c.hueFill,
    '--hue-ink': c.hueFillInk,
    '--hue-soft': c.accentSoft,
  } as CSSProperties;
}

/** The key of a panel, in its caption: a number or a letter, as in "1 FILES" or "J PANEL". */
export function Key({ children }: { children: ReactNode }) {
  return <span className="tw-key">{children}</span>;
}

/**
 * A panel of Threadwork: a card with a caption of mono capitals (its key, its
 * title, a fact after a dot) and its actions.
 */
export function Panel({
  k,
  title,
  meta,
  actions,
  children,
  className = '',
  label,
  testId,
  style,
}: {
  k?: ReactNode;
  title: ReactNode;
  meta?: ReactNode;
  actions?: ReactNode;
  children: ReactNode;
  className?: string;
  /** The accessible name of the panel, when the title is not text. */
  label?: string;
  testId?: string;
  style?: CSSProperties;
}) {
  return (
    <section
      className={`tw-panel ${className}`}
      aria-label={label ?? (typeof title === 'string' ? title : undefined)}
      data-testid={testId}
      style={style}
    >
      <header className="tw-panel-head">
        {k !== undefined ? <Key>{k}</Key> : null}
        <span className="tw-cap">
          <b>{title}</b>
          {meta ? <span className="tw-cap-meta"> · {meta}</span> : null}
        </span>
        {actions ? <span className="tw-panel-tools">{actions}</span> : null}
      </header>
      <div className="tw-panel-body">{children}</div>
    </section>
  );
}

/** The panel of the side view: each row of its stack has a title of its own, so the panel has none. */
export function SideFrame({ children }: { children: ReactNode }) {
  return (
    <section className="tw-panel tw-side" aria-label="Side view">
      {children}
    </section>
  );
}

/** The number of a picked item: a filled circle in the dark ink of the hue. */
export function Pick({ n, style }: { n: number; style?: CSSProperties }) {
  return (
    <span className="tw-pick" style={style} aria-hidden>
      {n}
    </span>
  );
}

/** The fit ring: a share from 0 to 100 as an arc, the number in the middle. */
export function FitRing({ value, size = 38 }: { value: number; size?: number }) {
  const v = Math.max(0, Math.min(100, Math.round(value)));
  const r = size / 2 - 3;
  const c = 2 * Math.PI * r;
  return (
    <span className="tw-ring" style={{ width: size, height: size }}>
      <svg width={size} height={size} aria-hidden>
        <circle
          cx={size / 2}
          cy={size / 2}
          r={r}
          fill="none"
          stroke="currentColor"
          strokeOpacity=".14"
          strokeWidth="3"
        />
        <circle
          className="tw-ring-arc"
          cx={size / 2}
          cy={size / 2}
          r={r}
          fill="none"
          strokeWidth="3"
          strokeLinecap="round"
          strokeDasharray={`${(c * v) / 100} ${c}`}
        />
      </svg>
      <b>{v}</b>
    </span>
  );
}

/** Keys with what they do: [["⇧⌘P", "Commands"], …]. */
export function Keycaps({ keys }: { keys: ReadonlyArray<readonly [string, string]> }) {
  return (
    <span className="tw-keys">
      {keys.map(([k, what]) => (
        <span key={k}>
          <kbd className="tw-kbd">{k}</kbd>
          {what}
        </span>
      ))}
    </span>
  );
}

/** The bars of the last weeks: the number of commits of each week. */
export function Bars({ counts, label }: { counts: readonly number[]; label: string }) {
  const max = Math.max(1, ...counts);
  return (
    <span className="tw-bars" role="img" aria-label={label}>
      {counts.map((n, i) => (
        <i
          // The weeks keep their place: the index is the week.
          // biome-ignore lint/suspicious/noArrayIndexKey: one bar for each week, in order
          key={i}
          className={n === 0 ? 'is-none' : undefined}
          style={{ height: `${n === 0 ? 3 : Math.max(5, Math.round((n / max) * 30))}px` }}
        />
      ))}
    </span>
  );
}

/** One dot for each file, in the color of its language. */
export function FileDots({ colors, label }: { colors: readonly string[]; label: string }) {
  return (
    <span className="tw-dots" role="img" aria-label={label}>
      {colors.map((c, i) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: the dots are only a picture of the counts
        <i key={i} style={{ background: c }} />
      ))}
    </span>
  );
}

/** A sparkline of values, for example a series of Values. */
export function Spark({
  values,
  width = 90,
  height = 22,
  area = false,
}: {
  values: readonly number[];
  width?: number;
  height?: number;
  area?: boolean;
}) {
  if (values.length < 2) return null;
  const min = Math.min(...values);
  const max = Math.max(...values);
  const span = max - min || 1;
  const pts = values.map((v, i) => {
    const x = (i / (values.length - 1)) * width;
    const y = height - 2 - ((v - min) / span) * (height - 4);
    return `${x.toFixed(1)},${y.toFixed(1)}`;
  });
  return (
    <svg
      className="tw-spark"
      width={width}
      height={height}
      viewBox={`0 0 ${width} ${height}`}
      aria-hidden
    >
      {area ? (
        <path
          d={`M0,${height} L${pts.join(' L')} L${width},${height} Z`}
          className="tw-spark-area"
        />
      ) : null}
      <polyline points={pts.join(' ')} fill="none" />
    </svg>
  );
}

/**
 * The keys of a list of tabs (role "tablist"): ← and → go to the tab before
 * or after and show it, Home and End to the first and the last. Only the tab
 * in front is in the order of Tab; the arrows move inside the list.
 */
export function onTabKeys(e: KeyboardEvent<HTMLElement>): void {
  if (!['ArrowRight', 'ArrowLeft', 'Home', 'End'].includes(e.key)) return;
  const tabs = [...e.currentTarget.querySelectorAll<HTMLElement>('[role="tab"]:not(:disabled)')];
  const i = tabs.indexOf(e.target as HTMLElement);
  if (i < 0 || tabs.length === 0) return;
  e.preventDefault();
  const j =
    e.key === 'Home'
      ? 0
      : e.key === 'End'
        ? tabs.length - 1
        : (i + (e.key === 'ArrowRight' ? 1 : -1) + tabs.length) % tabs.length;
  tabs[j]?.focus();
  tabs[j]?.click();
}
