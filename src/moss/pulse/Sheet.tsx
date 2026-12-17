/**
 * The quick sheet of Pulse: ⌃⌘R brings it down from the top bar over any
 * room. The room stays in place under a soft dim. Type a few words of the
 * title of a request; ⌘↩ sends it, ⇧⌘↩ shows the plan of its set (↩ runs
 * it); Esc puts the plan or the sheet away.
 *
 * Its top edge is the thread: while the request is out it is held (a dashed
 * line), then it keeps the phases of the time as knots, or one numbered pick
 * for each request of a set.
 */

import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Orb, Wait } from '../../ui/fx/index.ts';
import { openRoom } from '../moss.ts';
import {
  AnswerBody,
  AnswerCaption,
  ChangeNote,
  ChecksRow,
  CheckText,
  FailTie,
  HeadersList,
  Hem,
  type HemPart,
  hemParts,
  useFolds,
  whenText,
} from './Answer.tsx';
import { lineOfCheck } from './checks.ts';
import { findRequests } from './find.ts';
import { baseOf, buildRequest, dirOf } from './format.ts';
import { closeSheet, usePulseUi } from './front.ts';
import { RISE, reducedMotion, Timeline } from './motion.ts';
import { useHosts, WORDS } from './net.ts';
import { runSetFrom, SetSum, Stopped, sendFrom, useSyntaxVars } from './Page.tsx';
import { PlanCard, usePlanFor } from './Plan.tsx';
import {
  Address,
  Cap,
  HeadersLine,
  HostsLine,
  Kbd,
  Method,
  PButton,
  PIcon,
  PlaceSwitch,
  StatusWord,
} from './parts.tsx';
import type { RequestInfo } from './repo.ts';
import { valuesFor } from './repo.ts';
import {
  changeOf,
  holdText,
  loadPlaces,
  needsConsent,
  type RequestRun,
  runKey,
  type SetRun,
  type Shot,
  showKept,
  usePulse,
} from './run.ts';
import { setTitle, useRepoRequests } from './sets.ts';
import { sizeLabel } from './timing.ts';
import { planOf } from './Woven.tsx';

const IDLE: RequestRun = { phase: 'idle', text: null, host: null, shot: null };

/** The values of the place for a request, for the glosses of its address. */
function usePlaceValues(repoId: string, path: string | null): Map<string, string> {
  const place = usePulse((s) => s.place[repoId] ?? null);
  const [values, setValues] = useState<Map<string, string>>(() => new Map());
  useEffect(() => {
    if (!path) return;
    let live = true;
    void valuesFor(repoId, path, place).then(
      (v) => live && setValues(v.values),
      () => live && setValues(new Map()),
    );
    return () => {
      live = false;
    };
  }, [repoId, path, place]);
  return values;
}

export function PulseSheet({ repoId }: { repoId: string }) {
  const open = usePulseUi((s) => s.sheet);
  if (!open) return null;
  return <SheetBody repoId={repoId} />;
}

