/**
 * "Changes to write" in the room: an amber pill in the head when changes
 * wait, and a sheet that shows each one with its file and its lines. Write
 * writes them all (each file checks its sha); Drop takes one away.
 */
import { useMemo, useRef } from 'react';
import { useDialogFocus } from '../../focus.ts';
import { drop, usePending, writeChanges } from '../pending.ts';
import { Ico } from './icons.tsx';
import { useRoomUi } from './state.ts';

/** The changes of a repo that wait (a selector that keeps its list between renders). */
function usePendingOf(repoId: string) {
  const all = usePending((s) => s.items);
  return useMemo(() => all.filter((c) => c.repoId === repoId), [all, repoId]);
}

export function TrayPill({ repoId }: { repoId: string }) {
  const items = usePendingOf(repoId);
  const n = usePending((s) => s.n);
  if (items.length === 0) return null;
  return (
    <button
      key={n}
      type="button"
      className="pr-tray is-fresh"
      onClick={() => useRoomUi.setState({ tray: true })}
      data-testid="pulse-tray"
    >
      {items.length} {items.length === 1 ? 'change' : 'changes'} to write
    </button>
  );
}

export function TraySheet({ repoId }: { repoId: string }) {
  const open = useRoomUi((s) => s.tray);
  return open ? <Tray repoId={repoId} /> : null;
}

/** The open sheet: Write holds the focus; Esc gives it back to the pill. */
function Tray({ repoId }: { repoId: string }) {
  const items = usePendingOf(repoId);
  const sheet = useRef<HTMLDivElement | null>(null);
  const write = useRef<HTMLButtonElement | null>(null);
  useDialogFocus(sheet, write);
  const close = () => useRoomUi.setState({ tray: false });
  return (
    <>
      <button type="button" className="pr-dim" aria-label="Close" onClick={close} />
      <div
        ref={sheet}
        className="pr-sheet pr-glass pr-tsheet"
        role="dialog"
        aria-label="Changes to write"
        onKeyDown={(e) => {
          if (e.key === 'Escape') close();
        }}
        data-testid="pulse-tray-sheet"
      >
        <div className="pr-sh">
          <h3>Changes to write</h3>
          <span className="pr-sp pr-cap">{items.length} waiting</span>
        </div>
        <p>
          Pulse writes nothing to the repo until you say so. Each change shows its file and its
          lines.
        </p>
        {items.length === 0 ? (
          <p className="pr-empty" style={{ marginTop: 12 }}>
            Nothing waits. A check you pick in an answer, a value a script saves, or an idea of
            Assist comes here.
          </p>
        ) : null}
        {items.map((c) => (
          <div key={c.id} className="pr-tgf">
            <header>
              <Ico name="doc" size={12} />
              <span className="pr-mono">{c.path}</span>
              <button type="button" className="pr-btn is-ghost is-sm" onClick={() => drop(c.id)}>
                Drop
              </button>
            </header>
            <div className="pr-from">{c.from}</div>
            {c.lines.map(([k, text], i) => (
              <div
                // biome-ignore lint/suspicious/noArrayIndexKey: the lines of a change keep their order
                key={i}
                className={`pr-dl ${k === '+' ? 'is-add' : k === '-' ? 'is-del' : ''}`}
              >
                <span className="pr-s">{k === '=' ? '' : k === '+' ? '+' : '−'}</span>
                <span className="pr-x">{text}</span>
              </div>
            ))}
          </div>
        ))}
        <div className="pr-btns">
          <button type="button" className="pr-btn is-ghost" onClick={close}>
            Close
          </button>
          {items.length > 0 ? (
            <button
              type="button"
              ref={write}
              className="pr-btn is-pri"
              onClick={() => void writeChanges(repoId).then(() => close())}
              data-testid="pulse-write-all"
            >
              Write {items.length} {items.length === 1 ? 'change' : 'changes'}
            </button>
          ) : null}
        </div>
      </div>
    </>
  );
}
