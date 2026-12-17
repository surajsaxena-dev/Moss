/**
 * The icons of the room of Pulse, on a grid of 16, drawn with strokes in the
 * color of the text. Each one is decorative: the text or the label of its
 * button says what it is.
 */
const PATHS: Record<string, string> = {
  spool: 'M3.5 4h9M3.5 8h9M3.5 12h9M5.5 4v8M10.5 4v8',
  folder:
    'M2 4.5A1.5 1.5 0 0 1 3.5 3h2.6l1.4 1.5h5A1.5 1.5 0 0 1 14 6v5.5a1.5 1.5 0 0 1-1.5 1.5h-9A1.5 1.5 0 0 1 2 11.5z',
  plus: 'M8 3v10M3 8h10',
  send: 'M3 8h9.5M9 4.5 12.5 8 9 11.5',
  copy: 'M5.5 5.5h7v7h-7zM3.5 10.5v-7h7',
  gear: 'M8 5.6a2.4 2.4 0 1 0 0 4.8 2.4 2.4 0 0 0 0-4.8zM8 1.8v1.9M8 12.3v1.9M1.8 8h1.9M12.3 8h1.9M3.6 3.6l1.3 1.3M11.1 11.1l1.3 1.3M3.6 12.4l1.3-1.3M11.1 4.9l1.3-1.3',
  spark: 'M8 2l1.3 3.7L13 7l-3.7 1.3L8 12l-1.3-3.7L3 7l3.7-1.3z',
  clock: 'M8 3a5 5 0 1 0 0 10A5 5 0 0 0 8 3zM8 5.5V8l1.8 1.2',
  pin: 'M6 2.5h4l-.6 3.8 2.1 2.2v1.3h-7V8.5l2.1-2.2zM8 9.8V14',
  check: 'm3.5 8.5 3 3 6-7',
  x: 'm4 4 8 8M12 4l-8 8',
  tree: 'M3.5 3h4M5.5 3v10M5.5 8h3M5.5 13h3M10.5 8h2.5M10.5 13h2.5',
  table: 'M2.5 3.5h11v9h-11zM2.5 6.5h11M6.5 6.5v6',
  bars: 'M3 13V9M6.5 13V5M10 13V7.5M13.5 13V3',
  eye: 'M1.5 8s2.5-4.5 6.5-4.5S14.5 8 14.5 8 12 12.5 8 12.5 1.5 8 1.5 8zM8 6.2a1.8 1.8 0 1 0 0 3.6 1.8 1.8 0 0 0 0-3.6z',
  code: 'm6 5-3 3 3 3M10 5l3 3-3 3',
  shape: 'M2.5 3.5h4v4h-4zM9.5 8.5h4v4h-4zM6.5 5.5h5v3',
  diff: 'M4.5 2.5v5M2 5h5M9 11h5',
  stats: 'M2.5 13.5h11M4 11l3-4 2.5 2 3.5-5',
  play: 'M5 3.5v9l7-4.5z',
  lock: 'M5.5 7V5a2.5 2.5 0 0 1 5 0v2M4 7h8v6H4z',
  doc: 'M4 2.5h5l3 3v8H4zM9 2.5v3h3',
  info: 'M8 3a5 5 0 1 0 0 10A5 5 0 0 0 8 3zM8 7.2V11M8 5.2v.1',
  restore: 'M3 8a5 5 0 1 0 1.6-3.7M3 3v2.5h2.5',
  pencil: 'M11 2.8l2.2 2.2L6 12.2l-2.8.6.6-2.8zM9.5 4.3l2.2 2.2',
  trash: 'M3.5 4.5h9M6.5 4.5V3h3v1.5M5 4.5l.5 8h5l.5-8',
  globe:
    'M8 2.5a5.5 5.5 0 1 0 0 11 5.5 5.5 0 0 0 0-11zM2.5 8h11M8 2.5c2 2 2 9 0 11M8 2.5c-2 2-2 9 0 11',
  search: 'M7 2.8a4.2 4.2 0 1 0 0 8.4 4.2 4.2 0 0 0 0-8.4zM10.2 10.2l3.3 3.3',
  expand: 'M9.5 2.5h4v4M13.3 2.7 9.2 6.8M6.5 13.5h-4v-4M2.7 13.3l4.1-4.1',
  similar: 'M2.5 2.5h7v7h-7zM6.5 12v1.5h7v-7H12',
  picture: 'M2.5 3h11v10h-11zM3 11.5l3-3.2 2 2 2.3-2.8 2.9 3.4M5.8 5.6v.1',
  chev: 'M6 3.5 10.5 8 6 12.5',
  down: 'm4 6 4 4 4-4',
  open: 'M6 3H3.5v9.5H13V10M8.5 3H13v4.5M13 3 7.5 8.5',
  rail: 'M2.5 8h11M4.5 8a1.5 1.5 0 1 0 0 .01M8 8a1.5 1.5 0 1 0 0 .01M11.5 8a1.5 1.5 0 1 0 0 .01',
};

export function Ico({
  name,
  size = 14,
  stroke = 1.6,
}: {
  name: string;
  size?: number;
  stroke?: number;
}) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth={stroke}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
    >
      <path d={PATHS[name] ?? ''} />
    </svg>
  );
}
