/**
 * The small pictures of the Git sheet, drawn on a 20 × 20 grid with a line of
 * 1.6 px that takes the color of the text around them.
 */
import type { ReactNode } from 'react';

export type GitIconName =
  | 'branch'
  | 'detached'
  | 'merge'
  | 'warn'
  | 'lock'
  | 'check'
  | 'close'
  | 'right'
  | 'down'
  | 'plus'
  | 'up'
  | 'down-arrow'
  | 'up-dashed'
  | 'fetch'
  | 'pull'
  | 'push'
  | 'terminal'
  | 'shield'
  | 'undo'
  | 'info'
  | 'braid'
  | 'tideline'
  | 'pleats'
  | 'wave'
  | 'search'
  | 'more'
  | 'grip'
  | 'rebase';

const DOT = { fill: 'currentColor', stroke: 'none' } as const;

const SHAPES: Record<GitIconName, ReactNode> = {
  branch: (
    <>
      <path d="M6.5 6.5v7" />
      <path d="M13.5 6.5c0 3.4-7 2.6-7 6" />
      <circle cx="6.5" cy="4.8" r="1.8" {...DOT} />
      <circle cx="6.5" cy="15.2" r="1.8" {...DOT} />
      <circle cx="13.5" cy="4.8" r="1.8" {...DOT} />
    </>
  ),
  detached: (
    <>
      <circle cx="10" cy="10" r="5.4" strokeDasharray="2.4 2.5" />
      <circle cx="10" cy="10" r="1.6" {...DOT} />
    </>
  ),
  merge: (
    <>
      <path d="M6.5 6.6v6.8" />
      <path d="M6.5 8.4c0 2.4 2.2 2.8 4.6 2.8h1.4" />
      <circle cx="6.5" cy="4.8" r="1.8" {...DOT} />
      <circle cx="6.5" cy="15.2" r="1.8" {...DOT} />
      <circle cx="14.4" cy="11.2" r="1.8" {...DOT} />
    </>
  ),
  rebase: (
    <>
      <path d="M6.5 6.6v6.8" />
      <path d="M10.2 5h3a2.2 2.2 0 0 1 2.2 2.2v5.2" />
      <path d="M13.2 10.8l2.2 2.2 2.2-2.2" />
      <circle cx="6.5" cy="4.8" r="1.8" {...DOT} />
      <circle cx="6.5" cy="15.2" r="1.8" {...DOT} />
    </>
  ),
  warn: (
    <>
      <path d="M10 3.6l7 12.4H3z" />
      <path d="M10 8.6v3.4" />
      <circle cx="10" cy="14.2" r="0.9" {...DOT} />
    </>
  ),
  lock: (
    <>
      <path d="M5.8 9h8.4a1.3 1.3 0 0 1 1.3 1.3v5a1.3 1.3 0 0 1-1.3 1.3H5.8a1.3 1.3 0 0 1-1.3-1.3v-5A1.3 1.3 0 0 1 5.8 9z" />
      <path d="M7 9V6.8a3 3 0 0 1 6 0V9" />
      <circle cx="10" cy="12.7" r="1.1" {...DOT} />
    </>
  ),
  check: <path d="M4.5 10.5l3.5 3.5 7.5-8" />,
  close: (
    <>
      <path d="M5.5 5.5l9 9" />
      <path d="M14.5 5.5l-9 9" />
    </>
  ),
  right: <path d="M8.2 6l4 4-4 4" />,
  down: <path d="M6 8.2l4 4 4-4" />,
  plus: (
    <>
      <path d="M10 4.5v11" />
      <path d="M4.5 10h11" />
    </>
  ),
  up: (
    <>
      <path d="M10 15.5V4.8" />
      <path d="M5.8 9l4.2-4.2L14.2 9" />
    </>
  ),
  'down-arrow': (
    <>
      <path d="M10 4.5v10.7" />
      <path d="M5.8 11l4.2 4.2 4.2-4.2" />
    </>
  ),
  'up-dashed': (
    <>
      <path d="M5.8 9l4.2-4.2L14.2 9" />
      <path d="M10 15.5V4.8" strokeDasharray="2 2.6" />
    </>
  ),
  fetch: (
    <>
      <path d="M16 10a6 6 0 1 1-1.8-4.3" />
      <path d="M16 3.8v3.4h-3.4" />
    </>
  ),
  pull: (
    <>
      <path d="M10 3.5v8.5" />
      <path d="M6.5 8.6L10 12.1l3.5-3.5" />
      <path d="M4 13.5V15a1.5 1.5 0 0 0 1.5 1.5h9A1.5 1.5 0 0 0 16 15v-1.5" />
    </>
  ),
  push: (
    <>
      <path d="M10 12.6V3.8" />
      <path d="M6.6 7.2L10 3.8l3.4 3.4" />
      <path d="M3.8 12.2v2.6a1.2 1.2 0 0 0 1.2 1.2h10a1.2 1.2 0 0 0 1.2-1.2v-2.6" />
    </>
  ),
  terminal: (
    <>
      <path d="M3.5 4.5h13v11h-13z" />
      <path d="M6.5 8l2.2 2-2.2 2" />
      <path d="M10.5 12.5h3" />
    </>
  ),
  shield: (
    <>
      <path d="M10 3.4l5.6 2v4.4c0 3.4-2.4 5.8-5.6 6.8-3.2-1-5.6-3.4-5.6-6.8V5.4z" />
      <path d="M7.6 10l1.7 1.7 3.2-3.4" />
    </>
  ),
  undo: (
    <>
      <path d="M7.5 6.5l-3 3 3 3" />
      <path d="M4.5 9.5h7a3.5 3.5 0 0 1 0 7H9" />
    </>
  ),
  info: (
    <>
      <path d="M10 3.5a6.5 6.5 0 1 1 0 13a6.5 6.5 0 1 1 0-13z" />
      <path d="M10 9.2v4" />
      <circle cx="10" cy="6.8" r="0.9" {...DOT} />
    </>
  ),
  braid: (
    <>
      <path d="M6 2.5C6 7 14 7.5 14 12s-8 4.5-8 5.5" />
      <path d="M14 2.5C14 7 6 7.5 6 12s8 4.5 8 5.5" />
    </>
  ),
  tideline: (
    <>
      <path d="M3 5.5c1.8-1.8 3.4-1.8 5.2 0s3.4 1.8 5.2 0 2.4-1.2 3.6-.5" />
      <path d="M3 10.5c1.8-1.8 3.4-1.8 5.2 0s3.4 1.8 5.2 0 2.4-1.2 3.6-.5" />
      <path d="M3 15.5c1.8-1.8 3.4-1.8 5.2 0s3.4 1.8 5.2 0 2.4-1.2 3.6-.5" />
    </>
  ),
  pleats: <path d="M5 3.5L15 7 5 10.5 15 14 5 17.5" />,
  wave: (
    <>
      <path d="M2.5 7.5c1.6-2 3.2-2 5 0s3.4 2 5 0 3.2-2 5 0" />
      <path d="M2.5 12.5c1.6-2 3.2-2 5 0s3.4 2 5 0 3.2-2 5 0" />
    </>
  ),
  search: (
    <>
      <path d="M9 4a5 5 0 1 1 0 10a5 5 0 1 1 0-10z" />
      <path d="M12.6 12.6L16.5 16.5" />
    </>
  ),
  more: (
    <>
      <circle cx="5" cy="10" r="1.3" {...DOT} />
      <circle cx="10" cy="10" r="1.3" {...DOT} />
      <circle cx="15" cy="10" r="1.3" {...DOT} />
    </>
  ),
  grip: (
    <>
      <circle cx="7.5" cy="5.5" r="1.1" {...DOT} />
      <circle cx="12.5" cy="5.5" r="1.1" {...DOT} />
      <circle cx="7.5" cy="10" r="1.1" {...DOT} />
      <circle cx="12.5" cy="10" r="1.1" {...DOT} />
      <circle cx="7.5" cy="14.5" r="1.1" {...DOT} />
      <circle cx="12.5" cy="14.5" r="1.1" {...DOT} />
    </>
  ),
};

/** A picture of the Git sheet. It has no name for the screen reader: the button around it has one. */
export function GitIcon({ name, size = 15 }: { name: GitIconName; size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 20 20"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.6"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      {SHAPES[name]}
    </svg>
  );
}
