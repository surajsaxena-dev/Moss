/**
 * The answer of a request in the room of Pulse: a large status whose digits
 * roll into place, the time and the size, a small trend of the last sends,
 * the tries, and the views of the answer in one bar with a sliding pill: as
 * JSON, a table, a chart, a picture or a page, as it came, and what is like
 * it. The kind of the answer picks the first view. A button shows the view
 * large, in front of the room. A new answer lands once (its shot is fresh):
 * the spark flies from Send, the status rises, the lines of the view rise in
 * order.
 */

import { type RefObject, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Orb } from '../../../ui/fx/index.ts';
import { useDialogFocus } from '../../focus.ts';
import { contentType } from '../Answer.tsx';
import { type JsonNode, jsonDiff, parseJson } from '../json.ts';
import { changeOf, compareWith, type RequestRun, runKey, settleShot, usePulse } from '../run.ts';
import { rowsOf, rowsOfCsv } from '../shape.ts';
import { errorWords } from '../similar.ts';
import { sizeLabel } from '../timing.ts';
import { triesStats, useTriesOf } from '../tries.ts';
import { ChartView } from './Chart.tsx';
import { Ico } from './icons.tsx';
import { comet, Odo, SlideBar } from './motion.tsx';
import { ErrorLine, SimilarView } from './Similar.tsx';
import { Spark } from './Spark.tsx';
import { repeatRequest } from './send.ts';
import { anchorOf, patchPage, showView, usePage, VIEWS, type ViewId } from './state.ts';
import { Tree } from './Tree.tsx';
import {
  type DiffRow,
  DiffView,
  diffRows,
  PreviewView,
  RawView,
  ShapeView,
  StatsView,
  TableView,
  viewFor,
} from './Views.tsx';

const IDLE: RequestRun = { phase: 'idle', text: null, host: null, shot: null };

const ICON: Record<ViewId, string> = {
  tree: 'tree',
  table: 'table',
  chart: 'bars',
  preview: 'eye',
  raw: 'code',
  shape: 'shape',
  similar: 'similar',
  diff: 'diff',
  stats: 'stats',
};

/** The words of the answer as a sentence (the Sentence layout). */
function Sentence({
  code,
  text,
  ms,
  roll,
  count,
}: {
  code: number;
  text: string;
  ms: number;
  roll: boolean;
  count: string | null;
}) {
  const words = (s: string, start: number) =>
    s.split(' ').map((w, i) => (
      // biome-ignore lint/suspicious/noArrayIndexKey: the words of a sentence keep their order
      <span key={i} style={{ '--w': start + i } as React.CSSProperties}>
        {w}{' '}
      </span>
    ));
  return (
    <p className="pr-rs pr-words" data-testid="pulse-reply">
      {words('The server answered', 0)}
      <b className={code >= 400 ? 'is-bad' : 'is-ok'}>
        <Odo value={code} roll={roll} /> {text}
      </b>{' '}
      {words('in', 3)}
      <b>
        <Odo value={Math.round(ms)} roll={roll} /> ms
      </b>
      {count ? <> {words(count, 5)}</> : '.'}
    </p>
  );
}

/** "with 5 items" for a list answer, for the sentence. */
function countOf(root: JsonNode | null): string | null {
  if (!root) return null;
  if (root.t === 'arr')
    return `with ${root.items.length} ${root.items.length === 1 ? 'item' : 'items'}.`;
  if (root.t === 'obj') {
    const list = root.entries.find(([, v]) => v.t === 'arr');
    if (list && list[1].t === 'arr') return `with ${list[1].items.length} in ${list[0]}.`;
  }
  return null;
}

