/**
 * Small parts of the assistant panels: the glint button, icons, and text
 * from a model shown as text (code blocks and inline code too, never HTML).
 */
import type { ButtonHTMLAttributes, ReactNode } from 'react';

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

/** Inline code in a line of text: `code` becomes a code element, as text. */
function Inline({ text }: { text: string }) {
  const parts = text.split(/(`[^`\n]+`)/);
  return (
    <>
      {parts.map((p, i) =>
        p.startsWith('`') && p.endsWith('`') && p.length > 2 ? (
          // biome-ignore lint/suspicious/noArrayIndexKey: the parts of one fixed text.
          <code key={i}>{p.slice(1, -1)}</code>
        ) : (
          p
        ),
      )}
    </>
  );
}

/** The words of a model: paragraphs and code blocks, all as text. */
export function ModelText({ text, live = false }: { text: string; live?: boolean }) {
  const blocks = text.split(/```/);
  return (
    <div className="ai-said">
      {blocks.map((b, i) => {
        if (i % 2 === 1) {
          const nl = b.indexOf('\n');
          const lang = nl > 0 ? b.slice(0, nl).trim() : '';
          const code = nl >= 0 ? b.slice(nl + 1) : b;
          return (
            // biome-ignore lint/suspicious/noArrayIndexKey: the blocks of one fixed text.
            <div className="ai-code" key={i}>
              <header>
                <span>{lang || 'Code'}</span>
                <button type="button" onClick={() => void navigator.clipboard?.writeText(code)}>
                  Copy
                </button>
              </header>
              <pre>{code.replace(/\n$/, '')}</pre>
            </div>
          );
        }
        return b
          .split(/\n{2,}/)
          .filter((p) => p.trim())
          .map((p, j) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: the paragraphs of one fixed text.
            <p key={`${i}-${j}`}>
              <Inline text={p} />
            </p>
          ));
      })}
      {live ? <span className="ai-caret" aria-hidden /> : null}
    </div>
  );
}

export function timeOf(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const today = new Date();
  return d.toDateString() === today.toDateString()
    ? d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })
    : d.toLocaleDateString([], { month: 'short', day: 'numeric' });
}
