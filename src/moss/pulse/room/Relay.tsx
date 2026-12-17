/**
 * The page of a set in the room of Pulse (Settings → Pulse set): Relay
 * (here) or List (Room.tsx).
 *
 * Relay: the requests of the set as stations on one rail, in the order of
 * their file names. A dot runs along the rail when the set runs, and each
 * station fills with its answer. Above the rail, a lane shows the values
 * that a script keeps (pulse.values.set) and the stations that use them.
 * A click on a station shows its answer under the rail.
 */
import { type CSSProperties, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { openRoom } from '../../moss.ts';
import { useCode } from '../../store.ts';
import { versionOf } from '../collections.ts';
import { baseOf, type RequestDoc, valuesIn } from '../format.ts';
import { usePulseUi } from '../front.ts';
import { runSetFrom, SetSum, Stopped } from '../Page.tsx';
import { PlanCard, usePlanFor } from '../Plan.tsx';
import { HostsLine, PlaceSwitch } from '../parts.tsx';
import type { RequestInfo } from '../repo.ts';
import { runKey, setKey, usePulse } from '../run.ts';
import { type RepoRequests, setTitle } from '../sets.ts';
import { loadTries, triesStats, tryKey, useTries } from '../tries.ts';
import { AnswerPanel } from './AnswerPanel.tsx';
import { DeleteCard } from './DeleteCard.tsx';
import { Ico } from './icons.tsx';
import { deletePaths } from './manage.ts';
import { sendNow } from './Request.tsx';
import { SnapshotsLine } from './Snapshots.tsx';
import { Spark } from './Spark.tsx';
import { TrayPill } from './Tray.tsx';
import { StatsRing } from './Views.tsx';
import { useResolved } from './values.ts';

/** The values that the post-response script of a request keeps: pulse.values.set("name", …). */
export function keptBy(doc: RequestDoc): string[] {
  const code = doc.post?.kind === 'inline' ? doc.post.code : '';
  return [
    ...new Set(
      [...code.matchAll(/values\.(?:set|save)\(\s*["'`]([\w.-]+)["'`]/g)].map(
        (m) => m[1] as string,
      ),
    ),
  ];
}

/** The values that a request uses: {{name}} in its address, headers and body. */
function usedBy(doc: RequestDoc): Set<string> {
  return new Set(valuesIn(doc.url, ...doc.headers.map((h) => h.value), doc.body));
}

/** The head of a set page: where it is, Changes to write, the place, Places, and Run. */
export function SetHead({
  repoId,
  repo,
  dir,
  first,
  live,
}: {
  repoId: string;
  repo: RepoRequests;
  dir: string;
  first: string;
  live: boolean;
}) {
  const run = usePulse((s) => s.sets[setKey(repoId, dir)]);
  const plan = usePlanFor('room', repoId, { dir });
  const at = repo.collections
    .flatMap((c) => c.versions.map((v) => ({ c, v })))
    .find((x) => x.v.dir === dir);
  const ran = run !== undefined;
  const [deleting, setDeleting] = useState<DOMRect | null>(null);
  return (
    <div className="pr-head">
      <div className="pr-crumb">
        {at ? (
          <>
            <b>{at.c.name}</b>
            <span>/</span>
            <span>{at.v.name}</span>
          </>
        ) : (
          <b>{dir || 'the root'}</b>
        )}
      </div>
      <div className="pr-end">
        <TrayPill repoId={repoId} />
        <PlaceSwitch repoId={repoId} />
        <button
          type="button"
          className="pr-btn is-ghost"
          onClick={() => usePulseUi.setState({ roomPage: 'places', roomOpen: null })}
          data-testid="pulse-places"
        >
          Places
        </button>
        <button
          type="button"
          className={`pr-btn ${live ? 'is-live' : 'is-pri'}`}
          disabled={!first || run?.running || plan !== null}
          onClick={() => runSetFrom(repoId, first)}
          title={
            live
              ? 'A live place: the plan of the set shows first'
              : 'The plan of the set shows first'
          }
          data-testid="pulse-room-run"
        >
          <Ico name="play" size={12} />
          {ran ? 'Run again' : 'Run the set'} <span className="pr-kbd">⇧⌘↩</span>
        </button>
        <span className="pr-ends">
          <button
            type="button"
            className="pr-btn is-ghost is-sm is-icon"
            aria-label={at ? 'Delete the version' : 'Delete the set'}
            title={at ? 'Delete the version' : 'Delete the set'}
            disabled={!first}
            onClick={(e) => setDeleting(e.currentTarget.getBoundingClientRect())}
            data-testid="pulse-delete-set"
          >
            <Ico name="trash" size={13} />
          </button>
          <button
            type="button"
            className="pr-btn is-ghost is-sm is-icon"
            aria-label="Close Pulse"
            title="Close Pulse"
            onClick={() => openRoom(useCode.getState().ide)}
            data-testid="pulse-close"
          >
            <Ico name="x" size={12} />
          </button>
        </span>
      </div>
      {deleting ? (
        <DeleteCard
          repoId={repoId}
          repo={repo}
          dir={dir}
          at={deleting}
          onClose={() => setDeleting(null)}
        />
      ) : null}
    </div>
  );
}

/** The health of a set: checks passed this week, the time of its requests, its sends, its last run. */
export function Health({
  repoId,
  paths,
  dir,
}: {
  repoId: string;
  paths: readonly string[];
  dir: string;
}) {
  const byKey = useTries((s) => s.byKey);
  const run = usePulse((s) => s.sets[setKey(repoId, dir)]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: load the tries of the requests of the set
  useEffect(() => {
    for (const p of paths) void loadTries(repoId, p);
  }, [repoId, paths.join('|')]);
  const week = Date.now() - 7 * 86_400_000;
  const all = paths.flatMap((p) => byKey[tryKey(repoId, p)] ?? []).filter((t) => t.at >= week);
  const passed = all.reduce((n, t) => n + t.passed, 0);
  const of = all.reduce((n, t) => n + t.of, 0);
  const s = triesStats(
    [...all].sort((a, b) => a.at - b.at),
    30,
  );
  const time = run
    ? new Date(run.at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
    : null;
  return (
    <div className="pr-health" data-testid="pulse-health">
      <div className="pr-hx">
        <StatsRing f={of ? passed / of : 0} size={28} />
        <div>
          <b>{of ? `${Math.round((passed / of) * 100)}%` : '—'}</b>
          <small>checks passed this week</small>
        </div>
      </div>
      <div className="pr-hx">
        <div>
          <b>{s.n ? `${Math.round(s.p50)} ms` : '—'}</b>
          <small>p50 of the set</small>
        </div>
        <Spark times={s.times.slice(-16)} w={70} h={24} />
      </div>
      <div className="pr-hx">
        <div>
          <b>{all.length}</b>
          <small>sends this week</small>
        </div>
      </div>
      <div className="pr-hx">
        <div>
          <b>{time ?? '—'}</b>
          <small>{run ? `last run · ${run.place ?? 'no place'}` : 'no run of the set yet'}</small>
        </div>
      </div>
    </div>
  );
}

export function RelayPage({
  repoId,
  repo,
  dir,
  files,
  places,
}: {
  repoId: string;
  repo: RepoRequests;
  dir: string;
  files: string[];
  places: string[];
}) {
  const list = useMemo(
    () =>
      files
        .map((f) => repo.requests.find((r) => r.path === f))
        .filter((r): r is RequestInfo => !!r),
    [files, repo.requests],
  );
  const run = usePulse((s) => s.sets[setKey(repoId, dir)]);
  const runs = usePulse((s) => s.runs);
  const plan = usePlanFor('room', repoId, { dir });
  const [sel, setSel] = useState(0);
  const rail = useRef<HTMLDivElement | null>(null);
  const [railW, setRailW] = useState(0);
  useLayoutEffect(() => {
    const el = rail.current;
    if (!el) return;
    const read = () => setRailW(el.clientWidth);
    read();
    const r = new ResizeObserver(read);
    r.observe(el);
    return () => r.disconnect();
  }, []);
  const resolved = useResolved(repoId, list[0]?.path ?? null);
  const at = list[0] ? versionOf(repo.collections, list[0].path) : null;
  const n = Math.max(list.length, 1);
  const pick = list[Math.min(sel, list.length - 1)] ?? null;

  // After a run, the first request that failed comes in front.
  // biome-ignore lint/correctness/useExhaustiveDependencies: a new run picks its failed request
  useEffect(() => {
    if (!run || run.running) return;
    const bad = run.items.findIndex(
      (i) => i.state === 'bad' || i.state === 'failed' || i.state === 'no',
    );
    if (bad >= 0) setSel(bad);
  }, [run?.running, run?.at]);

  // The rail: how far the run is, and where the dot is.
  const doneCount = run
    ? run.items.filter((i) => i.state !== 'wait' && i.state !== 'out').length
    : 0;
  const outAt = run ? run.items.findIndex((i) => i.state === 'out') : -1;
  const reach = run ? (outAt >= 0 ? outAt : run.running ? doneCount : doneCount - 1) : -1;
  const progress = reach <= 0 || n <= 1 ? 0 : reach / (n - 1);

  // The lane of values: a value kept by one station and used by the stations after it.
  const lanes = useMemo(() => {
    const out: Array<{ name: string; from: number; to: number; uses: number[] }> = [];
    list.forEach((r, i) => {
      for (const name of keptBy(r.doc)) {
        const uses = list
          .map((x, j) => (j > i && usedBy(x.doc).has(name) ? j : -1))
          .filter((j) => j >= 0);
        out.push({ name, from: i, to: uses.length ? Math.max(...uses) : i, uses });
      }
    });
    return out.slice(0, 3);
  }, [list]);

  const stateOf = (r: RequestInfo, i: number): 'ok' | 'bad' | 'out' | '' => {
    const item = run?.items.find((x) => x.path === r.path);
    if (item?.state === 'out') return 'out';
    if (item?.state === 'ok') return 'ok';
    if (item && ['bad', 'failed', 'no'].includes(item.state)) return 'bad';
    const one = runs[runKey(repoId, r.path)];
    if (!item && one?.phase === 'done' && one.shot) {
      const failed =
        one.shot.answer.checks.some((c) => c.ok === false) || one.shot.answer.status >= 400;
      return failed ? 'bad' : 'ok';
    }
    void i;
    return '';
  };

  const about = (r: RequestInfo) => {
    const at = list.indexOf(r);
    const uses = lanes.filter((l) => l.uses.includes(at)).map((l) => l.name);
    const keeps = keptBy(r.doc);
    const parts = [
      uses.length ? `Uses ${uses.join(', ')}.` : '',
      keeps.length
        ? `Its post-response script keeps ${keeps.join(', ')} for the requests after it.`
        : '',
      `${r.doc.checks.length} ${r.doc.checks.length === 1 ? 'check' : 'checks'}${r.doc.pre || r.doc.post ? '' : ', no script'}.`,
    ];
    return parts.filter(Boolean).join(' ');
  };

  return (
    <div className="pr-col" data-testid="pulse-set">
      <SetHead repoId={repoId} repo={repo} dir={dir} first={files[0] ?? ''} live={resolved.live} />
      <div className="pr-settitle">
        <h2>
          {at
            ? at.collection.name.charAt(0).toUpperCase() + at.collection.name.slice(1)
            : setTitle(baseOf(dir) || 'requests')}
        </h2>
        <span className="pr-cap">
          {at
            ? `${at.version.name} · ${at.version.status}${at.version.basePath ? ` · base path ${at.version.basePath}` : ''} · `
            : ''}
          {list.length} {list.length === 1 ? 'request' : 'requests'}
          {run
            ? ` · ${run.running ? 'running in order' : 'ran in order'}`
            : ' · they run in this order'}
        </span>
        {run ? <SetSum set={run} /> : null}
        {run?.stopped ? <Stopped text={run.stopped} /> : null}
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
      <section
        className="pr-relay"
        style={{ '--n': n } as CSSProperties}
        aria-label="The requests of the set, in order"
      >
        {lanes.length > 0 ? (
          <div className="pr-lane" title="Values that scripts keep">
            {lanes.map((l) => (
              <span key={l.name}>
                <span
                  className={`pr-vlane ${run?.running && reach >= l.from ? 'is-flow' : ''}`}
                  style={{ '--a': l.from, '--b': l.to } as CSSProperties}
                />
                {l.uses.map((u) => (
                  <span key={u} className="pr-vtick" style={{ '--c': u } as CSSProperties} />
                ))}
                <span
                  className={`pr-vpill ${run && reach >= l.from ? 'is-glow' : ''}`}
                  style={{ '--c': l.from } as CSSProperties}
                  title={`${l.name}: kept by ${list[l.from]?.title}, used by ${l.uses.map((u) => list[u]?.title).join(', ') || 'no request after it'}`}
                >
                  {l.name}
                </span>
              </span>
            ))}
          </div>
        ) : null}
        <div ref={rail} className={`pr-rail2 ${run?.running ? 'is-run' : ''}`}>
          <span className="pr-rline" />
          <span
            className="pr-rfill"
            style={{ transform: `scaleX(${run ? (run.running ? progress : 1) : 0})` }}
          />
          <i
            className="pr-rdot"
            style={{ transform: `translateX(${(progress * (n - 1) * railW) / n}px)` }}
          />
          {list.map((r, i) => {
            const st = stateOf(r, i);
            const shot = runs[runKey(repoId, r.path)]?.shot;
            return (
              <button
                key={r.path}
                type="button"
                className={`pr-stn ${st ? `is-${st}` : ''} ${st && run && !run.running ? 'is-hit' : ''}`}
                style={{ animationDelay: `${i * 80}ms` }}
                aria-pressed={pick?.path === r.path}
                onClick={() => setSel(i)}
                data-testid={`pulse-station-${baseOf(r.path)}`}
              >
                {r.doc.pre ? <i className="pr-pre" title="A pre-request script" /> : null}
                {r.doc.post ? <i className="pr-post" title="A post-response script" /> : null}
                <span className="pr-sk">
                  {st === 'ok' ? (
                    <Ico name="check" size={15} stroke={2.4} />
                  ) : st === 'bad' ? (
                    <Ico name="x" size={13} stroke={2.4} />
                  ) : (
                    i + 1
                  )}
                </span>
                <b>{r.title}</b>
                <small>
                  {r.doc.method}
                  {shot && st ? ` · ${shot.answer.status}` : ''}
                </small>
              </button>
            );
          })}
        </div>
        <div className="pr-legend">
          <span>
            <i className="pr-lp1" />
            pre-request script
          </span>
          <span>
            <i className="pr-lp2" />
            post-response script
          </span>
          <span>
            <i className="pr-lp3" />a value that a script keeps
          </span>
        </div>
        {pick ? (
          <div key={pick.path} className="pr-rdet is-swap" data-testid="pulse-station">
            <div className="pr-dh">
              <span
                className={`pr-kn ${stateOf(pick, sel) === 'ok' ? 'is-ok' : stateOf(pick, sel) === 'bad' ? 'is-bad' : ''}`}
              >
                {list.indexOf(pick) + 1}
              </span>
              <h4>{pick.title}</h4>
              <span className="pr-mth is-sm">{pick.doc.method}</span>
              <span className="pr-quiet">{about(pick)}</span>
              <span className="pr-end">
                <button
                  type="button"
                  className="pr-btn is-sm"
                  onClick={() => sendNow(repoId, pick.path, pick.doc, resolved.live)}
                  data-send={pick.path}
                  data-testid="pulse-room-send"
                >
                  <Ico name="send" size={11} />
                  Send
                </button>
                <button
                  type="button"
                  className="pr-btn is-sm is-pri"
                  onClick={() => usePulseUi.setState({ roomOpen: pick.path, roomPage: 'request' })}
                  data-testid="pulse-open-request"
                >
                  Open
                </button>
                <button
                  type="button"
                  className="pr-btn is-ghost is-sm is-icon"
                  aria-label={`Delete ${pick.title}`}
                  title="Delete the request"
                  onClick={() => void deletePaths(repoId, [pick.path])}
                  data-testid="pulse-delete-station"
                >
                  <Ico name="trash" size={12} />
                </button>
              </span>
            </div>
            {runs[runKey(repoId, pick.path)]?.shot ||
            runs[runKey(repoId, pick.path)]?.phase === 'failed' ? (
              <AnswerPanel
                repoId={repoId}
                path={pick.path}
                where="relay"
                places={places}
                live={resolved.live}
              />
            ) : null}
          </div>
        ) : null}
      </section>
      <footer className="pl-wfoot">
        <HostsLine repoId={repoId} />
        <span className="pr-cap">Answers stay on this computer</span>
      </footer>
    </div>
  );
}
