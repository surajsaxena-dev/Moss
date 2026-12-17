/** The icons of the extension store: one line on a 16 px grid, as the other icons of Moss. */
import type { ShelfGlyph } from './model.ts';

type Name =
  | ShelfGlyph
  | 'close'
  | 'back'
  | 'file'
  | 'link'
  | 'down'
  | 'star'
  | 'check'
  | 'search'
  | 'more'
  | 'out';

const LINES: Record<Name, string> = {
  discover: 'M8 2.2 9.5 6.5 13.8 8 9.5 9.5 8 13.8 6.5 9.5 2.2 8 6.5 6.5z',
  installed: 'M3 8.2 6.4 11.6 13 4.6',
  colors:
    'M8 2.5a5.5 5.5 0 1 0 0 11c1.2 0 1.4-1 .9-1.8-.6-1 .1-2 1.2-2h1.6a1.8 1.8 0 0 0 1.8-1.8C13.5 4.9 11 2.5 8 2.5zM5.3 8h.01M6.6 5.3h.01M9.7 5.2h.01',
  icons: 'M4 2.5h5l3 3v8H4zM9 2.5v3h3',
  snippets: 'M5.5 4.5 2.5 8l3 3.5M10.5 4.5l3 3.5-3 3.5',
  languages:
    'M2.5 4h6M5.5 2.5V4M4 4c0 2.5 2 4.5 4 5M7 4c0 2-1.8 4.5-4.5 5.5M8.5 13.5l2.3-5 2.3 5M9.2 12h3.3',
  format: 'M2.5 4h11M5 7h8.5M2.5 10h11M5 13h6',
  lint: 'M2.5 11.5c1.5-3 2.5 1 4-1.5s2.5 1 4-1.5 1.5 0 3-1.5M3 4.5h5',
  debug:
    'M5.5 6a2.5 2.5 0 0 1 5 0v.5h-5zM5 6.5h6V9.5a3 3 0 0 1-6 0zM8 9v3.5M2.5 8.5H5M11 8.5h2.5M3.5 4.5 5 6M12.5 4.5 11 6',
  tests:
    'M6 2.5h4M6.8 2.5v4L3.5 12.2a.8.8 0 0 0 .7 1.3h7.6a.8.8 0 0 0 .7-1.3L9.2 6.5v-4M5.2 10h5.6',
  ai: 'M7.5 2.5 8.8 6 12.2 7.3 8.8 8.6 7.5 12 6.2 8.6 2.8 7.3 6.2 6zM12.5 10.5l.5 1.2 1.2.5-1.2.5-.5 1.2',
  notebooks: 'M4 2.5h8a1 1 0 0 1 1 1v9a1 1 0 0 1-1 1H4zM4 2.5v11M2.5 5H4M2.5 8H4M2.5 11H4M7 6h3.5',
  git: 'M4.5 3v10M11.5 6a1.6 1.6 0 1 0 0-3.2 1.6 1.6 0 0 0 0 3.2zM11.5 6c0 3-7 1.5-7 4.8',
  keys: 'M2.5 4.5h11v7h-11zM5 7h.01M8 7h.01M11 7h.01M5.5 9.5h5',
  close: 'M4 4l8 8M12 4l-8 8',
  back: 'M9.5 3.5 5 8l4.5 4.5',
  file: 'M4 2.5h5l3 3v8H4zM8 7v4M6.2 9.3 8 11l1.8-1.7',
  link: 'M6.8 9.2l2.4-2.4M7.2 5.2l1.3-1.3a2.5 2.5 0 0 1 3.6 3.6l-1.3 1.3M8.8 10.8l-1.3 1.3a2.5 2.5 0 0 1-3.6-3.6l1.3-1.3',
  down: 'M8 3v7M5 7.5 8 10.5l3-3M3.5 13h9',
  star: 'M8 2.5l1.7 3.5 3.8.5-2.8 2.6.7 3.9L8 11.2 4.6 13l.7-3.9L2.5 6.5 6.3 6z',
  check: 'M3.5 8.3 6.6 11.3 12.5 5',
  search: 'M7 11.5a4.5 4.5 0 1 0 0-9 4.5 4.5 0 0 0 0 9zM10.3 10.3 13.5 13.5',
  more: 'M4 8h.01M8 8h.01M12 8h.01',
  out: 'M6 3.5H3.5v9h9V10M9 2.5h4.5V7M13.2 2.8 7.5 8.5',
};

const DOTS: ReadonlySet<Name> = new Set(['more']);

export function StoreGlyph({
  name,
  size = 14,
  fill = false,
}: {
  name: Name;
  size?: number;
  fill?: boolean;
}) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill={fill ? 'currentColor' : 'none'}
      stroke="currentColor"
      strokeWidth={DOTS.has(name) ? 2 : 1.35}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
    >
      <path d={LINES[name]} />
    </svg>
  );
}
