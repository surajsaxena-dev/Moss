/**
 * The parts of Settings: a set of choices with a ring that moves to the
 * chosen one (240 ms), a choice of two words, a switch, the swatch of a color
 * theme or of the colors of the light, a sample of code in a theme, and the
 * small icons of the page.
 *
 * - The chosen option has the hue around it and a pick. The old choice of a
 *   change keeps a dashed ring until Settings closes.
 * - Pointing at an option (the pointer, or the focus of the keys) lifts it
 *   (120 ms) and shows it larger in the margin. The arrows move between the
 *   options of a set; Return or Space chooses.
 */
import {
  type CSSProperties,
  type KeyboardEvent,
  type ReactNode,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';
import { IDE_THEMES, type IdeThemeDef, type ThreadMode, threadTheme } from '../themes.ts';

// ---- Icons (a grid of 16) -------------------------------------------------------------------------------

const ICONS: Record<string, ReactNode> = {
  eye: (
    <>
      <path d="M1.8 8s2.3-4.2 6.2-4.2S14.2 8 14.2 8s-2.3 4.2-6.2 4.2S1.8 8 1.8 8z" />
      <circle cx="8" cy="8" r="1.8" />
    </>
  ),
  check: <path d="m3.6 8.4 2.9 2.9 5.9-6.6" />,
  undo: (
    <>
      <path d="M5.5 4 3 6.5 5.5 9" />
      <path d="M3 6.5h6.5a3.5 3.5 0 0 1 0 7H7" />
    </>
  ),
  sliders: (
    <>
      <path d="M2.5 5h11M2.5 11h11" />
      <circle cx="6" cy="5" r="1.7" fill="currentColor" />
      <circle cx="10.5" cy="11" r="1.7" fill="currentColor" />
    </>
  ),
  x: <path d="m4.5 4.5 7 7M11.5 4.5l-7 7" />,
};

export function SetIcon({
  name,
  size = 16,
  weight = 1.4,
}: {
  name: string;
  size?: number;
  weight?: number;
}) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth={weight}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
    >
      {ICONS[name]}
    </svg>
  );
}

/** Keys in a text, set as keys: "With no project. ⌘O ⌘L ⌘N in each." */
export function WithKeys({ text }: { text: string }) {
  const parts = text.split(/([⌃⌥⇧⌘]+[^\s,.]+)/);
  return (
    <>
      {parts.map((part, i) =>
        /^[⌃⌥⇧⌘]/.test(part) ? (
          // biome-ignore lint/suspicious/noArrayIndexKey: the parts of a fixed text keep their places
          <kbd key={i} className="tw-kbd mset-kbd">
            {part}
          </kbd>
        ) : (
          part
        ),
      )}
    </>
  );
}

// ---- A set of choices --------------------------------------------------------------------------------------

export interface ChoiceItem {
  id: string;
  name: string;
  /** What is in the frame: a drawing or a swatch. */
  content: ReactNode;
}

/** The box of an element in another, in pixels. */
function boxIn(el: HTMLElement, root: HTMLElement): { x: number; y: number; w: number; h: number } {
  const a = el.getBoundingClientRect();
  const b = root.getBoundingClientRect();
  return { x: a.left - b.left, y: a.top - b.top, w: a.width, h: a.height };
}

/**
 * A set of choices, as a group of radio buttons. The ring of the chosen one is
 * one element that moves to the new choice; the old choice of this visit keeps
 * a dashed ring.
 */
