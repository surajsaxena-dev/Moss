/**
 * The conflicts view. A merge or a move stopped, because two sides changed
 * the same lines. The sheet shows this view in place of the two columns.
 *
 * - A thread of beads, one for each file, fills as you solve the blocks.
 * - For each block you choose "mine", "theirs" or "both". The result shows
 *   under the block before you choose, when the pointer is on a button.
 * - Nothing is written until you press Finish. Stop puts everything back.
 */

import { useEffect, useMemo, useRef, useState } from 'react';
import { Wait } from '../../ui/fx/index.ts';
// Assistant panels: ask from anywhere.
import { askAbout } from '../ai/index.tsx';
import { type ConflictFile, finishOperation, loadConflicts, resolveFile } from './actions.ts';
import {
  bannerWords,
  type Choices,
  gitSide,
  NO_CHOICES,
  type Pick,
  pickWords,
  progressOf,
  resultLines,
  sideLines,
  sidesOf,
  toChoice,
  totals,
  toWhole,
} from './conflicts.ts';
import { GitIcon } from './icons.tsx';
import { repoGit, setNotice, useGit } from './store.ts';

const openOf = (p: { total: number; solved: number }) => p.total - p.solved;
const dirOf = (p: string) => (p.includes('/') ? p.slice(0, p.lastIndexOf('/') + 1) : '');
const baseOf = (p: string) => p.slice(p.lastIndexOf('/') + 1);

function Lines({ lines }: { lines: Array<{ n: number; text: string }> }) {
  if (lines.length === 0)
    return (
      <div className="rgit-dl">
        <span className="rgit-dn" />
        <span className="rgit-dx rgit-empty">(no lines)</span>
      </div>
    );
  return (
    <>
      {lines.map((l) => (
        <div key={l.n} className="rgit-dl">
          <span className="rgit-dn">{l.n}</span>
          <span className="rgit-dx">{l.text}</span>
        </div>
      ))}
    </>
  );
}

