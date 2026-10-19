/**
 * The drawings of Settings: each option of Moss as a small line drawing, from
 * the mockups of each choice. One viewBox (160 × 100, a window), hairlines that
 * stay 1 px at any size; a large drawing (`big`) adds the finer parts.
 *
 * They are React SVG elements (no markup in strings). Their colors are CSS
 * classes (moss-settings.css): the inks of the drawing in the finish, the hue
 * of the option (--hue), the hues of the IDEs (--mset-<ide>), and the colors
 * of the light from moss-light.css (the classes "moss-light set-<set>").
 * Only the drawings of the finish have literal colors: the finish itself, from
 * the themes of Moss Home.
 */
import { Fragment, type ReactNode, useId } from 'react';
import { IDE_THEMES } from '../themes.ts';

const IDE_ORDER = ['soul', 'atman', 'zeal', 'gusto'] as const;
const NS = 'non-scaling-stroke';

/** A pen: it adds the parts of a drawing, each with its key. */
class Pen {
  readonly out: ReactNode[] = [];
  private k = 0;
  private n = 0;

  readonly big: boolean;
  private readonly uid: string;

  constructor(big: boolean, uid: string) {
    this.big = big;
    this.uid = uid;
  }

  /** An id for a gradient or a clip, unique on the page. */
  id(p: string): string {
    return `${this.uid}-${p}${this.n++}`;
  }

  rect(x: number, y: number, w: number, h: number, rx: number, cls: string): this {
    this.out.push(
      <rect
        key={this.k++}
        className={cls}
        x={x}
        y={y}
        width={w}
        height={h}
        rx={rx}
        vectorEffect={NS}
      />,
    );
    return this;
  }

  line(x1: number, y1: number, x2: number, y2: number, cls: string): this {
    this.out.push(
      <line key={this.k++} className={cls} x1={x1} y1={y1} x2={x2} y2={y2} vectorEffect={NS} />,
    );
    return this;
  }

  h(x: number, y: number, len: number, cls = 'l'): this {
    return this.line(x, y, x + len, y, cls);
  }

  v(x: number, y: number, len: number, cls = 'l'): this {
    return this.line(x, y, x, y + len, cls);
  }

  circle(cx: number, cy: number, r: number, cls: string): this {
    this.out.push(
      <circle key={this.k++} className={cls} cx={cx} cy={cy} r={r} vectorEffect={NS} />,
    );
    return this;
  }

  path(d: string, cls: string): this {
    this.out.push(<path key={this.k++} className={cls} d={d} vectorEffect={NS} />);
    return this;
  }

  /** Any other part (a gradient, a clip, a group). */
  add(node: ReactNode): this {
    this.out.push(<Fragment key={this.k++}>{node}</Fragment>);
    return this;
  }
}

/** The window: its frame, the top bar and the rail. */
function win(p: Pen, { rail = true } = {}): void {
  p.rect(0.5, 0.5, 159, 99, 6, 'wf').h(0.5, 11, 159, 'q');
  if (p.big) p.circle(6, 5.8, 1.3, 'f').circle(10.2, 5.8, 1.3, 'f').circle(14.4, 5.8, 1.3, 'f');
  if (rail) p.rect(60, 3.4, 40, 4.8, 2.4, 'f');
}

const LENS = [0.62, 0.45, 0.78, 0.36, 0.7, 0.52, 0.84, 0.4, 0.66, 0.3, 0.58, 0.74];

/** Faint lines of code in a box. */
function codeLines(
  p: Pen,
  x: number,
  y: number,
  w: number,
  h: number,
  step = 6,
  { dim = false, hue = -1 } = {},
): void {
  for (let i = 0, yy = y; yy <= y + h; i++, yy += step)
    p.h(
      x,
      yy,
      Math.round(w * (LENS[i % LENS.length] as number)),
      i === hue ? 'h' : dim ? 'l dim' : 'l',
    );
}

// ---- Start screens --------------------------------------------------------------------------------

function sentence(p: Pen): void {
  win(p);
  p.h(30, 23, 16, 'l');
  p.rect(30, 27.5, 40, 5, 2, 't').h(30, 34.5, 40, 'q').rect(73, 28, 6.5, 4.2, 1.3, 'q');
  p.rect(83, 27.5, 44, 5, 2, 't').h(83, 34.5, 44, 'q');
  p.rect(30, 39.5, 8, 5, 2, 't dim').rect(41, 39.5, 30, 5, 2, 't').h(41, 46.5, 30, 'q');
  p.rect(74, 40, 6.5, 4.2, 1.3, 'q');
  if (p.big) p.circle(31.5, 53, 1, 'f').h(34, 53, 26, 'l');
  p.h(30, 59, 100, 'q');
  IDE_ORDER.forEach((ide, i) => {
    const y = 65 + i * 7.5;
    p.circle(32, y, 1.6, 'q')
      .h(37, y, [10, 26, 15, 17][i] as number, 'l2')
      .h(70, y, 12, 'l');
    if (p.big) p.h(92, y, 10, 'l');
    p.h(110, y, 8, `s-${ide}`).h(124, y, 6, 'l');
  });
}

function threads(p: Pen): void {
  win(p);
  p.h(8, 21, 12, 'l').h(44, 21, 8, 'l').h(64, 21, 14, 'l');
  const pats = [
    [1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1],
    [3, 2, 2, 1, 0, 2, 2, 1, 0, 2, 2, 2],
    [0, 1, 2, 0, 0, 1, 3, 2, 0, 1, 2, 0],
    [4, 5, 3, 4, 5, 3, 4, 2, 1, 0, 0, 0],
  ];
  IDE_ORDER.forEach((ide, i) => {
    const y = 31 + i * 13.5;
    p.line(0.5, y, 54.6, y, `s-${ide} thin`);
    (pats[i] as number[]).forEach((c, k) => {
      if (c) p.circle(5 + k * 4.2, y, Number((0.7 + 0.22 * c).toFixed(2)), `k-${ide}`);
    });
    p.circle(57.2, y, 2.4, `r-${ide}`);
    p.rect(64, y - 2.6, [16, 46, 26, 28][i] as number, 4.6, 2, 't').h(
      64,
      y + 5,
      p.big ? 52 : 38,
      'l',
    );
    p.rect(141, y - 1.8, 12, 3.6, 1.8, `k-${ide} soft`);
  });
  p.line(0.5, 87, 54.6, 87, 'q dash').circle(57.2, 87, 2.4, 'q dash');
  p.rect(64, 85.2, 18, 3.6, 1.6, 't dim').rect(86, 85.2, 26, 3.6, 1.6, 't dim');
  p.rect(116, 85.2, 20, 3.6, 1.6, 't dim');
}