export function Choices({
  label,
  items,
  now,
  was,
  pointed,
  onPoint,
  onChoose,
  names = true,
  pick = 'lg',
  anchor = true,
  className = '',
  style,
  testId,
}: {
  label: string;
  items: readonly ChoiceItem[];
  now: string;
  /** The old choice of this visit, or undefined. */
  was?: string;
  /** The option that the pointer or the focus is on, or null. */
  pointed: string | null;
  onPoint: (id: string | null) => void;
  onChoose: (id: string) => void;
  /** The names under the options. */
  names?: boolean;
  /** The pick on the ring: large, small, or none (a swatch). */
  pick?: 'lg' | 'sm' | 'none';
  /** The pointed option is the start of the thread to the margin. */
  anchor?: boolean;
  className?: string;
  style?: CSSProperties;
  testId?: string;
}) {
  const box = useRef<HTMLDivElement | null>(null);
  const [ring, setRing] = useState<{ x: number; y: number; w: number; h: number } | null>(null);
  const [still, setStill] = useState(true);
  const placed = useRef<string | null>(null);

  // The ring goes to the frame of the chosen option: it slides on a new choice, and stands still
  // when the page changes its size.
  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    const place = (move: boolean) => {
      const on = el.querySelector<HTMLElement>('[aria-checked="true"] .mset-of');
      setStill(!move);
      setRing(on ? boxIn(on, el) : null);
    };
    place(placed.current !== null && placed.current !== now);
    placed.current = now;
    const r = new ResizeObserver(() => place(false));
    r.observe(el);
    return () => r.disconnect();
  }, [now]);

  const buttons = () => [
    ...(box.current?.querySelectorAll<HTMLButtonElement>('button[role="radio"]') ?? []),
  ];
  const onKey = (e: KeyboardEvent) => {
    const list = buttons();
    const at = list.indexOf(document.activeElement as HTMLButtonElement);
    if (at < 0) return;
    const step =
      e.key === 'ArrowRight' || e.key === 'ArrowDown'
        ? 1
        : e.key === 'ArrowLeft' || e.key === 'ArrowUp'
          ? -1
          : 0;
    let next = -1;
    if (step) next = (at + step + list.length) % list.length;
    else if (e.key === 'Home') next = 0;
    else if (e.key === 'End') next = list.length - 1;
    if (next < 0) return;
    e.preventDefault();
    list[next]?.focus();
  };

  const focusable = items.some((i) => i.id === now) ? now : items[0]?.id;
  return (
    <div
      ref={box}
      role="radiogroup"
      aria-label={label}
      className={`mset-choices ${className}`}
      style={style}
      onKeyDown={onKey}
      data-testid={testId}
    >
      {ring ? (
        <span
          className={`mset-ring ${still ? 'is-still' : ''}`}
          aria-hidden
          style={{
            transform: `translate(${ring.x}px, ${ring.y}px)`,
            width: ring.w,
            height: ring.h,
          }}
        >
          {pick === 'none' ? null : (
            <span key={now} className={`mset-pick is-${pick}`}>
              <SetIcon name="check" size={pick === 'lg' ? 10 : 8} weight={2.2} />
            </span>
          )}
        </span>
      ) : null}
      {items.map((item) => {
        const on = item.id === now;
        const pt = item.id === pointed;
        const old = was !== undefined && was !== now && item.id === was;
        return (
          // biome-ignore lint/a11y/useSemanticElements: a radio drawn as a picture; the arrows move between them
          <button
            key={item.id}
            type="button"
            role="radio"
            aria-checked={on}
            aria-label={names ? undefined : item.name}
            tabIndex={item.id === focusable ? 0 : -1}
            className={`mset-opt ${on ? 'is-on' : ''} ${pt ? 'is-pt' : ''} ${old ? 'is-was' : ''}`}
            onClick={() => onChoose(item.id)}
            onPointerEnter={() => onPoint(item.id)}
            onPointerLeave={() => onPoint(null)}
            onFocus={() => onPoint(item.id)}
            onBlur={() => onPoint(null)}
            title={names ? undefined : item.name}
            data-testid={testId ? `${testId}-${item.id}` : undefined}
          >
            <span className="mset-of" data-mset-from={pt && anchor ? '' : undefined}>
              {item.content}
            </span>
            {names ? <span className="mset-nm">{item.name}</span> : null}
          </button>
        );
      })}
    </div>
  );
}

// ---- Two words, and a switch ---------------------------------------------------------------------------------

