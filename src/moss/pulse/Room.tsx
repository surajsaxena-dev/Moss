/**
 * The room of Pulse on the rail (after Gusto, ⌃⌘5), in a sky hue of its own.
 * One column with generous margins, hairline rules and fine type:
 *
 * - A set is one calm page: each request is a line with its title (the first
 *   line of its file); a sent request opens in place on a soft layer. The
 *   run of the set is a thread down the margin (the warp): each request is a
 *   knot that fills as its answer comes back.
 * - "Run the set" shows the plan of the set under its title first: nothing
 *   is sent until you say yes (Plan.tsx).
 * - "Where the values come from": the address of a request with its values,
 *   tied to the small files of the places, the secrets of the vault (only
 *   their names) and the hosts that you allowed for this repo.
 */

import { type CSSProperties, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useWorld } from '../../kernel/world.ts';
import { Orb, Wait } from '../../ui/fx/index.ts';
import { openFile } from '../docs.ts';
import { useEscapeCloses, useFocusBack } from '../focus.ts';
import { useWindowFit } from '../layout/fit.ts';
import { openRoom, useMoss } from '../moss.ts';
import { useBranch, useGitStatus } from '../soul.tsx';
import { useCode } from '../store.ts';
import { Icon } from '../thread/art.tsx';
import { InfoButton } from '../thread/Info.tsx';
import { TwFrame } from '../thread/Window.tsx';
import {
  AnswerBody,
  AnswerCaption,
  ChangeNote,
  ChecksRow,
  CheckText,
  FailTie,
  PassLine,
  useFolds,
} from './Answer.tsx';
import { lineOfCheck } from './checks.ts';
import { versionOf } from './collections.ts';
import { forgetRepoAnswers } from './commands.ts';
import { baseOf, dirOf, parseValues, partsOf, placeFilesFor, type ValuesFile } from './format.ts';
import { usePulseUi } from './front.ts';
import { RISE, reducedMotion, Timeline } from './motion.ts';
import { endHost, endingKey, sinceText, useHosts, useHostsOf, WORDS } from './net.ts';
import { SetSum, Stopped, sendFrom, useSyntaxVars } from './Page.tsx';
import { PlanCard, usePlanFor } from './Plan.tsx';
import {
  Address,
  Cap,
  HeadersLine,
  HostsLine,
  hostName,
  Method,
  PButton,
  PIcon,
  PlaceSwitch,
  SecretChip,
  StatusWord,
} from './parts.tsx';
import { type RequestInfo, textOf, valuesFor } from './repo.ts';
import { CurlSheet } from './room/Curl.tsx';
import { FoundPlaces, RunValues } from './room/Found.tsx';
import { deletePaths, inTryFolder, newTry } from './room/manage.ts';
import { Rail } from './room/Rail.tsx';
import { Health, RelayPage, SetHead } from './room/Relay.tsx';
import { RequestPage } from './room/RequestPage.tsx';
import { SnapshotsLine } from './room/Snapshots.tsx';
import { Studio } from './room/Studio.tsx';
import { ROOM_FOLD, useRoomUi } from './room/state.ts';
import { TrayPill, TraySheet } from './room/Tray.tsx';
import {
  changeOf,
  loadPlaces,
  NO_PLACES,
  type RequestRun,
  runKey,
  type SetRun,
  showKept,
  usePulse,
} from './run.ts';
import { type RepoRequests, setTitle, useRepoRequests } from './sets.ts';
import { sizeLabel } from './timing.ts';

const IDLE: RequestRun = { phase: 'idle', text: null, host: null, shot: null };

/** What git says of the files of a repo: not committed yet (changed or new), and not tracked at all. */
function useGitMarks(repoId: string) {
  const { status } = useGitStatus(repoId);
  return useMemo(() => {
    const entries = status?.entries ?? [];
    const at = (path: string) =>
      entries.find(
        (e) =>
          e.path === path ||
          (e.kind === 'untracked' && e.path.endsWith('/') && path.startsWith(e.path)),
      );
    return {
      git: status !== null,
      uncommitted: (path: string) => at(path) !== undefined,
      // With no git, only the folder of the requests to try says it.
      fresh: (path: string) =>
        status === null ? inTryFolder(path) : at(path)?.kind === 'untracked',
    };
  }, [status]);
}

