/**
 * The output of a Jupyter kernel in the console: text with ANSI colors,
 * results, HTML (cleaned with DOMPurify, as pandas tables need), Markdown,
 * JSON, images and errors with their tracebacks.
 *
 * Inside an OutputRepo, the places of the code of the repo in a stream or a
 * traceback are crash links (CrashText.tsx).
 */
import { openUrl } from '@engine';
import { createContext, useContext, useEffect, useMemo, useRef } from 'react';
import { setCleanHtml } from '../security/clean.ts';
import { ansiSpans } from './ansi.ts';
import { CrashText } from './CrashText.tsx';
import type { CellOutput, Mime } from './jupyter.ts';

/** The repo of the outputs inside. Null: the outputs have no crash links. */
export const OutputRepo = createContext<string | null>(null);

export function Ansi({ text, className }: { text: string; className?: string }) {
  const spans = useMemo(() => ansiSpans(text), [text]);
  return (
    <pre className={`rumi-ansi ${className ?? ''}`}>
      {spans.map((s, i) => (
        <span
          // biome-ignore lint/suspicious/noArrayIndexKey: the spans of a text keep their order
          key={i}
          className={[
            s.fg !== null ? `fg-${s.fg}` : '',
            s.bg !== null ? `bg-${s.bg}` : '',
            s.bold ? 'is-bold' : '',
          ]
            .filter(Boolean)
            .join(' ')}
        >
          {s.text}
        </span>
      ))}
    </pre>
  );
}

function Html({ html }: { html: string }) {
  const box = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    if (box.current) setCleanHtml(box.current, html);
  }, [html]);
  return (
    // biome-ignore lint/a11y/useKeyWithClickEvents: the links inside are real links with their own keys
    // biome-ignore lint/a11y/noStaticElementInteractions: one handler for the links of the output
    <div
      ref={box}
      className="rumi-out-html"
      onClick={(e) => {
        // A link of the output never takes Moss away: Rumi opens a web link in a new tab.
        const a = (e.target as HTMLElement).closest('a');
        if (!a) return;
        e.preventDefault();
        const href = a.getAttribute('href') ?? '';
        if (/^https?:/i.test(href)) openUrl(href);
      }}
    />
  );
}

function base64Of(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s);
}

/** The best kind of a MIME bundle that the console can show. */
export function MimeView({ data }: { data: Mime }) {
  for (const mime of ['image/png', 'image/jpeg', 'image/gif']) {
    const v = data[mime];
    if (typeof v === 'string')
      return (
        <img
          className="rumi-out-image"
          src={`data:${mime};base64,${v}`}
          alt="Output of the kernel"
        />
      );
  }
  const svg = data['image/svg+xml'];
  if (typeof svg === 'string') {
    return (
      <img
        className="rumi-out-image"
        src={`data:image/svg+xml;base64,${base64Of(svg)}`}
        alt="Output of the kernel"
      />
    );
  }
  const html = data['text/html'];
  if (typeof html === 'string') return <Html html={html} />;
  const md = data['text/markdown'];
  if (typeof md === 'string') return <pre className="rumi-ansi">{md}</pre>;
  if (data['application/json'] !== undefined) {
    return <pre className="rumi-ansi">{JSON.stringify(data['application/json'], null, 2)}</pre>;
  }
  // Plain text, or another kind that is a text: "text/x-json", "text/csv".
  const texts = Object.keys(data).filter((k) => k.startsWith('text/'));
  const text = data['text/plain'] ?? data[texts[0] ?? ''];
  if (typeof text === 'string') return <Ansi text={text} />;
  return (
    <p className="text-[12px] text-[color:var(--r-ink-muted)]">
      This output has no kind that Moss shows.
    </p>
  );
}

/** The text of a stream or of a traceback: with crash links inside an OutputRepo. */
function OutText({ text, className = '' }: { text: string; className?: string }) {
  const repoId = useContext(OutputRepo);
  if (!repoId) return <Ansi text={text} className={className} />;
  return (
    <pre className={`rumi-ansi ${className}`}>
      <CrashText repoId={repoId} text={text} />
    </pre>
  );
}

export function OutputView({ out }: { out: CellOutput }) {
  if (out.kind === 'stream')
    return <OutText text={out.text} className={out.name === 'stderr' ? 'is-stderr' : ''} />;
  if (out.kind === 'error') {
    return (
      <div className="rumi-out-error" data-testid="console-error">
        <OutText
          text={out.traceback.length ? out.traceback.join('\n') : `${out.ename}: ${out.evalue}`}
        />
      </div>
    );
  }
  return (
    <div className="rumi-out-data">
      {out.result ? <span className="rumi-out-prompt is-out">Out[{out.count ?? ' '}]:</span> : null}
      <MimeView data={out.data} />
    </div>
  );
}