function ledger(p: Pen): void {
  win(p);
  p.h(22, 19.5, 14, 'l').h(124, 19.5, 14, 'l').h(20, 24, 120, 'q2');
  if (p.big) for (const x of [26, 40, 78, 100, 118]) p.h(x, 28, 6, 'l');
  IDE_ORDER.forEach((ide, i) => {
    const y = 31 + i * 9.5;
    const m = y + 4.75;
    p.circle(26, m, 1.6, 'q').rect(34, m - 1.9, [10, 32, 18, 20][i] as number, 3.8, 1.6, 't');
    p.h(78, m, 10, 'l')
      .h(100, m, 8, 'l')
      .h(120, m, 9, `s-${ide}`)
      .h(20, y + 9.5, 120, 'q');
  });
  p.circle(26, 74.75, 1.6, 'q dash').v(34.5, 72.5, 4.5, 'h').h(37, 74.75, 46, 'l');
  p.h(20, 80, 120, 'q2').h(20, 82.2, 120, 'q2');
  p.rect(20, 87, 22, 6, 2, 'q').rect(45, 87, 30, 6, 2, 'q').rect(78, 87, 24, 6, 2, 'q');
}

// ---- Home layouts -----------------------------------------------------------------------------------

function stagePlate(p: Pen): void {
  p.rect(5, 15, 58, 46, 3, 'p').rect(9, 19, 26, 18, 1.4, 'qp').rect(38, 19, 21, 9, 1.4, 'qp');
  p.rect(38, 30, 21, 7, 1.4, 'qp');
  if (p.big) p.path('M12 33 L18 27 L23 29 L31 22', 'lp');
  p.rect(9, 41.5, 22, 3.6, 1.5, 'hf').h(9, 48, 36, 'lp').rect(9, 52.5, 50, 5, 2, 'hf');
}

function stageOthers(p: Pen): void {
  p.rect(5, 64, 58, 16, 3, 'qf');
  for (const y of [69.3, 75])
    p.circle(9.5, y, 1.2, 'f')
      .h(13, y, 22, 'l')
      .rect(50, y - 1.5, 9, 3, 1.4, 'q');
}

function toolsRow(p: Pen, y = 84): void {
  for (let i = 0; i < 8; i++)
    p.rect(5 + i * 15.3, y, 13.3, 11.5, 2, 'qf').h(8 + i * 15.3, y + 4.5, 6, 'l');
  p.rect(128, y, 27, 11.5, 2, 'qf');
}

function stageTop(p: Pen): void {
  p.rect(67, 15, 88, 10, 2, 'qf');
  for (const x of [89, 111, 133]) p.v(x, 17, 6, 'q');
  for (const x of [70, 92, 114, 136]) p.h(x, 20, 10, 'l2');
  p.rect(67, 28, 88, 52, 2, 'qf').h(71, 32, 14, 'l').rect(69, 35, 84, 42, 2, 'env');
}

const STAGE_ROWS = [12, 15, 13, 10, 16, 18, 14, 11];

function stage(p: Pen): void {
  win(p);
  stagePlate(p);
  stageOthers(p);
  stageTop(p);
  for (let i = 0; i < 8; i++) {
    const y = 39 + i * 5;
    p.circle(72.5, y, 0.9, 'f')
      .h(76, y, STAGE_ROWS[i] as number, 'l2')
      .h(100, y, 10, 'l');
    p.h(122, y, 6, 'l').h(136, y, 13, 'l');
  }
  toolsRow(p);
}

function stageWoven(p: Pen): void {
  win(p);
  stagePlate(p);
  stageOthers(p);
  stageTop(p);
  const weeks = [
    [0, 0, 0, 0, 0, 2, 3, 1, 0, 1, 2, 1],
    [2, 3, 1, 0, 0, 0, 0, 0, 0, 0, 1, 0],
    [0, 1, 0, 0, 0, 0, 1, 0, 0, 2, 1, 1],
    [1, 0, 0, 0, 0, 0, 0, 0, 0, 1, 0, 0],
    [3, 2, 2, 1, 0, 0, 0, 0, 0, 0, 0, 1],
    [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0],
    [0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 0, 1],
    [0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 0],
  ];
  for (let k = 0; k < 12; k++) p.v(95.5 + k * 4.9, 36.5, 39, 'warp');
  weeks.forEach((w, i) => {
    const y = 39 + i * 5;
    p.circle(72.5, y, 0.9, 'f').h(76, y, STAGE_ROWS[i] as number, 'l2');
    w.forEach((c, k) => {
      if (c) p.rect(93.6 + k * 4.9, y - 1.5, 3.8, 3, 0.8, `hf a${Math.min(c, 3)}`);
    });
  });
  toolsRow(p);
}

function weave(p: Pen): void {
  win(p);
  p.rect(5, 15, 112, 22, 3, 'p')
    .rect(8.5, 18.5, 20, 15, 1.4, 'qp')
    .rect(32, 19, 18, 3.6, 1.5, 'hf');
  p.h(32, 25, 42, 'lp');
  for (let i = 0; i < 4; i++) p.rect(32 + i * 12, 29, 10, 3.4, 1.4, 'qp');
  p.rect(92, 28, 22, 6, 2, 'hf').rect(120, 15, 35, 22, 3, 'qf');
  for (const y of [21, 26.5, 32]) p.circle(124, y, 1.2, 'f').h(127.5, y, 18, 'l');
  p.rect(5, 40, 112, 42, 3, 'qf').rect(7, 43, 92, 37, 2, 'env');
  const act = [
    [0, 1, 0, 1, 0, 0, 1, 0],
    [1, 1, 0, 0, 1, 0, 0, 1],
    [0, 1, 1, 0, 0, 1, 0, 0],
    [0, 0, 1, 0, 1, 0, 0, 0],
    [1, 0, 0, 1, 0, 0, 1, 1],
    [0, 1, 0, 0, 0, 1, 1, 0],
  ];
  for (let j = 0; j < 9; j++) {
    const x = 13 + j * 10.2;
    p.v(x, 48, 30, 'warp-h').circle(x, 47, 1.5, 'k');
    act.forEach((row, r) => {
      if (row[j % 8]) p.rect(x - 2.3, 51 + r * 4.6, 4.6, 1.9, 0.9, 'hf');
    });
  }
  p.rect(103, 46, 11, 33, 1.5, 'hatch').rect(120, 40, 35, 42, 3, 'qf');
  for (const y of [46, 51, 56]) p.h(124, y, 14, 'l2').h(141, y, 10, 'l');
  p.h(124, 64, 8, 'l').h(124, 69, 20, 'l2').h(124, 75, 12, 'l');
  toolsRow(p, 85);
}