export function AnswerPanel({
  repoId,
  path,
  where,
  places,
  live,
}: {
  repoId: string;
  path: string;
  where: 'room' | 'dialogue' | 'sentence' | 'relay';
  /** The places of the repo, for the Diff with another place. */
  places: string[];
  /** The place in front is live: Repeat is off. */
  live: boolean;
}) {
  const run = usePulse((s) => s.runs[runKey(repoId, path)]) ?? IDLE;
  const page = usePage(repoId, path);
  const tries = useTriesOf(repoId, path);
  const box = useRef<HTMLElement | null>(null);
  const shot = run.shot;
  const fresh = !!shot?.fresh && run.phase === 'done';
  // They follow the answer, not the shot: the shot changes once more when its motion ends.
  const answer = shot?.answer;
  const root = useMemo(
    () => (answer?.body !== undefined ? parseJson(answer.body) : null),
    [answer],
  );
  // The records of the answer: the first list of a JSON answer, or the lines of a CSV answer.
  const table = useMemo(() => {
    if (root) return rowsOf(root);
    const kind = answer ? contentType(answer) : '';
    if (answer?.body === undefined || !/csv|tab-separated/.test(kind)) return null;
    return rowsOfCsv(answer.body, /tab/.test(kind) ? '\t' : ',');
  }, [answer, root]);
  const change = shot ? changeOf(shot) : null;
  const [other, setOther] = useState<{
    place: string;
    rows: DiffRow[] | null;
    note: string;
  } | null>(null);
  const [repeating, setRepeating] = useState(false);

  // A new answer: the spark flies from Send to the status, once.
  // biome-ignore lint/correctness/useExhaustiveDependencies: the motion plays for a new answer only
  useLayoutEffect(() => {
    if (!fresh || !box.current) return;
    const host = box.current.closest('.pr-room');
    const send = host?.querySelector(`[data-send="${CSS.escape(path)}"]`) ?? null;
    comet(send, box.current.querySelector('.pr-code3, .pr-rs'), host ?? null);
    const t = window.setTimeout(() => settleShot(repoId, path), 1600);
    return () => window.clearTimeout(t);
  }, [shot?.n]);

  if (run.phase === 'waiting' || run.phase === 'sending')
    return (
      <section className="pr-ans" ref={box}>
        <div className="pr-problem is-wait" role="status">
          <Orb activity={run.phase === 'waiting' ? 'signin' : 'running'} size={20} />
          {run.phase === 'waiting'
            ? (run.text ?? 'Waiting for your answer in the dialog')
            : `Out to ${run.host ?? 'the host'}`}
        </div>
      </section>
    );
  if (!shot)
    return (
      <section
        className={`pr-ans ${run.phase === 'failed' || run.phase === 'no' ? '' : 'is-none'}`}
        ref={box}
      >
        {run.phase === 'failed' || run.phase === 'no' ? (
          <>
            <div className="pr-problem" role="alert">
              <Ico name="info" />
              {run.text}
            </div>
            {run.phase === 'failed' ? <ErrorLine code={run.text} words={null} /> : null}
          </>
        ) : (
          <div className="pr-ea">
            <Ico name="send" size={20} />
            <b>No answer here yet</b>
            <span>Send to see the answer as JSON, a table, a chart or a picture.</span>
          </div>
        )}
      </section>
    );

  const a = shot.answer;
  const bad = a.status >= 400;
  const type = contentType(a);
  const stats = triesStats(tries, 20);
  // A station of the Relay is a short look: the page of the request has the rest.
  const views = VIEWS.filter(
    (v) => where !== 'relay' || (v.id !== 'stats' && v.id !== 'diff' && v.id !== 'similar'),
  ).map((v) => (v.id === 'tree' && !root ? { ...v, name: 'Text' } : v));
  const view = views.find((v) => v.id === page.view)?.id ?? viewFor(a, type, !root && !!table);
  const placesOther = places.filter((p) => p !== a.place);

  const onLens = (p: string, el: HTMLElement) =>
    patchPage(repoId, path, {
      lens: page.lens === p ? null : p,
      popAt: anchorOf(el),
      pop: null,
      tries: false,
      copy: false,
    });

  const body = (() => {
    if (view === 'tree') {
      if (root)
        return (
          <>
            <div className="pr-vtop">
              <span className="pr-cap">Click a value to check it or keep it</span>
            </div>
            <Tree
              root={root}
              marks={change?.kind === 'json' ? change.marks : null}
              lens={page.lens}
              rise={fresh}
              onLens={onLens}
            />
          </>
        );
      return <RawView answer={a} />;
    }
    if (view === 'table')
      return (
        <TableView
          table={table}
          lens={page.lens}
          onLens={root ? onLens : null}
          sort={page.sort}
          onSort={(c) =>
            patchPage(repoId, path, {
              sort: { col: c, dir: page.sort.col === c ? (page.sort.dir === 1 ? -1 : 1) : 1 },
            })
          }
        />
      );
    if (view === 'chart')
      return (
        <ChartView
          table={table}
          kind={page.chart}
          tall={page.front}
          onKind={(k) => patchPage(repoId, path, { chart: k })}
        />
      );
    if (view === 'similar')
      return (
        <SimilarView
          repoId={repoId}
          path={path}
          answer={a}
          root={root}
          table={table}
          kind={page.chart}
          onChart={(k) => {
            patchPage(repoId, path, { chart: k });
            showView(repoId, path, 'chart');
          }}
        />
      );
    if (view === 'preview') return <PreviewView answer={a} type={type} />;
    if (view === 'raw') return <RawView answer={a} />;
    if (view === 'shape')
      return root ? (
        <ShapeView root={root} spec={null} />
      ) : (
        <p className="pr-empty">Shape reads JSON answers.</p>
      );
    if (view === 'diff') {
      const withPlace = other?.place ?? 'last';
      const rows =
        withPlace === 'last'
          ? change?.kind === 'json' && root
            ? diffRows(change.marks, root)
            : change?.kind === 'same' || change?.kind === 'first'
              ? []
              : null
          : (other?.rows ?? null);
      const note =
        withPlace === 'last'
          ? change?.kind === 'first'
            ? 'The first answer of this request here'
            : change?.kind === 'same'
              ? 'The same as the last answer'
              : `${rows?.length ?? 0} ${rows?.length === 1 ? 'value' : 'values'} changed`
          : (other?.note ?? '');
      return (
        <DiffView
          rows={rows}
          left={withPlace === 'last' ? 'before' : (a.place ?? 'here')}
          right={withPlace === 'last' ? 'now' : withPlace}
          places={a.method === 'GET' ? placesOther : []}
          withPlace={withPlace}
          note={note}
          onWith={(p) => {
            if (p === 'last') {
              setOther(null);
              return;
            }
            setOther({ place: p, rows: null, note: 'Sending the same GET…' });
            void compareWith(repoId, path, p).then((r) => {
              if (!r.ok || !root) {
                setOther({
                  place: p,
                  rows: [],
                  note: r.ok ? 'The other answer is not JSON' : r.problem,
                });
                return;
              }
              const o = r.answer.body !== undefined ? parseJson(r.answer.body) : null;
              if (!o) {
                setOther({ place: p, rows: [], note: 'The other answer is not JSON' });
                return;
              }
              const marks = jsonDiff(root, o);
              setOther({
                place: p,
                rows: diffRows(marks, o),
                note: `${r.answer.status} ${r.answer.statusText} · ${Math.round(r.answer.timings.total)} ms`,
              });
            });
          }}
        />
      );
    }
    return (
      <StatsView
        tries={tries}
        live={live}
        busy={repeating}
        onRepeat={(n) => {
          setRepeating(true);
          void repeatRequest(repoId, path, n).finally(() => setRepeating(false));
        }}
      />
    );
  })();

  return (
    <section
      className={`pr-ans ${fresh ? 'is-land' : ''}`}
      ref={box}
      aria-label="Answer"
      data-testid="pulse-answer"
    >
      {where === 'sentence' ? (
        <Sentence
          code={a.status}
          text={a.statusText}
          ms={a.timings.total}
          roll={fresh}
          count={countOf(root)}
        />
      ) : (
        <div className="pr-st">
          <span
            className={`pr-code3 ${bad ? 'is-bad' : a.status >= 300 ? 'is-warn' : ''}`}
            data-testid="pulse-status"
            data-status={a.status}
          >
            <Odo value={a.status} roll={fresh} />
          </span>
          <span className="pr-stt">{a.statusText}</span>
          <span className="pr-met">
            <b>
              <Odo value={Math.round(a.timings.total)} roll={fresh} />
            </b>{' '}
            ms<i aria-hidden>·</i>
            {sizeLabel(a.bytes)}
            <i aria-hidden>·</i>
            {a.place ?? 'no place'}
          </span>
          {where === 'room' ? (
            <>
              <span className="pr-trend" title="The time of the last sends">
                <Spark times={stats.times} />
              </span>
              <button
                type="button"
                className="pr-pillbtn"
                aria-expanded={page.tries}
                onClick={(e) => {
                  const _r = e.currentTarget.getBoundingClientRect();
                  patchPage(repoId, path, {
                    tries: !page.tries,
                    popAt: anchorOf(e.currentTarget, 'right'),
                    pop: null,
                    lens: null,
                    copy: false,
                  });
                }}
                data-testid="pulse-tries"
              >
                <Ico name="clock" size={13} />
                {tries.length} {tries.length === 1 ? 'try' : 'tries'}
              </button>
            </>
          ) : null}
        </div>
      )}
      {run.phase === 'failed' ? (
        <div className="pr-problem" role="alert">
          <Ico name="info" />
          {run.text}
        </div>
      ) : null}
      {bad ? (
        <ErrorLine
          key={shot.n}
          code={[a.status, a.statusText].filter(Boolean).join(' ')}
          words={errorWords(root, a.body)}
        />
      ) : null}
      <Front
        open={page.front}
        title={`${a.status} ${a.statusText}`.trim()}
        from={box}
        onClose={() => patchPage(repoId, path, { front: false, lens: null })}
      >
        <div className="pr-views">
          <SlideBar
            label="View the answer"
            items={views.map((v) => ({
              id: v.id,
              title: v.name,
              name: (
                <>
                  <Ico name={ICON[v.id]} size={13} />
                  <span>{v.name}</span>
                </>
              ),
            }))}
            value={view}
            onChange={(v) => showView(repoId, path, v)}
            testId="pulse-view"
          />
          <button
            type="button"
            className="pr-btn is-ghost is-sm is-icon"
            aria-label={page.front ? 'Back to the page' : 'Show it large'}
            title={page.front ? 'Back to the page (Esc)' : 'Show it large'}
            onClick={() => patchPage(repoId, path, { front: !page.front, lens: null, pop: null })}
            data-testid="pulse-expand"
          >
            <Ico name={page.front ? 'x' : 'expand'} size={page.front ? 11 : 13} />
          </button>
        </div>
        <div
          key={`${view}:${shot.n}`}
          className={`pr-vb is-${view} ${fresh || page.dir ? 'is-in' : ''}`}
          style={{ '--dir': page.dir } as React.CSSProperties}
          role="tabpanel"
        >
          {body}
        </div>
      </Front>
    </section>
  );
}