function SheetBody({ repoId }: { repoId: string }) {
  const vars = useSyntaxVars();
  const repo = useRepoRequests(repoId);
  const path = usePulseUi((s) => s.sheetPath);
  const [query, setQuery] = useState('');
  const [index, setIndex] = useState(0);
  const input = useRef<HTMLInputElement | null>(null);
  const sheet = useRef<HTMLDivElement | null>(null);
  const [top, setTop] = useState(52);
  const [width, setWidth] = useState(900);
  const hits = useMemo(() => findRequests(query, repo?.requests ?? []), [query, repo]);
  const hit = query.trim() ? (hits[index] ?? null) : null;
  const current = repo?.requests.find((r) => r.path === path) ?? null;
  const last = usePulseUi((s) => (path ? s.last[`${repoId}:${path}`] : undefined));
  const set = usePulse((s) => (path ? s.sets[`${repoId}:${dirOf(path)}`] : undefined));
  const plan = usePlanFor('sheet', repoId, {});

  // The sheet hangs from the top bar of the room in front.
  useLayoutEffect(() => {
    const bar = document.querySelector('.moss-top');
    if (bar) setTop(Math.round(bar.getBoundingClientRect().bottom));
    input.current?.focus();
    void loadPlaces(repoId).catch(() => []);
  }, [repoId]);
  useLayoutEffect(() => {
    const el = sheet.current;
    if (!el) return;
    const read = () => setWidth(el.clientWidth);
    read();
    const r = new ResizeObserver(read);
    r.observe(el);
    return () => r.disconnect();
  }, []);

  // The words pick the request: the best one shows at once.
  useEffect(() => {
    if (hit && hit.path !== path) usePulseUi.setState({ sheetPath: hit.path });
  }, [hit, path]);
  useEffect(() => {
    if (path) void showKept(repoId, [path]);
  }, [repoId, path]);

  const onKey = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      const n = Math.max(1, hits.length);
      setIndex((i) => (i + (e.key === 'ArrowDown' ? 1 : n - 1)) % n);
    } else if (e.key === 'Enter' && !e.metaKey && path) {
      e.preventDefault();
      sendFrom(repoId, path);
    }
  };

  const showSet = last === 'set' && set !== undefined;
  return (
    <div
      className="pl-sheet-layer pl-scope"
      style={{ ...vars, top }}
      data-testid="pulse-sheet-layer"
    >
      {/* biome-ignore lint/a11y/noStaticElementInteractions: a click on the dim puts the sheet away (Esc too) */}
      {/* biome-ignore lint/a11y/useKeyWithClickEvents: Esc puts the sheet away */}
      <div className="pl-sheet-dim" onClick={closeSheet} />
      <div
        ref={sheet}
        className="pl-sheet"
        role="dialog"
        aria-label="Pulse: send a request"
        data-testid="pulse-sheet"
      >
        {showSet && set ? (
          <SetHem set={set} width={width} />
        ) : (
          <RequestHem repoId={repoId} path={path} width={width} />
        )}
        <div className="pl-sin">
          {showSet && set ? (
            <SetHead set={set} repoId={repoId} />
          ) : (
            <div className="pl-find">
              <label className="pl-field">
                <PIcon name="search" size={13} />
                <input
                  ref={input}
                  value={query}
                  onChange={(e) => {
                    setQuery(e.target.value);
                    setIndex(0);
                  }}
                  onKeyDown={onKey}
                  onPaste={(e) => {
                    // A cURL: the room of Pulse reads it, and its token goes to the vault.
                    const text = e.clipboardData.getData('text');
                    if (!/^\s*(\$\s*)?curl\s/i.test(text)) return;
                    e.preventDefault();
                    closeSheet();
                    openRoom('pulse');
                    usePulseUi.setState({ curl: true, curlText: text, roomPage: 'sets' });
                  }}
                  placeholder={
                    current ? current.title : 'Type a few words of a request, or paste a cURL'
                  }
                  aria-label="Find a request by its title"
                  data-testid="pulse-sheet-input"
                />
                {current ? (
                  <span className="pl-hit" title={current.path}>
                    <b>{current.title}</b>
                    <span className="pl-mono">{current.path}</span>
                  </span>
                ) : null}
              </label>
              <span className="pl-fend">
                <PlaceSwitch repoId={repoId} />
                {/* The icon of Pulse in the bottom bar opens this sheet; the room has more room. */}
                <button
                  type="button"
                  className="pl-esc"
                  onClick={() => {
                    closeSheet();
                    openRoom('pulse');
                  }}
                  aria-label="Open the room of Pulse (Control-Command-5)"
                  title="Open the room of Pulse"
                  data-testid="pulse-sheet-room"
                >
                  <Kbd>⌃⌘5</Kbd> Room
                </button>
                <button
                  type="button"
                  className="pl-esc"
                  onClick={closeSheet}
                  aria-label="Put the sheet away (Escape)"
                >
                  <Kbd>esc</Kbd>
                </button>
              </span>
            </div>
          )}
          {plan ? (
            <PlanCard plan={plan} where="sheet" />
          ) : showSet && set ? (
            <SetRows set={set} />
          ) : current ? (
            <SheetRequest repoId={repoId} info={current} />
          ) : (
            <SheetStart
              requests={repo?.requests ?? null}
              onPick={(p) => usePulseUi.setState({ sheetPath: p })}
            />
          )}
          <div className="pl-sfoot">
            <HostsLine repoId={repoId} />
            {path && !plan ? (
              <span className="pl-acts">
                {showSet ? (
                  <PButton
                    lit
                    keys="⇧⌘↩"
                    onClick={() => runSetFrom(repoId, path)}
                    disabled={set?.running}
                  >
                    Run again
                  </PButton>
                ) : (
                  <>
                    <PButton plain keys="⇧⌘↩" onClick={() => runSetFrom(repoId, path)}>
                      Run the set
                    </PButton>
                    <SendButton repoId={repoId} path={path} />
                  </>
                )}
              </span>
            ) : null}
          </div>
        </div>
      </div>
    </div>
  );
}