/** The values of the place in front for a request (for the paths of the lines). */
function useValues(repoId: string, path: string | null): Map<string, string> {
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

export function PulseRoom({
  repoId,
  islands,
}: {
  repoId: string;
  islands: Array<{ repoId: string; name: string }>;
}) {
  const vars = useSyntaxVars();
  const repo = useRepoRequests(repoId);
  const branch = useBranch(repoId);
  const repoName =
    useWorld((s) => s.islands.find((i) => i.repoId === repoId)?.name) ??
    islands.find((i) => i.repoId === repoId)?.name ??
    'repo';
  const page = usePulseUi((s) => s.roomPage);
  const setDir = usePulseUi((s) => s.roomSet);
  const place = usePulse((s) => s.place[repoId] ?? null);
  const { git, uncommitted, fresh } = useGitMarks(repoId);
  const sets = repo?.sets ?? [];
  const set = sets.find((s) => s.dir === setDir) ?? sets[0] ?? null;
  const open = usePulseUi((s) => s.roomOpen);
  const setLayout = useMoss((s) => s.pulseLayout.set);
  const places = usePulse((s) => s.places[repoId] ?? NO_PLACES) as string[];

  useEffect(() => {
    void loadPlaces(repoId).catch(() => []);
  }, [repoId]);
  useEffect(() => {
    if (set && set.dir !== setDir) usePulseUi.setState({ roomSet: set.dir });
  }, [set, setDir]);
  useEffect(() => {
    if (set) void showKept(repoId, set.files);
  }, [repoId, set]);

  const changes = repo
    ? [...repo.requests.map((r) => r.path), ...repo.placeFiles].filter(uncommitted).length
    : 0;
  const openReq = repo?.requests.find((r) => r.path === open) ?? null;
  const values = useValues(repoId, open ?? set?.files[0] ?? null);
  const host = useMemo(() => {
    const r = openReq ?? repo?.requests.find((x) => x.path === set?.files[0]);
    if (!r?.doc.url) return null;
    const url = partsOf(r.doc.url, values)
      .map((p) => (p.kind === 'text' ? p.text : p.kind === 'value' ? (p.value ?? '') : ''))
      .join('');
    try {
      return new URL(url).host;
    } catch {
      return null;
    }
  }, [openReq, repo, set, values]);

  // A narrow window folds the collections rail: its button shows it as a sheet over the room.
  const narrow = useWindowFit((s) => s.width) < ROOM_FOLD;
  const railOpen = useRoomUi((s) => s.rail) && narrow;
  const roomSet = usePulseUi((s) => s.roomSet);
  // A set that you pick in the sheet, or another page, closes the sheet.
  // biome-ignore lint/correctness/useExhaustiveDependencies: the sheet closes on a change of the set or the page
  useEffect(() => {
    if (useRoomUi.getState().rail) useRoomUi.setState({ rail: false });
  }, [roomSet, page, narrow]);

  return (
    <TwFrame
      hue="pulse"
      testId="moss-pulse"
      className="tw-pulse"
      bodyClassName="pl-room-body"
      foot={
        <>
          {branch ? (
            <span className="tw-home-branch">
              <Icon name="branch" size={12} />
              <b>{branch}</b>
            </span>
          ) : null}
          {repo ? (
            <span>
              requests {repo.requests.length} · sets {repo.sets.length}
              {page === 'places'
                ? ` · places ${new Set(repo.placeFiles.map((p) => baseOf(p))).size}`
                : ''}
            </span>
          ) : null}
          {changes > 0 ? (
            <span className="pl-status-ring">
              <i className="pl-ring-mark" />
              {changes} {changes === 1 ? 'change' : 'changes'} not committed
            </span>
          ) : null}
        </>
      }
      footEnd={
        <>
          {place ? (
            <span>
              {place}
              {host ? ` · ${host}` : ''}
            </span>
          ) : null}
          <span>Send ⌘↩</span>
          <span>Run the set ⇧⌘↩</span>
          <span>Paste a cURL in the rail</span>
        </>
      }
    >
      <div
        className={`pl-scope pr-room ${narrow ? 'is-narrow' : ''}`}
        style={vars as CSSProperties}
        data-testid="pulse-room"
      >
        {repo === null ? (
          <p className="pl-room-empty">Pulse reads the requests of {repoName}…</p>
        ) : (
          <>
            {narrow ? (
              <RailSheet repoId={repoId} repo={repo} open={railOpen} git={git} fresh={fresh} />
            ) : (
              <Rail repoId={repoId} repo={repo} git={git} fresh={fresh} />
            )}
            <main className="pr-main">
              {narrow ? (
                <button
                  type="button"
                  className="pr-rail-open"
                  aria-expanded={railOpen}
                  onClick={() => useRoomUi.setState({ rail: !railOpen })}
                  data-testid="pulse-rail-open"
                >
                  <Icon name="folder" size={14} />
                  Collections
                </button>
              ) : null}
              {repo.requests.length === 0 ? (
                <div className="pl-col">
                  <EmptyRoom repoId={repoId} repoName={repoName} />
                </div>
              ) : page === 'places' ? (
                <div className="pl-col pr-places">
                  <PlacesPage
                    repoId={repoId}
                    requests={repo.requests}
                    placeFiles={repo.placeFiles}
                    uncommitted={uncommitted}
                  />
                  <FoundPlaces repoId={repoId} repo={repo} />
                  <RunValues repoId={repoId} />
                </div>
              ) : page === 'request' && openReq ? (
                <RequestPage key={openReq.path} repoId={repoId} info={openReq} places={places} />
              ) : set && setLayout === 'ps-list' ? (
                <div className="pl-col">
                  <SetPage
                    repoId={repoId}
                    repo={repo}
                    requests={repo.requests}
                    dir={set.dir}
                    files={set.files}
                    uncommitted={uncommitted}
                  />
                </div>
              ) : set ? (
                <RelayPage
                  key={set.dir}
                  repoId={repoId}
                  repo={repo}
                  dir={set.dir}
                  files={set.files}
                  places={places}
                />
              ) : null}
            </main>
            <TraySheet repoId={repoId} />
            <Studio />
            <CurlSheet repoId={repoId} />
          </>
        )}
      </div>
    </TwFrame>
  );
}

/** A repo with no request yet: the format, in a few lines. */
function EmptyRoom({ repoId, repoName }: { repoId: string; repoName: string }) {
  return (
    <div className="pl-room-empty">
      <h2>No requests in {repoName} yet</h2>
      <p>
        A request is a plain-text .http file of the repo, so git keeps its versions. A folder of
        them is a set.
      </p>
      <pre>
        {
          '# Get one order\nGET {{base}}/orders/{{id}}\nAccept: application/json\n\n> status == 200\n> time < 500 ms'
        }
      </pre>
      <p>
        The values come from a place: a file such as requests/local.values with lines like base =
        http://localhost:8080. <InfoButton tool="pulse" />
      </p>
      <p>
        <button
          type="button"
          className="pr-btn is-pri"
          onClick={() => usePulseUi.setState({ curl: true })}
          data-testid="pulse-empty-curl"
        >
          Paste a cURL
        </button>{' '}
        <button
          type="button"
          className="pr-btn"
          onClick={() => void newTry(repoId)}
          data-testid="pulse-empty-new"
        >
          New request
        </button>
      </p>
    </div>
  );
}

/** The path of a request with the values of the place, quiet: "/orders/1042". */
function PathOf({ info, values }: { info: RequestInfo; values: ReadonlyMap<string, string> }) {
  const url = info.doc.url ?? '';
  const parts = partsOf(url, values);
  // The path only: the base address is the same for the whole set.
  const text = parts
    .map((p) =>
      p.kind === 'text' ? p.text : p.kind === 'value' ? (p.value ?? `{{${p.name}}}`) : '…',
    )
    .join('');
  let path = text;
  try {
    const u = new URL(text);
    path = `${u.pathname}${u.search}`;
  } catch {
    // An address with no value yet stays as it is.
  }
  return <span className="pl-pv-path">{path}</span>;
}

/** The List layout of a set (Settings → Pulse set → List): one line for each request, a thread down the margin. */
function SetPage({
  repoId,
  repo,
  requests,
  dir,
  files,
  uncommitted,
}: {
  repoId: string;
  repo: RepoRequests;
  requests: RequestInfo[];
  dir: string;
  files: string[];
  uncommitted(path: string): boolean;
}) {
  const run = usePulse((s) => s.sets[`${repoId}:${dir}`]);
  const open = usePulseUi((s) => s.roomOpen);
  const plan = usePlanFor('room', repoId, { dir });
  const values = useValues(repoId, files[0] ?? null);
  const list = useMemo(
    () => files.map((f) => requests.find((r) => r.path === f)).filter((r): r is RequestInfo => !!r),
    [files, requests],
  );
  const verses = useRef<HTMLDivElement | null>(null);
  const ran = run !== undefined;
  // After a run, the first request with a failed check opens.
  // biome-ignore lint/correctness/useExhaustiveDependencies: a new run opens its failed request
  useEffect(() => {
    if (!run || run.running) return;
    const bad = run.items.find((i) => i.state === 'bad');
    if (bad) usePulseUi.setState({ roomOpen: bad.path });
  }, [run?.running, run?.at]);

  const time = run
    ? new Date(run.at).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })
    : '';
  const first = files[0] ?? '';
  const at = first ? versionOf(repo.collections, first) : null;
  const live = values.get('live')?.trim().toLowerCase() === 'true';
  return (
    <>
      <SetHead repoId={repoId} repo={repo} dir={dir} first={first} live={live} />
      <div className="pl-settitle">
        <h2>{setTitle(baseOf(dir) || 'requests')}</h2>
        {run ? (
          <>
            <Cap>
              {run.running ? 'running in order' : 'ran in order'} · {run.place ?? 'no place'} ·{' '}
              {time}
            </Cap>
            <SetSum set={run} at={false} />
            {run.stopped ? <Stopped text={run.stopped} /> : null}
          </>
        ) : (
          <Cap>
            {dir || 'the root'} · {files.length} {files.length === 1 ? 'request' : 'requests'} ·
            they run in this order
          </Cap>
        )}
      </div>
      <Health repoId={repoId} paths={files} dir={dir} />
      {at ? (
        <SnapshotsLine
          repoId={repoId}
          repo={repo}
          collection={at.collection}
          version={at.version}
        />
      ) : null}
      {plan && !plan.single ? <PlanCard plan={plan} where="room" /> : null}
      <div className="pl-verses" ref={verses} data-testid="pulse-verses">
        <Warp root={verses} ran={ran} count={list.length} openPath={open} />
        {list.map((info, i) => (
          <Verse
            key={info.path}
            repoId={repoId}
            info={info}
            n={i + 1}
            values={values}
            open={open === info.path}
            edited={uncommitted(info.path)}
            setRun={run ?? null}
          />
        ))}
      </div>
      <footer className="pl-wfoot">
        <HostsLine repoId={repoId} />
        <Cap>Answers stay on this computer</Cap>
      </footer>
    </>
  );
}