function margin(p: Pen): void {
  win(p);
  p.rect(30, 15.5, 100, 13, 3, 'layer').v(30.6, 18.5, 7, 'h2');
  p.h(34.5, 22, 7, 'l').rect(45, 20, 4, 4, 1, 'hf').rect(51, 19.8, 14, 4.4, 1.5, 't');
  p.h(68, 22, p.big ? 36 : 30, 'l2').rect(113, 19.2, 14, 5.6, 2, 'q');
  p.h(34, 33, 9, 'l').h(46, 33, 30, 'l').h(34, 38.5, 92, 'q');
  for (const [a, b] of [
    [34, 42],
    [58, 66],
    [78, 86],
    [100, 110],
  ] as const)
    p.h(a, 43.5, 6, 'l').h(b, 43.5, 9, 'l2');
  p.h(34, 48.5, 92, 'q').h(34, 53, 20, 'l');
  p.rect(32, 56.5, 96, 25, 2, 'env').rect(35.5, 55, 22, 3, 1, 'hf');
  for (let i = 0; i < 6; i++) {
    const y = 60.5 + i * 3.6;
    p.circle(36, y, 0.75, 'f')
      .h(39, y, [10, 12, 13, 9, 14, 11][i] as number, 'l2')
      .h(64, y, 9, 'l');
    p.h(106, y, 5, 'l').h(116, y, 9, 'l');
  }
  p.rect(32, 84, 96, 4, 1, 'hatch').h(34, 91.5, 92, 'q').h(34, 95.5, 7, 'l');
  for (let i = 0; i < 6; i++) p.h(45 + i * 12, 95.5, 8, 'l2');
}

// ---- The switcher (⌃⌘M) -------------------------------------------------------------------------------

function shuttle(p: Pen): void {
  win(p);
  codeLines(p, 14, 19, 70, 76, 6.5, { dim: true });
  [36, 66, 96, 126].forEach((x, i) => {
    const ide = IDE_ORDER[i] as string;
    p.v(x, 11.5, 87.5, `s-${ide} ${i === 2 ? 'strong' : 'faint'}`);
    p.rect(x - 9, 31, 18, 6, 3, i === 2 ? `k-${ide}` : `chip-${ide}`);
  });
  p.path('M36 59.5 H70', 's-zeal dash');
  p.rect(70, 54, 38, 11, 5.5, 'pill-zeal')
    .circle(76.5, 59.5, 2.6, 'k-zeal')
    .h(81.5, 59.5, 18, 'l2');
  p.rect(62, 76, 36, 6, 3, 'qf');
}

function beadPull(p: Pen): void {
  win(p);
  codeLines(p, 14, 19, 70, 76, 6.5, { dim: true });
  p.h(0.5, 54, 159, 'q2');
  p.circle(80, 54, 12, 'halo-zeal').circle(80, 54, 7, 'k-zeal').circle(44, 54, 3.4, 'k-atman');
  p.circle(116, 54, 3.4, 'k-gusto')
    .circle(144, 54, 3.4, 'k-soul')
    .circle(18, 54, 3.4, 'k-soul faint');
  p.rect(69, 29, 22, 4.6, 2, 't').h(68, 37, 24, 's-zeal');
  p.v(80, 61, 7, 's-zeal').rect(64, 68, 32, 14, 3, 'qf').h(68, 73, 18, 'l2').h(68, 77.5, 12, 'l');
}

function railBreath(p: Pen): void {
  win(p, { rail: false });
  p.rect(1, 11.5, 158, 88, 5, 'wash-zeal');
  codeLines(p, 14, 22, 120, 72, 6.5, { dim: true });
  p.rect(36, 2, 88, 8.4, 4.2, 'qf');
  for (let i = 0; i < 5; i++) p.rect(38 + i * 17, 3.3, 16, 5.8, 2.9, i === 3 ? 'k-zeal' : 'f');
  p.v(97, 9.2, 6, 's-zeal').rect(81, 15.2, 34, 12, 3, 'qf').h(85, 20, 18, 'l2').h(85, 24, 12, 'l');
}

// ---- The light of a change of room --------------------------------------------------------------------

/** The panels of a room under the light. */
function roomPanels(p: Pen): void {
  p.rect(6, 16, 38, 78, 2, 'qf glass')
    .rect(48, 16, 106, 52, 2, 'qf glass')
    .rect(48, 72, 106, 22, 2, 'qf glass');
  for (let i = 0; i < 8; i++)
    p.h(10, 22 + i * 8, [20, 16, 24, 14, 22, 18, 12, 20][i] as number, 'l');
  codeLines(p, 53, 22, 80, 40, 6);
  codeLines(p, 53, 78, 60, 10, 6);
}

/** The options of a drawing: the colors of the light (a set of moss-light.css) and the room. */
export interface FigOptions {
  /** The color set: "room" (each room its own) or a named set. */
  lightSet?: string;
  /** The room whose light shows (By room): an IDE id. */
  lightRoom?: string;
  /** The rail with the room of Pulse, or without it. */
  on?: boolean;
}

/** The set of the colors of a light in a room: its own set (By room), or the named set. */
function setIn(o: FigOptions, room: string): string {
  return !o.lightSet || o.lightSet === 'room' ? room : o.lightSet;
}

/** A radial light from (cx, cy) in the colors of a set, in its own group (the set gives the colors). */
function glow(
  p: Pen,
  set: string,
  cx: number,
  cy: number,
  r: number,
  stops: ReadonlyArray<readonly [number, string, number]>,
): void {
  const id = p.id('g');
  p.add(
    <g className={`moss-light set-${set}`}>
      <defs>
        <radialGradient id={id} gradientUnits="userSpaceOnUse" cx={cx} cy={cy} r={r}>
          {stops.map(([at, c, o]) => (
            <stop key={`${at}${c}`} offset={at} className={c} stopOpacity={o} />
          ))}
        </radialGradient>
      </defs>
      <rect x={0.5} y={0.5} width={159} height={99} rx={6} fill={`url(#${id})`} className="glow" />
    </g>,
  );
}

