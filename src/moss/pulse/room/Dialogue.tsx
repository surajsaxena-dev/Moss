/**
 * The Dialogue layout of a request (Settings → Pulse request → Dialogue):
 * the tries as a talk. Each send is your bubble (what changed since the
 * original) and the bubble of the server (its status and time). The last
 * answer opens wide, with its views. The capsule and the chips wait at the
 * bottom, like a composer, so the next try is one change and one Send away.
 */

import { useLayoutEffect, useRef, useState } from 'react';
import { Orb } from '../../../ui/fx/index.ts';
import type { RequestInfo } from '../repo.ts';
import { runKey, usePulse } from '../run.ts';
import { type Try, triesDiff, useTriesOf } from '../tries.ts';
import { AnswerPanel } from './AnswerPanel.tsx';
import { AssistDock } from './Assist.tsx';
import { Floats } from './Floats.tsx';
import { Ico } from './icons.tsx';
import { LineFoot } from './Line.tsx';
import { Capsule, Chips, ReqHead } from './Request.tsx';
import { patchPage, useRoomUi } from './state.ts';
import { useResolved } from './values.ts';

const SHOWN = 8;

function when(at: number): string {
  const d = new Date(at);
  const time = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  return d.toDateString() === new Date().toDateString()
    ? time
    : `${d.toLocaleDateString([], { day: 'numeric', month: 'short' })}, ${time}`;
}

function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return 'the server';
  }
}

function You({ t, pin }: { t: Try; pin: Try | undefined }) {
  const diff = pin && t.id !== pin.id ? triesDiff(pin, t) : [];
  const path = t.url.replace(/^https?:\/\/[^/]+/, '') || '/';
  const q = path.indexOf('?');
  return (
    <div className="pr-you">
      <div className="pr-bub is-q">
        <div className="pr-bl">
          <span className="pr-mth is-sm">{t.method}</span>
          <span className="pr-mono">
            {q < 0 ? path : path.slice(0, q)}
            {q < 0 ? null : <span className="pr-q">{path.slice(q)}</span>}
          </span>
        </div>
        {diff.length > 0 ? (
          <div className="pr-dfs">
            {diff.map((d) => (
              <span key={d} className="pr-dch">
                {d}
              </span>
            ))}
          </div>
        ) : null}
      </div>
      <span className="pr-who">
        {t.pin ? <Ico name="pin" size={11} /> : null}
        {t.pin ? (t.from === 'paste' ? 'Pasted' : 'Original') : 'You'} · {when(t.at)}
      </span>
    </div>
  );
}

function Server({ t }: { t: Try }) {
  const ok = t.status > 0 && t.status < 400 && t.passed === t.of;
  return (
    <div className="pr-srv">
      <div className={`pr-bub is-a ${ok ? '' : 'is-bad'}`}>
        <div className="pr-bl">
          <b className="pr-sc2">{t.status || '—'}</b>
          <span className="pr-quiet">{Math.round(t.ms)} ms</span>
        </div>
        <p>
          {t.status === 0
            ? (t.problem ?? 'Nothing came back.')
            : t.of > 0
              ? `${t.passed} of ${t.of} checks passed`
              : 'No checks'}
        </p>
      </div>
      <span className="pr-who">{hostOf(t.url)}</span>
    </div>
  );
}

