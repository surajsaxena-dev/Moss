/**
 * Small parts of the Git sheet that more than one view uses: an avatar, a
 * chip of a ref (a branch, a remote branch or a tag), and the peek at the diff
 * of one file.
 */

import { kernel } from '@engine';
import { useEffect, useState } from 'react';
import { Wait } from '../../ui/fx/index.ts';
import { type ParsedDiff, parseDiff, peekLines } from './diff.ts';
import { beginRefDrag, type DragFrom } from './drag.ts';
import { GitIcon } from './icons.tsx';
import { hueOf, initials, type RefChip } from './model.ts';

// ---- Avatars ---------------------------------------------------------------------------------------

/** The class of the avatar of an author: the person of this computer takes the hue of the IDE. */
export function avatarClass(name: string, me: string | null): string {
  if (me && name === me) return 'rgit-av0';
  let h = 0;
  for (const ch of name) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return `rgit-av${1 + (h % 2)}`;
}

export function Avatar({
  name,
  me,
  className = '',
}: {
  name: string;
  me: string | null;
  className?: string;
}) {
  return (
    <span className={`rgit-av ${avatarClass(name, me)} ${className}`} title={name}>
      {initials(name)}
    </span>
  );
}

// ---- Chips of refs -----------------------------------------------------------------------------------

/** The color of a lane for a style: "var(--rgit-l2)". */
export const laneVar = (lane: number): string => `var(--rgit-l${Math.min(Math.max(lane, 0), 4)})`;

/**
 * A chip of a ref. A branch and a tag can be dragged onto a branch to merge (or by the menu of the key
 * "Enter"). A branch of a remote shows as a dashed chip, and cannot be dragged.
 */
export function RefChipView({
  chip,
  lane,
  label: shown,
  dragging,
  target,
  onDrop,
  onOpen,
  onHover,
}: {
  chip: RefChip;
  lane: number;
  /** The words on the chip, when they are shorter than the name ("origin" for "origin/main" next to "main"). */
  label?: string;
  dragging: boolean;
  target: boolean;
  onDrop: (from: DragFrom, onto: string) => void;
  onOpen: (chip: RefChip, anchor: HTMLElement) => void;
  onHover?: (lane: number | null) => void;
}) {
  const kind = chip.kind;
  const draggable = kind === 'branch' || kind === 'tag';
  const style = {
    '--c':
      kind === 'tag' ? 'var(--moss-ink2)' : kind === 'remote' ? 'var(--moss-ink3)' : laneVar(lane),
  } as React.CSSProperties;
  const label = shown ?? chip.name;
  const words =
    (kind === 'branch' ? 'Branch ' : kind === 'tag' ? 'Tag ' : 'On a remote: ') +
    chip.name +
    (chip.head ? ', you are here' : '') +
    (draggable ? '. Drag onto a branch to merge, or press Enter for actions.' : '');
  return (
    <button
      type="button"
      className={`rgit-rchip rgit-${kind} ${chip.head ? 'rgit-head' : ''} ${dragging ? 'rgit-isdrag' : ''} ${target ? 'rgit-target' : ''}`}
      style={style}
      data-git-drop={kind === 'branch' && chip.name !== 'HEAD' ? chip.name : undefined}
      data-git-ref={chip.name}
      aria-label={words}
      title={draggable ? 'Drag onto a branch to merge' : chip.name}
      onPointerDown={
        draggable ? (e) => beginRefDrag(e, { name: chip.name, kind }, onDrop) : undefined
      }
      onPointerEnter={kind === 'branch' ? () => onHover?.(lane) : undefined}
      onPointerLeave={kind === 'branch' ? () => onHover?.(null) : undefined}
      onClick={draggable ? (e) => onOpen(chip, e.currentTarget) : undefined}
    >
      <i className="rgit-dot" />
      <span className="rgit-rn">{label}</span>
    </button>
  );
}

// ---- The peek at a diff -------------------------------------------------------------------------------

export type DiffSource =
  | { kind: 'worktree' | 'staged' | 'untracked' }
  | { kind: 'commit'; rev: string };

interface DiffState {
  state: 'loading' | 'ready' | 'error';
  diff: ParsedDiff | null;
  text: string;
  message: string | null;
  truncated: boolean;
}