function lamp(p: Pen, o: FigOptions): void {
  win(p);
  glow(p, setIn(o, o.lightRoom ?? 'soul'), 0, 0, 118, [
    [0, 'c1', 0.95],
    [0.3, 'c2', 0.6],
    [0.62, 'c3', 0.22],
    [1, 'c4', 0],
  ]);
  roomPanels(p);
}

function bevel(p: Pen, o: FigOptions): void {
  win(p);
  roomPanels(p);
  const set = setIn(o, o.lightRoom ?? 'soul');
  const a = p.id('ba');
  const b = p.id('bb');
  const clip = p.id('bc');
  p.add(
    <g className={`moss-light set-${set}`}>
      <defs>
        <radialGradient id={a} gradientUnits="userSpaceOnUse" cx={0} cy={0} r={120}>
          <stop offset={0} className="c1 is-edge" />
          <stop offset={0.38} className="c2 is-edge" />
          <stop offset={0.8} className="c3 is-edge" stopOpacity={0.5} />
          <stop offset={1} className="c4 is-edge" stopOpacity={0} />
        </radialGradient>
        <radialGradient id={b} gradientUnits="userSpaceOnUse" cx={0} cy={0} r={104}>
          <stop offset={0} className="c1" stopOpacity={0.55} />
          <stop offset={0.5} className="c2" stopOpacity={0.22} />
          <stop offset={1} className="c3" stopOpacity={0} />
        </radialGradient>
        <clipPath id={clip}>
          <rect x={0.5} y={0.5} width={159} height={99} rx={6} />
        </clipPath>
      </defs>
      <g clipPath={`url(#${clip})`}>
        <path
          d="M6.5 0.5 H159.5 M0.5 6.5 V99.5"
          stroke={`url(#${b})`}
          strokeWidth={9}
          fill="none"
          className="glow"
        />
        <path
          d="M1.4 99.5 V7 Q1.4 1.4 7 1.4 H159.5"
          stroke={`url(#${a})`}
          strokeWidth={p.big ? 2.6 : 2}
          fill="none"
          vectorEffect={NS}
        />
      </g>
    </g>,
  );
}

const CORNER_AT: Record<string, readonly [number, number]> = {
  soul: [0, 0],
  atman: [160, 0],
  zeal: [160, 100],
  gusto: [0, 100],
};

const CORNER_LINE: Record<string, string> = {
  soul: 'M1 13 V6.5 Q1 1 6.5 1 H13',
  atman: 'M147 1 H153.5 Q159 1 159 6.5 V13',
  zeal: 'M159 87 V93.5 Q159 99 153.5 99 H147',
  gusto: 'M13 99 H6.5 Q1 99 1 93.5 V87',
};

function corners(p: Pen, o: FigOptions): void {
  const lit = o.lightRoom ?? 'soul';
  win(p);
  for (const ide of IDE_ORDER) {
    const on = ide === lit;
    const [cx, cy] = CORNER_AT[ide] as readonly [number, number];
    glow(p, setIn(o, ide), cx, cy, on ? 92 : 46, [
      [0, 'c1', on ? 0.92 : 0.5],
      [0.4, 'c2', on ? 0.45 : 0.18],
      [1, 'c3', 0],
    ]);
  }
  roomPanels(p);
  // The edge of each corner, in the colors of its set.
  for (const ide of IDE_ORDER)
    p.add(
      <g className={`moss-light set-${setIn(o, ide)}`}>
        <path
          d={CORNER_LINE[ide] as string}
          className={`edge ${ide === lit ? 'strong' : 'faint'}`}
          vectorEffect={NS}
        />
      </g>,
    );
}

// ---- The finish (the colors of the finish itself: the themes of Moss Home) ------------------------------

const HOME_DARK = IDE_THEMES['home-dark'].chrome;
const HOME_PASTEL = IDE_THEMES['home-pastel'].chrome;
type Chrome = typeof HOME_DARK;

function finishWin(p: Pen, c: Chrome): ReactNode {
  const lines: ReactNode[] = [];
  for (let i = 0; i < 8; i++)
    lines.push(
      <line
        key={`a${i}`}
        x1={10}
        y1={22 + i * 8}
        x2={10 + ([20, 16, 24, 14, 22, 18, 12, 20][i] as number)}
        y2={22 + i * 8}
        stroke={i === 2 ? c.accent : c.ink2}
        strokeOpacity={i === 2 ? 1 : 0.5}
        vectorEffect={NS}
      />,
    );
  for (let i = 0; i < 7; i++)
    lines.push(
      <line
        key={`b${i}`}
        x1={53}
        y1={22 + i * 6.4}
        x2={53 + ([50, 36, 62, 28, 56, 44, 66][i] as number)}
        y2={22 + i * 6.4}
        stroke={c.ink2}
        strokeOpacity={0.45}
        vectorEffect={NS}
      />,
    );
  return (
    <>
      <rect
        x={0.5}
        y={0.5}
        width={159}
        height={99}
        rx={6}
        fill={c.bedrock}
        stroke={c.line2}
        vectorEffect={NS}
      />
      <line x1={0.5} y1={11} x2={159.5} y2={11} stroke={c.line2} vectorEffect={NS} />
      <rect x={60} y={3.4} width={40} height={4.8} rx={2.4} fill={c.accent} opacity={0.9} />
      {p.big
        ? [6, 10.2, 14.4].map((x) => (
            <circle key={x} cx={x} cy={5.8} r={1.3} fill={c.ink2} opacity={0.45} />
          ))
        : null}
      <rect
        x={6}
        y={16}
        width={38}
        height={78}
        rx={2}
        fill={c.surface}
        stroke={c.line2}
        vectorEffect={NS}
      />
      <rect
        x={48}
        y={16}
        width={106}
        height={52}
        rx={2}
        fill={c.surface}
        stroke={c.line2}
        vectorEffect={NS}
      />
      <rect
        x={48}
        y={72}
        width={106}
        height={22}
        rx={2}
        fill={c.surface}
        stroke={c.line2}
        vectorEffect={NS}
      />
      {lines}
    </>
  );
}

function finishDark(p: Pen): void {
  p.add(finishWin(p, HOME_DARK));
}

function finishPastel(p: Pen): void {
  p.add(finishWin(p, HOME_PASTEL));
}

