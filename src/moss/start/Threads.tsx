/**
 * The start screen in the style Threads: each project is a thread that
 * leads into the window from its left edge, in the hue of the IDE that fits
 * it. Its knots are the weeks that it changed (the last 12 weeks, the oldest
 * at the edge); the gap before its ring is the time since its last change.
 * A new project is a loose, dashed thread: getting one draws it in as git
 * receives; making one ties it to a start.
 */
import { type CSSProperties, useEffect, useRef, useState } from 'react';
import { ideDef } from '../ides.ts';
import {
  getProject,
  makeProject,
  openFolder,
  openProject,
  setAddress,
  setCloneName,
  setMode,
  stopClone,
} from './actions.ts';
import {
  agoText,
  cloneHint,
  isCloneName,
  isFolderName,
  isPlainAddress,
  isRemoteUrl,
  type Project,
  parentOf,
  shortFolder,
  shortPlace,
  shownParent,
} from './model.ts';
import {
  boxOf,
  Fact,
  Fits,
  factsText,
  Kbd,
  PlainTag,
  type Point,
  SayLine,
  StartIcon,
  sayWords,
  Thread,
  Unknown,
  useHue,
  useMeasure,
} from './parts.tsx';
import { Blank, FolderBlank, GitLines, ListState, lightRow, RemoveNote } from './Sentence.tsx';
import type { StyleProps } from './Start.tsx';
import { STARTS, startDef } from './starts.ts';
import { useStart } from './store.ts';

/** The time of the dot that runs in to the ring of a project before it opens. */
const RUN_MS = 300;

// ---- The rows: a project on its thread -------------------------------------------------------------------

function TRow({
  p,
  i,
  lit,
  home,
  gone,
  quiet,
  onOpen,
}: {
  p: Project;
  i: number;
  lit: boolean;
  home: string | null;
  gone: boolean;
  quiet: boolean;
  onOpen(i: number): void;
}) {
  const hue = useHue(p.facts.ide);
  const folder = parentOf(p.root);
  const ago = p.facts.lastChange ? agoText(p.facts.lastChange) : p.facts.lastChange;
  return (
    <li
      className={`mst-trow is-hue ${lit ? 'is-lit' : ''} ${gone ? 'is-gone' : ''}`}
      style={hue}
      data-mst-trow={i}
      data-ide={p.facts.ide ?? 'home'}
      data-weeks={p.facts.weeks ? JSON.stringify(p.facts.weeks) : undefined}
      onPointerEnter={() => !quiet && lightRow(i, p.id)}
    >
      <button
        type="button"
        className="mst-trow-open"
        onClick={() => onOpen(i)}
        onFocus={() => lightRow(i, p.id)}
        disabled={quiet}
        aria-label={`Open ${p.name}, ${factsText(p.facts, shortFolder(folder, home))}`}
        data-mst-row={i}
        data-repo-id={p.id}
        data-testid={`moss-start-row-${i}`}
      >
        <span className="mst-tn" data-mst-name>
          <span className="mst-tn-name">{p.name}</span>
          <span className="mst-tn-ide">
            <Fact value={p.facts.ide}>{(id) => <Fits ide={String(id)} size={15} />}</Fact>
          </span>
        </span>
        <span className="mst-tm">
          <span title={folder}>{shortFolder(folder, home)}</span>
          {p.facts.branch !== null ? (
            <span className="mst-tm-br">
              {p.facts.branch === undefined ? (
                <Unknown />
              ) : (
                <>
                  <StartIcon name="branch" size={11} />
                  <b>{p.facts.branch}</b>
                </>
              )}
            </span>
          ) : null}
          {p.state === 'missing' ? (
            <span>The folder is not there now</span>
          ) : p.facts.lang !== null ? (
            <span>{p.facts.lang === undefined ? <Unknown /> : <b>{p.facts.lang}</b>}</span>
          ) : null}
          {ago !== null ? <span>{ago === undefined ? <Unknown /> : ago}</span> : null}
        </span>
      </button>
      {lit && !quiet && !gone ? <RemoveNote p={p} /> : null}
    </li>
  );
}

