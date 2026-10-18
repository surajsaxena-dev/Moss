/**
 * The pictures of Threadwork: the mark of each IDE, a schematic plan of its
 * layout, small line icons and the pictures of the tools of Moss. They are
 * Rumi's own drawings, on a grid of 16 (marks and icons) or 64 x 40 (tools).
 * Each picture is decorative: the text next to it says what it is.
 */
import type { ReactNode } from 'react';

const line = {
  fill: 'none',
  stroke: 'currentColor',
  strokeWidth: 1.4,
  strokeLinecap: 'round',
  strokeLinejoin: 'round',
} as const;

/** The marks of the IDEs and of Moss Home: a picture of their way of work. */
const MARKS: Record<string, ReactNode> = {
  soul: (
    <>
      <rect x="2" y="2.5" width="12" height="11" rx="2.2" />
      <path d="M5.5 2.5v11" />
      <path d="M8 6h3.5M8 8.5h2.5M8 11h3" />
    </>
  ),
  atman: (
    <>
      <rect x="2" y="2.5" width="12" height="11" rx="2.2" />
      <path d="m4.5 6 2 1.5-2 1.5" />
      <path d="M8.5 11.5V9.5M10.5 11.5V7.5M12.5 11.5V5.5" strokeWidth="1.6" />
    </>
  ),
  zeal: (
    <>
      <rect x="2.5" y="2" width="11" height="3.4" rx="1.2" />
      <rect x="2.5" y="6.4" width="11" height="3.4" rx="1.2" />
      <rect x="2.5" y="10.8" width="7" height="3.2" rx="1.2" />
    </>
  ),
  gusto: (
    <>
      <rect x="2" y="2.5" width="12" height="11" rx="2.2" />
      <path d="M2 6h12" />
      <path d="M5 8.6h4M5 10.9h2.5" />
      <path d="M10.6 8.3v3.5l2.6-1.75z" fill="currentColor" stroke="none" />
    </>
  ),
  home: (
    <>
      <circle cx="8" cy="8" r="5.6" />
      <path d="M8 2.4v2.2M8 11.4v2.2M2.4 8h2.2M11.4 8h2.2" />
      <circle cx="8" cy="8" r="1.4" fill="currentColor" />
    </>
  ),
  // Pulse: a thread that goes out and comes back, as a request and its answer.
  pulse: (
    <>
      <circle cx="3.3" cy="4.8" r="1.6" />
      <path d="M4.9 4.8h6.3a3.2 3.2 0 0 1 0 6.4H4.6" />
      <circle cx="3.4" cy="11.2" r="1.6" fill="currentColor" stroke="none" />
    </>
  ),
};

export function Mark({ id, size = 16 }: { id: string; size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" aria-hidden {...line}>
      {MARKS[id] ?? MARKS.home}
    </svg>
  );
}