/** The warp: one thread down the margin, through the knots of the set (dashed before a run). */
function Warp({
  root,
  ran,
  count,
  openPath,
}: {
  root: React.RefObject<HTMLDivElement | null>;
  ran: boolean;
  count: number;
  openPath: string | null;
}) {
  const [d, setD] = useState('');
  // biome-ignore lint/correctness/useExhaustiveDependencies: the warp follows the rows (their number, the one that opens)
  useLayoutEffect(() => {
    const el = root.current;
    if (!el) return;
    const read = () => {
      const box = el.getBoundingClientRect();
      const knots = [...el.querySelectorAll<HTMLElement>('.pl-kn .pl-pick')].map((k) =>
        k.getBoundingClientRect(),
      );
      let path = '';
      for (let i = 0; i < knots.length - 1; i++) {
        const a = knots[i] as DOMRect;
        const b = knots[i + 1] as DOMRect;
        const x = a.left + a.width / 2 - box.left;
        path += `M${x} ${a.bottom + 4 - box.top} L${x} ${b.top - 4 - box.top} `;
      }
      setD(path);
    };
    read();
    const r = new ResizeObserver(read);
    r.observe(el);
    return () => r.disconnect();
  }, [root, count, openPath]);
  return (
    <svg className="pl-warp" aria-hidden>
      <path className={ran ? '' : 'is-soft'} d={d} />
    </svg>
  );
}