export function DialoguePage({
  repoId,
  info,
  places,
}: {
  repoId: string;
  info: RequestInfo;
  places: string[];
}) {
  const resolved = useResolved(repoId, info.path);
  const assist = useRoomUi((s) => s.assist);
  const tries = useTriesOf(repoId, info.path);
  const run = usePulse((s) => s.runs[runKey(repoId, info.path)]);
  const [all, setAll] = useState(false);
  const end = useRef<HTMLDivElement | null>(null);
  const seen = useRef<string | null>(null);
  const out = run?.phase === 'sending' || run?.phase === 'waiting';
  const pin = tries.find((t) => t.pin) ?? tries[0];
  const last = tries[tries.length - 1];
  const list = all ? tries : tries.slice(-SHOWN);
  const fresh = last && seen.current !== null && seen.current !== last.id ? last.id : null;

  // A new try: the talk goes down to it.
  // biome-ignore lint/correctness/useExhaustiveDependencies: the talk moves for a new try or a send
  useLayoutEffect(() => {
    const reduce = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    end.current?.scrollIntoView({
      block: 'end',
      behavior: reduce || seen.current === null ? 'auto' : 'smooth',
    });
    seen.current = last?.id ?? '';
  }, [last?.id, out]);

  return (
    <div className="pr-col is-dialogue" data-testid="pulse-request">
      <ReqHead repoId={repoId} info={info} />
      <section className="pr-dlg" aria-label="The tries of this request">
        <div className="pr-dpin">
          {pin ? (
            <button
              type="button"
              className="pr-pinb"
              onClick={() => {
                setAll(true);
                patchPage(repoId, info.path, { tryPick: pin.id });
                requestAnimationFrame(() =>
                  document.getElementById(`pr-turn-${pin.id}`)?.scrollIntoView({ block: 'center' }),
                );
              }}
            >
              <Ico name="pin" size={12} />
              {pin.from === 'paste' ? 'Pasted' : 'Original'} · {when(pin.at)}
            </button>
          ) : (
            <span />
          )}
          <span className="pr-cap">
            {tries.length} {tries.length === 1 ? 'try' : 'tries'} · kept on this computer
          </span>
        </div>
        {!all && tries.length > SHOWN ? (
          <button type="button" className="pr-link is-center" onClick={() => setAll(true)}>
            Show {tries.length - SHOWN} earlier {tries.length - SHOWN === 1 ? 'try' : 'tries'}
          </button>
        ) : null}
        {tries.length === 0 && !out ? (
          <div className="pr-ea is-talk">
            <Ico name="send" size={20} />
            <b>Start the talk</b>
            <span>
              Each send is a try. Change a part below and send again: the original stays pinned.
            </span>
          </div>
        ) : null}
        {list.map((t) => (
          <div
            key={t.id}
            id={`pr-turn-${t.id}`}
            className={`pr-turn ${t.id === fresh ? 'is-fresh' : ''}`}
          >
            <You t={t} pin={pin} />
            {t.id === last?.id && !out ? (
              <div className="pr-srv is-wide">
                <div className="pr-bub is-a is-full">
                  <AnswerPanel
                    repoId={repoId}
                    path={info.path}
                    where="dialogue"
                    places={places}
                    live={resolved.live}
                  />
                </div>
                <span className="pr-who">
                  {hostOf(t.url)} · {when(t.at)}
                </span>
              </div>
            ) : (
              <Server t={t} />
            )}
          </div>
        ))}
        {out ? (
          <div className="pr-turn is-fresh">
            <div className="pr-srv">
              <div
                className="pr-bub is-a is-wait"
                role="status"
                aria-label="Waiting for the answer"
              >
                <Orb activity={run?.phase === 'waiting' ? 'signin' : 'running'} size={20} />
              </div>
              <span className="pr-who">
                {run?.phase === 'waiting'
                  ? 'Waiting for your answer in the dialog'
                  : `Out to ${run?.host ?? 'the host'}`}
              </span>
            </div>
          </div>
        ) : null}
        {run?.phase === 'failed' && run.text ? (
          <div className="pr-problem" role="alert">
            <Ico name="info" />
            {run.text}
          </div>
        ) : null}
        <div ref={end} />
      </section>
      {assist ? <AssistDock repoId={repoId} info={info} /> : null}
      <div className="pr-composer">
        <Chips repoId={repoId} info={info} ideas={assist} />
        <LineFoot repoId={repoId} info={info} />
        <Capsule repoId={repoId} info={info} resolved={resolved} />
      </div>
      <Floats repoId={repoId} info={info} resolved={resolved} />
    </div>
  );
}
