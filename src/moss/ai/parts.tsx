/**
 * Small parts of the assistant panels: the glint button, icons, and the words
 * of a model (Markdown as elements, never as HTML).
 */
import type { ButtonHTMLAttributes, ReactNode } from 'react';
import { Reply } from './markdown.tsx';

/** A glint button: a thin rim, two streaks of the hue on the rim, and a glow on hover. */
export function Glint({
  children,
  tone = 'q',
  size,
  className = '',
  ...rest
}: ButtonHTMLAttributes<HTMLButtonElement> & {
  tone?: 'p' | 'q';
  size?: 'sm' | 'ico';
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      className={`ai-gb ai-gb-${tone}${size ? ` ai-gb-${size}` : ''} ${className}`}
      {...rest}
    >
      <span className="ai-glow" aria-hidden />
      {children}
    </button>
  );
}

const PATHS = {
  plus: 'M12 5v14M5 12h14',
  list: 'M4 7h16M4 12h16M4 17h10',
  close: 'M7 7l10 10M17 7L7 17',
  check: 'M5 12l4 4 10-10',
  send: 'M12 19V5M6 11l6-6 6 6',
  attach: 'M20 11l-8 8a5 5 0 01-7-7l8-8a3.5 3.5 0 015 5l-8 8a2 2 0 01-3-3l7-7',
  tools: 'M9 3v5M15 3v5M7 8h10v3a5 5 0 01-10 0V8zM12 16v5',
  up: 'M6 15l6-6 6 6',
  down: 'M6 9l6 6 6-6',
  warn: 'M12 4l9 16H3zM12 10v4M12 17h.01',
  stop: 'M9 9l6 6M15 9l-6 6',
  key: 'M11 12l9-9M16 7l3 3',
  mac: 'M4 5h16v11H4zM8 20h8M12 16v4',
  branch: 'M6 3v12M18 9a3 3 0 11-3-3M18 9c0 4-6 3-9 6',
  shield: 'M12 3l8 3v6c0 5-3.5 8-8 9-4.5-1-8-4-8-9V6z',
  get: 'M12 3v12M7 10l5 5 5-5M5 21h14',
  ask: 'M9.5 9.5a2.5 2.5 0 015 0c0 1.5-2.5 2-2.5 3.5M12 17h.01',
  lock: 'M5 11h14v9H5zM8 11V8a4 4 0 018 0v3',
  open: 'M7 17L17 7M9 7h8v8',
  search: 'M20 20l-4.5-4.5M11 17a6 6 0 100-12 6 6 0 000 12z',
  prompt: 'M4 6l5 5-5 5M12 17h8',
  cube: 'M12 3l8 4.5v9L12 21l-8-4.5v-9zM12 12l8-4.5M12 12v9M12 12L4 7.5',
} as const;

export type IconName = keyof typeof PATHS;

export function Icon({ name, size = 16 }: { name: IconName; size?: number }) {
  return (
    <svg
      className="ai-ic"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.8}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
    >
      {name === 'key' ? <circle cx="8" cy="15" r="4" /> : null}
      <path d={PATHS[name]} />
    </svg>
  );
}

/** The icon of a mode, or any path in a 24 px box, drawn with the stroke of the panels. */
export function PathIcon({ d, className = 'ai-pi' }: { d: string; className?: string }) {
  return (
    <svg className={className} viewBox="0 0 24 24" aria-hidden>
      <path d={d} />
    </svg>
  );
}

/**
 * The words of a model: Markdown, with JSON indented and colored. The text is data: it becomes
 * elements, never HTML (markdown.tsx). `repoId` lets a link to a file of the repo open in Moss.
 */
export function ModelText({
  text,
  live = false,
  repoId = null,
}: {
  text: string;
  live?: boolean;
  repoId?: string | null;
}) {
  return <Reply text={text} live={live} repoId={repoId} />;
}

export function timeOf(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const today = new Date();
  return d.toDateString() === today.toDateString()
    ? d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })
    : d.toLocaleDateString([], { month: 'short', day: 'numeric' });
}