/** Read the diff of one file. */
export function useDiff(repoId: string, path: string, source: DiffSource): DiffState {
  const [s, setS] = useState<DiffState>({
    state: 'loading',
    diff: null,
    text: '',
    message: null,
    truncated: false,
  });
  const key = `${repoId}|${path}|${source.kind}|${source.kind === 'commit' ? source.rev : ''}`;
  // biome-ignore lint/correctness/useExhaustiveDependencies: the key names all the inputs
  useEffect(() => {
    let live = true;
    setS({ state: 'loading', diff: null, text: '', message: null, truncated: false });
    kernel
      .call<{ text: string; binary: boolean; truncated: boolean }>(
        'git.diff',
        {
          repoId,
          path,
          source: source.kind,
          ...(source.kind === 'commit' ? { rev: source.rev } : {}),
        },
        40_000,
      )
      .then(
        (r) => {
          if (!live) return;
          const diff = parseDiff(r.text);
          setS({
            state: 'ready',
            diff: r.binary ? { ...diff, binary: true } : diff,
            text: r.text,
            message: null,
            truncated: r.truncated,
          });
        },
        (e: Error) =>
          live &&
          setS({ state: 'error', diff: null, text: '', message: e.message, truncated: false }),
      );
    return () => {
      live = false;
    };
  }, [key]);
  return s;
}

/** The diff of one file in a small frame: a head with the counts, and the lines with their numbers. */
export function Peek({
  repoId,
  path,
  source,
  onClose,
}: {
  repoId: string;
  path: string;
  source: DiffSource;
  onClose: () => void;
}) {
  const d = useDiff(repoId, path, source);
  const shown = d.diff ? peekLines(d.diff, 120) : null;
  return (
    <div className="rgit-peek rgit-ani-peek" data-testid="git-peek">
      <div className="rgit-pk-head">
        <span className="rgit-mono">{path}</span>
        <span className="rgit-sp" />
        {d.diff ? (
          <>
            <span className="rgit-mono rgit-a">+{d.diff.added}</span>
            <span className="rgit-mono rgit-d">−{d.diff.removed}</span>
          </>
        ) : null}
        <button
          type="button"
          className="rgit-xbtn rgit-sm"
          aria-label="Close the diff"
          onClick={onClose}
        >
          <GitIcon name="close" size={13} />
        </button>
      </div>
      {/* biome-ignore lint/a11y/useSemanticElements: a part of a frame that scrolls */}
      {/* biome-ignore lint/a11y/noNoninteractiveTabindex: a region that scrolls takes the focus, so the arrow keys can scroll it */}
      <div className="rgit-pk-body" tabIndex={0} role="region" aria-label={`Changes in ${path}`}>
        {d.state === 'loading' ? (
          <div className="rgit-dl rgit-hunk">
            <Wait activity="reading">Reading the changes…</Wait>
          </div>
        ) : null}
        {d.state === 'error' ? <div className="rgit-dl rgit-hunk">{d.message}</div> : null}
        {d.diff?.binary ? <div className="rgit-dl rgit-hunk">This file is not text.</div> : null}
        {d.state === 'ready' && d.diff && !d.diff.binary && d.diff.hunks.length === 0 ? (
          <div className="rgit-dl rgit-hunk">
            {source.kind === 'untracked'
              ? 'A new file with no text yet.'
              : 'No changes in the lines.'}
          </div>
        ) : null}
        {shown?.hunks.map((h) => (
          <div key={h.id}>
            <div className="rgit-dl rgit-hunk">{h.header.replace(/^(@@[^@]*@@).*$/, '$1')}</div>
            {h.lines.map((l) => (
              <div
                key={l.id}
                className={`rgit-dl ${l.kind === 'add' ? 'rgit-add' : l.kind === 'del' ? 'rgit-del' : ''}`}
              >
                <span className="rgit-dn">{l.old ?? ''}</span>
                <span className="rgit-dn">{l.new ?? ''}</span>
                <span className="rgit-ds">
                  {l.kind === 'add' ? '+' : l.kind === 'del' ? '−' : ''}
                </span>
                <span className="rgit-dx">{l.text}</span>
              </div>
            ))}
          </div>
        ))}
        {shown?.more || d.truncated ? (
          <div className="rgit-dl rgit-hunk">
            The diff has more lines. Open the file to see them.
          </div>
        ) : null}
      </div>
    </div>
  );
}

export { hueOf };