function finishSystem(p: Pen): void {
  const a = p.id('fa');
  const b = p.id('fb');
  p.add(
    <>
      <defs>
        <clipPath id={a}>
          <path d="M0 0 H160 L0 100 Z" />
        </clipPath>
        <clipPath id={b}>
          <path d="M160 0 V100 H0 Z" />
        </clipPath>
      </defs>
      <g clipPath={`url(#${a})`}>{finishWin(p, HOME_DARK)}</g>
      <g clipPath={`url(#${b})`}>{finishWin(p, HOME_PASTEL)}</g>
      <path
        d="M160 0 L0 100"
        stroke={HOME_DARK.accent}
        strokeOpacity={0.55}
        fill="none"
        vectorEffect={NS}
      />
    </>,
  );
}

// ---- The looks of the code IDEs -----------------------------------------------------------------------

function threadwork(p: Pen): void {
  win(p);
  p.rect(4, 15, 6, 80, 2, 'qf')
    .circle(7, 21, 1.1, 'k')
    .circle(7, 27, 1.1, 'f')
    .circle(7, 33, 1.1, 'f');
  p.rect(13, 15, 32, 80, 2, 'qf');
  for (let i = 0; i < 10; i++)
    p.h(17, 21 + i * 7, [16, 12, 20, 14, 18, 11, 15, 19, 13, 17][i] as number, i === 3 ? 'h' : 'l');
  p.rect(48, 15, 72, 56, 2, 'qf');
  codeLines(p, 53, 21, 58, 45, 5.5, { hue: 3 });
  p.rect(123, 15, 33, 80, 2, 'qf');
  for (let i = 0; i < 3; i++)
    p.rect(126, 19 + i * 12, 27, 9, 1.5, i === 0 ? 'p' : 'qp')
      .circle(129.6, 23.5 + i * 12, 1.9, 'k')
      .h(133.5, 23.5 + i * 12, 15, 'l');
  p.rect(48, 74, 72, 21, 2, 'qf');
  codeLines(p, 53, 79, 50, 12, 6);
  p.path('M95 37.5 H114 Q118 37.5 118 33.5 V27.5 Q118 23.5 122 23.5 H126', 'h');
  p.circle(95, 37.5, 1.8, 'r').circle(126, 23.5, 1.3, 'k');
}

function tide(p: Pen): void {
  win(p);
  codeLines(p, 20, 25, 120, 60, 5.4, { hue: 5 });
  p.rect(46, 14.5, 68, 7, 3.5, 'float').h(52, 18, 30, 'l2');
  p.rect(5, 30, 6.5, 36, 3, 'float')
    .circle(8.2, 36, 1.1, 'k')
    .circle(8.2, 42, 1.1, 'f')
    .circle(8.2, 48, 1.1, 'f');
  p.rect(34, 89, 92, 7.5, 3.75, 'float');
  for (let i = 0; i < 4; i++) p.rect(37 + i * 15, 90.8, 12, 4, 2, i === 0 ? 'hf' : 'f');
  p.rect(78, 52, 11, 4.2, 1.6, 'hf');
}

function strata(p: Pen): void {
  win(p);
  p.rect(36, 23, 114, 66, 3, 'qf back');
  codeLines(p, 70, 30, 70, 54, 6, { dim: true });
  p.rect(9, 16, 52, 75, 3, 'slab')
    .h(13, 21.5, 18, 'l2')
    .rect(13, 25, 44, 11, 2, 'q')
    .h(16, 29, 26, 'l');
  p.rect(40, 38.5, 17, 5, 2, 'hf');
  for (let i = 0; i < 6; i++)
    p.circle(15, 50 + i * 6.5, 1, 'f').h(
      18.5,
      50 + i * 6.5,
      [20, 26, 16, 22, 18, 24][i] as number,
      i === 1 ? 'h' : 'l',
    );
  p.rect(1.8, 19, 4, 8, 1.6, 'qf').rect(1.8, 29, 4, 8, 1.6, 'hf').rect(1.8, 39, 4, 8, 1.6, 'qf');
  p.rect(40, 93.5, 15, 4.5, 1.6, 'qf')
    .rect(57, 93.5, 15, 4.5, 1.6, 'qf')
    .rect(74, 93.5, 15, 4.5, 1.6, 'qf');
}

function constellation(p: Pen): void {
  win(p);
  p.h(40, 17, 72, 'q');
  for (let i = 0; i < 6; i++) p.circle(40 + i * 14, 17, i === 5 ? 2 : 1.5, i === 5 ? 'k' : 'f');
  p.rect(5, 23, 28, 72, 2, 'qf');
  for (let i = 0; i < 9; i++)
    p.h(9, 29 + i * 7, [14, 18, 12, 16, 10, 15, 17, 11, 13][i] as number, i % 3 === 0 ? 'h' : 'l');
  p.rect(36, 23, 119, 72, 2, 'qf');
  codeLines(p, 41, 29, 60, 60, 6, { hue: 6 });
  p.rect(107, 27, 45, 38, 3, 'qf2').circle(129.5, 46, 12, 'q');
  (
    [
      [121, 36],
      [142, 40.5],
      [140, 55],
      [120, 56],
    ] as const
  ).forEach(([x, y], i) => {
    p.line(129.5, 46, x, y, i === 3 ? 'h dash' : 'h').circle(x, y, 1.6, 'r');
  });
  p.circle(129.5, 46, 2.7, 'k');
}

// ---- The looks of the notebook (Zeal) -------------------------------------------------------------------

function nbThreadwork(p: Pen): void {
  win(p);
  p.rect(5, 15, 24, 80, 2, 'qf');
  for (let i = 0; i < 5; i++)
    p.circle(9, 22 + i * 7, 1.1, i === 1 ? 'k' : 'q').h(
      12.5,
      22 + i * 7,
      [10, 12, 8, 11, 9][i] as number,
      'l',
    );
  p.rect(36, 16, 94, 21, 2, 'qf');
  codeLines(p, 41, 22, 60, 10, 5);
  p.rect(36, 41, 94, 27, 2, 'p');
  codeLines(p, 41, 47, 70, 15, 5, { hue: 1 });
  p.rect(36, 72, 94, 23, 2, 'qf hatchbox');
  codeLines(p, 41, 78, 50, 10, 5, { dim: true });
  p.circle(32.5, 26.5, 2.2, 'k').circle(32.5, 54.5, 2.2, 'k').circle(32.5, 83.5, 2.2, 'r');
  p.path('M32.5 29 V52', 'h').path('M32.5 57 V81', 'h dash');
  p.rect(134, 16, 22, 79, 2, 'qf');
  for (let i = 0; i < 5; i++)
    p.h(137, 23 + i * 7, 9, i === 1 ? 'h' : 'l').h(149, 23 + i * 7, 4, 'l');
}

