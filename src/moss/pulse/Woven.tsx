/**
 * The answer that Pulse weaves into a request file, between the request and
 * its checks. It is not in the file: it sits on a soft layer with a stitch of
 * the hue, in a block of the editor.
 *
 * - While the request is out: the start of the thread and the host.
 * - When the answer comes: the thread goes out through the phases of the
 *   time, turns at the host with the status and comes back; the answer opens
 *   line by line (motion.ts). Then it rests.
 * - A kept answer of an earlier send shows folded to one line ("Last answer").
 * - Before a send to a new host: "Rumi asks you first"; while the dialog of
 *   Rumi is open, and after a "no", the true words of each state.
 */

import { useLayoutEffect, useRef, useState } from 'react';
import { create } from 'zustand';
import { Orb } from '../../ui/fx/index.ts';
import {
  AnswerBody,
  AnswerCaption,
  ChangeNote,
  HeadersList,
  Loop,
  phasesOfAnswer,
  tiePath,
  useFolds,
  whenText,
} from './Answer.tsx';
import { lineOfCheck } from './checks.ts';
import type { BuiltRequest } from './format.ts';
import { jsonLines, parseJson } from './json.ts';
import { type MotionPlan, motionPlan, RISE, reducedMotion, Timeline } from './motion.ts';
import { WORDS } from './net.ts';
import { Cap, PIcon, StatusWord } from './parts.tsx';
import {
  changeOf,
  holdText,
  type RequestRun,
  runKey,
  type Shot,
  settleShot,
  usePulse,
} from './run.ts';
import { sizeLabel } from './timing.ts';

/** What the editor of a request knows of it now: the values of its place and its request. */
export interface PageInfo {
  values: Map<string, string>;
  place: string | null;
  /** The request with the values, or the problem that stops it. */
  request: BuiltRequest | null;
  problem: string | null;
  /** The host is new for Moss (Rumi asks first), or null before the hosts are known. */
  hostNew: boolean | null;
}

/** The info of each request editor, by the id of its tab. */
export const usePageInfo = create<{ info: Record<string, PageInfo> }>(() => ({ info: {} }));

const IDLE: RequestRun = { phase: 'idle', text: null, host: null, shot: null };

/** The number of lines of an answer that open, for the plan of its motion. */
export function linesOf(shot: Shot): number {
  const body = shot.answer.body;
  if (body === undefined) return 1;
  const root = parseJson(body);
  if (!root) return Math.min(40, body.split('\n').length);
  const change = changeOf(shot);
  return jsonLines(root, { diff: change.kind === 'json' ? change.marks : null }).length;
}

/** The plan of the motion of an answer (the editor uses it for its picks too). */
export function planOf(shot: Shot): MotionPlan {
  const p = phasesOfAnswer(shot.answer);
  return motionPlan(
    p.out.map((x) => x.ms),
    linesOf(shot) + 1,
    shot.answer.checks.length,
    reducedMotion(),
  );
}

/** The width of an element, as it changes. */
function useWidth(ref: React.RefObject<HTMLElement | null>): number {
  const [w, setW] = useState(0);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const read = () => setW(Math.round(el.clientWidth));
    read();
    const r = new ResizeObserver(read);
    r.observe(el);
    return () => r.disconnect();
  }, [ref]);
  return w;
}

export function WovenAnswer({
  repoId,
  path,
  tabId,
}: {
  repoId: string;
  path: string;
  tabId: string;
}) {
  const run = usePulse((s) => s.runs[runKey(repoId, path)]) ?? IDLE;
  const info = usePageInfo((s) => s.info[tabId]);
  const [opened, setOpened] = useState<number | null>(null);
  const box = useRef<HTMLDivElement | null>(null);
  const width = useWidth(box);
  const shot = run.shot;
  const host = run.host ?? info?.request?.host ?? '';

  let body: React.ReactNode = null;
  if (
    run.phase === 'waiting' ||
    run.phase === 'no' ||
    (run.phase === 'idle' && !shot && info?.hostNew)
  ) {
    body = <HoldCard text={holdText(repoId, info?.request ?? null, host)} phase={run.phase} />;
  } else if (run.phase === 'failed') {
    body = <ProblemCard text={run.text ?? ''} />;
  } else if (run.phase === 'sending') {
    body = (
      <div className="pl-answer" data-testid="pulse-answer-out">
        <Loop answer={null} host={host} width={loopWidth(width)} state="out" />
      </div>
    );
  } else if (shot && (run.phase === 'done' || opened === shot.n || shot.fresh)) {
    body = <FullCard repoId={repoId} path={path} shot={shot} width={width} />;
  } else if (shot) {
    body = <FoldedCard shot={shot} onOpen={() => setOpened(shot.n)} />;
  }
  return (
    <div ref={box} className="pl-weave" data-testid="pulse-woven">
      {body}
    </div>
  );
}