// ---- The loose thread: the three ways in ------------------------------------------------------------------

function Loose() {
  return (
    <div className="mst-tnew" data-mst-loose>
      <div className="mst-tnew-acts">
        <button type="button" onClick={() => void openFolder()} data-testid="moss-start-open">
          Open a folder <Kbd>⌘O</Kbd>
        </button>
        <button type="button" onClick={() => setMode('clone')} data-testid="moss-start-get">
          Get from an address <Kbd>⌘L</Kbd>
        </button>
        <button type="button" onClick={() => setMode('new')} data-testid="moss-start-new">
          New project <Kbd>⌘N</Kbd>
        </button>
      </div>
      <SayLine only={['open']} className="mst-tnew-say" />
    </div>
  );
}

// ---- A project in the making: the label of its thread is the form ----------------------------------------

function CloneCard({ parent, home }: { parent: string | null; home: string | null }) {
  const url = useStart((s) => s.url);
  const name = useStart((s) => s.name);
  const clone = useStart((s) => s.clone);
  const say = useStart((s) => s.say);
  const running = clone !== null && !clone.done;
  const urlOk = isRemoteUrl(url.trim());
  const nameOk = isCloneName(name);
  const ready = urlOk && nameOk && parent !== null;
  const hint = cloneHint(url, name, parent);
  const go = () => void getProject(parent);
  const asked = useRef(false);
  useEffect(() => {
    if (asked.current) return;
    asked.current = true;
    document.querySelector<HTMLInputElement>('[data-mst-field="url"]')?.focus();
  }, []);
  const words = sayWords(say, '');
  if (clone) {
    // After a clone, the folder that "Try again" uses.
    const into = shownParent(clone, parent);
    return (
      <div className="mst-tform is-hue" data-mst-card data-testid="moss-start-progress">
        <div className="mst-tform-tn" data-mst-name>
          <span>{clone.name}</span>
          <span className="mst-tform-end">
            {running ? (
              <button
                type="button"
                className="mst-btnq is-small"
                onClick={() => void stopClone()}
                disabled={!clone.said || clone.stopping}
                data-testid="moss-start-stop"
              >
                {clone.stopping ? 'Stopping' : 'Stop'} <Kbd>Esc</Kbd>
              </button>
            ) : (
              <>
                <button
                  type="button"
                  className="mst-btnq is-small"
                  onClick={go}
                  disabled={!ready}
                  data-testid="moss-start-go"
                >
                  Try again <Kbd>↩</Kbd>
                </button>
                <button
                  type="button"
                  className="mst-btnq is-small"
                  onClick={() => setMode('first')}
                  data-testid="moss-start-cancel"
                >
                  Back <Kbd>Esc</Kbd>
                </button>
              </>
            )}
          </span>
        </div>
        <div className="mst-tm mst-tm-card">
          <span className="is-from" title={clone.url}>
            from <b className="mst-addr">{clone.url}</b>
            {isPlainAddress(clone.url) ? <PlainTag /> : null}
          </span>
          <span title={into ?? undefined}>
            into <b>{into ? shortFolder(into, home) : 'a folder'}</b>
          </span>
          {clone.said && !clone.done ? (
            <span className="mst-tm-said">
              <StartIcon name="check" size={12} weight={1.8} />
              Rumi said yes
            </span>
          ) : say.kind !== 'rest' ? (
            <span className={`mst-tm-said ${words.tone}`} data-testid="moss-start-say">
              <StartIcon name={words.icon} size={12} />
              {words.words}
            </span>
          ) : null}
        </div>
        <GitLines lines={clone.lines} max={3} />
      </div>
    );
  }
  return (
    <div className="mst-tform is-hue" data-mst-card>
      <div className="mst-tform-tn" data-mst-name>
        <Blank
          field="url"
          value={url}
          onChange={setAddress}
          label="The address of the project"
          placeholder="Paste an address"
          className="is-addr"
          disabled={say.kind === 'waiting'}
          bad={url.trim() !== '' && !urlOk}
          onEnter={go}
        />
        {urlOk && isPlainAddress(url) ? <PlainTag /> : null}
      </div>
      <div className="mst-tm mst-tm-card">
        <span>
          into <FolderBlank parent={parent} home={home} disabled={say.kind === 'waiting'} />
        </span>
        <span>
          as{' '}
          <Blank
            field="cname"
            value={name}
            onChange={setCloneName}
            label="The name of the new folder"
            placeholder="a name"
            disabled={say.kind === 'waiting'}
            bad={name.trim() !== '' && !nameOk}
            onEnter={go}
          />
        </span>
        <span className={`mst-tm-said ${words.tone}`} data-testid="moss-start-say">
          {say.kind === 'rest' ? (
            'Rumi asks you first'
          ) : (
            <>
              <StartIcon name={words.icon} size={12} />
              {words.words}
            </>
          )}
        </span>
      </div>
      <div className="mst-tmake">
        <button
          type="button"
          className="mst-btnp"
          onClick={go}
          disabled={!ready || say.kind === 'waiting'}
          data-testid="moss-start-go"
        >
          Get {name.trim() || 'it'} <Kbd>↩</Kbd>
        </button>
        <button
          type="button"
          className="mst-btnq"
          onClick={() => setMode('first')}
          disabled={say.kind === 'waiting'}
          data-testid="moss-start-cancel"
        >
          Cancel <Kbd>Esc</Kbd>
        </button>
        <span className="mst-q">
          {ready && parent ? (
            <>
              Git copies it into <b>{shortPlace(parent, name.trim(), home)}</b>. Then Moss opens its
              Home.
            </>
          ) : (
            hint
          )}
        </span>
      </div>
    </div>
  );
}

