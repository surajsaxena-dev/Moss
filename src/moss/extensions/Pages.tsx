/**
 * The pages of your extensions, in a pane beside the editor: a preview, a text that an extension made, or
 * two texts to compare. The editor gets narrower; nothing covers it. Drag the edge to size the pane.
 */
import { type CSSProperties, useEffect, useMemo, useState } from 'react';
import { CodeBox } from '../../ui/CodeBox.tsx';
import { Glyph } from '../../ui/icons.tsx';
import { languageOf } from '../languages.ts';
import { themeOf, useMoss } from '../moss.ts';
import { useCode } from '../store.ts';
import { webEvent } from './answers.ts';
import { dropPage, type Page, useAsks } from './ask.ts';
import { compareRows } from './compare.ts';
import { WebFrame } from './Views.tsx';

/** The part of the room that the pane has, until you close Moss. */
let part = 0.44;
const LEAST = 0.2;
const MOST = 0.75;

export function HostPages({ repoId }: { repoId: string }) {
  const all = useAsks((s) => s.pages);
  const front = useAsks((s) => s.page);
  const pages = useMemo(() => all.filter((p) => p.repoId === repoId), [all, repoId]);
  const page = pages.find((p) => p.id === front) ?? pages.at(-1);
  const [size, setSize] = useState(part);
  const [drag, setDrag] = useState(false);
  if (!page) return null;
  const take = (next: number) => {
    part = Math.min(MOST, Math.max(LEAST, next));
    setSize(part);
  };
  return (
    <aside
      className="mh-pane"
      style={{ '--part': `${size * 100}%` } as CSSProperties}
      aria-label="Pages of your extensions"
      data-testid="ext-pane"
    >
      {/* biome-ignore lint/a11y/useSemanticElements: an edge that you drag */}
      <div
        className="mh-edge"
        role="separator"
        aria-orientation="vertical"
        aria-label="Size of the page"
        aria-valuenow={Math.round(size * 100)}
        tabIndex={0}
        onPointerDown={(e) => {
          e.currentTarget.setPointerCapture(e.pointerId);
          setDrag(true);
        }}
        onPointerMove={(e) => {
          if (!drag) return;
          const room = e.currentTarget.closest('.moss-shell-body')?.getBoundingClientRect();
          if (room) take((room.right - e.clientX) / room.width);
        }}
        onPointerUp={() => setDrag(false)}
        onPointerCancel={() => setDrag(false)}
        onDoubleClick={() => take(0.44)}
        onKeyDown={(e) => {
          const by = { ArrowLeft: 0.03, ArrowRight: -0.03 }[e.key];
          if (!by) return;
          e.preventDefault();
          take(size + by);
        }}
      />
      <div className="mh-pane-head" role="tablist" aria-label="Pages">
        {pages.map((p) => (
          <span key={p.id} className={`mh-tab ${p === page ? 'is-on' : ''}`}>
            <button
              type="button"
              role="tab"
              aria-selected={p === page}
              title={p.ext ? `${p.title}, from ${p.ext}` : p.title}
              onClick={() => useAsks.setState({ page: p.id })}
            >
              <Glyph name={p.kind === 'diff' ? 'compare' : 'file'} size={12} />
              <span className="mh-tab-name">{p.title}</span>
            </button>
            <button
              type="button"
              className="mh-x"
              aria-label={`Close ${p.title}`}
              onClick={() => {
                if (p.kind === 'web') webEvent(p, 'closed');
                dropPage(p.id);
              }}
            >
              <Glyph name="close" size={10} />
            </button>
          </span>
        ))}
      </div>
      {pages.map((p) => (
        <div
          key={p.id}
          className={`mh-pane-body ${drag ? 'is-still' : ''}`}
          role="tabpanel"
          aria-label={p.title}
          hidden={p !== page}
        >
          <PageBody page={p} shown={p === page} />
        </div>
      ))}
    </aside>
  );
}

function PageBody({ page, shown }: { page: Page; shown: boolean }) {
  const { id, repoId, kind } = page;
  // The extension hears when its page goes behind another one.
  useEffect(() => {
    if (kind === 'web') webEvent({ id, repoId }, 'shown', shown);
  }, [id, repoId, kind, shown]);
  if (page.kind === 'web') return <WebFrame url={page.url} title={page.title} />;
  if (page.kind === 'text') return <TextPage key={page.text} title={page.title} text={page.text} />;
  return <Compare left={page.left} right={page.right} />;
}

function TextPage({ title, text }: { title: string; text: string }) {
  const ide = useCode((s) => s.ide);
  const theme = useMoss((s) => themeOf(ide, s));
  const language = useMemo(() => languageOf(title), [title]);
  return (
    <CodeBox
      readOnly
      initial={text}
      language={language}
      label={title}
      ideTheme={theme}
      className="mh-text"
    />
  );
}

function Compare({ left, right }: { left: string; right: string }) {
  const rows = useMemo(() => compareRows(left, right), [left, right]);
  if (!rows.length) return <p className="rumi-moss-note">The two texts are the same.</p>;
  return (
    <div className="mh-diff" data-testid="ext-diff">
      {rows.map((r) =>
        r.kind === 'gap' ? (
          <div key={`gap${r.id}`} className="mh-diff-gap">
            {r.text}
          </div>
        ) : (
          <div key={r.id} className={`mh-diff-row is-${r.kind}`}>
            <span className="mh-diff-num">{r.old ?? ''}</span>
            <span className="mh-diff-num">{r.now ?? ''}</span>
            <i aria-hidden>{r.kind === 'add' ? '+' : r.kind === 'del' ? '−' : ''}</i>
            <code>{r.text}</code>
          </div>
        ),
      )}
    </div>
  );
}