/** One request of the set, as a line; open, its address, its time and its answer. */
function Verse({
  repoId,
  info,
  n,
  values,
  open,
  edited,
  setRun,
}: {
  repoId: string;
  info: RequestInfo;
  n: number;
  values: ReadonlyMap<string, string>;
  open: boolean;
  edited: boolean;
  setRun: SetRun | null;
}) {
  const run = usePulse((s) => s.runs[runKey(repoId, info.path)]) ?? IDLE;
  const item = setRun?.items.find((i) => i.path === info.path);
  const shot = run.shot;
  const checks = shot?.answer.checks ?? [];
  const passed = checks.filter((c) => c.ok === true).length;
  const bad =
    checks.some((c) => c.ok === false) || item?.state === 'failed' || item?.state === 'no';
  const skipped = item?.state === 'skip';
  const state =
    item?.state === 'out' || run.phase === 'sending'
      ? 'out'
      : skipped
        ? 'ring'
        : shot && (run.phase === 'done' || item)
          ? bad
            ? 'bad'
            : 'ok'
          : run.phase === 'failed' || run.phase === 'no'
            ? 'bad'
            : 'ring';
  const toggle = () => usePulseUi.setState({ roomOpen: open ? null : info.path });
  return (
    <div
      className={`pl-verse ${open ? 'is-open' : ''} ${bad ? 'is-bad' : ''}`}
      data-path={info.path}
    >
      <button
        type="button"
        className="pl-vrow"
        onClick={toggle}
        aria-expanded={open}
        data-testid={`pulse-verse-${baseOf(info.path)}`}
      >
        <span className="pl-kn">
          <span
            className={`pl-pick ${state === 'ok' ? '' : state === 'bad' ? 'is-bad' : state === 'out' ? 'is-out' : 'is-ring'}`}
          >
            {n}
          </span>
        </span>
        <span className="pl-vt-title">
          {info.title}
          {edited ? (
            <span className="pl-edited" title="Changes that are not committed yet">
              edited
            </span>
          ) : null}
        </span>
        <span className="pl-vp">
          <Method method={info.doc.method} />
          <PathOf info={info} values={values} />
          {shot && shot.answer.bodyBase64 !== undefined ? (
            <span className="pl-img-chip">
              <PIcon name="image" size={12} />
              {
                (
                  shot.answer.headers.find(([h]) => h.toLowerCase() === 'content-type')?.[1] ??
                  'bytes'
                )
                  .split('/')
                  .pop()
                  ?.split(';')[0]
              }{' '}
              · {sizeLabel(shot.answer.bytes)}
            </span>
          ) : null}
        </span>
        {open ? (
          <span className="pl-res">
            <span className="pl-res-file">{info.path}</span>
            {shot ? <ShotResult shot={shot} passed={passed} /> : null}
          </span>
        ) : skipped ? (
          <span className="pl-res is-quiet">Not sent: the set stopped</span>
        ) : shot && (run.phase === 'done' || item) ? (
          <ShotResult shot={shot} passed={passed} />
        ) : run.phase === 'failed' || run.phase === 'no' ? (
          <span className="pl-res is-quiet">{run.text}</span>
        ) : (
          <span className="pl-res is-quiet">
            {info.doc.checks.length} {info.doc.checks.length === 1 ? 'check' : 'checks'}
          </span>
        )}
      </button>
      {open ? <VerseOpen repoId={repoId} info={info} run={run} values={values} /> : null}
    </div>
  );
}

function ShotResult({ shot, passed }: { shot: NonNullable<RequestRun['shot']>; passed: number }) {
  const a = shot.answer;
  const of = a.checks.length;
  return (
    <span className="pl-res">
      <StatusWord status={a.status} text={a.statusText} size="sm" />
      <span className="pl-ms">{Math.round(a.timings.total)} ms</span>
      {of > 0 ? (
        <span className={`pl-cks ${passed < of ? 'is-bad' : ''}`}>
          <PIcon name={passed < of ? 'x' : 'check'} size={passed < of ? 11 : 12} stroke={1.8} />
          {passed} of {of}
        </span>
      ) : null}
    </span>
  );
}

