/**
 * The left column of the Git sheet: the changed files with a bead for each
 * (a bead that is filled is staged), a peek at the diff of a file, and the
 * box of the commit.
 *
 * Staged files are linked by a thread. The thread has a bead for each file,
 * and it turns to the hue of the IDE between two staged files.
 */
import { kernel } from '@rumi/app-sdk';
import { type KeyboardEvent, useEffect, useMemo, useRef, useState } from 'react';
import { useAccess } from '../../kernel/access.ts';
import { commit, discardPaths, stageAll, stagePaths, unstageAll, unstagePaths } from './actions.ts';
import { GitIcon } from './icons.tsx';
import { type ChangeRow, changesOf, commitCheck } from './model.ts';
import { Peek } from './parts.tsx';
import { draftOf, repoGit, setDraft, useGit } from './store.ts';

const LETTER_TITLE: Record<string, string> = {
  M: 'Changed',
  A: 'Added',
  D: 'Deleted',
  R: 'Renamed',
  '?': 'Not tracked yet',
  '!': 'Conflict',
};

const stClass = (l: string) => (l === '?' ? 'Q' : l);

/** Which diff a row shows: a staged row the staged diff, a new file its text, the rest the work tree. */
function sourceOf(row: ChangeRow): { kind: 'staged' | 'worktree' | 'untracked' } {
  if (row.staged) return { kind: 'staged' };
  return { kind: row.letter === '?' ? 'untracked' : 'worktree' };
}