function NewCard({ parent, home }: { parent: string | null; home: string | null }) {
  const name = useStart((s) => s.newName);
  const startId = useStart((s) => s.startId);
  const say = useStart((s) => s.say);
  const start = startDef(startId);
  const hue = useHue(start.ide);
  const nameOk = isFolderName(name.trim());
  const ready = nameOk && parent !== null;
  const make = () => void makeProject(parent);
  const asked = useRef(false);
  useEffect(() => {
    if (asked.current) return;
    asked.current = true;
    document.querySelector<HTMLInputElement>('[data-mst-field="name"]')?.focus();
  }, []);
  const words = sayWords(say, '');
  return (
    <>
      <div className="mst-tform is-hue" style={hue} data-mst-card>
        <div className="mst-tform-tn" data-mst-name>
          <Blank
            field="name"
            value={name}
            onChange={(v) => useStart.setState({ newName: v, say: { kind: 'rest' } })}
            label="The name of the new project"
            placeholder="Name the new project"
            disabled={say.kind === 'waiting'}
            bad={name.trim() !== '' && !nameOk}
            onEnter={make}
          />
          <span className="mst-tform-end">
            <Fits key={start.ide} ide={start.ide} size={15} />
          </span>
        </div>
        <div className="mst-tm mst-tm-card">
          <span>
            in <FolderBlank parent={parent} home={home} disabled={say.kind === 'waiting'} />
          </span>
          <span>git starts in the new folder</span>
          <span className={`mst-tm-said ${words.tone}`} data-testid="moss-start-say">
            {say.kind === 'rest' ? (
              'Rumi asks you first'
            ) : (
              <>
                <StartIcon name={words.icon} size={12} />
                {words.words}
              </>
            )}
          </span>
        </div>
      </div>
      <p className="mst-capline mst-t-head is-starts">
        <span className="mst-cap">
          <b>Start from</b>
        </span>
        <span className="tw-key">{STARTS.length}</span>
        <span className="mst-cap mst-end">↑ ↓ to choose</span>
      </p>
      <fieldset className="mst-tstarts">
        <legend className="sr-only">Start from</legend>
        {STARTS.map((x) => (
          <TStart key={x.id} id={x.id} on={x.id === startId} />
        ))}
      </fieldset>
      <div className="mst-tmake is-hue" style={hue}>
        <button
          type="button"
          className="mst-btnp"
          onClick={make}
          disabled={!ready || say.kind === 'waiting'}
          data-testid="moss-start-go"
        >
          Make {name.trim() || 'it'} <Kbd>↩</Kbd>
        </button>
        <button
          type="button"
          className="mst-btnq"
          onClick={() => setMode('first')}
          disabled={say.kind === 'waiting'}
          data-testid="moss-start-cancel"
        >
          Cancel <Kbd>Esc</Kbd>
        </button>
        <span className="mst-q">
          {name.trim() && !nameOk ? (
            'Give the project a name with letters, digits, ".", "-" or "_".'
          ) : parent ? (
            <>
              It opens in <b>{ideDef(start.ide).name}</b>.
            </>
          ) : (
            'Choose the folder for the project.'
          )}
        </span>
      </div>
    </>
  );
}