/** A request open in place: its address with the values, its headers, its time and its answer. */
function VerseOpen({
  repoId,
  info,
  run,
  values,
}: {
  repoId: string;
  info: RequestInfo;
  run: RequestRun;
  values: ReadonlyMap<string, string>;
}) {
  const box = useRef<HTMLDivElement | null>(null);
  const [width, setWidth] = useState(640);
  const [headers, setHeaders] = useState(false);
  const [folds, onFold] = useFolds();
  const shot = run.shot;
  const failed =
    shot?.answer.checks.map((c, i) => ({ c, i })).filter(({ c }) => c.ok === false) ?? [];
  const change = shot ? changeOf(shot) : null;
  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    const read = () => setWidth(Math.max(240, Math.min(640, el.clientWidth - 260)));
    read();
    const r = new ResizeObserver(read);
    r.observe(el);
    return () => r.disconnect();
  }, []);
  // A new answer: the line opens in place, the thread runs to its answer, the checks settle.
  // biome-ignore lint/correctness/useExhaustiveDependencies: the motion plays for a new answer only
  useLayoutEffect(() => {
    const el = box.current;
    if (!el || !shot?.fresh || run.phase !== 'done') return;
    const t = new Timeline();
    const reduce = reducedMotion();
    if (reduce) t.at(el, [{ opacity: 0 }, { opacity: 1 }], 0, 160, 'ease');
    else {
      t.draw(el.querySelector('.pl-passline .pl-seg'), 120, 700, 'cubic-bezier(0.3, 0, 0.2, 1)');
      for (const [i, k] of [...el.querySelectorAll('.pl-passline .pl-knot')].entries())
        t.pop(k, 160 + i * 120, 200);
      t.pop(el.querySelector('.pl-passline .pl-dot'), 820, 220);
      for (const [i, l] of [...el.querySelectorAll('.pl-passline .pl-lab')].entries())
        t.at(l, RISE, 160 + i * 120, 220);
      t.at(el.querySelector('.pl-arr'), RISE, 780, 260);
      for (const [i, r] of [...el.querySelectorAll('.pl-acap, .pl-ln, .pl-ck')].entries())
        t.at(r, RISE, 900 + i * 40, 260);
    }
    return () => t.finish();
  }, [shot?.n, run.phase]);

  return (
    <div className="pl-vopen" ref={box}>
      <div className="pl-vline">
        <Address method={info.doc.method} url={info.doc.url ?? ''} values={values} />
        <span className="pl-wend">
          <PButton
            lit
            keys="⌘↩"
            onClick={() => sendFrom(repoId, info.path)}
            disabled={run.phase === 'sending' || run.phase === 'waiting'}
            testId="pulse-room-send"
          >
            {shot ? 'Send again' : 'Send'}
          </PButton>
          <button
            type="button"
            className="pl-link pl-mono"
            style={{ fontSize: 11.5 }}
            onClick={() => usePulseUi.setState({ roomOpen: info.path, roomPage: 'request' })}
            title="Open the page of the request"
            data-testid="pulse-open-request"
          >
            Open the request
          </button>
          <button
            type="button"
            className="pl-link pl-mono"
            style={{ fontSize: 11.5 }}
            onClick={() => openInIde(repoId, info.path)}
            title="Open the file in the IDE"
          >
            Open the file
          </button>
          <button
            type="button"
            className="pl-link pl-mono"
            style={{ fontSize: 11.5 }}
            onClick={() => void deletePaths(repoId, [info.path])}
            title="Delete the request"
            data-testid="pulse-verse-delete"
          >
            Delete
          </button>
        </span>
      </div>
      {info.doc.headers.length > 0 ? (
        <div className="pl-vline">
          <HeadersLine headers={info.doc.headers} values={values} />
        </div>
      ) : null}
      {run.phase === 'waiting' || run.phase === 'no' || run.phase === 'failed' ? (
        <p
          className={`pl-state ${run.phase === 'failed' ? 'is-warn' : run.phase === 'no' ? 'is-bad' : ''}`}
        >
          {run.phase === 'waiting' ? (
            <Orb activity="signin" size={20} />
          ) : (
            <PIcon name="clock" size={12} />
          )}
          {run.phase === 'waiting' ? WORDS.waiting : run.text}
        </p>
      ) : run.phase === 'sending' ? (
        <p className="pl-state">
          <Orb activity="running" size={20} />
          Out to {run.host}
        </p>
      ) : null}
      {shot && change ? (
        <>
          <div className="pl-passrow">
            <PassLine answer={shot.answer} width={width} />
            <span className="pl-arr">
              <StatusWord status={shot.answer.status} text={shot.answer.statusText} size="lg" />
              <span className="pl-q">
                {Math.round(shot.answer.timings.total)} ms · {sizeLabel(shot.answer.bytes)}
              </span>
            </span>
          </div>
          {failed.map(({ c, i }) => (
            <div
              key={c.line}
              className="pl-vfail"
              style={{ borderTop: '1px solid var(--pl-line)', paddingTop: 12 }}
            >
              <span className="pl-pick is-bad">{i + 1}</span>
              <CheckText text={c.text} />
              <span className="pl-got is-bad">
                <PIcon name="x" size={11} stroke={1.8} />
                got {c.got}
                {c.want ? <span className="pl-want">· wanted {c.want}</span> : null}
              </span>
            </div>
          ))}
          <div className="pl-acap">
            <AnswerCaption
              answer={shot.answer}
              change={change}
              headersOpen={headers}
              onHeaders={() => setHeaders((v) => !v)}
            />
            <ChangeNote change={change} />
          </div>
          {headers ? (
            <HeadersLine
              headers={shot.answer.headers.map(([name, value]) => ({ name, value }))}
              values={values}
              plain
            />
          ) : null}
          <AnswerBody answer={shot.answer} change={change} compact folds={folds} onFold={onFold} />
          {failed.length === 0 ? <ChecksRow shot={shot} className="pl-checks" /> : null}
          {failed[0] ? <FailTie tie={lineOfCheck(failed[0].c.text) ?? ''} /> : null}
        </>
      ) : null}
    </div>
  );
}

/** Open a request file in the IDE that you used last. */
function openInIde(repoId: string, path: string): void {
  openRoom(useCode.getState().ide);
  void openFile(repoId, path);
}

