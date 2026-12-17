/**
 * The merge card. A branch is dropped on another one (or chosen in a menu),
 * and the card tells what would happen before anything changes: how many
 * commits and files come in, and which files would conflict. It reads the
 * kernel with `git.merge.preview`, which changes nothing.
 *
 * The first button is the way that you chose (Merge, or Rebase). The second
 * button is the other way. A conflict does not stop the merge: it opens the
 * conflicts view, where you choose what to keep.
 */
import { Fragment, type KeyboardEvent, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { previewMerge } from './actions.ts';
import { GitIcon } from './icons.tsx';
import { type MergePreview, mergeWords } from './model.ts';
import { type Box, type Placed, placeCard } from './place.ts';
import { repoGit, useGit } from './store.ts';

export interface CardState {
  /** The branch (or tag) that comes in. */
  src: string;
  kind: 'branch' | 'tag';
  /** The branch that receives it. */
  tgt: string;
  /** The way that the first button takes. */
  mode: 'merge' | 'rebase';
  /** The thing that the card points at, in the coordinates of the layer. */
  anchor: Box;
}

export function MergeCard({
  repoId,
  card,
  bounds,
  write,
  onClose,
  onGo,
}: {
  repoId: string;
  card: CardState;
  bounds: { w: number; h: number };
  write: boolean;
  onClose: () => void;
  onGo: (how: 'merge' | 'rebase') => void;
}) {
  const status = useGit((s) => repoGit(repoId, s).status);
  const [preview, setPreview] = useState<MergePreview | null | { error: string }>(null);
  const [placed, setPlaced] = useState<Placed | null>(null);
  const box = useRef<HTMLDivElement | null>(null);
  const { src, tgt } = card;

  useEffect(() => {
    let live = true;
    setPreview(null);
    previewMerge(repoId, src, tgt).then(
      (p) => live && setPreview(p),
      (e: Error) => live && setPreview({ error: e.message }),
    );
    return () => {
      live = false;
    };
  }, [repoId, src, tgt]);

  useEffect(() => {
    box.current?.focus();
  }, []);

  // The card is placed next to what it points at, once its size is known and after each change of it.
  const anchor = card.anchor;
  // biome-ignore lint/correctness/useExhaustiveDependencies: the preview changes the height
  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    const measure = () =>
      setPlaced(placeCard(anchor, { w: el.offsetWidth, h: el.offsetHeight }, bounds));
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [anchor, bounds.w, bounds.h, preview]);

  const ready = preview && !('error' in preview) ? preview : null;
  const words = ready ? mergeWords(ready, status?.branch ?? null) : null;
  const dirty = status ? status.entries.length : 0;
  const rebasePossible = !!ready && ready.kind !== 'up-to-date' && card.kind === 'branch';
  const mergePossible = !!words?.canMerge && write;
  const canRebase = rebasePossible && write;
  const first = card.mode === 'rebase' ? 'rebase' : 'merge';
  const firstOk = first === 'rebase' ? canRebase : mergePossible;

  const keys = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      onClose();
    } else if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
      e.preventDefault();
      e.stopPropagation();
      if (firstOk) onGo(first);
    }
  };

  const mergeLabel = words?.action ?? 'Merge';
  const rebaseLabel = `Rebase onto ${tgt}`;
  const buttons: Array<{ how: 'merge' | 'rebase'; label: string; ok: boolean; title?: string }> = [
    { how: 'merge', label: mergeLabel, ok: mergePossible },
    {
      how: 'rebase',
      label: rebaseLabel,
      ok: canRebase,
      title: `Move ${src} on top of ${tgt}. This changes the commits of ${src}.`,
    },
  ];
  if (first === 'rebase') buttons.reverse();

  return (
    <div
      ref={box}
      className={`rgit-mcard rgit-pop rgit-ani-pop ${placed?.over ? 'rgit-over' : ''}`}
      role="dialog"
      aria-label={`Merge ${src} into ${tgt}`}
      tabIndex={-1}
      style={{
        left: placed?.x ?? 0,
        top: placed?.y ?? 0,
        visibility: placed ? 'visible' : 'hidden',
      }}
      onKeyDown={keys}
      data-testid="git-merge-card"
      data-kind={ready?.kind ?? 'loading'}
    >
      <i className="rgit-mc-arrow" style={{ left: placed?.ax ?? 24 }} />
      <div className="rgit-mc-title">
        Bring <b>{src}</b> into <b>{tgt}</b>
      </div>
      {preview === null ? (
        <>
          <div className="rgit-skel" style={{ width: '70%' }} />
          <div className="rgit-skel" style={{ width: '90%' }} />
        </>
      ) : null}
      {preview && 'error' in preview ? (
        <div className="rgit-mc-fc rgit-bad" role="alert">
          <GitIcon name="warn" size={16} />
          <span>
            <b>Moss could not look.</b> {preview.error}
          </span>
        </div>
      ) : null}
      {ready && ready.kind !== 'up-to-date' ? (
        <div className="rgit-mc-stats">
          <span className="rgit-mc-thread" aria-hidden="true">
            {Array.from({ length: Math.min(ready.commits, 6) }, (_, i) => (
              // biome-ignore lint/suspicious/noArrayIndexKey: a row of identical beads
              <Fragment key={i}>
                <i />
                <s />
              </Fragment>
            ))}
          </span>
          <span data-testid="git-merge-stats">
            <b>{ready.commits === 1 ? '1 commit' : `${ready.commits} commits`}</b> ·{' '}
            <b>
              {ready.files.length}
              {ready.moreFiles ? '+' : ''}{' '}
              {ready.files.length === 1 && !ready.moreFiles ? 'file' : 'files'}
            </b>{' '}
            come in
          </span>
        </div>
      ) : null}
      {ready?.kind === 'merge' || ready?.kind === 'fast-forward' ? (
        <div className="rgit-mc-fc rgit-ok">
          <GitIcon name="check" size={16} />
          <span>
            {ready.kind === 'fast-forward' ? (
              <>
                <b>No merge commit.</b> {tgt} moves forward to {src}.
              </>
            ) : (
              <>
                <b>No conflicts.</b> The merge can go through by itself.
              </>
            )}
          </span>
        </div>
      ) : null}
      {ready?.kind === 'conflict' ? (
        <div className="rgit-mc-fc rgit-bad">
          <GitIcon name="warn" size={16} />
          <span>
            <b>
              {ready.conflicts.length === 1
                ? '1 file will conflict:'
                : `${ready.conflicts.length} files will conflict:`}
            </b>
            <ul>
              {ready.conflicts.slice(0, 5).map((p) => (
                <li key={p}>{p}</li>
              ))}
              {ready.conflicts.length > 5 ? <li>and {ready.conflicts.length - 5} more</li> : null}
            </ul>
            You choose what to keep, one block at a time.
          </span>
        </div>
      ) : null}
      {ready?.kind === 'up-to-date' ? (
        <div className="rgit-mc-fc rgit-mute">
          <GitIcon name="info" size={16} />
          <span>
            <b>Nothing to merge.</b> {tgt} already has everything from {src}.
          </span>
        </div>
      ) : null}
      {ready && ready.kind !== 'up-to-date' && status?.branch !== tgt ? (
        <div className="rgit-mc-note">This switches you to {tgt} first.</div>
      ) : null}
      {ready && ready.kind !== 'up-to-date' && dirty > 0 ? (
        <div className="rgit-mc-note">
          Your {dirty === 1 ? '1 change' : `${dirty} changes`} that are not committed stay as they
          are.
        </div>
      ) : null}
      {card.mode === 'rebase' && ready && ready.kind !== 'up-to-date' ? (
        <div className="rgit-mc-note">
          A rebase moves {src} on top of {tgt}. It writes the commits of {src} again.
        </div>
      ) : null}
      {ready && !write ? <div className="rgit-mc-note">Allow changes to merge.</div> : null}
      <div className="rgit-mc-btns">
        {ready && ready.kind !== 'up-to-date'
          ? buttons.map((b, i) => (
              <button
                key={b.how}
                type="button"
                className={`rgit-gbtn ${i === 0 ? 'rgit-pri' : ''}`}
                disabled={!b.ok}
                title={b.title}
                onClick={() => onGo(b.how)}
                data-testid={`git-merge-${b.how}`}
              >
                {b.label}
              </button>
            ))
          : null}
        <button
          type="button"
          className="rgit-gbtn rgit-ghost"
          onClick={onClose}
          data-testid="git-merge-cancel"
        >
          {ready && ready.kind !== 'up-to-date' && write ? 'Cancel' : 'Close'}
        </button>
      </div>
      {ready && ready.kind !== 'up-to-date' && write ? (
        <div className="rgit-mc-keys">
          <span>
            <kbd className="rgit-kbd">⌘↩</kbd> {first === 'rebase' ? 'rebase' : 'merge'}
          </span>
          <span>
            <kbd className="rgit-kbd">Esc</kbd> cancel
          </span>
        </div>
      ) : null}
    </div>
  );
}
