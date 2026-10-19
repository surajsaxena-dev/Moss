/**
 * The branch in the status bar. It is a chip that shows the branch, the
 * commits to send and to bring in, and the number of changed files. A click
 * opens the Git sheet. The chip grows into the header of the sheet.
 *
 * The chip is in every status bar of every IDE and look. Each one reads the
 * same store, so they show the same thing.
 */
import { useEffect, useRef } from 'react';
import { useAccess } from '../../kernel/access.ts';
import { GitIcon } from './icons.tsx';
import { chipOf } from './model.ts';
import { closeGit, openGit, useGit, useRepoGit } from './store.ts';

export function BranchChip({ repoId }: { repoId: string }) {
  const g = useRepoGit(repoId);
  const write = useAccess((s) => s.repos[repoId]?.write === true);
  const open = useGit((s) => s.openFor === repoId);
  // Until the branches are read, the chip assumes that a remote exists.
  const view = chipOf(g.status, write, g.branches ? g.branches.remote.length : 1);
  const button = useRef<HTMLButtonElement | null>(null);
  const key = view ? `${view.ahead}/${view.behind}/${view.changes}` : '';
  const before = useRef(key);

  // A number that changes bumps once, so you see that it changed.
  useEffect(() => {
    const el = button.current;
    if (!el || before.current === key) return;
    before.current = key;
    el.classList.remove('rgit-bump');
    // Read a layout value, so the class starts its animation again.
    void el.offsetWidth;
    el.classList.add('rgit-bump');
  }, [key]);

  if (!view) return null;
  return (
    <button
      ref={button}
      type="button"
      className={`rgit-gchip ${view.tone ? `rgit-is-${view.tone}` : ''}`}
      data-git-chip=""
      data-testid="git-chip"
      data-state={view.state}
      aria-label={view.title}
      title={view.title}
      aria-haspopup="dialog"
      aria-expanded={open}
      onClick={() => (open ? closeGit() : openGit(repoId))}
    >
      <span className="rgit-gi-ico">
        <GitIcon name={view.icon} size={14} />
      </span>
      <span className="rgit-gname">{view.label}</span>
      {view.ahead > 0 ? (
        <span className="rgit-gn rgit-up" title={`${view.ahead} to send`}>
          <GitIcon name="up" size={12} />
          {view.ahead}
        </span>
      ) : null}
      {view.behind > 0 ? (
        <span className="rgit-gn" title={`${view.behind} to bring in`}>
          <GitIcon name="down-arrow" size={12} />
          {view.behind}
        </span>
      ) : null}
      {view.state === 'unpublished' ? (
        <span className="rgit-gn">
          <GitIcon name="up-dashed" size={12} />
        </span>
      ) : null}
      {view.changes > 0 ? (
        <span className="rgit-gdot" title={`${view.changes} changed`}>
          <i />
          {view.changes}
        </span>
      ) : null}
      {view.note ? <span className="rgit-gnote">{view.note}</span> : null}
    </button>
  );
}