/** Small line icons of Threadwork, on a grid of 16. */
const ICONS: Record<string, ReactNode> = {
  files: (
    <>
      <path d="M4 2.5h5l3 3V13a.5.5 0 0 1-.5.5h-7A.5.5 0 0 1 4 13z" />
      <path d="M9 2.5V6h3" />
    </>
  ),
  search: (
    <>
      <circle cx="7" cy="7" r="4" />
      <path d="m10 10 3.5 3.5" />
    </>
  ),
  branch: (
    <>
      <circle cx="5" cy="3.5" r="1.5" />
      <circle cx="5" cy="12.5" r="1.5" />
      <circle cx="11" cy="6" r="1.5" />
      <path d="M5 5v6M11 7.5c0 2-6 1.5-6 3.5" />
    </>
  ),
  bug: (
    <>
      <rect x="5" y="5" width="6" height="8" rx="3" />
      <path d="M8 5V3.5M5 8H2.5M11 8h2.5M5 11H3M11 11h2M6 3l1 1.5M10 3 9 4.5" />
    </>
  ),
  play: <path d="M5 3.5v9l7.5-4.5z" fill="currentColor" stroke="none" />,
  lanes: (
    <>
      <path d="M2.5 4h11M2.5 8h11M2.5 12h11" />
      <circle cx="6" cy="4" r="1.3" fill="currentColor" />
      <circle cx="10" cy="8" r="1.3" fill="currentColor" />
      <circle cx="7" cy="12" r="1.3" fill="currentColor" />
    </>
  ),
  gauge: (
    <>
      <path d="M3 11a5 5 0 1 1 10 0" />
      <path d="m8 11 2.5-3.5" />
    </>
  ),
  lock: (
    <>
      <rect x="3.5" y="7" width="9" height="6.5" rx="1.5" />
      <path d="M5.5 7V5a2.5 2.5 0 0 1 5 0v2" />
    </>
  ),
  term: (
    <>
      <rect x="2" y="3" width="12" height="10" rx="2" />
      <path d="m5 6.5 2 1.5-2 1.5M8.5 10h3" />
    </>
  ),
  blueprint: (
    <>
      <rect x="3" y="2.5" width="10" height="11" rx="1.5" />
      <path d="M3 6h10M5.5 8.5h5M5.5 11h3" />
    </>
  ),
  orbit: (
    <>
      <circle cx="8" cy="8" r="2" />
      <ellipse cx="8" cy="8" rx="6" ry="3.2" />
    </>
  ),
  folder: (
    <path d="M2.5 4.5a1 1 0 0 1 1-1h3l1.5 1.5h4.5a1 1 0 0 1 1 1v6a1 1 0 0 1-1 1h-9a1 1 0 0 1-1-1z" />
  ),
  chev: <path d="m6 4 4 4-4 4" />,
  down: <path d="m4 6 4 4 4-4" />,
  spark: <path d="M2 11l3-4 3 2 3-5 3 3" />,
  table: (
    <>
      <rect x="2.5" y="3" width="11" height="10" rx="1.5" />
      <path d="M2.5 6.5h11M6.5 6.5V13" />
    </>
  ),
  cells: (
    <>
      <rect x="3" y="2.5" width="10" height="3.2" rx="1" />
      <rect x="3" y="7" width="10" height="3.2" rx="1" />
      <rect x="3" y="11.5" width="6" height="2" rx="1" />
    </>
  ),
  kernel: (
    <>
      <circle cx="8" cy="8" r="2.2" />
      <path d="M8 2v2.5M8 11.5V14M2 8h2.5M11.5 8H14" />
    </>
  ),
  warn: (
    <>
      <path d="M8 2.5 14 13H2z" />
      <path d="M8 6.5v3M8 11.3v.2" />
    </>
  ),
};

export function Icon({ name, size = 16 }: { name: string; size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" aria-hidden {...line}>
      {ICONS[name] ?? ICONS.files}
    </svg>
  );
}

/** The main parts of each IDE, as pictures, for its plate on Moss Home. */
export const FEATURES: Record<string, ReadonlyArray<readonly [string, string]>> = {
  soul: [
    ['files', 'Explorer'],
    ['search', 'Search'],
    ['branch', 'Source control'],
    ['bug', 'Debugger'],
    ['lanes', 'Test lanes'],
    ['term', 'Terminals'],
  ],
  atman: [
    ['table', 'Values'],
    ['spark', 'Plots'],
    ['term', 'Python console'],
    ['play', 'Run a cell'],
    ['kernel', 'Kernels'],
    ['search', 'Find'],
  ],
  zeal: [
    ['cells', 'Cells'],
    ['kernel', 'Kernels'],
    ['play', 'Run'],
    ['spark', 'Outputs'],
    ['orbit', 'Loom'],
    ['table', 'Values'],
  ],
  gusto: [
    ['play', 'Run capsule'],
    ['blueprint', 'Blueprint'],
    ['lanes', 'Test lanes'],
    ['bug', 'Debugger'],
    ['search', 'Find Anything'],
    ['branch', 'Source control'],
  ],
};

