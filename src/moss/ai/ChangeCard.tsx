/**
 * A change of an assistant: one card for each file, Keep or Skip for each
 * hunk, then Write (the write consent, the editor, the save).
 */

import { useState } from 'react';
import { Orb } from '../../ui/fx/index.ts';
import { hunkLines, lineInDiff, PROVIDER_NAME } from './model.ts';
import { Glint, Icon } from './parts.tsx';
import { toggleHunk, useSkipped, type Waiting, writeChange } from './store.ts';

export function ChangeCard({
  repoId,
  w,
  writable = true,
  assemble = false,
}: {
  repoId: string;
  w: Waiting;
  writable?: boolean;
  assemble?: boolean;
}) {
  const skipped = useSkipped(w.change.id);
  const [writing, setWriting] = useState(false);
  const { change } = w;
  const done = change.state !== 'waiting';
  return (
    <section
      className={`ai-card${assemble ? ' is-assemble' : ''}`}
      aria-label={`Change to ${change.path}`}
      data-testid="ai-change"
    >
      <header className="ai-cardh">
        <strong title={change.path}>{change.path}</strong>
        <span className="ai-st">
          +{change.added}
          <b>−{change.removed}</b>
        </span>
        {w.provider ? (
          <span className="ai-src" data-hue={w.provider}>
            <span className="ai-dot" />
            {PROVIDER_NAME[w.provider]}
          </span>
        ) : (
          <span className="ai-src is-plain">Security check</span>
        )}
      </header>
      {change.summary ? <p className="ai-why">{change.summary}</p> : null}
      {change.edits.map((edit, i) => {
        const keep = !skipped.has(i);
        const line = lineInDiff(change.diff, edit);
        return (
          // biome-ignore lint/suspicious/noArrayIndexKey: a hunk is its place in the change.
          <div className="ai-hunk" key={i} data-kept={keep}>
            <div className="ai-hunkh">
              <span>
                Hunk {i + 1}
                {line ? ` · line ${line}` : ''}
              </span>
              {done ? null : (
                <fieldset className="ai-pair" aria-label={`Hunk ${i + 1}`}>
                  <button
                    type="button"
                    className={`ai-k${keep ? ' is-on' : ''}`}
                    aria-pressed={keep}
                    onClick={() => !keep && toggleHunk(change.id, i)}
                    data-testid="ai-keep"
                  >
                    <Icon name="check" size={13} />
                    Keep
                  </button>
                  <button
                    type="button"
                    className={`ai-s${keep ? '' : ' is-on'}`}
                    aria-pressed={!keep}
                    onClick={() => keep && toggleHunk(change.id, i)}
                    data-testid="ai-skip"
                  >
                    Skip
                  </button>
                </fieldset>
              )}
            </div>
            {hunkLines(edit).map(([kind, text], j) => (
              // biome-ignore lint/suspicious/noArrayIndexKey: the lines of one hunk.
              <div key={j} className={`ai-ln ${kind === '+' ? 'is-add' : 'is-del'}`}>
                <span aria-hidden>{kind === '+' ? '+' : '−'}</span>
                <span>{text}</span>
              </div>
            ))}
          </div>
        );
      })}
      {done ? (
        <p className="ai-cardf">{change.state === 'kept' ? 'Written.' : 'Skipped.'}</p>
      ) : writable ? (
        <div className="ai-cardf">
          <Glint
            tone="p"
            size="sm"
            disabled={writing}
            data-testid="ai-write"
            onClick={async () => {
              setWriting(true);
              await writeChange(repoId, w);
              setWriting(false);
            }}
          >
            {writing ? <Orb activity="writing" size={20} /> : null}
            {writing
              ? 'Writing…'
              : `Write ${change.edits.length - skipped.size} of ${change.edits.length}`}
          </Glint>
        </div>
      ) : null}
    </section>
  );
}
