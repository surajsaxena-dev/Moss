/**
 * The branch menu: find a branch, switch to it, make a new one, or grab the
 * grip of a row and drag it onto another branch to merge. The small menu of a
 * row (the dots, or Enter on a chip) is the way to the same actions with the
 * keyboard.
 */
import { type KeyboardEvent, useEffect, useMemo, useRef, useState } from 'react';
import { useAccess } from '../../kernel/access.ts';
import { newBranch, remoteOf, switchBranch } from './actions.ts';
import { beginRefDrag, type DragFrom, useRefDrag } from './drag.ts';
import { GitIcon } from './icons.tsx';
import { prefOf } from './layout.ts';
import { branchMeta, branchNameProblem, branchRows, shortHash } from './model.ts';
import { laneVar } from './parts.tsx';
import type { Box } from './place.ts';
import { repoGit, useGit } from './store.ts';

export interface MenuAt {
  /** The place of the menu, in the coordinates of the layer. */
  x: number;
  y: number;
}

/** The lane (the color) of a branch: its column in the graph, or the last color. */
const laneOf = (repoId: string, name: string): number => prefOf(repoId)[name] ?? 4;

export function BranchMenu({
  repoId,
  at,
  intent,
  from,
  openForm,
  onClose,
  onDrop,
  onMerge,
  onMore,
}: {
  repoId: string;
  at: MenuAt;
  /** "switch": a row goes to its branch. "merge": a row is the branch to bring into the one that you are on. */
  intent: 'switch' | 'merge';
  /** A commit or a branch to start the new branch from, or null for the commit that you are on. */
  from: string | null;
  /** Open the form of the new branch at once. */
  openForm: boolean;
  onClose: () => void;
  onDrop: (from: DragFrom, onto: string) => void;
  onMerge: (name: string, anchor: Box) => void;
  onMore: (name: string, anchor: Box) => void;
}) {
  const g = useGit((s) => repoGit(repoId, s));
  const write = useAccess((s) => s.repos[repoId]?.write === true);
  const dragFrom = useRefDrag((s) => s.from);
  const dragOver = useRefDrag((s) => s.over);
  const [q, setQ] = useState('');
  const [form, setForm] = useState(openForm);
  const [name, setName] = useState('');
  const box = useRef<HTMLDivElement | null>(null);
  const search = useRef<HTMLInputElement | null>(null);
  const field = useRef<HTMLInputElement | null>(null);
  const current = g.status?.branch ?? null;
  const rows = useMemo(() => branchRows(g.branches, q), [g.branches, q]);
  const existing = useMemo(() => (g.branches?.local ?? []).map((b) => b.name), [g.branches]);
  const check = branchNameProblem(name, existing);
  const fromWords =
    from && from !== 'HEAD'
      ? /^[0-9a-f]{7,40}$/.test(from)
        ? shortHash(from)
        : from
      : (current ?? shortHash(g.status?.head ?? 'HEAD'));
  const remote = remoteOf(repoId);

  useEffect(() => {
    (form ? field : search).current?.focus();
  }, [form]);

  const create = async () => {
    if (!check.ok || !write) return;
    const r = await newBranch(repoId, name.trim(), from ?? undefined);
    if (r.ok) onClose();
  };

  const go = async (branch: string, remoteName = false) => {
    onClose();
    // A branch of a remote becomes a branch here with the same name, tracking it.
    await switchBranch(repoId, remoteName ? branch.replace(/^[^/]+\//, '') : branch);
  };

  const keys = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      const list = [
        ...(box.current?.querySelectorAll<HTMLElement>('[data-bm],[data-bm-search]') ?? []),
      ];
      const i = list.indexOf(document.activeElement as HTMLElement);
      if (i === -1 && list.length === 0) return;
      e.preventDefault();
      const next = Math.max(0, Math.min(list.length - 1, i + (e.key === 'ArrowDown' ? 1 : -1)));
      list[next]?.focus();
    } else if (
      e.key === 'Enter' &&
      document.activeElement instanceof HTMLElement &&
      document.activeElement.hasAttribute('data-bm-search')
    ) {
      const first = box.current?.querySelector<HTMLElement>('[data-bm]');
      if (first) {
        e.preventDefault();
        first.click();
      }
    }
  };

  const anchorOf = (el: Element): Box => {
    const r = el.getBoundingClientRect();
    const layer = el.closest('.rgit-layer')?.getBoundingClientRect();
    return {
      x: r.left - (layer?.left ?? 0),
      y: r.top - (layer?.top ?? 0),
      w: r.width,
      h: r.height,
    };
  };

  return (
    // biome-ignore lint/a11y/useSemanticElements: a popover with a search field and a list; a fieldset brings its own box
    <div
      ref={box}
      className="rgit-bmenu rgit-pop rgit-ani-pop"
      role="group"
      aria-label="Branches"
      style={{ left: at.x, top: at.y }}
      onKeyDown={keys}
      data-testid="git-branch-menu"
    >
      <div className="rgit-bm-search">
        <GitIcon name="search" size={15} />
        <input
          ref={search}
          type="text"
          value={q}
          placeholder={intent === 'merge' ? 'Which branch comes in?' : 'Find a branch'}
          aria-label="Find a branch"
          autoComplete="off"
          spellCheck={false}
          data-bm-search="1"
          onChange={(e) => setQ(e.target.value)}
        />
      </div>
      <div className="rgit-bm-list">
        {intent === 'switch' ? (
          <>
            <button
              type="button"
              className="rgit-bm-new"
              aria-expanded={form}
              onClick={() => setForm((f) => !f)}
              data-testid="git-new-branch"
            >
              <GitIcon name="plus" size={15} />
              New branch…
            </button>
            {form ? (
              <div className="rgit-bm-form rgit-ani-slide">
                <input
                  ref={field}
                  type="text"
                  value={name}
                  placeholder="feature/name"
                  aria-label="Name of the new branch"
                  autoComplete="off"
                  spellCheck={false}
                  data-bm-name="1"
                  data-testid="git-new-branch-name"
                  onChange={(e) => setName(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      void create();
                    }
                  }}
                />
                <span className="rgit-from">
                  From <b>{fromWords}</b>. Your changes come with you.
                </span>
                {check.reason ? <span className="rgit-from rgit-warn">{check.reason}</span> : null}
                <span className="rgit-acts">
                  <button
                    type="button"
                    className="rgit-gbtn rgit-sm"
                    onClick={() => setForm(false)}
                  >
                    Cancel
                  </button>
                  <button
                    type="button"
                    className="rgit-gbtn rgit-sm rgit-pri"
                    disabled={!check.ok || !write}
                    title={write ? undefined : 'Allow changes first.'}
                    onClick={() => void create()}
                    data-testid="git-new-branch-create"
                  >
                    Create and switch
                  </button>
                </span>
              </div>
            ) : null}
          </>
        ) : (
          <div className="rgit-bm-empty">
            Pick the branch to bring into <b>{current ?? 'this branch'}</b>.
          </div>
        )}
        <span className="rgit-cap rgit-bm-h">On this computer</span>
        {rows.local.map((b) => {
          const lane = laneOf(repoId, b.name);
          const isCur = b.current;
          return (
            <div
              key={b.name}
              className={`rgit-bm-row ${isCur ? 'rgit-cur' : ''} ${dragFrom?.name === b.name ? 'rgit-isdrag' : ''} ${dragOver === b.name ? 'rgit-target' : ''}`}
              style={{ '--c': laneVar(lane) } as React.CSSProperties}
              data-git-drop={b.name}
            >
              <button
                type="button"
                className="rgit-grip"
                tabIndex={-1}
                aria-label={`Drag ${b.name} onto a branch to merge it`}
                title="Drag onto a branch to merge"
                onPointerDown={(e) => beginRefDrag(e, { name: b.name, kind: 'branch' }, onDrop)}
              >
                <GitIcon name="grip" size={14} />
              </button>
              <button
                type="button"
                className="rgit-bm-main"
                data-bm="1"
                data-testid={`git-branch-${b.name}`}
                aria-current={isCur}
                onClick={(e) =>
                  intent === 'merge'
                    ? isCur
                      ? undefined
                      : onMerge(b.name, anchorOf(e.currentTarget))
                    : void go(b.name)
                }
              >
                <i className="rgit-dot" />
                <span className="rgit-nm">{b.name}</span>
                {isCur ? (
                  <span className="rgit-ck">
                    <GitIcon name="check" size={14} />
                  </span>
                ) : null}
                <span className="rgit-meta">{branchMeta(b)}</span>
              </button>
              {intent === 'switch' ? (
                <button
                  type="button"
                  className="rgit-more"
                  aria-label={`More for ${b.name}`}
                  onClick={(e) => onMore(b.name, anchorOf(e.currentTarget))}
                >
                  <GitIcon name="more" size={15} />
                </button>
              ) : null}
            </div>
          );
        })}
        {rows.local.length === 0 ? (
          <div className="rgit-bm-empty">No branch has that name.</div>
        ) : null}
        {intent === 'switch' && rows.remote.length > 0 ? (
          <>
            <span className="rgit-cap rgit-bm-h">On {remote}</span>
            {rows.remote.map((b) => (
              <div
                key={b.name}
                className="rgit-bm-row"
                style={{ '--c': 'var(--moss-ink3)' } as React.CSSProperties}
              >
                <span className="rgit-grip" aria-hidden="true" />
                <button
                  type="button"
                  className="rgit-bm-main"
                  data-bm="1"
                  onClick={() => void go(b.name, true)}
                >
                  <i className="rgit-dot" />
                  <span className="rgit-nm">{b.name}</span>
                  <span className="rgit-meta">on {b.name.split('/')[0]}</span>
                </button>
              </div>
            ))}
          </>
        ) : null}
      </div>
      <div className="rgit-bm-foot">
        Drag a branch onto another one to merge. <kbd className="rgit-kbd">Esc</kbd> closes.
      </div>
    </div>
  );
}

