/**
 * The assistants in the editor: a band over the file in front when changes
 * of an assistant wait in it (or one reads it now), and a card under the
 * line of the next hunk: the change in words, Keep (⌘↵), Skip, and Open in
 * the panel. After the last hunk of a change, Moss writes the kept ones.
 */
import { useEffect, useState } from 'react';
import { Orb } from '../../ui/fx/index.ts';
import { viewOf } from '../docs.ts';
import { useCode } from '../store.ts';
import { lineOfEdit, PROVIDER_NAME, type Thread, wordDiff } from './model.ts';
import { Glint, Icon } from './parts.tsx';
import {
  openAi,
  skipChange,
  skippedOf,
  toggleHunk,
  useAi,
  type Waiting,
  writeAll,
  writeChange,
} from './store.ts';

function useReader(repoId: string, path: string | null) {
  return useAi((s) => {
    if (!path) return null;
    for (const t of Object.values(s.threads)) {
      if (t.session.repoId !== repoId) continue;
      const turn = t.turns[t.turns.length - 1];
      if (
        turn?.state === 'running' &&
        turn.steps.some((st) => st.state === 'running' && st.target === path)
      )
        return t.session.provider;
    }
    return null;
  });
}

export function PresenceLayer({ repoId }: { repoId: string }) {
  const active = useCode((s) => s.active);
  const tab = useCode((s) => s.tabs.find((t) => t.id === s.active));
  const path = tab?.repoId === repoId ? tab.path : null;
  const threads = useAi((s) => s.threads);
  const waits = path ? waitingIn(threads, repoId, path) : [];
  const reader = useReader(repoId, path);
  const [done, setDone] = useState<Record<string, number>>({});
  const [, setTick] = useState(0);

  // The next hunk: the first change with a hunk that you did not decide yet.
  const w = waits.find((x) => (done[x.change.id] ?? 0) < x.change.edits.length);
  const index = w ? (done[w.change.id] ?? 0) : 0;
  const edit = w?.change.edits[index];
  const view = active ? viewOf(active) : null;
  const line = view && edit ? lineOfEdit(view.state.doc.toString(), edit) : null;

  useEffect(() => {
    if (!view) return;
    const move = () => setTick((n) => n + 1);
    view.scrollDOM.addEventListener('scroll', move, { passive: true });
    window.addEventListener('resize', move);
    return () => {
      view.scrollDOM.removeEventListener('scroll', move);
      window.removeEventListener('resize', move);
    };
  }, [view]);

  const decide = async (keep: boolean) => {
    if (!w) return;
    const skipped = skippedOf(useAi.getState(), w.change.id).has(index);
    if (keep === skipped) toggleHunk(w.change.id, index);
    const next = index + 1;
    setDone((d) => ({ ...d, [w.change.id]: next }));
    if (next >= w.change.edits.length) await writeChange(repoId, w);
  };

  useEffect(() => {
    if (!w || line === null) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Enter' && (e.metaKey || e.ctrlKey) && !e.shiftKey) {
        e.preventDefault();
        void decide(true);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  });

  if (!path || (!waits.length && !reader)) return null;
  const who = w?.provider
    ? PROVIDER_NAME[w.provider]
    : reader
      ? PROVIDER_NAME[reader]
      : 'An assistant';
  const rect = view?.dom.getBoundingClientRect();
  let card: { top: number; left: number } | null = null;
  if (view && rect && line !== null && line <= view.state.doc.lines) {
    const at = view.coordsAtPos(view.state.doc.line(line).to);
    if (at && at.bottom > rect.top && at.bottom < rect.bottom - 40)
      card = {
        top: at.bottom + 6,
        left: Math.max(rect.left + 48, Math.min(at.left, rect.right - 380)),
      };
  }
  const oldLine = edit?.old.split('\n')[0] ?? '';
  const newLine = edit?.new.split('\n')[0] ?? '';
  const n = waits.reduce((a, x) => a + x.change.edits.length, 0);
  return (
    <div className="ai-scope ai-presence" data-hue={w?.provider ?? reader ?? 'claude'}>
      {rect ? (
        <div
          className="ai-band"
          style={{ top: rect.top + 6, left: rect.left + 12, maxWidth: rect.width - 24 }}
          role="status"
        >
          {reader && !waits.length ? (
            <Orb activity="reading" size={20} />
          ) : (
            <span className="ai-dot" aria-hidden />
          )}
          <span>
            {reader && !waits.length
              ? `${PROVIDER_NAME[reader]} reads this file now.`
              : `${n} change${n === 1 ? '' : 's'} from ${who} wait in this file.`}
          </span>
          {waits.length ? (
            <>
              <Glint size="sm" onClick={() => void skipAll(waits)}>
                Skip all
              </Glint>
              <Glint tone="p" size="sm" onClick={() => void writeAll(repoId)}>
                Keep all
              </Glint>
            </>
          ) : null}
        </div>
      ) : null}
      {card && w && edit ? (
        <div
          className="ai-ghost"
          style={{ top: card.top, left: card.left }}
          role="dialog"
          aria-label={`Change from ${who} at line ${line}`}
          data-testid="ai-ghost"
        >
          <header>
            <span className="ai-dot" aria-hidden />
            <span className="ai-gl">{who} suggests</span>
            <small>line {line}</small>
          </header>
          <div className="ai-wd">
            {wordDiff(oldLine, newLine).map(([k, t], i) =>
              k === '-' ? (
                // biome-ignore lint/suspicious/noArrayIndexKey: the parts of one line.
                <del key={i}>{t}</del>
              ) : k === '+' ? (
                // biome-ignore lint/suspicious/noArrayIndexKey: the parts of one line.
                <ins key={i}>{t}</ins>
              ) : (
                // biome-ignore lint/suspicious/noArrayIndexKey: the parts of one line.
                <span key={i}>{t}</span>
              ),
            )}
          </div>
          {w.change.summary ? <p className="ai-why">{w.change.summary}</p> : null}
          <div className="ai-gacts">
            <Glint tone="p" size="sm" onClick={() => void decide(true)}>
              <Icon name="check" size={14} />
              Keep<kbd>⌘↵</kbd>
            </Glint>
            <Glint size="sm" onClick={() => void decide(false)}>
              Skip
            </Glint>
            <button type="button" className="ai-gopen" onClick={() => openAi('changes')}>
              Open in the panel
              <Icon name="open" size={13} />
            </button>
          </div>
        </div>
      ) : null}
    </div>
  );
}

function waitingIn(threads: Record<string, Thread>, repoId: string, path: string): Waiting[] {
  const out: Waiting[] = [];
  for (const t of Object.values(threads)) {
    if (t.session.repoId !== repoId) continue;
    for (const turn of t.turns)
      for (const change of turn.changes)
        if (change.state === 'waiting' && change.path === path)
          out.push({ change, sessionId: t.session.id, provider: t.session.provider });
  }
  return out;
}

async function skipAll(waits: Waiting[]): Promise<void> {
  for (const w of waits) await skipChange(w);
}