function SendButton({ repoId, path }: { repoId: string; path: string }) {
  const run = usePulse((s) => s.runs[runKey(repoId, path)]) ?? IDLE;
  const busy = run.phase === 'sending' || run.phase === 'waiting';
  return (
    <PButton
      lit
      keys="⌘↩"
      onClick={() => sendFrom(repoId, path)}
      disabled={busy}
      testId="pulse-sheet-send"
    >
      {busy ? <Orb activity="running" size={20} /> : null}
      {run.shot && run.phase !== 'idle' ? 'Send again' : 'Send'}
    </PButton>
  );
}

/** With no request yet: the requests of the repo, a click picks one. */
function SheetStart({
  requests,
  onPick,
}: {
  requests: RequestInfo[] | null;
  onPick(path: string): void;
}) {
  if (requests === null) return <p className="pl-sempty">Pulse reads the requests of the repo…</p>;
  if (requests.length === 0)
    return (
      <p className="pl-sempty">
        This repo has no request yet. A request is a .http file: a # title, then a line such as GET
        https://example.com/. “Pulse: New request” makes one.
      </p>
    );
  return (
    <div className="pl-hits" style={{ paddingBottom: 16 }}>
      {requests.slice(0, 24).map((r) => (
        <button key={r.path} type="button" onClick={() => onPick(r.path)}>
          <Method method={r.doc.method} />
          {r.title}
        </button>
      ))}
    </div>
  );
}

/** The hem of a request: held while it is out, its phases after the answer. A new answer draws it. */
function RequestHem({
  repoId,
  path,
  width,
}: {
  repoId: string;
  path: string | null;
  width: number;
}) {
  const run = usePulse((s) => (path ? s.runs[runKey(repoId, path)] : undefined)) ?? IDLE;
  const box = useRef<HTMLDivElement | null>(null);
  const shot = run.shot;
  const parts: HemPart[] =
    shot && run.phase !== 'waiting' && run.phase !== 'sending' ? hemParts(shot.answer) : [];
  const hold =
    run.phase === 'waiting'
      ? 'Held until you answer the dialog'
      : run.phase === 'sending'
        ? ''
        : null;

  // biome-ignore lint/correctness/useExhaustiveDependencies: the edge draws for a new answer only
  useLayoutEffect(() => {
    const el = box.current;
    if (!el || !shot?.fresh || run.phase !== 'done') return;
    const plan = planOf(shot);
    const t = new Timeline();
    if (plan.reduce) t.at(el, [{ opacity: 0 }, { opacity: 1 }], 0, 160, 'ease');
    else {
      const segs = [...el.querySelectorAll('.pl-hem-seg')];
      const ms = parts.map((p) => p.ms);
      const sum = ms.reduce((a, b) => a + b, 0) || 1;
      let at = 0;
      segs.forEach((seg, i) => {
        const d = Math.round((900 * (ms[i] ?? 0)) / sum);
        t.draw(seg, at, Math.max(1, d));
        t.pop(el.querySelector(`.pl-knot[data-i="${i}"]`), at + d - 20, 200);
        t.at(el.querySelector(`.pl-lab[data-i="${i}"]`), RISE, at + d - 40, 220);
        at += d;
      });
      t.pop(el.querySelector('.pl-dot'), at, 220);
    }
    return () => t.finish();
  }, [shot?.n, run.phase]);
  return (
    <div ref={box}>
      <Hem parts={parts} width={width} hold={hold} />
    </div>
  );
}

/** The request of the sheet: its title, its address with the values, its headers; then its answer. */
function SheetRequest({ repoId, info }: { repoId: string; info: RequestInfo }) {
  const values = usePlaceValues(repoId, info.path);
  const run = usePulse((s) => s.runs[runKey(repoId, info.path)]) ?? IDLE;
  // A consent of another repo does not count: the hosts of this repo decide (needsConsent).
  const hosts = useHosts((s) => s.hosts);
  const place = usePulse((s) => s.place[repoId] ?? null);
  const doc = info.doc;
  const url = doc.url ?? '';
  const built = buildRequest(doc, values, place);
  const host = built.ok ? built.request.host : '';
  const hostNew = built.ok && hosts !== null && needsConsent(repoId, built.request);
  return (
    <>
      <div className="pl-req-sheet">
        <h2>{info.title}</h2>
        <div className="pl-rl is-first">
          <Address method={doc.method} url={url} values={values} />
        </div>
        <div className="pl-rl">
          <HeadersLine headers={doc.headers} values={values} />
        </div>
      </div>
      <SheetAnswer
        run={run}
        host={run.host ?? host}
        hold={holdText(repoId, built.ok ? built.request : null, run.host ?? host)}
        hostNew={hostNew}
        checks={doc.checks}
      />
    </>
  );
}