/** A choice of two (or a few) words, with a dot on the chosen one. */
export function Words({
  label,
  items,
  now,
  was,
  onChoose,
  onPoint,
  pointed = null,
  testId,
}: {
  label: string;
  items: ReadonlyArray<{ id: string; name: string }>;
  now: string;
  was?: string;
  onChoose: (id: string) => void;
  onPoint?: (id: string | null) => void;
  pointed?: string | null;
  testId?: string;
}) {
  return (
    <div role="radiogroup" aria-label={label} className="mset-words" data-testid={testId}>
      {items.map((item) => {
        const on = item.id === now;
        const old = was !== undefined && was !== now && item.id === was;
        return (
          // biome-ignore lint/a11y/useSemanticElements: a choice of words, set as one control with a dot
          <button
            key={item.id}
            type="button"
            role="radio"
            aria-checked={on}
            className={`${on ? 'is-on' : ''} ${old ? 'is-was' : ''} ${pointed === item.id ? 'is-pt' : ''}`}
            onClick={() => onChoose(item.id)}
            onPointerEnter={onPoint ? () => onPoint(item.id) : undefined}
            onPointerLeave={onPoint ? () => onPoint(null) : undefined}
            onFocus={onPoint ? () => onPoint(item.id) : undefined}
            onBlur={onPoint ? () => onPoint(null) : undefined}
            data-mset-from={pointed === item.id ? '' : undefined}
            data-testid={testId ? `${testId}-${item.id}` : undefined}
          >
            {item.name}
          </button>
        );
      })}
    </div>
  );
}

/** A switch in the hue of its row. */
export function Switch({
  label,
  on,
  onChange,
  testId,
}: {
  label: string;
  on: boolean;
  onChange: (on: boolean) => void;
  testId?: string;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={on}
      aria-label={label}
      className={`mset-switch ${on ? 'is-on' : ''}`}
      onClick={() => onChange(!on)}
      data-testid={testId}
    />
  );
}

// ---- Swatches -----------------------------------------------------------------------------------------------

/** The theme of a color choice of an IDE in a finish ("auto": its Dark or Pastel). */
export function themeDefOf(ide: string, id: string, mode: ThreadMode): IdeThemeDef {
  const t = id === 'auto' ? threadTheme(ide, mode) : id;
  return (IDE_THEMES as Record<string, IdeThemeDef>)[t] ?? IDE_THEMES[threadTheme(ide, mode)];
}

function swatchParts(t: IdeThemeDef, w: number, h: number): ReactNode {
  const s = t.editor.syntax;
  const bar = Math.max(1.6, h * 0.1);
  return (
    <>
      <rect width={w} height={h} rx={Math.max(3, Math.round(w / 6))} fill={t.editor.bg} />
      <rect x={w * 0.18} y={h * 0.28} width={w * 0.22} height={bar} rx={1} fill={s.keyword} />
      <rect x={w * 0.46} y={h * 0.28} width={w * 0.34} height={bar} rx={1} fill={s.fn} />
      <rect x={w * 0.18} y={h * 0.48} width={w * 0.46} height={bar} rx={1} fill={s.string} />
      <rect x={w * 0.18} y={h * 0.68} width={w * 0.3} height={bar} rx={1} fill={s.comment} />
      <circle cx={w * 0.78} cy={h * 0.7} r={Math.max(1.4, w * 0.08)} fill={t.chrome.accent} />
    </>
  );
}

/**
 * The swatch of a color choice of an IDE: its surface, three words of code
 * and its accent. Auto is its Dark and its Pastel, cut on the diagonal.
 */