/** The width of the thread out: the card less its padding, the turn and the words at the host. */
function loopWidth(card: number): number {
  return Math.max(200, card - 44 - 33 - 30 - 150);
}

/** Before a send to a new host, while the dialog of Rumi is open, and after a "no". */
function HoldCard({ text, phase }: { text: string; phase: RequestRun['phase'] }) {
  const words = phase === 'waiting' ? WORDS.waiting : phase === 'no' ? WORDS.no : WORDS.ask;
  return (
    <div className="pl-answer is-empty" data-testid="pulse-answer-hold">
      <Cap>
        <b>Not sent yet</b> · {text}
      </Cap>
      <div className="pl-hold">
        <span
          className={`pl-state ${phase === 'no' ? 'is-bad' : ''}`}
          data-testid="pulse-hold-words"
        >
          {phase === 'waiting' ? (
            <Orb activity="signin" size={20} />
          ) : (
            <PIcon name={phase === 'no' ? 'x' : 'clock'} size={12} />
          )}
          {words}
        </span>
      </div>
    </div>
  );
}

/** A send that could not go: the line that tells why. */
function ProblemCard({ text }: { text: string }) {
  return (
    <div className="pl-answer is-empty is-bad" data-testid="pulse-answer-problem">
      <Cap>
        <b>Not sent</b>
      </Cap>
      <p className="pl-problem">{text}</p>
    </div>
  );
}

/** The answer of an earlier send, kept on this computer, folded to one line. */
function FoldedCard({ shot, onOpen }: { shot: Shot; onOpen(): void }) {
  const a = shot.answer;
  return (
    <div className="pl-answer is-folded" data-testid="pulse-answer-folded">
      <Cap>
        <b>Last answer</b> · {whenText(a.at)}
        {a.place ? ` · ${a.place}` : ''}
      </Cap>
      <StatusWord status={a.status} text={a.statusText} />
      <span className="pl-q">
        {Math.round(a.timings.total)} ms · {sizeLabel(a.bytes)}
      </span>
      <button type="button" className="pl-open" onClick={onOpen} data-testid="pulse-answer-open">
        Open <PIcon name="down" size={11} />
      </button>
    </div>
  );
}

/** The whole answer: the loop of its time, its head, its body. A new answer moves once. */
function FullCard({
  repoId,
  path,
  shot,
  width,
}: {
  repoId: string;
  path: string;
  shot: Shot;
  width: number;
}) {
  const card = useRef<HTMLDivElement | null>(null);
  const [headers, setHeaders] = useState(false);
  const [folds, onFold] = useFolds();
  const change = changeOf(shot);
  const failed = shot.answer.checks.some((c) => c.ok === false);

  // The motion of a new answer: once, then it rests.
  // biome-ignore lint/correctness/useExhaustiveDependencies: the motion plays for a new answer only
  useLayoutEffect(() => {
    const el = card.current;
    if (!el || !shot.fresh) return;
    const plan = planOf(shot);
    const t = new Timeline();
    const q = <T extends Element>(sel: string) => [...el.querySelectorAll<T>(sel)];
    const lines = [
      el.querySelector('.pl-ahead'),
      ...q('.pl-json .pl-ln, .pl-text-body, .pl-image, .pl-more'),
    ];
    if (plan.reduce) {
      t.at(el, [{ opacity: 0 }, { opacity: 1 }], 0, 160, 'ease');
    } else {
      const loop = el.querySelector<HTMLElement>('.pl-loop');
      const H = el.offsetHeight;
      const H1 = loop ? loop.offsetTop + loop.offsetHeight + 8 : H;
      const total = plan.linesAt + lines.length * 40 + 260;
      el.style.overflow = 'hidden';
      // One animation in steps: the room for the thread, then the whole answer (the easing is on each step).
      const ease = 'cubic-bezier(0.2, 0.8, 0.2, 1)';
      t.at(
        el,
        [
          { height: `${Math.min(H1, H)}px`, offset: 0 },
          {
            height: `${Math.min(H1, H)}px`,
            offset: Math.min(0.95, plan.backAt / total),
            easing: ease,
          },
          { height: `${H}px`, offset: 1 },
        ],
        0,
        total,
        'linear',
      );
      t.pop(el.querySelector('.pl-ring'), 0, 220);
      t.at(
        el.querySelector('.pl-loop-host'),
        [{ opacity: 0.35 }, { opacity: 1 }],
        plan.start,
        plan.turnAt - plan.start,
      );
      let at = plan.start;
      q<SVGPathElement>('.pl-seg').forEach((seg, i) => {
        const d = plan.out[i] ?? 0;
        t.draw(seg, at, Math.max(1, d));
        const knot =
          el.querySelector(`.pl-knot[data-i="${i}"]`) ??
          (i === plan.out.length - 1 ? el.querySelector('.pl-knot.is-end') : null);
        t.pop(knot, at + d - 20, 200);
        t.at(el.querySelector(`.pl-lab[data-i="${i}"]`), RISE, at + d - 40, 220);
        at += d;
      });
      t.draw(el.querySelector('.pl-turn'), plan.turnAt, 180, 'cubic-bezier(0.4, 0, 0.6, 1)');
      t.at(el.querySelector('.pl-loop-arrive'), RISE, plan.turnAt + 140, 260);
      t.at(el.querySelector('.pl-loop-size'), RISE, plan.turnAt + 200, 260);
      t.draw(el.querySelector('.pl-back'), plan.turnAt + 180, 420, 'cubic-bezier(0.3, 0, 0.2, 1)');
      t.pop(el.querySelector('.pl-dot'), plan.backAt - 30, 220);
      t.at(el.querySelector('.pl-lab.is-back'), RISE, plan.backAt - 120, 240);
      for (const [i, ln] of lines.entries()) t.at(ln, RISE, plan.linesAt + i * 40, 260);
    }
    const done = window.setTimeout(() => {
      t.stop();
      el.style.overflow = '';
      settleShot(repoId, path);
    }, plan.end);
    return () => {
      window.clearTimeout(done);
      t.stop();
      el.style.overflow = '';
    };
  }, [shot.n]);

  return (
    <>
      <div ref={card} className={`pl-answer ${failed ? 'is-bad' : ''}`} data-testid="pulse-answer">
        <Loop answer={shot.answer} host={shot.answer.host} width={loopWidth(width)} state="back" />
        <div className="pl-ahead">
          <AnswerCaption
            answer={shot.answer}
            change={change}
            headersOpen={headers}
            onHeaders={() => setHeaders((v) => !v)}
          />
          <ChangeNote change={change} />
        </div>
        {headers ? <HeadersList answer={shot.answer} /> : null}
        <AnswerBody answer={shot.answer} change={change} folds={folds} onFold={onFold} />
        {shot.answer.truncated ? (
          <p className="pl-more">Moss kept the first 10 MB of this answer.</p>
        ) : null}
      </div>
      <FailThread shot={shot} card={card} />
    </>
  );
}

