/**
 * The assistant card beside a step (and beside the local cloud). It shows what
 * the assistant can do here, the action buttons, and the answer to the last
 * question. When no assistant can answer, the card says so in plain words and
 * the steps go on working.
 */

import { type ReactNode, useRef, useState } from 'react';
import { Wait } from '../../ui/fx/index.ts';
import { Glyph } from '../../ui/icons.tsx';
import type { ProposedFile } from './contract.ts';
import {
  type Answer,
  type Asked,
  answerOf,
  askedKey,
  openAssistant,
  useAsked,
  useHelper,
  useTurn,
} from './helper.ts';
import { blocksOf } from './prompts.ts';

export interface CardAction {
  id: string;
  name: string;
  primary: boolean;
  /** True when the action works with no assistant. */
  engine: boolean;
}

export function Words({ text }: { text: string }) {
  return (
    <div className="lp-words">
      {blocksOf(text).map((b, i) =>
        b.kind === 'p' ? (
          // biome-ignore lint/suspicious/noArrayIndexKey: the blocks of a text keep their places
          <p key={i}>{b.text}</p>
        ) : (
          // biome-ignore lint/suspicious/noArrayIndexKey: the blocks of a text keep their places
          <pre key={i} className="lp-code">
            {b.text}
          </pre>
        ),
      )}
    </div>
  );
}

function AnswerView({
  asked,
  answer,
  onReview,
}: {
  asked: Asked;
  answer: Answer | null;
  onReview: (files: ProposedFile[]) => void;
}) {
  if (asked.problem)
    return (
      <p className="lp-ai-note is-bad" role="alert">
        {asked.problem}
      </p>
    );
  if (asked.queued)
    return (
      <p className="lp-ai-note">
        The assistant has a question to answer first. This one waits in line.
      </p>
    );
  if (!answer)
    return (
      <p className="lp-ai-note">
        <Wait activity="thinking">{asked.label}…</Wait>
      </p>
    );
  return (
    <div className="lp-answer" data-testid="launch-answer">
      <p className="lp-ai-label">
        {asked.label}
        {answer.running ? (
          <span className="lp-ai-live">
            {' · '}
            <Wait activity="thinking">answering…</Wait>
          </span>
        ) : null}
      </p>
      {answer.words ? <Words text={answer.words} /> : null}
      {answer.error ? (
        <p className="lp-ai-note is-bad" role="alert">
          {answer.error}
        </p>
      ) : null}
      {answer.waiting ? (
        <p className="lp-ai-note">The assistant asks for a permission in its own panel.</p>
      ) : null}
      {answer.files.length > 0 && !answer.running ? (
        <button
          type="button"
          className="lp-btn is-primary"
          onClick={() => onReview(answer.files)}
          data-testid="launch-review-files"
        >
          Review {answer.files.length} {answer.files.length === 1 ? 'file' : 'files'}
        </button>
      ) : null}
      {answer.changes > 0 && !answer.running ? (
        <button type="button" className="lp-btn" onClick={() => openAssistant('changes')}>
          See {answer.changes} {answer.changes === 1 ? 'change' : 'changes'} in the assistant
        </button>
      ) : null}
    </div>
  );
}

export function HelperCard({
  repoId,
  where,
  title,
  intro,
  actions,
  busy,
  onAct,
  onAsk,
  onReview,
  children,
  label = 'The assistant for this step',
  field = 'Ask about this step',
}: {
  repoId: string;
  /** The place of the card: the key of its question. */
  where: string;
  title: string;
  intro: { title: string; text: string };
  actions: readonly CardAction[];
  /** An action runs now (an answer is on its way, or Moss reads files for it). */
  busy: string | null;
  onAct: (a: CardAction) => void;
  onAsk: (text: string) => void;
  onReview: (files: ProposedFile[]) => void;
  children?: ReactNode;
  label?: string;
  field?: string;
}) {
  const helper = useHelper();
  const asked = useAsked((s) => s.byKey[askedKey(repoId, where)]);
  const turn = useTurn(asked);
  const answer = answerOf(turn);
  const [text, setText] = useState('');
  const box = useRef<HTMLTextAreaElement | null>(null);
  const ready = helper.kind === 'ready';
  const thinking = busy !== null || answer?.running === true;
  const shown = ready ? actions : actions.filter((a) => a.engine);

  const send = () => {
    const q = text.trim();
    if (!q || !ready || thinking) return;
    setText('');
    onAsk(q);
  };

  return (
    <aside
      className="lp-ai"
      aria-label={label}
      data-testid="launch-helper"
      data-helper={helper.kind}
    >
      <div className="lp-ai-head">
        <Glyph name="sparkle" size={16} />
        <span className="lp-ai-title">{title}</span>
        {helper.kind === 'ready' ? (
          <span className="lp-ai-who" data-testid="launch-helper-who">
            {helper.name}
            {helper.model ? ` · ${helper.model}` : ''}
          </span>
        ) : null}
      </div>
      {helper.kind === 'unavailable' ? (
        <div className="lp-ai-off" data-testid="launch-helper-off">
          <p className="lp-ai-h">The assistant is not available.</p>
          <p className="lp-ai-p">{helper.why} The steps work without it.</p>
          <button type="button" className="lp-btn" onClick={() => openAssistant('accounts')}>
            Set up the assistant
          </button>
        </div>
      ) : helper.kind === 'checking' ? (
        <p className="lp-ai-note">
          <Wait activity="reading">Looking for the assistant…</Wait>
        </p>
      ) : asked ? (
        <AnswerView asked={asked} answer={answer} onReview={onReview} />
      ) : (
        <>
          <p className="lp-ai-h">{intro.title}</p>
          <p className="lp-ai-p">{intro.text}</p>
        </>
      )}
      {shown.length > 0 ? (
        <div className="lp-ai-acts">
          {shown.map((a) => (
            <button
              key={a.id}
              type="button"
              className={`lp-btn ${a.primary ? 'is-primary' : ''}`}
              disabled={thinking}
              onClick={() => onAct(a)}
              data-testid={`launch-act-${a.id}`}
            >
              {a.name}
            </button>
          ))}
        </div>
      ) : null}
      <p className="lp-ai-fine">
        The assistant reads this step: its command, its output and the files it names. A change
        shows as a preview first. Nothing is written until you press Save.
      </p>
      {children}
      {ready ? (
        <label className="lp-ask">
          <span>{field}</span>
          <textarea
            ref={box}
            rows={2}
            value={text}
            placeholder="Ask in your own words"
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault();
                send();
              }
            }}
            data-testid="launch-ask"
          />
        </label>
      ) : null}
    </aside>
  );
}