function folio(p: Pen): void {
  win(p);
  p.rect(5, 15, 26, 33, 2, 'qf');
  for (let i = 0; i < 4; i++)
    p.h(9, 22 + i * 6.5, [14, 10, 16, 12][i] as number, i === 0 ? 'h' : 'l');
  p.rect(5, 52, 26, 30, 2, 'qf');
  for (let i = 0; i < 4; i++) p.h(9, 58 + i * 6, 8, 'l2').h(20, 58 + i * 6, 7, 'l');
  p.rect(38, 15, 98, 21, 3, 'paper')
    .rect(43, 19.5, 40, 4.6, 2, 't')
    .h(43, 28, 76, 'l')
    .h(43, 32, 52, 'l');
  p.rect(38, 39, 98, 34, 3, 'paper').rect(42.5, 43, 89, 13, 2, 'well');
  codeLines(p, 46, 47, 60, 6, 4.5);
  p.h(42.5, 59.5, 89, 'q dash').h(44, 64, 42, 'l').h(44, 68.5, 30, 'l').h(116, 59.5, 10, 'l');
  p.rect(38, 76, 98, 19, 3, 'paper').rect(43, 80.5, 30, 4.4, 2, 't').h(43, 89, 66, 'l');
  p.rect(38, 33, 98, 3, 0, 'foot').rect(38, 70, 98, 3, 0, 'foot');
  p.circle(34.5, 49.5, 3, 'k').circle(34.5, 83, 3, 'r');
}

function loom(p: Pen): void {
  win(p);
  p.rect(5, 15, 22, 80, 2, 'qf');
  ['soul', 'zeal', 'atman', 'gusto'].forEach((ide, i) => {
    p.v(10 + i * 4.5, 22, 70, `s-${ide} ${i === 2 ? 'dash' : ''}`);
  });
  p.circle(10, 26, 1.5, 'k-soul').circle(14.5, 56, 1.5, 'k-zeal').circle(19, 56, 1.5, 'k-atman');
  p.circle(23.5, 84, 1.5, 'k-gusto').circle(14.5, 84, 1.5, 'r-zeal').circle(10, 56, 1.5, 'r-soul');
  p.circle(19, 84, 1.5, 'r-atman');
  p.rect(32, 15, 124, 24, 2, 'qf').rect(36, 18.5, 14, 4, 2, 'chip-soul');
  codeLines(p, 37, 27, 80, 9, 4.5);
  p.rect(32, 43, 124, 27, 2, 'p')
    .rect(36, 46.5, 14, 4, 2, 'chip-zeal')
    .rect(52, 46.5, 14, 4, 2, 'chip-atman');
  codeLines(p, 37, 55, 90, 11, 4.5);
  p.rect(32, 74, 124, 21, 2, 'qf hatchbox')
    .rect(36, 77.5, 14, 4, 2, 'chip-gusto')
    .rect(130, 77.5, 22, 4, 2, 'chip-old');
  codeLines(p, 37, 85, 60, 6, 4.5, { dim: true });
}

function lens(p: Pen): void {
  win(p);
  p.rect(24, 15.5, 44, 4.4, 2, 't').h(24, 23, 80, 'l');
  p.rect(22, 27, 112, 7.5, 3, 'qf')
    .circle(27, 30.75, 1.7, 'k')
    .h(32, 30.75, 34, 'l2')
    .rect(118, 28.6, 12, 4.3, 1.8, 'q');
  p.rect(18, 38, 120, 35, 4, 'p').circle(24.5, 44, 2.3, 'k').h(30, 44, 22, 'l2');
  codeLines(p, 30, 50, 80, 9, 4.5);
  p.rect(24, 64.5, 22, 4.6, 2, 'hf')
    .rect(49, 64.5, 13, 4.6, 2, 'q')
    .rect(110, 64.5, 22, 4.6, 2, 'q');
  p.rect(22, 77, 112, 7.5, 3, 'qf').circle(27, 80.75, 1.7, 'k').h(32, 80.75, 30, 'l2');
  p.rect(22, 87.5, 112, 7.5, 3, 'qf').circle(27, 91.25, 1.7, 'k').h(32, 91.25, 26, 'l2');
  p.rect(145, 16, 6, 6, 1.6, 'qf').rect(144, 24, 8, 13, 2, 'hf').rect(145, 39, 6, 10, 1.6, 'qf');
  p.rect(145, 51, 6, 4, 1.6, 'qf');
}

// ---- Pulse on the rail, and the IDE that fits ----------------------------------------------------------

/** The rail of the rooms, drawn large: Home, the four IDEs, and Pulse (sky) when it is on the rail. */
function pulseRail(p: Pen, o: FigOptions): void {
  const on = o.on !== false;
  const n = on ? 6 : 5;
  const w = 17;
  const x0 = 80 - (n * w + 6) / 2;
  p.rect(0.5, 0.5, 159, 99, 6, 'wf').h(0.5, 22, 159, 'q');
  if (p.big) p.circle(7, 11, 1.6, 'f').circle(12, 11, 1.6, 'f').circle(17, 11, 1.6, 'f');
  p.rect(x0, 5, n * w + 6, 12, 6, 'qf');
  const rooms = ['home', 'soul', 'atman', 'zeal', 'gusto', ...(on ? ['pulse'] : [])];
  rooms.forEach((id, i) => {
    const x = x0 + 3 + i * w;
    if (i === 0) p.rect(x, 7, w - 1, 8, 4, 'k-home soft');
    p.circle(x + 4.6, 11, 1.6, `k-${id}`).h(x + 8, 11, 5.5, id === 'pulse' ? 's-pulse' : 'l2');
  });
  // The room under the rail: its requests when Pulse is on the rail, else the room in front.
  if (on) {
    const px = x0 + 3 + 5 * w + 4.6;
    p.v(px, 17, 11, 's-pulse dash').circle(px, 29, 1.6, 'k-pulse');
    p.rect(92, 33, 60, 58, 3, 'qf');
    for (let i = 0; i < 5; i++) {
      const y = 41 + i * 10;
      p.rect(97, y - 2.2, 11, 4.4, 2, i === 0 ? 'k-pulse soft' : 'chip-pulse').h(
        112,
        y,
        [26, 18, 30, 22, 14][i] as number,
        'l',
      );
    }
  } else {
    p.rect(92, 33, 60, 58, 3, 'qf hatchbox');
    p.rect(110, 57, 24, 9, 3, 'q').h(115, 61.5, 14, 'l2');
  }
  p.rect(8, 33, 78, 58, 3, 'qf');
  codeLines(p, 14, 41, 62, 44, 6, { dim: true });
}