/** A schematic plan of the layout of an IDE in Threadwork, 190 x 128. */
export function Plan({ id }: { id: string }) {
  const ln = (key: string, x: number, y: number, w: number, hot = false) => (
    <line key={key} className={hot ? 'h' : 'l'} x1={x} y1={y} x2={x + w} y2={y} />
  );
  const parts: ReactNode[] = [];
  if (id === 'atman') {
    parts.push(<rect key="ed" className="q" x="8" y="8" width="96" height="78" rx="4" />);
    parts.push(
      <rect key="cell" x="8" y="30" width="96" height="26" fill="currentColor" opacity=".04" />,
    );
    [50, 70, 40, 62, 44, 56].forEach((w, i) => {
      parts.push(ln(`a${i}`, 16, 18 + i * 11, w, i === 2 || i === 3));
    });
    parts.push(<rect key="vars" className="p" x="110" y="8" width="72" height="50" rx="4" />);
    for (let i = 0; i < 4; i++) {
      parts.push(ln(`vk${i}`, 117, 18 + i * 10, 22));
      parts.push(ln(`vv${i}`, 145, 18 + i * 10, 28));
    }
    parts.push(<rect key="plot" className="q" x="110" y="64" width="72" height="56" rx="4" />);
    parts.push(
      <path key="curve" className="h" fill="none" d="M117 108 L130 98 L142 102 L156 86 L174 78" />,
    );
    parts.push(<rect key="con" className="q" x="8" y="92" width="96" height="28" rx="4" />);
    parts.push(<path key="prompt" className="h" fill="none" d="M14 102 l4 3 -4 3" />);
    parts.push(ln('in', 24, 105, 40));
  } else if (id === 'zeal') {
    parts.push(<rect key="toc" className="q" x="8" y="8" width="34" height="112" rx="4" />);
    parts.push(
      <line key="spine" className="h" x1="20" y1="20" x2="20" y2="104" strokeDasharray="2 4" />,
    );
    for (let i = 0; i < 4; i++)
      parts.push(
        <circle key={`c${i}`} cx="20" cy={22 + i * 26} r="3" className={i === 1 ? 'p' : 'q'} />,
      );
    parts.push(<rect key="c1" className="q" x="50" y="8" width="132" height="30" rx="5" />);
    parts.push(ln('c1a', 60, 19, 70));
    parts.push(ln('c1b', 60, 28, 44));
    parts.push(<rect key="c2" className="p" x="50" y="44" width="132" height="44" rx="5" />);
    parts.push(ln('c2a', 60, 55, 64, true));
    [10, 18, 14, 22, 16].forEach((h, i) => {
      parts.push(
        <rect
          // biome-ignore lint/suspicious/noArrayIndexKey: a fixed picture; the bars never move
          key={`bar${i}`}
          x={62 + i * 20}
          y={80 - h}
          width="12"
          height={h}
          rx="2"
          fill="currentColor"
          opacity=".18"
        />,
      );
    });
    parts.push(
      <rect
        key="c3"
        className="q"
        x="50"
        y="94"
        width="132"
        height="26"
        rx="5"
        strokeDasharray="3 3"
      />,
    );
    parts.push(ln('c3a', 60, 107, 52));
  } else if (id === 'gusto') {
    parts.push(<rect key="rail" className="q" x="8" y="8" width="10" height="112" rx="3" />);
    for (let i = 0; i < 3; i++)
      parts.push(
        <rect
          key={`r${i}`}
          x="10.5"
          y={14 + i * 14}
          width="5"
          height="9"
          rx="1.5"
          fill="currentColor"
          opacity=".25"
        />,
      );
    parts.push(<rect key="proj" className="q" x="24" y="8" width="38" height="78" rx="4" />);
    for (let i = 0; i < 5; i++) parts.push(ln(`p${i}`, 30, 20 + i * 12, 18 + (i % 2) * 8));
    parts.push(<rect key="ed" className="q" x="68" y="8" width="70" height="78" rx="4" />);
    [40, 52, 30, 46, 24].forEach((w, i) => {
      parts.push(ln(`e${i}`, 76, 20 + i * 12, w, i === 2));
    });
    parts.push(<rect key="bp" className="p" x="144" y="8" width="38" height="78" rx="4" />);
    parts.push(
      <rect key="cls" x="150" y="16" width="26" height="18" rx="3" fill="none" className="h" />,
    );
    parts.push(ln('m1', 152, 44, 18, true));
    parts.push(ln('m2', 152, 54, 22));
    parts.push(ln('m3', 152, 64, 14));
    parts.push(<rect key="run" className="q" x="24" y="92" width="158" height="28" rx="4" />);
    parts.push(<path key="tri" d="M32 101 v10 l8 -5z" fill="currentColor" opacity=".35" />);
    parts.push(ln('out', 46, 106, 70));
  } else {
    parts.push(<rect key="rail" className="q" x="8" y="8" width="10" height="112" rx="3" />);
    parts.push(<rect key="tree" className="p" x="24" y="8" width="44" height="112" rx="4" />);
    for (let i = 0; i < 7; i++) parts.push(ln(`t${i}`, 31, 20 + i * 12, 22 + (i % 3) * 7, i === 2));
    parts.push(<rect key="ed" className="q" x="74" y="8" width="108" height="74" rx="4" />);
    [40, 64, 52, 30, 58].forEach((w, i) => {
      parts.push(ln(`e${i}`, 82, 22 + i * 11, w, i === 1));
    });
    parts.push(<rect key="panel" className="q" x="74" y="88" width="108" height="32" rx="4" />);
    parts.push(ln('p1', 82, 100, 30));
    parts.push(ln('p2', 82, 110, 54));
  }
  return (
    <svg className="tw-plan-art" width="190" height="128" viewBox="0 0 190 128" aria-hidden>
      {parts}
    </svg>
  );
}