/**
 * The views, in their place on the page or large in front of the room. The
 * page keeps the room of the views while they are in front, so it does not
 * jump. Esc or a click beside the sheet puts them back.
 */
function Front({
  open,
  title,
  from,
  onClose,
  children,
}: {
  open: boolean;
  title: string;
  from: RefObject<HTMLElement | null>;
  onClose: () => void;
  children: React.ReactNode;
}) {
  const place = useRef<HTMLDivElement | null>(null);
  const [height, setHeight] = useState(0);
  const [room, setRoom] = useState<Element | null>(null);
  useLayoutEffect(() => {
    setHeight(place.current?.offsetHeight ?? 0);
    setRoom(open ? (from.current?.closest('.pr-room') ?? null) : null);
  }, [open, from]);
  // The button that opened the sheet moved into it and back: it takes the focus again.
  const was = useRef(false);
  useLayoutEffect(() => {
    if (was.current && !room)
      place.current?.querySelector<HTMLElement>('.pr-views > .pr-btn')?.focus();
    was.current = !!room;
  }, [room]);
  if (!open || !room) return <div ref={place}>{children}</div>;
  return (
    <>
      <div className="pr-vaway" style={{ height }} />
      {createPortal(
        <>
          <div className="pr-dim" aria-hidden onPointerDown={onClose} />
          <FrontSheet title={title} onClose={onClose}>
            {children}
          </FrontSheet>
        </>,
        room,
      )}
    </>
  );
}

function FrontSheet({
  title,
  onClose,
  children,
}: {
  title: string;
  onClose: () => void;
  children: React.ReactNode;
}) {
  const sheet = useRef<HTMLDivElement | null>(null);
  useDialogFocus(sheet);
  return (
    <div
      ref={sheet}
      className="pr-sheet pr-glass pr-front"
      role="dialog"
      aria-modal="true"
      aria-label={`The answer, large: ${title}`}
      tabIndex={-1}
      onKeyDown={(e) => {
        // A card over the sheet (the lens) takes the first Esc.
        if (e.key !== 'Escape' || sheet.current?.querySelector('.pr-float')) return;
        e.preventDefault();
        e.stopPropagation();
        onClose();
      }}
      data-testid="pulse-front"
    >
      <div className="pr-frontb">{children}</div>
    </div>
  );
}