/** Each file in the IDE that fits (on), or all of them in the IDE in front (off). */
function fitFiles(p: Pen, o: FigOptions): void {
  const on = o.on !== false;
  win(p);
  const files: ReadonlyArray<readonly [string, number]> = [
    ['zeal', 30],
    ['gusto', 52],
    ['soul', 74],
  ];
  const ides: ReadonlyArray<readonly [string, number]> = [
    ['soul', 24],
    ['atman', 42],
    ['zeal', 60],
    ['gusto', 78],
  ];
  for (const [ide, y] of ides)
    p.rect(112, y - 6, 38, 12, 3, `chip-${ide}`)
      .circle(119, y, 2.2, `k-${ide}`)
      .h(124, y, 18, 'l2');
  files.forEach(([ide, y], i) => {
    p.rect(12, y - 7, 34, 14, 2.5, 'qf')
      .h(17, y - 2, [18, 14, 20][i] as number, 'l2')
      .h(17, y + 2.5, 12, 'l');
    const to = on ? (ides.find(([d]) => d === ide)?.[1] ?? 24) : 24;
    const cls = on ? `s-${ide}` : 's-soul';
    p.path(`M46 ${y} C 78 ${y} 80 ${to} 112 ${to}`, cls).circle(
      46,
      y,
      1.6,
      on ? `k-${ide}` : 'k-soul',
    );
  });
}

// ---- The graph of the Git sheet -----------------------------------------------------------------------

/** The sheet of Git over a window: its header with the pills, its two columns, and the rows of the graph. */
function gitSheet(p: Pen): void {
  win(p, { rail: false });
  p.rect(12, 16, 136, 78, 4, 'qf');
  p.rect(16, 20, 22, 6.5, 3.2, 'p').rect(42, 20, 12, 6.5, 3, 'q').rect(57, 20, 12, 6.5, 3, 'q');
  p.rect(72, 20, 12, 6.5, 3, 'q').h(12, 30, 136, 'q');
  p.v(52, 30, 64, 'q');
  for (let i = 0; i < 4; i++) {
    const y = 38 + i * 9;
    p.circle(20, y, 1.8, i < 2 ? 'hf' : 'q').h(26, y, [18, 14, 20, 12][i] as number, 'l');
  }
  p.rect(16, 76, 32, 5, 2, 'q').rect(16, 84, 15, 5, 2, 'hf').rect(33, 84, 15, 5, 2, 'q');
}

function gitBraid(p: Pen): void {
  gitSheet(p);
  // The main strand is straight. A second strand leaves it, runs beside it and weaves back in.
  p.path('M64 36 L64 88', 'h');
  p.path('M76 46 L76 58 C76 66 64 66 64 74', 'lp');
  p.path('M64 44 C64 49 76 49 76 54', 'lp');
  for (const y of [36, 54, 74, 88]) p.circle(64, y, 2.2, 'hf');
  p.circle(76, 46, 2, 'f');
  p.circle(76, 58, 2, 'f');
  [36, 46, 54, 62, 74, 88].forEach((y, i) => {
    p.h(88, y, [34, 26, 40, 22, 36, 30][i] as number, 'l');
    if (p.big) p.circle(138, y, 1.7, 'q');
  });
}

function gitTideline(p: Pen): void {
  gitSheet(p);
  // Tide marks with a wave; the current of the branch runs under them, with open beads.
  p.path('M64 32 L64 90', 'lp');
  p.path('M64 32 L64 90', 'h2');
  for (const [y, n] of [
    [34, 1],
    [58, 2],
  ] as const) {
    p.path(`M60 ${y} q2 -2.4 4 0 t4 0 t4 0`, 'h');
    p.h(78, y, 14, 'l').h(124, y, 8, 'l2');
    void n;
  }
  for (const y of [44, 66, 78, 88]) p.circle(64, y, 2.4, 'p');
  for (const [y, w] of [
    [44, 34],
    [66, 28],
    [78, 38],
    [88, 24],
  ] as const)
    p.h(76, y, w, 'l');
  p.path('M74 52 L74 60', 'lp');
}

function gitPleats(p: Pen): void {
  gitSheet(p);
  // A strand with a fold in it, and a strip that says "folded".
  p.path('M64 38 L64 50 L68 54 L60 58 L68 62 L60 66 L64 70 L64 90', 'h');
  p.path('M64 33 l3.2 3.2 l-3.2 3.2 l-3.2 -3.2 z', 'hf');
  p.path('M64 85 l3.2 3.2 l-3.2 3.2 l-3.2 -3.2 z', 'hf');
  p.h(76, 36, 40, 'l');
  p.rect(74, 52, 66, 12, 3, 'p');
  for (let x = 78; x < 136; x += 8) p.v(x, 54.5, 7, 'qp');
  p.h(76, 88, 36, 'l');
  if (p.big) p.h(112, 36, 18, 'l2').circle(134, 36, 1.7, 'q');
}

// ---- The layouts of Pulse ---------------------------------------------------------------------------------

/** The room of Pulse: the window, its rail of collections and the main column. */
function pulseRoom(p: Pen): void {
  win(p, { rail: false });
  p.rect(5, 15, 34, 80, 3, 'qf');
  for (let i = 0; i < 3; i++) {
    const y = 22 + i * 15;
    p.h(9, y, [18, 14, 16][i] as number, 'l2');
    p.rect(9, y + 4, 8, 4, 2, i === 0 ? 'k-pulse soft' : 'chip-pulse').rect(
      19,
      y + 4,
      8,
      4,
      2,
      'chip-pulse',
    );
  }
}

function prCapsule(p: Pen): void {
  pulseRoom(p);
  // One capsule with Send, the chips of the parts under it, then the answer.
  p.rect(46, 18, 106, 11, 5.5, 'qf')
    .rect(48.5, 20.5, 12, 6, 3, 'k-pulse soft')
    .h(64, 23.5, 52, 'l');
  p.circle(146, 23.5, 3.6, 'k-pulse');
  for (const [x, w] of [
    [48, 14],
    [65, 16],
    [84, 14],
    [101, 15],
  ] as const)
    p.rect(x, 33, w, 5, 2.5, 'chip-pulse');
  p.rect(46, 44, 106, 50, 4, 'qf').rect(50, 49, 13, 7, 2, 'k-pulse');
  p.h(66, 52.5, 24, 'l2');
  for (let i = 0; i < 4; i++) p.h(52, 64 + i * 7, [70, 54, 82, 46][i] as number, 'l');
}