export function ThemeSwatch({
  ide,
  id,
  w = 18,
  h = 18,
}: {
  ide: string;
  id: string;
  w?: number;
  h?: number;
}) {
  const clip = `mset-sw-${ide}-${id}-${w}`;
  const r = Math.max(3, Math.round(w / 6));
  const one = id === 'auto' ? null : themeDefOf(ide, id, 'dark');
  const edge = one && !one.dark ? 'rgba(60, 50, 110, 0.22)' : 'rgba(255, 255, 255, 0.14)';
  return (
    <svg className="mset-tsw" width={w} height={h} viewBox={`0 0 ${w} ${h}`} aria-hidden>
      {one ? (
        swatchParts(one, w, h)
      ) : (
        <>
          <defs>
            <clipPath id={`${clip}-a`}>
              <path d={`M0 0 H${w} L0 ${h} Z`} />
            </clipPath>
            <clipPath id={`${clip}-b`}>
              <path d={`M${w} 0 V${h} H0 Z`} />
            </clipPath>
          </defs>
          <g clipPath={`url(#${clip}-a)`}>{swatchParts(themeDefOf(ide, 'auto', 'dark'), w, h)}</g>
          <g clipPath={`url(#${clip}-b)`}>{swatchParts(themeDefOf(ide, 'auto', 'pastel'), w, h)}</g>
        </>
      )}
      <rect x={0.5} y={0.5} width={w - 1} height={h - 1} rx={r - 0.5} fill="none" stroke={edge} />
    </svg>
  );
}

const ROOM_CORNERS = [
  ['soul', 'tl'],
  ['atman', 'tr'],
  ['zeal', 'br'],
  ['gusto', 'bl'],
] as const;

/**
 * The swatch of the colors of the light: a lit corner in the colors of a set
 * (moss-light.css gives them, in the finish), or a corner of each room for
 * By room.
 */
export function LightSwatch({ set }: { set: string }) {
  if (set === 'room')
    return (
      <span className="mset-lsw" aria-hidden>
        {ROOM_CORNERS.map(([room, at]) => (
          <span key={room} className={`moss-light mset-lglow set-${room} at-${at}`} />
        ))}
      </span>
    );
  return (
    <span className="mset-lsw" aria-hidden>
      <span className={`moss-light mset-lglow set-${set} at-tl is-one`} />
    </span>
  );
}

// ---- A sample of code in the colors of a theme -----------------------------------------------------------------

type Word = readonly [kind: '' | 'kw' | 'fn' | 'str' | 'num' | 'type' | 'com', text: string];