function TStart({ id, on }: { id: string; on: boolean }) {
  const x = startDef(id);
  const hue = useHue(x.ide);
  return (
    <label
      className={`mst-tstart is-hue ${on ? 'is-lit' : ''}`}
      style={hue}
      data-mst-start={x.id}
      data-testid={`moss-start-start-${x.id}`}
    >
      <input
        type="radio"
        name="mst-start"
        className="sr-only"
        checked={on}
        onChange={() => useStart.setState({ startId: x.id })}
      />
      <svg className="mst-tstart-sw" width="30" height="12" viewBox="0 0 30 12" aria-hidden>
        <line className="sw-l" x1="0" y1="6" x2="20" y2="6" />
        <circle className="sw-c" cx="25" cy="6" r="4" />
      </svg>
      <span className="mst-sn">
        {x.name}
        {x.lang ? <small> · {x.lang}</small> : null}
      </span>
      <span className="mst-sw">{x.what}</span>
      <Fits ide={x.ide} />
    </label>
  );
}

// ---- The loom: the threads in the margin -------------------------------------------------------------------

interface LoomRow {
  y: number;
  ide: string;
  weeks: readonly number[] | null;
  lit: boolean;
  repoId: string;
}

interface Loom {
  /** The x of the rings: the end of the threads, beside the names. */
  R: number;
  /** The x of the oldest and of the newest week. */
  w0: number;
  w11: number;
  /** The y of the axis of the weeks, level with the caption. */
  axis: number;
  rows: LoomRow[];
  /** The loose thread of a new project: its y, and a form on it. */
  loose: number | null;
  /** The thread from the chosen start to the new thread. */
  tie: { pts: Point[]; ide: string; key: string } | null;
  /** The clip of the loom: the body of the frame. */
  clip: { top: number; bottom: number };
}

function measureLoom(root: HTMLElement): Loom | null {
  const s = useStart.getState();
  const col = boxOf(root.querySelector('.mst-t-col'), root);
  const body = boxOf(root.querySelector('.mst-body'), root);
  const head = boxOf(root.querySelector('.mst-t-col > .mst-t-head'), root);
  if (!col || !body || !head) return null;
  const R = Math.round(col.x - 30) + 0.5;
  const yOf = (el: Element | null) => {
    const b = boxOf(el, root);
    return b ? Math.round(b.y + b.h / 2) + 0.5 : null;
  };
  const rows: LoomRow[] = [];
  for (const li of root.querySelectorAll<HTMLElement>('[data-mst-trow]')) {
    const y = yOf(li.querySelector('[data-mst-name]'));
    const button = li.querySelector<HTMLElement>('[data-repo-id]');
    if (y === null || !button) continue;
    rows.push({
      y,
      ide: li.dataset.ide ?? 'home',
      weeks: li.dataset.weeks ? (JSON.parse(li.dataset.weeks) as number[]) : null,
      lit: li.classList.contains('is-lit'),
      repoId: button.dataset.repoId ?? '',
    });
  }
  const card = root.querySelector('[data-mst-card] [data-mst-name]');
  const loose = yOf(card ?? root.querySelector('.mst-tnew-acts'));
  let tie: Loom['tie'] = null;
  if (s.mode === 'new' && loose !== null) {
    const sw = boxOf(root.querySelector(`[data-mst-start="${s.startId}"] .mst-tstart-sw`), root);
    if (sw) {
      const sy = Math.round(sw.y + sw.h / 2) + 0.5;
      tie = {
        key: `start:${s.startId}`,
        ide: startDef(s.startId).ide,
        pts: [
          [sw.x + 25, sy],
          [R, sy],
          [R, loose + 4.5],
        ],
      };
    }
  }
  return {
    R,
    w0: 44,
    w11: R - 26,
    axis: Math.round(head.y + head.h / 2) + 4,
    rows,
    loose,
    tie,
    clip: { top: body.y, bottom: body.y + body.h },
  };
}

