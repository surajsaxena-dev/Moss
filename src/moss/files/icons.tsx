/**
 * The small pictures of the file views, drawn on a 20 × 20 grid with a line of
 * 1.6 px that takes the color of the text around them.
 */
import type { ReactNode } from 'react';

export type FileIconName =
  | 'folder'
  | 'file'
  | 'file-plus'
  | 'folder-plus'
  | 'pencil'
  | 'copy'
  | 'move'
  | 'trash'
  | 'check'
  | 'close'
  | 'warn'
  | 'more'
  | 'drop';

const DOT = { fill: 'currentColor', stroke: 'none' } as const;

const SHAPES: Record<FileIconName, ReactNode> = {
  folder: (
    <path d="M3 6.4A1.9 1.9 0 0 1 4.9 4.5h2.9l1.6 1.8h5.7A1.9 1.9 0 0 1 17 8.2v5.4a1.9 1.9 0 0 1-1.9 1.9H4.9A1.9 1.9 0 0 1 3 13.6z" />
  ),
  file: (
    <>
      <path d="M5.5 3h5.6l3.4 3.4v9.6a1 1 0 0 1-1 1h-8a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1z" />
      <path d="M11 3v3.6h3.5" />
    </>
  ),
  'file-plus': (
    <>
      <path d="M5.5 3h5.6l3.4 3.4v9.6a1 1 0 0 1-1 1h-8a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1z" />
      <path d="M10 9.4v4.2M7.9 11.5h4.2" />
    </>
  ),
  'folder-plus': (
    <>
      <path d="M3 6.4A1.9 1.9 0 0 1 4.9 4.5h2.9l1.6 1.8h5.7A1.9 1.9 0 0 1 17 8.2v5.4a1.9 1.9 0 0 1-1.9 1.9H4.9A1.9 1.9 0 0 1 3 13.6z" />
      <path d="M10 8.8v4M8 10.8h4" />
    </>
  ),
  pencil: (
    <>
      <path d="M12.6 4.6l2.8 2.8" />
      <path d="M4.5 15.5l.6-3 8-8 2.4 2.4-8 8z" />
    </>
  ),
  copy: (
    <>
      <rect x="7.5" y="7.5" width="8" height="8" rx="1.6" />
      <path d="M12.5 7.5V5.6A1.6 1.6 0 0 0 10.9 4H5.6A1.6 1.6 0 0 0 4 5.6v5.3a1.6 1.6 0 0 0 1.6 1.6h1.9" />
    </>
  ),
  move: (
    <>
      <path d="M3 6.4A1.9 1.9 0 0 1 4.9 4.5h2.9l1.6 1.8h5.7A1.9 1.9 0 0 1 17 8.2v5.4a1.9 1.9 0 0 1-1.9 1.9H4.9A1.9 1.9 0 0 1 3 13.6z" />
      <path d="M7 11h6M11 8.9l2 2.1-2 2.1" />
    </>
  ),
  trash: (
    <>
      <path d="M4.5 6h11" />
      <path d="M8 6V4.4a.9.9 0 0 1 .9-.9h2.2a.9.9 0 0 1 .9.9V6" />
      <path d="M5.8 6l.6 9.1a1.2 1.2 0 0 0 1.2 1.1h4.8a1.2 1.2 0 0 0 1.2-1.1L14.2 6" />
    </>
  ),
  check: <path d="M4.5 10.5l3.5 3.5 7.5-8" />,
  close: (
    <>
      <path d="M5.5 5.5l9 9" />
      <path d="M14.5 5.5l-9 9" />
    </>
  ),
  warn: (
    <>
      <path d="M10 3.6l7 12.4H3z" />
      <path d="M10 8.6v3.4" />
      <circle cx="10" cy="14.2" r="0.9" {...DOT} />
    </>
  ),
  more: (
    <>
      <circle cx="5" cy="10" r="1.2" {...DOT} />
      <circle cx="10" cy="10" r="1.2" {...DOT} />
      <circle cx="15" cy="10" r="1.2" {...DOT} />
    </>
  ),
  drop: (
    <>
      <path d="M10 3.5v8" />
      <path d="M6.8 8.6L10 11.8l3.2-3.2" />
      <path d="M4.5 13.2v1.3a1.2 1.2 0 0 0 1.2 1.2h8.6a1.2 1.2 0 0 0 1.2-1.2v-1.3" />
    </>
  ),
};

export function FileIcon({ name, size = 16 }: { name: FileIconName; size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 20 20"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.6}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
      className="block shrink-0"
    >
      {SHAPES[name]}
    </svg>
  );
}
