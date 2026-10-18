/**
 * The file icon of Moss: a small paper with a tint at its foot, as the
 * papers of the repo view of Rumi. The tint tells the kind of the file.
 */
import { type CSSProperties, useId } from 'react';

const TINT: Record<string, string> = {
  ts: '#5AA9FF',
  mts: '#5AA9FF',
  cts: '#5AA9FF',
  tsx: '#9B7BFF',
  jsx: '#9B7BFF',
  js: '#F5C451',
  mjs: '#F5C451',
  cjs: '#F5C451',
  py: '#4FD1A0',
  pyi: '#4FD1A0',
  ipynb: '#FF9E6B',
  go: '#38BDF8',
  rs: '#FF8A5C',
  swift: '#FF7A59',
  java: '#E8A15A',
  kt: '#B48CFF',
  r: '#5AA9FF',
  rb: '#FB5C8C',
  php: '#9B7BFF',
  c: '#8FA8D8',
  h: '#8FA8D8',
  cpp: '#8FA8D8',
  cs: '#9B7BFF',
  sql: '#FB7FA5',
  css: '#38BDF8',
  scss: '#FB7FA5',
  html: '#FF8A5C',
  md: '#B9A4FF',
  mdx: '#B9A4FF',
  txt: '#A7A3B8',
  json: '#FF9E6B',
  yaml: '#FFC845',
  yml: '#FFC845',
  toml: '#FFC845',
  csv: '#7FE0B5',
  tsv: '#7FE0B5',
  svg: '#2EE6A8',
  png: '#FFC845',
  jpg: '#FFC845',
  sh: '#2EE6A8',
  lock: '#8D88A2',
  // Pulse: a request, in the sky of its room.
  http: '#6CC9E6',
};

/** The tint of a file name. */
export function tintOf(name: string): string {
  const base = name.split('/').pop() ?? name;
  if (base.startsWith('.')) return '#8D88A2';
  const ext = base.includes('.') ? (base.split('.').pop() ?? '').toLowerCase() : '';
  return TINT[ext] ?? '#A7A3B8';
}

/** A paper icon for a file. Its tint is also --paper-tint, so a look can draw it as a dot. */
export function Paper({ name, size = 14 }: { name: string; size?: number }) {
  const id = useId().replace(/[^a-zA-Z0-9_-]/g, '');
  const tint = tintOf(name);
  // Pulse: a request is a thread that goes out and comes back.
  if (/\.http$/i.test(name))
    return (
      <svg
        className="rumi-paper-icon pl-paper"
        width={size}
        height={size}
        viewBox="0 0 16 16"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.4"
        strokeLinecap="round"
        style={{ '--paper-tint': tint } as CSSProperties}
        aria-hidden
      >
        <circle cx="3.3" cy="4.8" r="1.6" />
        <path d="M4.9 4.8h6.3a3.2 3.2 0 0 1 0 6.4H4.6" />
        <circle cx="3.4" cy="11.2" r="1.6" fill="currentColor" stroke="none" />
      </svg>
    );
  return (
    <svg
      className="rumi-paper-icon"
      width={size}
      height={Math.round(size * 1.14)}
      viewBox="0 0 14 16"
      style={{ '--paper-tint': tint } as CSSProperties}
      aria-hidden
    >
      <defs>
        <linearGradient id={`pp${id}`} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0.38" stopColor="var(--moss-paper, #E3E8EF)" />
          <stop offset="1" stopColor={tint} />
        </linearGradient>
      </defs>
      <rect
        x="1.5"
        y="1"
        width="11"
        height="14"
        rx="2.8"
        fill={`url(#pp${id})`}
        stroke="var(--moss-paper-edge, transparent)"
        strokeWidth="0.8"
      />
      <rect x="4" y="4.1" width="6" height="1.3" rx="0.65" fill="rgba(40, 48, 70, 0.32)" />
      <rect x="4" y="6.6" width="4" height="1.3" rx="0.65" fill="rgba(40, 48, 70, 0.22)" />
    </svg>
  );
}