function LoomThread({ row, loom, dim }: { row: LoomRow; loom: Loom; dim: boolean }) {
  const hue = useHue(row.ide);
  const wx = (k: number) => loom.w0 + ((loom.w11 - loom.w0) * k) / 11;
  return (
    <g
      className={`mst-loom-t is-hue ${row.lit ? 'is-lit' : ''} ${dim ? 'is-dim' : ''}`}
      style={hue}
    >
      <line className="t" x1={0} y1={row.y} x2={loom.R - 4.5} y2={row.y} />
      {row.weeks?.map((c, k) =>
        c > 0 ? (
          <circle
            // A knot for each week: the place of the week is its key.
            // biome-ignore lint/suspicious/noArrayIndexKey: one knot for each week, in order
            key={k}
            className="k"
            cx={wx(k)}
            cy={row.y}
            r={(1.5 + 0.42 * Math.min(c, 7)).toFixed(2)}
          />
        ) : null,
      )}
      <circle className="ring" cx={loom.R} cy={row.y} r={4.5} />
      {row.lit ? <circle className="rd" cx={loom.R} cy={row.y} r={2} /> : null}
    </g>
  );
}

function ThreadsLoom({
  frame,
  layout,
  running,
}: {
  frame: StyleProps['frame'];
  layout: string;
  running: { repoId: string } | null;
}) {
  const loom = useMeasure(frame, measureLoom, layout);
  const mode = useStart((s) => s.mode);
  const clone = useStart((s) => s.clone);
  const startId = useStart((s) => s.startId);
  const newHue = useHue(startDef(startId).ide);
  if (!loom) return null;
  const clip: CSSProperties = {
    clipPath: `inset(${loom.clip.top}px 0 calc(100% - ${loom.clip.bottom}px) 0)`,
  };
  const run = running ? loom.rows.find((r) => r.repoId === running.repoId) : null;
  const pct = clone ? (clone.done && clone.phase === 'done' ? 1 : (clone.percent ?? 0) / 100) : 0;
  const hx = Math.round((loom.R - 4.5) * pct);
  return (
    <svg className="tw-threads mst-loom" style={clip} aria-hidden>
      <text className="axis" x={loom.w0 - 2} y={loom.axis}>
        12 weeks ago
      </text>
      <text className="axis" x={loom.w11 + 3} y={loom.axis} textAnchor="end">
        Today
      </text>
      {loom.rows.map((r) => (
        <LoomThread key={r.repoId} row={r} loom={loom} dim={mode === 'new'} />
      ))}
      {run ? <RunDot ide={run.ide} y={run.y} to={loom.R} /> : null}
      {loom.loose !== null && mode === 'first' ? (
        <g className="mst-loom-loose">
          <line className="lt" x1={0} y1={loom.loose} x2={loom.R - 6} y2={loom.loose} />
          <circle className="lr" cx={loom.R} cy={loom.loose} r={4.5} />
        </g>
      ) : null}
      {loom.loose !== null && mode === 'clone' ? (
        <g
          className={`mst-loom-clone is-hue ${clone?.done && clone.phase !== 'done' ? 'is-ended' : ''}`}
        >
          {clone ? (
            <>
              <line className="todo" x1={hx + 9} y1={loom.loose} x2={loom.R - 7} y2={loom.loose} />
              <line className="done" x1={0} y1={loom.loose} x2={hx} y2={loom.loose} />
              <circle className="halo" cx={hx} cy={loom.loose} r={8.5} />
              <circle className="head" cx={hx} cy={loom.loose} r={3.6} />
              {clone.percent !== null || clone.done ? (
                <g className="tag">
                  <rect x={hx - 22} y={loom.loose - 33} width={44} height={19} rx={6} />
                  <text x={hx} y={loom.loose - 20} textAnchor="middle">
                    {clone.done && clone.phase === 'done'
                      ? '100%'
                      : `${Math.round(clone.percent ?? 0)}%`}
                  </text>
                </g>
              ) : null}
            </>
          ) : (
            <line className="todo" x1={0} y1={loom.loose} x2={loom.R - 7} y2={loom.loose} />
          )}
          <circle className="cring" cx={loom.R} cy={loom.loose} r={4.5} />
        </g>
      ) : null}
      {loom.loose !== null && mode === 'new' ? (
        <g className="mst-loom-new is-hue" style={newHue}>
          <line className="nt" x1={0} y1={loom.loose} x2={loom.R - 4.5} y2={loom.loose} />
          <circle className="nr" cx={loom.R} cy={loom.loose} r={4.5} />
        </g>
      ) : null}
      {loom.tie ? (
        <Thread key={loom.tie.key} pts={loom.tie.pts} ide={loom.tie.ide} radius={10} />
      ) : null}
    </svg>
  );
}