function prDialogue(p: Pen): void {
  pulseRoom(p);
  // Turns of a talk: a request on the right, the answer on the left, the composer at the bottom.
  p.rect(98, 17, 52, 9, 4, 'k-pulse soft').rect(48, 29, 50, 9, 4, 'qf');
  p.rect(104, 41, 46, 9, 4, 'k-pulse soft').rect(48, 53, 80, 22, 4, 'qf');
  for (let i = 0; i < 2; i++) p.h(53, 60 + i * 7, [56, 40][i] as number, 'l');
  p.rect(46, 82, 106, 11, 5.5, 'qf').circle(146, 87.5, 3.4, 'k-pulse');
}

function prSentence(p: Pen): void {
  pulseRoom(p);
  // Words with boxes around some of them, then the answer as a sentence.
  p.h(48, 22, 8, 'h')
    .rect(59, 18, 20, 8, 3, 'chip-pulse')
    .h(82, 22, 10, 'l2')
    .rect(95, 18, 22, 8, 3, 'chip-pulse');
  p.h(48, 34, 14, 'l2').rect(65, 30, 34, 8, 3, 'chip-pulse').rect(102, 30, 24, 8, 3, 'chip-pulse');
  p.circle(140, 34, 4, 'k-pulse');
  p.h(46, 46, 106, 'q');
  p.h(48, 55, 30, 'l').rect(81, 52, 14, 6, 2, 'k-pulse soft').h(98, 55, 34, 'l');
  p.rect(46, 64, 106, 30, 4, 'qf');
  for (let i = 0; i < 3; i++) p.h(52, 71 + i * 7, [80, 64, 90][i] as number, 'l');
}

function ptDialogue(p: Pen): void {
  win(p, { rail: false });
  p.rect(12, 16, 136, 78, 4, 'qf');
  for (let i = 0; i < 3; i++) {
    const y = 22 + i * 24;
    p.rect(88, y, 54, 9, 4, 'k-pulse soft').rect(18, y + 11, i === 1 ? 46 : 62, 9, 4, 'wf');
  }
  p.circle(84, 26.5, 1.8, 'hf');
}

function ptList(p: Pen): void {
  win(p, { rail: false });
  p.rect(12, 16, 136, 78, 4, 'qf');
  for (let i = 0; i < 5; i++) {
    const y = 26 + i * 13;
    p.circle(22, y, 2.2, i === 0 ? 'hf' : 'q')
      .h(30, y, 22, 'l2')
      .rect(58, y - 3, 30, 6, 3, 'chip-pulse');
    p.h(118, y, 22, i === 1 ? 'h' : 'l');
  }
}

function psRelay(p: Pen): void {
  pulseRoom(p);
  // A lane of values above one rail of stations, and the card of a station under it.
  p.path('M54 24 L144 24', 'dash s-pulse').rect(48, 20, 18, 7, 3.5, 'k-pulse soft');
  p.h(54, 38, 90, 's-pulse');
  for (let i = 0; i < 5; i++) p.circle(54 + i * 22.5, 38, 4, i < 3 ? 'k-pulse' : 'wf');
  p.rect(46, 52, 106, 42, 4, 'qf');
  for (let i = 0; i < 3; i++) p.h(52, 62 + i * 9, [70, 56, 84][i] as number, 'l');
}

function psList(p: Pen): void {
  pulseRoom(p);
  p.v(52, 22, 66, 'lp');
  for (let i = 0; i < 6; i++) {
    const y = 22 + i * 13;
    p.circle(52, y, 3, i < 4 ? 'k-pulse' : 'wf').h(
      60,
      y,
      [40, 34, 44, 30, 38, 28][i] as number,
      'l2',
    );
    p.rect(118, y - 2.5, 14, 5, 2.5, 'chip-pulse').h(136, y, 10, 'l');
  }
}

// ---- The drawings by id -----------------------------------------------------------------------------------

const FIGS: Record<string, (p: Pen, o: FigOptions) => void> = {
  sentence,
  threads,
  ledger,
  stage,
  'stage-woven': stageWoven,
  weave,
  margin,
  'bead-pull': beadPull,
  shuttle,
  'rail-breath': railBreath,
  bevel,
  lamp,
  corners,
  dark: finishDark,
  pastel: finishPastel,
  system: finishSystem,
  threadwork,
  tide,
  strata,
  constellation,
  'nb-threadwork': nbThreadwork,
  folio,
  loom,
  lens,
  'pulse-rail': pulseRail,
  fit: fitFiles,
  braid: gitBraid,
  tideline: gitTideline,
  pleats: gitPleats,
  'pr-capsule': prCapsule,
  'pr-dialogue': prDialogue,
  'pr-sentence': prSentence,
  'pt-dialogue': ptDialogue,
  'pt-list': ptList,
  'ps-relay': psRelay,
  'ps-list': psList,
};

/** True when there is a drawing for an id. */
export function hasFig(id: string): boolean {
  return id in FIGS;
}

/** The drawing of a look in an IDE: the notebook has its own Threadwork. */
export function lookFig(notebook: boolean, look: string): string {
  return notebook && look === 'threadwork' ? 'nb-threadwork' : look;
}

/**
 * A drawing. `w` and `h` give its size; without them it fills the width of its
 * box (the margin). `big` adds the finer parts.
 */
export function Fig({
  id,
  w,
  h,
  big = (w ?? 200) >= 150,
  options = {},
  className = '',
}: {
  id: string;
  w?: number;
  h?: number;
  big?: boolean;
  options?: FigOptions;
  className?: string;
}) {
  const uid = useId().replace(/[^a-zA-Z0-9_-]/g, '');
  const draw = FIGS[id];
  if (!draw) return null;
  const p = new Pen(big, `f${uid}`);
  draw(p, options);
  return (
    <svg
      className={`mset-fig ${big ? 'is-big' : ''} ${className}`}
      width={w}
      height={h}
      viewBox="0 0 160 100"
      fill="none"
      aria-hidden
    >
      {p.out}
    </svg>
  );
}