/** A tool of Moss: its name, the IDEs that have it, and its picture (64 x 40). */
export interface ToolDef {
  id: string;
  name: string;
  ides: readonly string[];
  art: ReactNode;
}

const dot = (cx: number, cy: number, r: number, opacity = 1) => (
  <circle key={`${cx}-${cy}`} cx={cx} cy={cy} r={r} fill="currentColor" opacity={opacity} />
);

export const TOOLS: readonly ToolDef[] = [
  {
    id: 'orbit',
    name: 'Orbit',
    ides: ['soul'],
    art: (
      <>
        {dot(32, 20, 5, 0.9)}
        <ellipse cx="32" cy="20" rx="24" ry="11" fill="none" stroke="currentColor" opacity=".35" />
        {dot(9, 17, 3, 0.5)}
        {dot(54, 24, 3, 0.5)}
        {dot(40, 9.5, 2.5, 0.5)}
        <path d="M12 17.5 27 19.5M51 23.5 37 20.5" stroke="currentColor" />
      </>
    ),
  },
  {
    id: 'reach',
    name: 'Reach',
    ides: ['soul', 'gusto'],
    art: (
      <>
        {dot(8, 20, 4)}
        <path d="M12 20h10l8-11h10M22 20h18M22 20l8 11h10" fill="none" stroke="currentColor" />
        {dot(44, 9, 3, 0.6)}
        {dot(44, 20, 3, 0.6)}
        {dot(44, 31, 3, 0.6)}
        <circle cx="56" cy="20" r="2.5" fill="none" stroke="currentColor" />
        <path d="M47 20h6" stroke="currentColor" />
      </>
    ),
  },
  {
    id: 'river',
    name: 'River',
    ides: ['atman'],
    art: (
      <>
        <path
          d="M4 26c10 0 10-12 20-12s10 12 20 12 10-10 16-10"
          fill="none"
          stroke="currentColor"
        />
        {dot(14, 21, 2.5)}
        {dot(24, 14, 2.5)}
        {dot(34, 21, 2.5)}
        {dot(44, 26, 2.5)}
        <rect x="38" y="4" width="20" height="10" rx="3" fill="currentColor" opacity=".25" />
      </>
    ),
  },
  {
    id: 'made-from',
    name: 'Made from',
    ides: ['atman'],
    art: (
      <>
        <rect x="3" y="14" width="13" height="12" rx="3" fill="none" stroke="currentColor" />
        <rect x="25" y="14" width="13" height="12" rx="3" fill="none" stroke="currentColor" />
        <rect x="47" y="14" width="13" height="12" rx="3" fill="currentColor" opacity=".8" />
        <path d="M16 20h9M38 20h9" stroke="currentColor" />
        <path d="m23 18 2 2-2 2M45 18l2 2-2 2" fill="none" stroke="currentColor" />
      </>
    ),
  },
  {
    id: 'loom',
    name: 'Loom',
    ides: ['zeal'],
    art: (
      <>
        <rect x="4" y="4" width="22" height="8" rx="2.5" fill="currentColor" opacity=".3" />
        <rect x="4" y="16" width="22" height="8" rx="2.5" fill="currentColor" opacity=".3" />
        <rect x="4" y="28" width="22" height="8" rx="2.5" fill="currentColor" opacity=".3" />
        <path
          d="M26 8c22 0 22 12 0 12M26 20c22 0 22 12 0 12M26 8c34 0 34 24 0 24"
          fill="none"
          stroke="currentColor"
        />
      </>
    ),
  },
  {
    id: 'blueprint',
    name: 'Blueprint',
    ides: ['gusto', 'soul'],
    art: (
      <>
        <rect x="6" y="4" width="34" height="32" rx="4" fill="none" stroke="currentColor" />
        <path d="M6 12h34" stroke="currentColor" />
        <path d="M11 19h14M11 25h10M11 31h16" stroke="currentColor" opacity=".6" />
        <rect x="44" y="17" width="14" height="4" rx="2" fill="currentColor" />
        <rect x="44" y="23" width="9" height="4" rx="2" fill="currentColor" opacity=".6" />
        <rect x="44" y="29" width="5" height="4" rx="2" fill="currentColor" opacity=".35" />
      </>
    ),
  },
  {
    id: 'lanes',
    name: 'Test lanes',
    ides: ['gusto', 'soul', 'atman'],
    art: (
      <>
        {[0, 1, 2].flatMap((r) =>
          [0, 1, 2, 3, 4, 5, 6].map((c) => {
            const failed = r === 1 && (c === 2 || c === 5);
            return (
              <circle
                key={`${r}-${c}`}
                cx={8 + c * 8}
                cy={9 + r * 11}
                r="3"
                className={failed ? 'tw-art-bad' : undefined}
                fill="currentColor"
                opacity={failed ? 1 : 0.55}
              />
            );
          }),
        )}
      </>
    ),
  },
  {
    id: 'gauge',
    name: 'Gauge',
    ides: ['soul', 'atman', 'gusto'],
    art: (
      <>
        <path
          d="M10 30a22 22 0 0 1 44 0"
          fill="none"
          stroke="currentColor"
          opacity=".25"
          strokeWidth="5"
          strokeLinecap="round"
        />
        <path
          d="M10 30a22 22 0 0 1 30-20.5"
          fill="none"
          stroke="currentColor"
          strokeWidth="5"
          strokeLinecap="round"
        />
        <path d="m32 30 9-12" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
        {dot(32, 30, 3)}
      </>
    ),
  },
  // Pulse: the runner of web requests, in each IDE (and in its own room).
  {
    id: 'pulse',
    name: 'Pulse',
    ides: ['soul', 'atman', 'zeal', 'gusto'],
    art: (
      <>
        <circle cx="8" cy="12" r="3.5" fill="none" stroke="currentColor" />
        <path d="M11.5 12h18M29.5 12h14M43.5 12h3" stroke="currentColor" />
        {dot(29.5, 12, 2.5, 0.7)}
        {dot(43.5, 12, 2.5, 0.7)}
        <path d="M46.5 12a8 8 0 0 1 0 16H9" fill="none" stroke="currentColor" />
        {dot(9, 28, 3.5)}
        <rect x="52" y="17" width="9" height="6" rx="2" fill="currentColor" opacity=".3" />
      </>
    ),
  },
];