export function Conflicts({ repoId }: { repoId: string }) {
  const status = useGit((s) => repoGit(repoId, s).status);
  const working = useGit((s) => s.working);
  const operation = status?.operation ?? 'merge';
  const key = (status?.entries ?? [])
    .filter((e) => e.kind === 'conflict')
    .map((e) => e.path)
    .join('\n');
  const [files, setFiles] = useState<ConflictFile[] | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [choices, setChoices] = useState<Choices>(NO_CHOICES);
  const [current, setCurrent] = useState<string | null>(null);
  const [peek, setPeek] = useState<{ block: number; pick: Pick } | null>(null);
  const [asking, setAsking] = useState(false);
  // The content of each file when its choices were made: a file that changed (the next step of a move) starts again.
  const seen = useRef<Record<string, string | null>>({});
  // biome-ignore lint/correctness/useExhaustiveDependencies: the list of paths names the conflicts
  useEffect(() => {
    let live = true;
    loadConflicts(repoId).then(
      (list) => {
        if (!live) return;
        setFiles(list);
        setProblem(null);
        // Choices stay for the files that are still here and did not change on disk.
        const before = seen.current;
        seen.current = Object.fromEntries(list.map((f) => [f.path, f.sha]));
        setChoices((old) => {
          const same = new Set(list.filter((f) => before[f.path] === f.sha).map((f) => f.path));
          return {
            blocks: Object.fromEntries(Object.entries(old.blocks).filter(([p]) => same.has(p))),
            whole: Object.fromEntries(Object.entries(old.whole).filter(([p]) => same.has(p))),
          };
        });
        setCurrent((c) => (c && list.some((f) => f.path === c) ? c : (list[0]?.path ?? null)));
      },
      (e: Error) => live && setProblem(e.message),
    );
    return () => {
      live = false;
    };
  }, [repoId, key]);

  useEffect(() => {
    if (!asking) return;
    const t = window.setTimeout(() => setAsking(false), 3000);
    return () => window.clearTimeout(t);
  }, [asking]);

  const list = files ?? [];
  const progress = useMemo(() => progressOf(list, choices), [list, choices]);
  const sum = totals(progress);
  const left = sum.total - sum.solved;
  const ready = files !== null && sum.filesDone === sum.files;
  const words = bannerWords(operation, left, sum.files - sum.filesDone);
  const file = list.find((f) => f.path === current) ?? list[0] ?? null;
  const busy = working !== null;
  const share = sum.total > 0 ? sum.solved / sum.total : files !== null ? 1 : 0;

  const pickBlock = (path: string, count: number, index: number, pick: Pick | null) =>
    setChoices((c) => {
      const row = [...(c.blocks[path] ?? Array.from({ length: count }, () => null))];
      row[index] = pick;
      return { ...c, blocks: { ...c.blocks, [path]: row } };
    });

  // The next file with an open block takes the view after the last block of a file.
  const solved = (path: string, index: number, pick: Pick) => {
    const f = list.find((x) => x.path === path);
    if (!f) return;
    pickBlock(path, f.blocks.length, index, pick);
    setPeek(null);
    const row = [...(choices.blocks[path] ?? Array.from({ length: f.blocks.length }, () => null))];
    row[index] = pick;
    if (row.every((p) => p != null)) {
      const next = list.find(
        (x) => x.path !== path && !progress.find((p) => p.path === x.path)?.done,
      );
      if (next) setCurrent(next.path);
    }
  };

  const finish = async () => {
    if (!ready || busy) return;
    for (const f of list) {
      const how =
        f.blocks.length === 0
          ? { whole: toWhole(choices.whole[f.path] ?? 'mine', operation) }
          : {
              choices: f.blocks.map((_, i) =>
                toChoice((choices.blocks[f.path] ?? [])[i] ?? 'mine', operation),
              ),
            };
      const r = await resolveFile(repoId, f, how);
      if (!r.ok) return;
      if (r.value && r.value.left > 0) {
        setNotice({
          tone: 'error',
          text: `${baseOf(f.path)} still has ${r.value.left} ${r.value.left === 1 ? 'block' : 'blocks'} with a conflict.`,
          need: null,
        });
        return;
      }
    }
    await finishOperation(repoId, 'finish');
  };

  const stop = async () => {
    if (sum.solved > 0 && !asking) {
      setAsking(true);
      return;
    }
    setAsking(false);
    await finishOperation(repoId, 'stop');
  };

  return (
    <div className="rgit-cv rgit-ani-fade" data-testid="git-conflicts" data-operation={operation}>
      <div className={`rgit-cv-banner ${ready ? 'rgit-done' : ''}`} role="status">
        <span className="rgit-mk">
          <GitIcon name={ready ? 'check' : 'warn'} size={17} />
        </span>
        <span className="rgit-tx">
          <b data-testid="git-conflicts-title">{words.title}</b>
          <span>{words.sub}</span>
        </span>
        <span className="rgit-acts">
          {operation === 'rebase' ? (
            <button
              type="button"
              className="rgit-gbtn"
              disabled={busy}
              onClick={() => void finishOperation(repoId, 'skip')}
              data-testid="git-skip"
            >
              Skip this commit
            </button>
          ) : null}
          {/* Assistant panels: ask from anywhere. */}
          <button
            type="button"
            className="rgit-gbtn"
            disabled={busy || !files?.length}
            onClick={() => {
              const paths = (files ?? []).map((f) => f.path);
              void askAbout(
                repoId,
                'conflict',
                current ?? paths[0] ?? 'the repo',
                paths.join('\n'),
              );
            }}
          >
            Resolve with the assistant
          </button>
          <button
            type="button"
            className="rgit-gbtn"
            disabled={busy}
            onClick={() => void stop()}
            data-testid="git-stop"
          >
            {asking ? 'Stop and lose my choices?' : 'Stop'}
          </button>
          <button
            type="button"
            className="rgit-gbtn rgit-pri"
            disabled={!ready || busy}
            onClick={() => void finish()}
            data-testid="git-finish"
          >
            Finish
          </button>
        </span>
      </div>
      <div className="rgit-cv-thread" aria-hidden="true">
        <i className="rgit-fill" style={{ transform: `scaleX(${share})` }} />
        <i className="rgit-bead" style={{ transform: `translateX(calc(${share} * 100cqw))` }} />
      </div>
      <div className="rgit-cv-body">
        <div className="rgit-cv-files">
          <span className="rgit-cap">Files · {sum.files}</span>
          {files === null && !problem ? (
            <span className="rgit-note">
              <Wait activity="reading">Looking for the conflicts…</Wait>
            </span>
          ) : null}
          {problem ? (
            <span className="rgit-note">Moss could not read the conflicts. {problem}</span>
          ) : null}
          {list.map((f, i) => {
            const p = progress.find((x) => x.path === f.path) ?? {
              total: 1,
              solved: 0,
              done: false,
            };
            return (
              <button
                key={f.path}
                type="button"
                className={`rgit-cv-file ${file?.path === f.path ? 'rgit-on' : ''} ${p.done ? 'rgit-done' : ''} ${i === list.length - 1 ? 'rgit-last' : ''}`}
                aria-pressed={file?.path === f.path}
                onClick={() => setCurrent(f.path)}
                data-testid={`git-conflict-file-${f.path}`}
              >
                <span className="rgit-cv-node">
                  {p.done ? <GitIcon name="check" size={14} /> : openOf(p)}
                </span>
                <span className="rgit-nm">
                  <b>{baseOf(f.path)}</b>
                  <span>
                    {dirOf(f.path) ? `${dirOf(f.path)} · ` : ''}
                    {p.done
                      ? 'solved'
                      : f.blocks.length === 0
                        ? 'choose a version'
                        : `${openOf(p)} of ${p.total} ${p.total === 1 ? 'block' : 'blocks'} left`}
                  </span>
                </span>
              </button>
            );
          })}
        </div>
        <div className="rgit-cv-main">
          {files !== null && list.length === 0 ? (
            <div className="rgit-cv-allset">
              <GitIcon name="check" size={20} />
              <span>
                <b>No file has a conflict now.</b> Press Finish to{' '}
                {operation === 'rebase' ? 'go on' : 'save the merge'}.
              </span>
            </div>
          ) : null}
          {file ? (
            <>
              <div className="rgit-cv-mh">
                <span className="rgit-mono">{file.path}</span>
                <span className="rgit-sp" />
                <span className="rgit-meta" style={{ fontSize: 12, color: 'var(--moss-ink3)' }}>
                  {file.blocks.length === 0
                    ? 'whole file'
                    : `${file.blocks.length} ${file.blocks.length === 1 ? 'block' : 'blocks'}`}
                </span>
              </div>
              {file.note ? <div className="rgit-note">{file.note}</div> : null}
              {file.blocks.length === 0 ? (
                <div className="rgit-blk">
                  <div className="rgit-blk-btns">
                    {(['mine', 'theirs'] as const).map((pick) => (
                      <button
                        key={pick}
                        type="button"
                        className={`rgit-gbtn ${choices.whole[file.path] === pick ? 'rgit-pri' : ''}`}
                        onClick={() =>
                          setChoices((c) => ({ ...c, whole: { ...c.whole, [file.path]: pick } }))
                        }
                        data-testid={`git-whole-${pick}`}
                      >
                        {pick === 'mine' ? 'Keep mine' : 'Keep theirs'}
                      </button>
                    ))}
                  </div>
                </div>
              ) : null}
              {file.blocks.map((b, i) => {
                const pick = (choices.blocks[file.path] ?? [])[i] ?? null;
                const sides = sidesOf(b, operation);
                const shown = pick ?? (peek && peek.block === i ? peek.pick : null);
                const lines = (who: 'mine' | 'theirs') => sideLines(b, gitSide(who, operation));
                if (pick)
                  return (
                    <div key={`${b.line}`} className="rgit-blk rgit-solved rgit-ani-fade">
                      <span className="rgit-ck">
                        <GitIcon name="check" size={13} />
                      </span>
                      <span className="rgit-tx">
                        <b>Block {i + 1} is solved.</b> {pickWords(pick)}
                      </span>
                      <button
                        type="button"
                        className="rgit-gbtn rgit-sm rgit-ghost"
                        onClick={() => pickBlock(file.path, file.blocks.length, i, null)}
                      >
                        Change
                      </button>
                    </div>
                  );
                return (
                  <div key={`${b.line}`} className="rgit-blk rgit-ani-pop" data-testid="git-block">
                    <div className="rgit-blk-h">
                      <b>
                        Block {i + 1} of {file.blocks.length}
                      </b>
                      <span>line {b.line}</span>
                    </div>
                    <div className="rgit-blk-cols">
                      <div className="rgit-blk-col rgit-ours">
                        <div className="rgit-blk-lbl">
                          <i
                            className="rgit-dot"
                            style={{ '--c': 'var(--rgit-l0)' } as React.CSSProperties}
                          />
                          Mine <span className="rgit-mono">{sides.mine.label}</span>
                        </div>
                        <div className="rgit-blk-code">
                          <Lines lines={lines('mine')} />
                        </div>
                      </div>
                      <div className="rgit-blk-col rgit-theirs">
                        <div className="rgit-blk-lbl">
                          <i
                            className="rgit-dot"
                            style={{ '--c': 'var(--rgit-l2)' } as React.CSSProperties}
                          />
                          Theirs <span className="rgit-mono">{sides.theirs.label}</span>
                        </div>
                        <div className="rgit-blk-code">
                          <Lines lines={lines('theirs')} />
                        </div>
                      </div>
                    </div>
                    <div className="rgit-blk-res">
                      <div className="rgit-blk-lbl">Result</div>
                      {/* The result keeps the height of "Keep both" (the longest): a peek on hover
                          never moves the buttons away from the pointer. */}
                      <div className="rgit-blk-stack">
                        <div className="rgit-blk-code rgit-blk-sizer" aria-hidden>
                          <Lines lines={resultLines(b, 'both', operation)} />
                        </div>
                        {shown ? (
                          <div className="rgit-blk-code">
                            <Lines lines={resultLines(b, shown, operation)} />
                          </div>
                        ) : (
                          <div className="rgit-ph">Choose a version. The result shows here.</div>
                        )}
                      </div>
                    </div>
                    <div className="rgit-blk-btns">
                      {(
                        [
                          ['mine', 'Keep mine'],
                          ['theirs', 'Keep theirs'],
                          ['both', 'Keep both'],
                        ] as const
                      ).map(([p, label]) => (
                        <button
                          key={p}
                          type="button"
                          className="rgit-gbtn"
                          onClick={() => solved(file.path, i, p)}
                          onPointerEnter={() => setPeek({ block: i, pick: p })}
                          onPointerLeave={() => setPeek(null)}
                          onFocus={() => setPeek({ block: i, pick: p })}
                          onBlur={() => setPeek(null)}
                          data-testid={`git-keep-${p}`}
                        >
                          {label}
                        </button>
                      ))}
                    </div>
                  </div>
                );
              })}
              {ready && list.length > 0 ? (
                <div className="rgit-cv-allset rgit-ani-fade">
                  <GitIcon name="check" size={20} />
                  <span>
                    <b>All blocks are solved.</b> Press Finish to{' '}
                    {operation === 'rebase' ? 'go on' : 'save the merge'}.
                  </span>
                </div>
              ) : null}
            </>
          ) : null}
        </div>
      </div>
    </div>
  );
}