export function Changes({ repoId }: { repoId: string }) {
  const g = useGit((s) => repoGit(repoId, s));
  const draft = useGit((s) => draftOf(repoId, s));
  const working = useGit((s) => s.working);
  const access = useAccess((s) => s.repos[repoId]);
  const write = access?.write === true;
  const shell = access?.shell === true;
  const status = g.status;
  const rows = useMemo(() => changesOf(status?.entries ?? []), [status?.entries]);
  // One list: the staged rows first, and a file that is both staged and changed again shows once, as staged.
  const files = useMemo(() => {
    const out: ChangeRow[] = [];
    const seen = new Set<string>();
    for (const r of [...rows.staged, ...rows.unstaged]) {
      if (seen.has(r.path)) continue;
      seen.add(r.path);
      out.push(r);
    }
    return out;
  }, [rows]);
  const stagedCount = rows.staged.length;
  const [open, setOpen] = useState<string | null>(null);
  const [asking, setAsking] = useState<string | null>(null);
  const area = useRef<HTMLTextAreaElement | null>(null);
  const busy = working !== null;
  const empty = status?.head === null;
  const detached = status ? status.branch === null && status.head !== null : false;
  const check = commitCheck(draft.message, stagedCount, {
    write,
    identity: status?.identity != null,
    amend: draft.amend,
    changes: files.length,
  });
  const canCommit = check.ok && !busy;
  const canPush = canCommit && shell && !detached && !empty;
  const publish = !!status && !status.upstream && !detached && !empty;
  const conflicts = rows.conflicts.length;

  // A discard asks twice: the first press turns the button into "Discard", for three seconds.
  useEffect(() => {
    if (!asking) return;
    const t = window.setTimeout(() => setAsking(null), 3000);
    return () => window.clearTimeout(t);
  }, [asking]);

  // A peek of a file that is not in the list any more goes away.
  useEffect(() => {
    if (open && !files.some((f) => f.path === open)) setOpen(null);
  }, [files, open]);

  const doCommit = async (push: boolean) => {
    if (!canCommit) return;
    const r = await commit(repoId, draft.message.trim(), {
      amend: draft.amend,
      ...(push ? { push: true } : {}),
    });
    if (r.ok) setDraft(repoId, { message: '', amend: false });
  };

  const onMsgKey = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && (e.metaKey || e.ctrlKey) && !e.nativeEvent.isComposing) {
      e.preventDefault();
      e.stopPropagation();
      void doCommit(e.shiftKey && canPush);
    }
  };

  const toggleAmend = (on: boolean) => {
    setDraft(repoId, { amend: on });
    // An amend starts from the whole message of the last commit, not only its first line.
    if (on && draft.message.trim() === '')
      kernel.call<{ message: string }>('git.show', { repoId, rev: 'HEAD' }, 20_000).then(
        (r) => {
          const now = draftOf(repoId);
          if (now.amend && now.message.trim() === '')
            setDraft(repoId, { message: r.message.replace(/\s+$/, '') });
        },
        () => {},
      );
  };

  const onFileKey = (e: KeyboardEvent<HTMLUListElement>) => {
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
    const mains = [...e.currentTarget.querySelectorAll<HTMLElement>('[data-fk]')];
    const at = mains.indexOf(document.activeElement as HTMLElement);
    const next =
      mains[Math.max(0, Math.min(mains.length - 1, at + (e.key === 'ArrowDown' ? 1 : -1)))];
    if (next && at !== -1) {
      e.preventDefault();
      next.focus();
    }
  };

  const noStageAll = !write || busy || rows.unstaged.length === 0;
  const noUnstageAll = !write || busy || stagedCount === 0;
  // The last commit is on the remote already when the branch has an upstream and nothing is left to send.
  const shared = !!status?.upstream && status.ahead === 0;
  const why =
    check.reason ??
    (draft.amend
      ? shared
        ? 'This commit is on the remote already. An amend makes your branch differ from it.'
        : 'This replaces your last commit.'
      : '');

  return (
    <section className="rgit-gcol rgit-gleft" aria-label="Changes" data-testid="git-changes">
      <div className="rgit-chead">
        <span className="rgit-cap">Changes</span>
        <span className="rgit-cnt" data-testid="git-count">
          {files.length + conflicts}
        </span>
        <span className="rgit-meta">{files.length > 0 ? `${stagedCount} staged` : ''}</span>
        <span className="rgit-sp" />
        <button
          type="button"
          className="rgit-gbtn rgit-sm rgit-ghost"
          disabled={noStageAll}
          onClick={() => void stageAll(repoId)}
          data-testid="git-stage-all"
        >
          Stage all
        </button>
        <button
          type="button"
          className="rgit-gbtn rgit-sm rgit-ghost"
          disabled={noUnstageAll}
          onClick={() => void unstageAll(repoId)}
          data-testid="git-unstage-all"
        >
          Unstage all
        </button>
      </div>
      <ul className="rgit-files" aria-label="Changed files" onKeyDown={onFileKey}>
        {files.length === 0 && conflicts === 0 ? (
          <li className="rgit-fempty rgit-ani-fade" data-testid="git-clean">
            <span className="rgit-thr" aria-hidden="true">
              <i className="rgit-b" />
              <i className="rgit-n" />
            </span>
            <b>Nothing to commit.</b>
            <span>Your work is saved.</span>
          </li>
        ) : null}
        {rows.conflicts.map((f) => (
          <li key={`c:${f.path}`} className="rgit-fwrap">
            <div className="rgit-frow">
              <span className="rgit-fbead" aria-hidden="true">
                <i style={{ borderColor: 'var(--moss-err)' }} />
              </span>
              <span className="rgit-fmain">
                <span className="rgit-fst rgit-D" title="Conflict">
                  !
                </span>
                <span className="rgit-fpath">
                  <span className="rgit-fdir">{f.folder}</span>
                  <b>{f.name}</b>
                </span>
                <span className="rgit-fcnt">
                  <span className="rgit-d">conflict</span>
                </span>
              </span>
            </div>
          </li>
        ))}
        {files.map((f, i) => {
          const prev = files[i - 1];
          const next = files[i + 1];
          const on = open === f.path;
          return (
            <li key={f.path} className="rgit-fwrap" data-testid={`git-file-${f.path}`}>
              <div className="rgit-frow">
                <span className="rgit-fthread" aria-hidden="true">
                  <i
                    className={`rgit-up ${i === 0 ? 'rgit-hide' : f.staged && prev?.staged ? 'rgit-on' : ''}`}
                  />
                  <i
                    className={`rgit-dn ${i === files.length - 1 ? 'rgit-hide' : f.staged && next?.staged ? 'rgit-on' : ''}`}
                  />
                </span>
                <label className="rgit-fbead">
                  <input
                    type="checkbox"
                    checked={f.staged}
                    disabled={!write || busy}
                    aria-label={`${f.staged ? 'Unstage' : 'Stage'} ${f.path}`}
                    onChange={() =>
                      void (f.staged
                        ? unstagePaths(repoId, [f.path])
                        : stagePaths(repoId, [f.path]))
                    }
                    data-testid={`git-stage-${f.path}`}
                  />
                  <i style={{ '--d': `${i * 40}ms` } as React.CSSProperties} />
                </label>
                <button
                  type="button"
                  className="rgit-fmain"
                  data-fk={f.path}
                  aria-expanded={on}
                  onClick={() => setOpen(on ? null : f.path)}
                >
                  <span
                    className={`rgit-fst rgit-${stClass(f.letter)}`}
                    title={LETTER_TITLE[f.letter]}
                  >
                    {f.letter}
                  </span>
                  <span className="rgit-fpath">
                    <span className="rgit-fdir">{f.folder}</span>
                    <b>{f.name}</b>
                  </span>
                  {f.added !== undefined && f.added !== null ? (
                    <span className="rgit-fcnt">
                      <span className="rgit-a">+{f.added}</span>
                      <span className="rgit-d">−{f.deleted ?? 0}</span>
                    </span>
                  ) : null}
                  <span className="rgit-fchev">
                    <GitIcon name="right" size={14} />
                  </span>
                </button>
                {f.letter === '?' || f.staged ? null : asking === f.path ? (
                  <button
                    type="button"
                    className="rgit-gbtn rgit-sm"
                    onClick={() => {
                      setAsking(null);
                      void discardPaths(repoId, [f.path]);
                    }}
                    data-testid={`git-discard-sure-${f.path}`}
                  >
                    Discard
                  </button>
                ) : (
                  <button
                    type="button"
                    className="rgit-ftool"
                    aria-label={`Discard the changes in ${f.path}`}
                    title="Discard changes"
                    disabled={!write || busy}
                    onClick={() => setAsking(f.path)}
                    data-testid={`git-discard-${f.path}`}
                  >
                    <GitIcon name="undo" size={14} />
                  </button>
                )}
              </div>
              {on ? (
                <Peek
                  repoId={repoId}
                  path={f.path}
                  source={sourceOf(f)}
                  onClose={() => setOpen(null)}
                />
              ) : null}
            </li>
          );
        })}
      </ul>
      <div className="rgit-cbox">
        <label className="rgit-vh" htmlFor="rgit-msg">
          Commit message
        </label>
        <textarea
          ref={area}
          id="rgit-msg"
          className="rgit-msg"
          rows={3}
          value={draft.message}
          disabled={!write}
          placeholder="Message. The first line is the subject."
          aria-describedby="rgit-why"
          onChange={(e) => setDraft(repoId, { message: e.target.value })}
          onKeyDown={onMsgKey}
          data-testid="git-message"
        />
        <div className="rgit-mrow">
          <span
            className={`rgit-subj ${check.subject.length > 72 ? 'rgit-hot' : ''}`}
            title="A subject of 72 characters or less reads well in a list"
          >
            Subject {check.subject.length}/72
          </span>
          <label className="rgit-amend">
            <input
              type="checkbox"
              checked={draft.amend}
              disabled={!write || empty || busy}
              onChange={(e) => toggleAmend(e.target.checked)}
              data-testid="git-amend"
            />
            <i className="rgit-sw" />
            Amend last commit
          </label>
        </div>
        <div className="rgit-why" id="rgit-why" aria-live="polite" data-testid="git-why">
          {why ? <GitIcon name="info" size={13} /> : null}
          <span>{why}</span>
        </div>
        <div className="rgit-cbtns">
          <button
            type="button"
            className="rgit-gbtn rgit-pri"
            disabled={!canCommit}
            onClick={() => void doCommit(false)}
            data-testid="git-commit"
          >
            <GitIcon name="check" size={15} />
            {draft.amend ? 'Amend commit' : 'Commit'}
            <kbd>⌘↩</kbd>
          </button>
          <button
            type="button"
            className="rgit-gbtn"
            disabled={!canPush}
            title={shell ? undefined : 'Allow terminals to push'}
            onClick={() => void doCommit(true)}
            data-testid="git-commit-push"
          >
            {publish ? 'Commit & Publish' : 'Commit & Push'}
            <kbd>⇧⌘↩</kbd>
          </button>
        </div>
      </div>
    </section>
  );
}