/**
 * The small menu of one branch (or tag). "Merge into …" and "Rebase onto …" open the merge card, with the
 * button for that way first.
 */
export function MiniMenu({
  name,
  kind,
  current,
  detached,
  at,
  onClose,
  onMerge,
  onRebase,
  onSwitch,
}: {
  name: string;
  kind: 'branch' | 'tag';
  current: string | null;
  detached: boolean;
  at: MenuAt;
  onClose: () => void;
  onMerge: () => void;
  onRebase: () => void;
  onSwitch: () => void;
}) {
  const box = useRef<HTMLDivElement | null>(null);
  const isCur = name === current;
  useEffect(() => {
    // The first item that works takes the focus, so Enter and the arrows go on from there.
    box.current?.querySelector<HTMLElement>('button:not(:disabled)')?.focus();
  }, []);
  const cur = current ?? 'the current branch';
  const move = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      onClose();
    } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      const list = [...(box.current?.querySelectorAll<HTMLElement>('button:not(:disabled)') ?? [])];
      const i = list.indexOf(document.activeElement as HTMLElement);
      e.preventDefault();
      list[(i + (e.key === 'ArrowDown' ? 1 : -1) + list.length) % list.length]?.focus();
    }
  };
  return (
    <div
      ref={box}
      className="rgit-mmenu rgit-pop rgit-ani-pop"
      role="menu"
      aria-label={`Actions for ${name}`}
      style={{ left: at.x, top: at.y }}
      onKeyDown={move}
      data-testid="git-mini-menu"
    >
      <span className="rgit-cap rgit-mh">{name}</span>
      <button
        type="button"
        role="menuitem"
        disabled={isCur || detached}
        title={isCur ? 'You are on this branch.' : undefined}
        onClick={onMerge}
        data-testid="git-mini-merge"
      >
        <GitIcon name="merge" size={16} />
        Merge into {cur}…
      </button>
      <button
        type="button"
        role="menuitem"
        disabled={isCur || kind === 'tag' || detached}
        title={kind === 'tag' ? 'A tag stays where it is.' : undefined}
        onClick={onRebase}
        data-testid="git-mini-rebase"
      >
        <GitIcon name="rebase" size={16} />
        Rebase onto {cur}…
      </button>
      <button
        type="button"
        role="menuitem"
        disabled={isCur || kind === 'tag'}
        title={kind === 'tag' ? 'A tag is not a branch to work on.' : undefined}
        onClick={onSwitch}
        data-testid="git-mini-switch"
      >
        <GitIcon name="branch" size={16} />
        Switch to this
      </button>
    </div>
  );
}