/** Click: a dot runs in along the thread to the ring of the project. */
function RunDot({ ide, y, to }: { ide: string; y: number; to: number }) {
  const hue = useHue(ide);
  return (
    <circle
      className="mst-loom-run is-hue"
      style={{ ...hue, '--run-x': `${to}px` } as CSSProperties}
      cx={0}
      cy={y}
      r={3.6}
    />
  );
}

export function Threads({ projects, home, parent, frame, failed }: StyleProps) {
  const mode = useStart((s) => s.mode);
  const lit = useStart((s) => s.lit);
  const gone = useStart((s) => s.gone);
  const startId = useStart((s) => s.startId);
  const clone = useStart((s) => s.clone);
  const [running, setRunning] = useState<{ repoId: string } | null>(null);
  const timer = useRef(0);
  useEffect(() => () => window.clearTimeout(timer.current), []);

  // Click: a dot runs in to the ring of the project; then its Home fades in.
  const open = (i: number) => {
    const p = projects?.[i];
    if (!p || running) return;
    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
      openProject(p.id);
      return;
    }
    setRunning({ repoId: p.id });
    timer.current = window.setTimeout(() => openProject(p.id), RUN_MS);
  };

  const quiet = mode !== 'first';
  const layout = [
    mode,
    lit,
    startId,
    clone ? `${clone.progressId}:${clone.percent}:${clone.done}` : '',
    projects?.map((p) => `${p.id}:${p.facts.ide}:${p.facts.weeks?.join('.')}`).join(',') ?? '',
    gone.join(','),
  ].join('|');
  return (
    <div className={`mst-t is-${mode}`}>
      <div className="mst-t-col" data-mst-measure>
        <p className="mst-capline mst-t-head">
          <span className="mst-cap">
            <b>Projects</b>
          </span>
          {projects ? <span className="tw-key">{projects.length}</span> : null}
        </p>
        <ListState projects={projects} failed={failed} />
        {projects && projects.length > 0 ? (
          <ul className={`mst-trows ${mode === 'new' ? 'is-compact' : ''}`}>
            {projects.map((p, i) => (
              <TRow
                key={p.id}
                p={p}
                i={i}
                lit={i === lit && !quiet}
                home={home}
                gone={gone.includes(p.id)}
                quiet={quiet}
                onOpen={open}
              />
            ))}
          </ul>
        ) : null}
        {mode === 'clone' ? (
          <CloneCard parent={parent} home={home} />
        ) : mode === 'new' ? (
          <NewCard parent={parent} home={home} />
        ) : (
          <Loose />
        )}
      </div>
      <ThreadsLoom frame={frame} layout={layout} running={running} />
    </div>
  );
}
