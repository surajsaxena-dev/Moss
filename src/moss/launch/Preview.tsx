/**
 * The sheet "A preview before anything is written". It drops from the top of
 * the window and lists each file with its added lines, line by line. Save
 * writes them; Cancel (or Esc) leaves the repo as it was.
 */

import { useRef, useState } from 'react';
import { Orb } from '../../ui/fx/index.ts';
import { Glyph } from '../../ui/icons.tsx';
import { useDialogFocus } from '../focus.ts';
import { useSheetKeys } from '../Guard.tsx';
import { addsOf, headOf, type PreviewFile } from './diff.ts';
import { cancelPreview, savePreview, titleOf, usePreview } from './preview.ts';
import { Scroll } from './Scroll.tsx';

function FileCard({ f, saved }: { f: PreviewFile; saved: boolean }) {
  const [all, setAll] = useState(false);
  const shown = all ? f.lines : headOf(f);
  // The lines of a diff have no identity of their own: a number in the list names each.
  const rows = shown.map((l, i) => ({ ...l, id: `${i}:${l.kind}` }));
  const more = f.lines.length - shown.length;
  return (
    <li className={`lp-file ${saved ? 'is-saved' : ''}`} data-testid="preview-file">
      <div className="lp-file-head">
        <span className="lp-file-path" data-testid="preview-path">
          {f.path}
        </span>
        {f.before !== null && !f.same ? (
          <span className="lp-file-tag">Changes the file</span>
        ) : null}
        <span className={`lp-file-adds ${f.same ? 'is-same' : ''}`} data-testid="preview-adds">
          {saved ? 'Saved' : addsOf(f)}
        </span>
      </div>
      {f.why ? <p className="lp-file-why">{f.why}</p> : null}
      {f.same ? null : (
        <Scroll className="lp-diff" label={`Lines of ${f.path}`}>
          {rows.map((l) => (
            <span
              key={l.id}
              className={`lp-dl is-${l.kind === '+' ? 'add' : l.kind === '-' ? 'del' : 'ctx'}`}
            >
              <i aria-hidden>{l.kind === ' ' ? '' : l.kind === '+' ? '+' : '−'}</i>
              {l.text}
              {'\n'}
            </span>
          ))}
        </Scroll>
      )}
      {f.same ? null : more > 0 || all ? (
        <button type="button" className="lp-link lp-file-more" onClick={() => setAll((a) => !a)}>
          {all ? 'Show fewer lines' : `Show all ${f.lines.length} lines`}
        </button>
      ) : null}
    </li>
  );
}

export function PreviewSheet() {
  const request = usePreview((s) => s.request);
  const items = usePreview((s) => s.items);
  const saved = usePreview((s) => s.saved);
  const busy = usePreview((s) => s.busy);
  const error = usePreview((s) => s.error);
  const skipped = usePreview((s) => s.skipped);
  if (!request) return null;
  return (
    <Sheet
      who={request.who}
      items={items}
      saved={saved}
      busy={busy}
      error={error}
      skipped={skipped}
    />
  );
}

function Sheet({
  who,
  items,
  saved,
  busy,
  error,
  skipped,
}: {
  who: Parameters<typeof titleOf>[0];
  items: PreviewFile[];
  saved: string[];
  busy: boolean;
  error: string | null;
  skipped: Array<{ path: string; reason: string }>;
}) {
  const box = useRef<HTMLDivElement | null>(null);
  const primary = useRef<HTMLButtonElement | null>(null);
  useDialogFocus(box, primary);
  useSheetKeys(box);
  const todo = items.filter((f) => !f.same);
  const left = todo.filter((f) => !saved.includes(f.path)).length;
  const title = titleOf(who, items.length);
  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: a click outside the sheet closes it
    // biome-ignore lint/a11y/useKeyWithClickEvents: Escape closes it too
    <div
      className="rumi-dialog-back rumi-sheet-back lp-sheet-back"
      onClick={() => !busy && cancelPreview()}
    >
      <div
        ref={box}
        tabIndex={-1}
        className="rumi-sheet lp-sheet"
        role="dialog"
        aria-modal="true"
        aria-labelledby="lp-sheet-title"
        onClick={(e) => e.stopPropagation()}
        onKeyDown={(e) => {
          if (e.key === 'Escape') {
            e.preventDefault();
            e.stopPropagation();
            cancelPreview();
          }
        }}
        data-testid="preview-sheet"
      >
        <header className="rumi-sheet-head">
          <span className="rumi-sheet-mark" aria-hidden>
            <Glyph name="file" size={20} />
          </span>
          <div className="min-w-0 flex-1">
            <h2 id="lp-sheet-title" className="rumi-sheet-title">
              {title}
            </h2>
            <p className="rumi-sheet-sub">
              Each file shows first, line by line. Save writes them. Cancel leaves the repo as it
              was.
            </p>
          </div>
        </header>
        <div className="rumi-sheet-body">
          <ul className="lp-files" aria-label="Files to write">
            {items.map((f) => (
              <FileCard key={f.path} f={f} saved={saved.includes(f.path)} />
            ))}
          </ul>
          {skipped.length > 0 ? (
            <ul className="lp-skipped" aria-label="Files that Moss left out">
              {skipped.map((s) => (
                <li key={s.path}>
                  <b>{s.path}</b> is left out. {s.reason}
                </li>
              ))}
            </ul>
          ) : null}
          {error ? (
            <p className="lp-ai-note is-bad" role="alert" data-testid="preview-error">
              {error}
            </p>
          ) : null}
        </div>
        <footer className="rumi-sheet-foot">
          <p className="rumi-sheet-note">
            {todo.length === 0
              ? 'Every file is there already.'
              : 'Moss writes in this repo only, with the consent for changes.'}
          </p>
          <button
            type="button"
            className="lp-btn"
            disabled={busy}
            onClick={cancelPreview}
            data-testid="preview-cancel"
          >
            Cancel
          </button>
          <button
            ref={primary}
            type="button"
            className="lp-btn is-primary"
            disabled={busy || todo.length === 0}
            onClick={() => void savePreview()}
            data-testid="preview-save"
          >
            {busy ? <Orb activity="writing" size={20} /> : null}
            {busy
              ? 'Saving…'
              : saved.length > 0 && left > 0
                ? `Save ${left} more ${left === 1 ? 'file' : 'files'}`
                : `Save ${todo.length} ${todo.length === 1 ? 'file' : 'files'}`}
          </button>
        </footer>
      </div>
    </div>
  );
}