function SheetAnswer({
  run,
  host,
  hold,
  hostNew,
  checks,
}: {
  run: RequestRun;
  host: string;
  /** Why a send waits for Rumi (holdText). */
  hold: string;
  hostNew: boolean;
  checks: ReadonlyArray<{ text: string; line: number }>;
}) {
  const [headers, setHeaders] = useState(false);
  const [folds, onFold] = useFolds();
  const box = useRef<HTMLDivElement | null>(null);
  const shot = run.shot;
  // biome-ignore lint/correctness/useExhaustiveDependencies: the answer rises in for a new answer only
  useLayoutEffect(() => {
    const el = box.current;
    if (!el || !shot?.fresh || run.phase !== 'done') return;
    const t = new Timeline();
    const reduce = reducedMotion();
    const rows = [...el.querySelectorAll('.pl-sahead, .pl-ln, .pl-ck')];
    for (const [i, r] of rows.entries())
      t.at(
        r,
        reduce ? [{ opacity: 0 }, { opacity: 1 }] : RISE,
        reduce ? 0 : 700 + i * 40,
        reduce ? 160 : 260,
      );
    return () => t.finish();
  }, [shot?.n, run.phase]);

  const ringRow = (
    <div className="pl-ckrow">
      {checks.map((c, i) => (
        <span key={c.line} className="pl-ck">
          <span className="pl-pick is-ring">{i + 1}</span>
          <CheckText text={c.text} />
        </span>
      ))}
    </div>
  );
  if (run.phase === 'waiting' || run.phase === 'no' || (!shot && hostNew && run.phase === 'idle')) {
    const words =
      run.phase === 'waiting' ? WORDS.waiting : run.phase === 'no' ? WORDS.no : WORDS.ask;
    return (
      <div ref={box}>
        <div className="pl-sahead is-waiting">
          <Cap>
            <b>Not sent yet</b> · {hold}
          </Cap>
        </div>
        <div className="pl-hold" style={{ minHeight: 120, marginTop: 0, marginBottom: 12 }}>
          <span className={`pl-state ${run.phase === 'no' ? 'is-bad' : ''}`}>
            {run.phase === 'waiting' ? (
              <Orb activity="signin" size={20} />
            ) : (
              <PIcon name="clock" size={12} />
            )}
            {run.phase === 'idle' ? `${words}. The answer shows here.` : words}
          </span>
        </div>
        {checks.length > 0 ? ringRow : null}
      </div>
    );
  }
  if (run.phase === 'failed')
    return (
      <div ref={box} className="pl-sahead">
        <span className="pl-state is-warn">{run.text}</span>
      </div>
    );
  if (run.phase === 'sending')
    return (
      <div ref={box}>
        <div className="pl-sahead is-waiting">
          <Cap>
            <Orb activity="running" size={20} />
            <b>Out</b> · to {host}
          </Cap>
        </div>
        {checks.length > 0 ? ringRow : null}
      </div>
    );
  if (!shot) return checks.length > 0 ? ringRow : null;
  const a = shot.answer;
  const change = changeOf(shot);
  return (
    <div ref={box}>
      <div className="pl-sahead">
        <StatusWord status={a.status} text={a.statusText} size="lg" />
        <span className="pl-q">{Math.round(a.timings.total)} ms</span>
        <span className="pl-q">{sizeLabel(a.bytes)}</span>
        <AnswerCaption
          answer={a}
          change={change.kind === 'json' ? { kind: 'first' } : change}
          headersOpen={headers}
          onHeaders={() => setHeaders((v) => !v)}
        />
        <ChangeNote change={change} />
      </div>
      {headers ? <HeadersList answer={a} /> : null}
      <div className="pl-sans">
        <AnswerBody answer={a} change={change} folds={folds} onFold={onFold} />
      </div>
      <ChecksRow shot={shot} />
    </div>
  );
}

// ---- A run of a set in the sheet ----------------------------------------------------------------------

function SetHem({ set, width }: { set: SetRun; width: number }) {
  const parts: HemPart[] = set.items.map((it, i) => ({
    key: it.path,
    name: baseOf(it.path).replace(/\.http$/i, ''),
    ms: it.shot ? it.shot.answer.timings.total : 0,
    pick: i + 1,
    bad: it.state === 'bad' || it.state === 'failed' || it.state === 'no',
    wait: it.state === 'wait' || it.state === 'out' || it.state === 'skip',
  }));
  return <Hem parts={parts} width={width} picks />;
}