/**
 * A failed check, tied to the value that it read: a red thread from its pick
 * in the margin to the line of the answer. It draws itself once the answer rests.
 */
function FailThread({ shot, card }: { shot: Shot; card: React.RefObject<HTMLDivElement | null> }) {
  const [geo, setGeo] = useState<Array<{ d: string; a: [number, number]; b: [number, number] }>>(
    [],
  );
  // biome-ignore lint/correctness/useExhaustiveDependencies: the thread follows the answer at rest
  useLayoutEffect(() => {
    const el = card.current;
    const weave = el?.parentElement;
    if (!el || !weave || shot.fresh) {
      setGeo([]);
      return;
    }
    const root = el.getRootNode() as ShadowRoot | Document;
    const read = () => {
      const W = weave.getBoundingClientRect();
      const C = el.getBoundingClientRect();
      const out: Array<{ d: string; a: [number, number]; b: [number, number] }> = [];
      shot.answer.checks.forEach((c, i) => {
        if (c.ok !== false) return;
        const id = lineOfCheck(c.text);
        const line = id ? el.querySelector(`.pl-ln[data-line="${CSS.escape(id)}"]`) : null;
        const pick = [...root.querySelectorAll<HTMLElement>('.pl-picks .pl-pick.is-bad')].find(
          (p) => p.textContent === String(i + 1),
        );
        if (!line || !pick) return;
        const P = pick.getBoundingClientRect();
        const L = line.getBoundingClientRect();
        const x1 = P.left - W.left;
        const y1 = P.top + P.height / 2 - W.top;
        const xl = x1 - 14;
        const y2 = L.top + L.height / 2 - W.top;
        const x2 = C.left - W.left;
        out.push({
          d: tiePath(
            [
              [x1, y1],
              [xl, y1],
              [xl, y2],
              [x2, y2],
            ],
            10,
          ),
          a: [x1, y1],
          b: [x2, y2],
        });
      });
      setGeo(out);
    };
    read();
    const r = new ResizeObserver(read);
    r.observe(el);
    return () => r.disconnect();
  }, [shot.n, shot.fresh]);
  if (geo.length === 0) return null;
  return (
    <svg className="pl-fail-thread" aria-hidden>
      {geo.map((g) => (
        <g key={g.d}>
          <path className="pl-draw" pathLength={1} d={g.d} />
          <circle className="is-node" cx={g.a[0]} cy={g.a[1]} r={4} />
          <circle className="is-dot" cx={g.b[0]} cy={g.b[1]} r={3.5} />
        </g>
      ))}
    </svg>
  );
}