const SAMPLES: Record<string, { file: string; lines: ReadonlyArray<readonly Word[]> }> = {
  soul: {
    file: 'session.ts',
    lines: [
      [
        ['kw', 'export async function '],
        ['fn', 'verifyToken'],
        ['', '(token: '],
        ['type', 'string'],
        ['', ') {'],
      ],
      [
        ['', '  '],
        ['kw', 'const '],
        ['', 'claims = '],
        ['kw', 'await '],
        ['fn', 'verify'],
        ['', '(token, KEY);'],
      ],
      [
        ['', '  '],
        ['kw', 'if '],
        ['', '(!claims.sub) '],
        ['kw', 'throw new '],
        ['type', 'Error'],
        ['', '('],
        ['str', "'no subject'"],
        ['', ');'],
      ],
      [['com', '  // Keeps the scopes of the first token.']],
      [
        ['', '  '],
        ['kw', 'return '],
        ['', '{ user: claims.sub, ttl: '],
        ['num', '3600'],
        ['', ' };'],
      ],
      [['', '}']],
    ],
  },
  atman: {
    file: 'weekly.py',
    lines: [
      [
        ['kw', 'import '],
        ['', 'numpy '],
        ['kw', 'as '],
        ['', 'np'],
      ],
      [
        ['', 'orders = np.'],
        ['fn', 'array'],
        ['', '(['],
        ['num', '3'],
        ['', ', '],
        ['num', '5'],
        ['', ', '],
        ['num', '2'],
        ['', ', '],
        ['num', '8'],
        ['', '])'],
      ],
      [
        ['', 'weekly = np.'],
        ['fn', 'cumsum'],
        ['', '(orders)'],
      ],
      [['com', '# The week that grew most']],
      [
        ['', 'best = '],
        ['type', 'int'],
        ['', '(np.'],
        ['fn', 'argmax'],
        ['', '(weekly))'],
      ],
      [
        ['fn', 'print'],
        ['', '('],
        ['str', 'f"Best week: {best}"'],
        ['', ')'],
      ],
    ],
  },
  zeal: {
    file: 'orders.ipynb',
    lines: [
      [
        ['', 'daily = orders.'],
        ['fn', 'groupby'],
        ['', '('],
        ['str', '"day"'],
        ['', ')['],
        ['str', '"total"'],
        ['', '].'],
        ['fn', 'sum'],
        ['', '()'],
      ],
      [
        ['', 'weekly = daily.'],
        ['fn', 'resample'],
        ['', '('],
        ['str', '"W"'],
        ['', ').'],
        ['fn', 'sum'],
        ['', '()'],
      ],
      [
        ['', 'growth = weekly.'],
        ['fn', 'pct_change'],
        ['', '().'],
        ['fn', 'fillna'],
        ['', '('],
        ['num', '0'],
        ['', ')'],
      ],
      [['com', '# The week that grew most']],
      [
        ['fn', 'print'],
        ['', '('],
        ['str', 'f"Best week: {growth.idxmax()}"'],
        ['', ')'],
      ],
    ],
  },
  gusto: {
    file: 'InvoiceService.java',
    lines: [
      [
        ['kw', 'public final class '],
        ['type', 'InvoiceService'],
        ['', ' {'],
      ],
      [
        ['', '  '],
        ['kw', 'private final '],
        ['type', 'TaxTable'],
        ['', ' taxes;'],
      ],
      [['com', '  /** Makes the invoices of one order. */']],
      [
        ['', '  '],
        ['kw', 'public '],
        ['type', 'Invoice'],
        ['', ' '],
        ['fn', 'create'],
        ['', '('],
        ['type', 'Order'],
        ['', ' order) {'],
      ],
      [
        ['', '    '],
        ['kw', 'long '],
        ['', 'net = order.'],
        ['fn', 'total'],
        ['', '() - '],
        ['num', '120'],
        ['', ';'],
      ],
      [['', '  }']],
    ],
  },
};

/** A sample of code of an IDE in the colors of a theme: the line numbers and the line of the caret. */
export function Sample({ ide, theme }: { ide: string; theme: IdeThemeDef }) {
  const sample = SAMPLES[ide] ?? (SAMPLES.soul as (typeof SAMPLES)[string]);
  const s = theme.editor.syntax;
  const color: Record<Word[0], string> = {
    '': theme.editor.ink,
    kw: s.keyword,
    fn: s.fn,
    str: s.string,
    num: s.number,
    type: s.type,
    com: s.comment,
  };
  const vars = {
    background: theme.editor.bg,
    color: theme.editor.ink,
    '--sp-n': theme.editor.gutterInk,
    '--sp-acc': theme.chrome.accent,
    '--sp-bed': theme.chrome.bedrock,
    '--sp-cur': theme.dark ? 'rgba(255, 255, 255, 0.045)' : 'rgba(0, 0, 0, 0.035)',
  } as CSSProperties;
  return (
    <figure className="mset-sample" style={vars} aria-label={`A sample of code in ${theme.label}`}>
      <div className="mset-sample-bar">
        <i />
        <i />
        <i />
        <span className="mset-sample-tab">
          <b />
          {sample.file}
        </span>
      </div>
      <div className="mset-sample-body">
        {sample.lines.map((line, i) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: the lines of a fixed sample keep their places
          <div key={i} className={`mset-sample-line ${i === 1 ? 'is-caret' : ''}`}>
            <span className="mset-sample-n">{i + 1}</span>
            <span>
              {line.map(([k, text], j) => (
                // biome-ignore lint/suspicious/noArrayIndexKey: the words of a fixed line keep their places
                <span key={j} style={{ color: color[k] }}>
                  {text}
                </span>
              ))}
            </span>
          </div>
        ))}
      </div>
    </figure>
  );
}
