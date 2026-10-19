/**
 * What you see of a drop from Finder:
 *
 * - `DropVeil`: on the surface under the files, a soft frame and a chip that
 *   names the target folder ("Drop into src/ui").
 * - `DropSheet`: after the drop, one sheet for a name clash (Keep both or
 *   Replace, with the size and the date of both files), and a tray with the
 *   progress of each upload and the files that Rumi skips, with the reason.
 */
import { useEffect, useRef } from 'react';
import { answerClash, dismissDrop, stopUpload, useDrop, wordsOf } from './drop.ts';
import { FileIcon } from './icons.tsx';
import { baseOf, megabytes } from './model.ts';

export function DropVeil({
  folder,
  note,
  count,
  placement = 'bottom',
}: {
  folder: string;
  note: string;
  count: number;
  /** Where the chip sits on the surface. */
  placement?: 'bottom' | 'top';
}) {
  return (
    <div className="rfil-veil" aria-hidden>
      <div className={`rfil-landing is-${placement}`}>
        <span className="rfil-landing-icon">
          <FileIcon name="folder" size={17} />
        </span>
        <span>
          <b>Drop into {folder || 'the top folder'}</b>
          <small>
            {count > 0 ? `${count} ${count === 1 ? 'file' : 'files'} · ` : ''}
            {note}
          </small>
        </span>
      </div>
    </div>
  );
}

const when = (ms: number) =>
  new Date(ms).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });

export function DropSheet() {
  const job = useDrop((s) => s.job);
  const first = useRef<HTMLButtonElement>(null);
  const stage = job?.stage;
  useEffect(() => {
    if (stage === 'clash') first.current?.focus();
  }, [stage]);
  if (!job) return null;

  if (job.stage === 'clash') {
    const clashes = job.items.map((it, i) => ({ it, i })).filter((x) => x.it.status === 'clash');
    const one = clashes.length === 1 ? clashes[0] : undefined;
    const file = one ? job.dropped[one.i]?.file : null;
    const old = one ? job.existing[one.i] : undefined;
    return (
      <div className="rfil-scrim" data-testid="drop-sheet">
        <div
          className="rfil-sheet rfil-glass"
          role="dialog"
          aria-modal="true"
          aria-label="A file with this name is in the folder"
          onKeyDown={(e) => {
            if (e.key === 'Escape') dismissDrop();
          }}
        >
          <h3>
            {one
              ? `“${baseOf(one.it.path)}” is in ${job.folder || 'the top folder'} already`
              : `${clashes.length} files are in ${job.folder || 'the top folder'} already`}
          </h3>
          <p>Choose what happens to {one ? 'the file' : 'these files'} that you dropped.</p>
          {one ? (
            <div className="rfil-cmp">
              <div>
                <span className="rfil-tag">In the folder</span>
                <span>
                  {old ? `${megabytes(old.size)} · ${when(Date.parse(old.mtime))}` : 'Same name'}
                </span>
              </div>
              <div>
                <span className="rfil-tag is-new">You dropped</span>
                <span>
                  {megabytes(one.it.size)}
                  {file ? ` · ${when(file.lastModified)}` : ''}
                </span>
              </div>
            </div>
          ) : (
            <ul className="rfil-clashes">
              {clashes.map((c) => (
                <li key={c.it.path}>{baseOf(c.it.path)}</li>
              ))}
            </ul>
          )}
          <div className="rfil-sheet-buttons">
            <button type="button" className="rfil-btn is-ghost" onClick={dismissDrop}>
              Stop
            </button>
            <button
              type="button"
              className="rfil-btn is-warn"
              onClick={() => answerClash('replace')}
            >
              Replace
            </button>
            <button
              ref={first}
              type="button"
              className="rfil-btn is-main"
              onClick={() => answerClash('keep')}
            >
              Keep both
            </button>
          </div>
          <p className="rfil-sheet-foot">Keep both saves the new file with a number in its name.</p>
        </div>
      </div>
    );
  }

  const running = job.stage === 'upload';
  const rows = job.items.map((it, i) => ({ it, i }));
  const added = job.done.length;
  return (
    <div className="rfil-tray rfil-glass" role="status" aria-live="polite" data-testid="drop-tray">
      <header>
        <b>
          {running
            ? `Adding ${wordsOf(job.items)}`
            : added
              ? `Added ${added} ${added === 1 ? 'file' : 'files'}`
              : 'Nothing added'}
        </b>
        {running ? (
          <button type="button" className="rfil-btn is-small" onClick={stopUpload}>
            Stop
          </button>
        ) : (
          <button type="button" className="rfil-btn is-small" onClick={dismissDrop}>
            Done
          </button>
        )}
      </header>
      <ul>
        {rows.map(({ it, i }) => {
          const ok = job.done.includes(i);
          const bad = job.failed[i];
          const share = it.size > 0 ? Math.min(1, (job.sent[i] ?? 0) / it.size) : ok ? 1 : 0;
          const jobOf = job.jobs.find((j) => j.index === i);
          const name = baseOf(jobOf?.path ?? it.path);
          if (it.status === 'skip')
            return (
              <li key={it.path + i} className="is-skip">
                <span className="rfil-up-name">{it.name}</span>
                <small>Skipped. {it.reason}</small>
              </li>
            );
          return (
            <li key={it.path + i} className={ok ? 'is-done' : bad ? 'is-skip' : ''}>
              <span className="rfil-up-name">{name}</span>
              <small>
                {bad
                  ? bad
                  : ok
                    ? 'Added'
                    : job.stopped
                      ? 'Stopped'
                      : `${Math.round(share * 100)}% of ${megabytes(it.size)}`}
              </small>
              {bad ? null : (
                <span className="rfil-bar" aria-hidden>
                  <i style={{ transform: `scaleX(${ok ? 1 : share})` }} />
                </span>
              )}
            </li>
          );
        })}
      </ul>
    </div>
  );
}