function SetHead({ set, repoId }: { set: SetRun; repoId: string }) {
  const time = new Date(set.at).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
  return (
    <div className="pl-find" style={{ height: 40 }}>
      <span style={{ display: 'inline-flex', alignItems: 'baseline', gap: 14, minWidth: 0 }}>
        <b className="pl-set-title">{setTitle(baseOf(set.dir) || 'requests')}</b>
        <Cap>
          {set.running ? 'running in order' : 'ran in order'} · {set.place ?? 'no place'} · {time}
        </Cap>
        {set.stopped ? <Stopped text={set.stopped} /> : null}
      </span>
      <span className="pl-fend">
        <SetSum set={set} at={false} />
        <PlaceSwitch repoId={repoId} />
        <button
          type="button"
          className="pl-esc"
          onClick={closeSheet}
          aria-label="Put the sheet away (Escape)"
        >
          <Kbd>esc</Kbd>
        </button>
      </span>
    </div>
  );
}

/** The requests of a run of a set, one line each; the first one with a failed check opens. */
function SetRows({ set }: { set: SetRun }) {
  const firstBad = set.items.findIndex((it) => it.state === 'bad');
  const [open, setOpen] = useState<number | null>(null);
  const shown = open ?? (firstBad >= 0 ? firstBad : null);
  return (
    <div className="pl-runs">
      {set.items.map((it, i) => {
        const a = it.shot?.answer;
        const isOpen = shown === i && it.shot !== null;
        return (
          <div key={it.path} className={`pl-run ${isOpen ? 'is-open' : ''}`}>
            {/* biome-ignore lint/a11y/noStaticElementInteractions: the row opens its answer; the keys are on its button */}
            {/* biome-ignore lint/a11y/useKeyWithClickEvents: the row opens its answer; the keys are on its button */}
            <div className="pl-rrow" onClick={() => setOpen(isOpen ? -1 : i)}>
              <span
                className={`pl-pick ${it.state === 'bad' || it.state === 'failed' || it.state === 'no' ? 'is-bad' : it.state === 'ok' ? '' : 'is-ring'}`}
              >
                {i + 1}
              </span>
              <span className="pl-rt">{it.title}</span>
              <span className="pl-rp">
                <Method method={it.method} />
                <span>{a ? new URL(a.url).pathname + new URL(a.url).search : ''}</span>
              </span>
              <span className="pl-rr">
                {a ? (
                  <>
                    <StatusWord status={a.status} text={a.statusText} size="sm" />
                    <span className="pl-q">{Math.round(a.timings.total)} ms</span>
                    <span className={`pl-cks ${it.passed < it.of ? 'is-bad' : ''}`}>
                      <PIcon
                        name={it.passed < it.of ? 'x' : 'check'}
                        size={it.passed < it.of ? 11 : 12}
                        stroke={1.8}
                      />
                      {it.passed} of {it.of}
                    </span>
                  </>
                ) : (
                  <span className="pl-cks is-quiet">
                    {it.state === 'out' ? (
                      <Wait activity="running">out…</Wait>
                    ) : it.state === 'wait' ? (
                      `${it.of} checks`
                    ) : it.state === 'skip' ? (
                      'not sent'
                    ) : (
                      (it.text ?? '')
                    )}
                  </span>
                )}
              </span>
            </div>
            {isOpen && it.shot ? <SetItemOpen shot={it.shot} /> : null}
          </div>
        );
      })}
    </div>
  );
}

function SetItemOpen({ shot }: { shot: Shot }) {
  const [folds, onFold] = useFolds();
  const change = changeOf(shot);
  const failed = shot.answer.checks.map((c, i) => ({ c, i })).filter(({ c }) => c.ok === false);
  return (
    <div className="pl-ropen">
      {failed.map(({ c, i }) => (
        <div key={c.line} className="pl-vfail">
          <span className="pl-pick is-bad">{i + 1}</span>
          <CheckText text={c.text} />
          <span className="pl-got is-bad">
            <PIcon name="x" size={11} stroke={1.8} />
            got {c.got}
            {c.want ? <span className="pl-want">· wanted {c.want}</span> : null}
          </span>
        </div>
      ))}
      <div className="pl-cmp">
        {change.kind === 'json' ? (
          <Cap>
            <b>What changed</b> since the last run · {whenText(change.at)}
          </Cap>
        ) : (
          <Cap>
            <b>Answer</b>
          </Cap>
        )}
        <ChangeNote change={change} />
      </div>
      <AnswerBody answer={shot.answer} change={change} folds={folds} onFold={onFold} />
      {failed[0] ? <FailTie tie={lineOfCheck(failed[0].c.text) ?? ''} /> : null}
    </div>
  );
}