// ---- Where the values come from ----------------------------------------------------------------------

function PlacesPage({
  repoId,
  requests,
  placeFiles,
  uncommitted,
}: {
  repoId: string;
  requests: RequestInfo[];
  placeFiles: string[];
  uncommitted(path: string): boolean;
}) {
  const open = usePulseUi((s) => s.roomOpen);
  const place = usePulse((s) => s.place[repoId] ?? null);
  const places = usePulse((s) => s.places[repoId] ?? NO_PLACES) as string[];
  const hosts = useHostsOf(repoId);
  const ending = useHosts((s) => s.ending);
  const req = requests.find((r) => r.path === open) ?? requests[0] ?? null;
  const values = useValues(repoId, req?.path ?? null);
  const col = useRef<HTMLDivElement | null>(null);
  // The file of each place for this request: the nearest one.
  const files = useMemo(
    () =>
      places
        .map((p) => ({
          place: p,
          path: req ? (placeFilesFor(req.path, placeFiles, p)[0] ?? null) : null,
        }))
        .filter((f): f is { place: string; path: string } => f.path !== null),
    [places, req, placeFiles],
  );
  const [texts, setTexts] = useState<Record<string, ValuesFile>>({});
  useEffect(() => {
    let live = true;
    void Promise.all(
      files.map(async (f) => [f.path, parseValues(await textOf(repoId, f.path))] as const),
    ).then(
      (list) => live && setTexts(Object.fromEntries(list)),
      () => {},
    );
    return () => {
      live = false;
    };
  }, [repoId, files]);
  const [raw, setRaw] = useState<Record<string, string>>({});
  useEffect(() => {
    let live = true;
    void Promise.all(files.map(async (f) => [f.path, await textOf(repoId, f.path)] as const)).then(
      (list) => live && setRaw(Object.fromEntries(list)),
      () => {},
    );
    return () => {
      live = false;
    };
  }, [repoId, files]);

  // The secrets of the repo: the names in its requests, with the requests and the sets that use them.
  const secrets = useMemo(() => {
    const by = new Map<string, { n: number; sets: Set<string> }>();
    for (const r of requests) {
      const text = [r.doc.url ?? '', ...r.doc.headers.map((h) => h.value), r.doc.body ?? ''].join(
        ' ',
      );
      for (const m of text.matchAll(/\{\{secret:([a-z0-9][a-z0-9._-]{0,63})\}\}/g)) {
        const e = by.get(m[1] as string) ?? { n: 0, sets: new Set<string>() };
        if (!e.sets.has(`#${r.path}`)) {
          e.n++;
          e.sets.add(`#${r.path}`);
          e.sets.add(baseOf(dirOf(r.path)) || 'requests');
        }
        by.set(m[1] as string, e);
      }
    }
    return [...by.entries()].map(([name, e]) => ({
      name,
      n: e.n,
      sets: [...e.sets].filter((s) => !s.startsWith('#')),
      hosts: (hosts ?? []).filter((h) => h.secrets.includes(name)).map((h) => hostName(h)),
    }));
  }, [requests, hosts]);

  const auth = req?.doc.headers.filter((h) => /\{\{secret:/.test(h.value)) ?? [];
  return (
    <div ref={col} className="pl-places-page" style={{ position: 'relative' }}>
      <div className="pr-head">
        <div className="pr-crumb">
          <button
            type="button"
            className="pr-link"
            onClick={() => usePulseUi.setState({ roomPage: 'sets' })}
            data-testid="pulse-back"
          >
            Back to the set
          </button>
          <span>/</span>
          <b>Places</b>
        </div>
        <div className="pr-end">
          <TrayPill repoId={repoId} />
          <PlaceSwitch repoId={repoId} />
          <InfoButton tool="pulse" />
        </div>
      </div>
      <div className="pl-settitle">
        <h2>Where the values come from</h2>
        {req ? (
          <Cap>
            for “{req.title}” on {place ?? 'no place'}
          </Cap>
        ) : null}
      </div>
      {req ? (
        <div className="pl-from" data-testid="pulse-from">
          <Address method={req.doc.method} url={req.doc.url ?? ''} values={values} />
          {auth.length > 0 ? <HeadersLine headers={auth} values={values} /> : null}
        </div>
      ) : null}
      <section className="pl-psec">
        <div className="pl-phd">
          <Cap>
            <b>Places</b> · a small file in the repo for each
          </Cap>
          <Cap>git keeps their versions</Cap>
        </div>
        {files.length === 0 ? (
          <p className="pl-room-empty" style={{ margin: '18px 0 0' }}>
            No place yet. Write a file such as requests/local.values with lines like base =
            http://localhost:8080.
          </p>
        ) : (
          <div className="pl-vfiles">
            {files.map((f) => {
              const on = f.place === place;
              const lines = (raw[f.path] ?? '')
                .split(/\r?\n/)
                .filter((l, i, all) => i < all.length - 1 || l !== '')
                .map((text, i) => ({ n: i + 1, text }));
              const used = new Set(
                texts[f.path]?.rows.map((r) => r.name).filter((n) => values.has(n)) ?? [],
              );
              return (
                <div key={f.path} className={`pl-vfile ${on ? 'is-on' : ''}`} data-place={f.place}>
                  <div className="pl-vfh">
                    <button
                      type="button"
                      onClick={() => openInIde(repoId, f.path)}
                      title={`Open ${f.path}`}
                    >
                      {f.path}
                    </button>
                    <Cap>
                      {on ? <b>in use</b> : uncommitted(f.path) ? 'not committed' : 'in git'}
                    </Cap>
                  </div>
                  {lines.map(({ n, text: l }) => {
                    const m = /^(\s*)([A-Za-z_][\w.-]*)(\s*=\s?)(.*)$/.exec(l);
                    return (
                      <div
                        key={n}
                        className={`pl-vfl ${on && m && used.has(m[2] as string) ? 'is-used' : ''}`}
                        data-k={m?.[2] ?? ''}
                      >
                        <span className="pl-no">{n}</span>
                        {m ? (
                          <span>
                            {m[1]}
                            <span className="pl-vk-name">{m[2]}</span>
                            {m[3]}
                            <span className="pl-vv">{m[4]}</span>
                          </span>
                        ) : (
                          <span className="pl-c">{l}</span>
                        )}
                      </div>
                    );
                  })}
                </div>
              );
            })}
          </div>
        )}
      </section>
      <section className="pl-psec">
        <div className="pl-phd">
          <Cap>
            <b>Secrets</b> · from the vault
          </Cap>
          <Cap>never in the repo, never in Moss</Cap>
        </div>
        {secrets.length === 0 ? (
          <p className="pl-hist-empty" style={{ padding: '14px 0' }}>
            No request names a secret. Write {'{{secret:name}}'} where a token goes: the kernel puts
            in its value.
          </p>
        ) : (
          secrets.map((s, i) => (
            <div key={s.name} className="pl-srow" data-s={s.name}>
              <span className="pl-sk">{s.name}</span>
              <span className="pl-su">
                {s.n} {s.n === 1 ? 'request' : 'requests'} · {s.sets.join(' · ')}
              </span>
              <span className="pl-sn">
                {s.hosts.length > 0
                  ? `Allowed for ${s.hosts.join(', ')}`
                  : i === 0
                    ? 'The kernel puts it in when it sends, and masks it in the answer'
                    : ''}
              </span>
              <SecretChip name={s.name} />
            </div>
          ))
        )}
      </section>
      <section className="pl-psec" style={{ paddingBottom: 40 }}>
        <div className="pl-phd">
          <Cap>
            <b>Hosts you allowed</b> · for this repo · Moss asks once for each host
          </Cap>
        </div>
        {(hosts ?? []).length === 0 ? (
          <p className="pl-hist-empty" style={{ padding: '14px 0' }}>
            None yet. The first send to a host asks you in a dialog of Moss.
          </p>
        ) : (
          (hosts ?? []).map((h) => (
            <div key={h.host} className="pl-hrow">
              <span className="pl-hname" title={h.host}>
                <PIcon name="globe" size={12} />
                {hostName(h)}
              </span>
              <span className="pl-since">since {sinceText(h.allowedAt)}</span>
              <button
                type="button"
                className="pl-end"
                disabled={ending !== null}
                onClick={() => void endHost(h.host, repoId)}
                title={`End the web requests of Moss to ${hostName(h)} for this repo. Moss asks you first.`}
              >
                {ending === endingKey(repoId, h.host) ? (
                  <Wait activity="signin">{WORDS.waiting}</Wait>
                ) : (
                  'End'
                )}
              </button>
            </div>
          ))
        )}
        <p className="pl-forget">
          The answers of each request stay on this computer for 30 days.{' '}
          <button
            type="button"
            className="pl-link pl-quiet-link"
            onClick={() => void forgetRepoAnswers(repoId)}
            data-testid="pulse-forget-answers"
          >
            Forget the answers of this repo
          </button>
        </p>
      </section>
      <PlaceThreads
        root={col}
        tie={`${place}|${[...values].join(',')}|${files.map((f) => f.path).join(',')}|${Object.keys(texts).length}|${secrets.length}`}
      />
    </div>
  );
}

/** The threads from each value of the address to the line of its place, and from a secret to its row. */
function PlaceThreads({
  root,
  tie,
}: {
  root: React.RefObject<HTMLDivElement | null>;
  /** What the threads tie: a change draws them again. */
  tie: string;
}) {
  const [paths, setPaths] = useState<
    Array<{ d: string; a: [number, number]; b: [number, number] }>
  >([]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: the threads follow the parts that they tie
  useLayoutEffect(() => {
    const el = root.current;
    if (!el) return;
    const read = () => {
      const box = el.getBoundingClientRect();
      const rel = (r: DOMRect) => ({
        x: r.left - box.left,
        y: r.top - box.top,
        w: r.width,
        h: r.height,
      });
      const from = el.querySelector('.pl-from');
      const card = el.querySelector('.pl-vfile.is-on');
      if (!from || !card) {
        setPaths([]);
        return;
      }
      const line = rel((from.querySelector('.pl-addr') ?? from).getBoundingClientRect());
      // The threads go down the margin on the side of the place in use, so they cross no other file.
      const C = rel(card.getBoundingClientRect());
      const left = C.x + C.w / 2 < box.width / 2;
      const out: Array<{ d: string; a: [number, number]; b: [number, number] }> = [];
      // The margins stop at the edge of the part that clips the page: in a narrow window the
      // lanes come closer together, so no thread runs past the column to the edge of the window.
      const clip = clipOf(el);
      const marginOf = (room: number, n: number) => {
        const step = Math.max(3, Math.min(12, (room - 10) / Math.max(1, n)));
        return (i: number) => Math.max(4, Math.min(26, room - 4 - n * step)) + i * step;
      };
      const vals = [...from.querySelectorAll<HTMLElement>('.pl-val')];
      const secret = from.querySelector<HTMLElement>('.pl-secret');
      const starts: Array<{ el: HTMLElement; to: Element | null }> = vals.map((v) => ({
        el: v,
        to: card.querySelector(
          `.pl-vfl[data-k="${CSS.escape(v.querySelector('i')?.textContent ?? '')}"]`,
        ),
      }));
      if (secret) {
        const name = secret.querySelector('span')?.textContent ?? '';
        starts.push({
          el: secret,
          to: el.querySelector(`.pl-srow[data-s="${CSS.escape(name)}"] .pl-secret`),
        });
      }
      const rightLane = marginOf(clip.right - box.right, starts.length);
      const leftLane = marginOf(box.left - clip.left, starts.length);
      starts.forEach((s, i) => {
        if (!s.to) return;
        const a = rel(s.el.getBoundingClientRect());
        const b = rel(s.to.getBoundingClientRect());
        const x1 = s.el === secret ? a.x + a.w / 2 : a.x + 14;
        const y1 = a.y + a.h + 2;
        const bus = line.y + line.h + 14 + (starts.length - 1 - i) * 9;
        // A secret goes to its row on the right; a value to the side of its file.
        const onLeft = left && s.el !== secret;
        const xr = onLeft ? -leftLane(i) : box.width + rightLane(i);
        const yb = b.y + b.h / 2;
        const xe = onLeft ? b.x : b.x + b.w + (s.el === secret ? 8 : 0);
        out.push({
          d: route(
            [
              [x1, y1],
              [x1, bus],
              [xr, bus],
              [xr, yb],
              [xe, yb],
            ],
            8,
          ),
          a: [x1, y1],
          b: [xe, yb],
        });
      });
      setPaths(out);
    };
    read();
    const r = new ResizeObserver(read);
    r.observe(el);
    return () => r.disconnect();
  }, [tie]);
  return (
    <svg className="pl-threads" aria-hidden>
      {paths.map((p) => (
        <g key={p.d}>
          <path d={p.d} />
          <circle className="is-node" cx={p.a[0]} cy={p.a[1]} r={4} />
          <circle className="is-dot" cx={p.b[0]} cy={p.b[1]} r={3.5} />
        </g>
      ))}
    </svg>
  );
}

/** A path through points with rounded corners. */
function route(pts: ReadonlyArray<readonly [number, number]>, r = 12): string {
  const [first] = pts;
  if (!first) return '';
  let d = `M${first[0]} ${first[1]}`;
  for (let i = 1; i < pts.length - 1; i++) {
    const [x0, y0] = pts[i - 1] as [number, number];
    const [x1, y1] = pts[i] as [number, number];
    const [x2, y2] = pts[i + 1] as [number, number];
    const l1 = Math.hypot(x1 - x0, y1 - y0) || 1;
    const l2 = Math.hypot(x2 - x1, y2 - y1) || 1;
    const rr = Math.min(r, l1 / 2, l2 / 2);
    d += ` L${x1 - ((x1 - x0) / l1) * rr} ${y1 - ((y1 - y0) / l1) * rr} Q${x1} ${y1} ${x1 + ((x2 - x1) / l2) * rr} ${y1 + ((y2 - y1) / l2) * rr}`;
  }
  const last = pts[pts.length - 1] as [number, number];
  return `${d} L${last[0]} ${last[1]}`;
}

/** The box of the nearest part around an element that clips it, or the window. */
function clipOf(el: Element): { left: number; right: number } {
  for (let at = el.parentElement; at; at = at.parentElement) {
    if (getComputedStyle(at).overflowX !== 'visible') {
      const r = at.getBoundingClientRect();
      return { left: r.left, right: r.right };
    }
  }
  return { left: 0, right: document.documentElement.clientWidth };
}

/** The collections rail as a sheet over the room, in a narrow window. It takes the focus; Esc closes it. */
function RailSheet({
  open,
  ...rail
}: {
  repoId: string;
  repo: RepoRequests;
  open: boolean;
  git: boolean;
  fresh(path: string): boolean;
}) {
  const box = useRef<HTMLDivElement | null>(null);
  useFocusBack(open);
  useEscapeCloses(open, () => useRoomUi.setState({ rail: false }));
  useEffect(() => {
    const el = box.current;
    if (!open || !el) return;
    el.focus({ preventScroll: true });
    // A pick of a collection, a version or a set (a click or Enter) closes the sheet, after the pick runs.
    const onPick = (e: MouseEvent) => {
      const pick = (e.target as HTMLElement).closest(
        '[data-testid^="pulse-coll-"], [data-testid^="pulse-ver-"], [data-testid^="pulse-set-"], .pr-unt-go',
      );
      // After the handler of React for the pick (it listens at the root, after this element).
      if (pick) setTimeout(() => useRoomUi.setState({ rail: false }), 0);
    };
    el.addEventListener('click', onPick);
    return () => el.removeEventListener('click', onPick);
  }, [open]);
  if (!open) return null;
  return (
    <>
      <button
        type="button"
        className="pr-dim pr-rail-dim"
        aria-label="Close the collections"
        tabIndex={-1}
        onClick={() => useRoomUi.setState({ rail: false })}
      />
      <div ref={box} className="pr-rail-sheet" tabIndex={-1} data-testid="pulse-rail-sheet">
        <Rail {...rail} />
      </div>
    </>
  );
}
