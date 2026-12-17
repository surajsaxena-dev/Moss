/**
 * Gauge: the resources of the repo, now and at scale. It shows over the IDE
 * in front (in all IDEs except Zeal), with five views:
 *
 * - Now: the processes that Moss started for the repo, with their threads,
 *   CPU, memory, open files, sockets and database connections.
 * - Load: the users that you expect, and what they need: requests at the
 *   peak, compute, memory, storage, each cloud with a cost from the dated
 *   price table of Rumi, and this computer.
 * - Code: the time and space of each function, the risks under load, and
 *   the threads and pools, from the code with no run.
 * - Data: the data stores and their tables, and what the repo ships.
 * - Deploy: Helm, Kustomize or Terraform files, sized from Load, and the
 *   checks before a deploy. Moss writes them only with your consent; it
 *   never runs kubectl, helm or terraform.
 *
 * Each number tells where it comes from: measured, from the code, from your
 * input, or assumed.
 */

import { kernel } from '@engine';
import {
  type ReactNode,
  type PointerEvent as ReactPointerEvent,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { useAccess } from '../kernel/access.ts';
import { useWorld } from '../kernel/world.ts';
import { type Activity, Orb } from '../ui/fx/index.ts';
import { Glyph, type GlyphName } from '../ui/icons.tsx';
import { toast } from '../ui/toast.ts';
import { NeedsConsent } from './bar/Needs.tsx';
import { openFile } from './docs.ts';
import {
  type Cloud,
  cloudOf,
  count,
  type DeployFormat,
  type DeployPlan,
  formatOf,
  type GaugeCode,
  inputsOf,
  type LoadInputs,
  type LoadPlan,
  loadCode,
  loadDeploy,
  loadNow,
  loadPlan,
  money,
  type NowRow,
  type Risk,
  resetInputs,
  setAppName,
  setDeployChoice,
  setInput,
  size,
  sliderToUsers,
  useGauge,
  users,
  usersToSlider,
  writeDeploy,
} from './gauge.ts';
import { sentence, treeRows } from './gaugewords.ts';
import type { IdeDef } from './ides.ts';
import { lineDiff } from './linediff.ts';
import { type GaugeView, useCode } from './store.ts';
import { InfoButton } from './thread/Info.tsx';

const VIEWS: ReadonlyArray<{ id: GaugeView; title: string; glyph: GlyphName; note: string }> = [
  { id: 'now', title: 'Now', glyph: 'pulse', note: 'Live · the processes that Moss started' },
  { id: 'load', title: 'Load', glyph: 'chart', note: 'Estimates · no network · nothing applied' },
  { id: 'code', title: 'Code', glyph: 'list', note: 'Read from the code · nothing runs' },
  { id: 'data', title: 'Data', glyph: 'database', note: 'Read from the code · nothing runs' },
  {
    id: 'deploy',
    title: 'Deploy',
    glyph: 'container',
    note: 'Files for you to check · nothing runs',
  },
];

/** Open Gauge over the IDE in front, at a view. */
export function openGauge(view: GaugeView = 'load'): void {
  useCode.setState({ gauge: view });
}

function closeGauge(): void {
  useCode.setState({ gauge: null });
}

/** Open a place of the code: Gauge closes, and the file opens at its line. */
function goTo(repoId: string, file: string, line: number): void {
  closeGauge();
  void openFile(repoId, file, Math.max(1, line));
}

export function GaugeLayer({ repoId, def }: { repoId: string; def: IdeDef }) {
  const view = useCode((s) => s.gauge);
  const repoName = useWorld((s) => s.islands.find((i) => i.repoId === repoId)?.name ?? 'repo');
  const box = useRef<HTMLElement | null>(null);

  useEffect(() => {
    setAppName(repoId, repoName);
  }, [repoId, repoName]);

  // Esc closes Gauge; the focus goes into it when it opens.
  useEffect(() => {
    if (!view) return;
    const el = box.current;
    el?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !e.defaultPrevented) {
        e.preventDefault();
        closeGauge();
      }
    };
    el?.addEventListener('keydown', onKey);
    return () => el?.removeEventListener('keydown', onKey);
  }, [view]);

  // The read of the code: once for the repo, and again after a change of its files.
  useEffect(() => {
    if (!view) return;
    if (!useGauge.getState().code[repoId]) void loadCode(repoId);
    let timer = 0;
    const off = kernel.onEvent((e) => {
      const d = e.data as { repoId?: string };
      if ((e.event === 'fs.changed' || e.event === 'git.changed') && d.repoId === repoId) {
        window.clearTimeout(timer);
        timer = window.setTimeout(() => void loadCode(repoId), 1500);
      }
    });
    return () => {
      off();
      window.clearTimeout(timer);
    };
  }, [view, repoId]);

  if (!view) return null;
  const note = VIEWS.find((v) => v.id === view)?.note ?? '';
  return (
    <section
      ref={box}
      className="rumi-gauge"
      aria-label={`Gauge for ${repoName}`}
      data-testid="gauge"
      data-view={view}
      tabIndex={-1}
    >
      <header className="rumi-gauge-top" data-window-drag>
        <span className="rumi-gauge-title">
          <Glyph name="gauge" size={16} />
          <strong>Gauge</strong>
          <span className="rumi-gauge-repo">· {repoName}</span>
          <InfoButton tool="gauge" />
        </span>
        <div className="rumi-seg rumi-gauge-tabs" role="tablist" aria-label="Gauge views">
          {VIEWS.map((v) => (
            <button
              key={v.id}
              type="button"
              role="tab"
              aria-selected={view === v.id}
              onClick={() => useCode.setState({ gauge: v.id })}
              data-testid={`gauge-tab-${v.id}`}
            >
              <Glyph name={v.glyph} size={13} />
              {v.title}
            </button>
          ))}
        </div>
        <span className="flex-1" />
        <span className="rumi-gauge-note">{note}</span>
        <button
          type="button"
          className="rumi-moss-icon"
          aria-label={`Close Gauge and go back to ${def.name} (Escape)`}
          title="Close (Esc)"
          onClick={closeGauge}
          data-testid="gauge-close"
        >
          <Glyph name="close" size={13} />
        </button>
      </header>
      <div className="rumi-gauge-body">
        {view === 'now' ? <NowView repoId={repoId} /> : null}
        {view === 'load' ? <LoadView repoId={repoId} /> : null}
        {view === 'code' ? <CodeView repoId={repoId} /> : null}
        {view === 'data' ? <DataPane repoId={repoId} /> : null}
        {view === 'deploy' ? <DeployView repoId={repoId} /> : null}
      </div>
    </section>
  );
}

// ---------------------------------------------------------------------------
// Shared parts

function Card({
  n,
  title,
  glyph,
  right,
  children,
  className = '',
  testId,
}: {
  n?: number;
  title: string;
  glyph?: GlyphName;
  right?: ReactNode;
  children: ReactNode;
  className?: string;
  testId?: string;
}) {
  return (
    <section
      className={`rumi-gauge-card ${className}`}
      aria-label={title}
      {...(testId ? { 'data-testid': testId } : {})}
      {...(n ? { 'data-n': n } : {})}
    >
      <header className="rumi-gauge-card-head">
        {glyph ? <Glyph name={glyph} size={13} /> : null}
        <h3>{title}</h3>
        {right ? <span className="rumi-gauge-card-right">{right}</span> : null}
      </header>
      {children}
    </section>
  );
}

/** Where a number comes from. */
function Source({ source }: { source: 'measured' | 'code' | 'input' | 'assumed' }) {
  const words = {
    measured: 'measured',
    code: 'from the code',
    input: 'your input',
    assumed: 'assumed',
  } as const;
  return <span className={`rumi-gauge-source is-${source}`}>{words[source]}</span>;
}

function Waiting({ text, activity }: { text: string; activity: Activity }) {
  return (
    <div className="rumi-gauge-waiting" role="status">
      <Orb activity={activity} size={20} />
      {text}
    </div>
  );
}

function useCodeRead(repoId: string): {
  code: GaugeCode | null;
  loading: boolean;
  error: string | null;
} {
  const entry = useGauge((s) => s.code[repoId]);
  const loading = useGauge((s) => s.codeLoading[repoId] === true);
  const error = useGauge((s) => s.codeError[repoId] ?? null);
  return { code: entry?.code ?? null, loading, error };
}

function CodeGate({
  repoId,
  children,
}: {
  repoId: string;
  children: (code: GaugeCode) => ReactNode;
}) {
  const { code, loading, error } = useCodeRead(repoId);
  if (code) return <>{children(code)}</>;
  if (error)
    return (
      <div className="rumi-gauge-empty">
        <p>Gauge could not read the code: {error}</p>
        <button
          type="button"
          className="rumi-moss-button"
          onClick={() => void loadCode(repoId, true)}
        >
          Read again
        </button>
      </div>
    );
  return (
    <Waiting
      activity="reading"
      text={loading ? 'Gauge reads the code of the repo…' : 'Gauge waits for the code…'}
    />
  );
}

const PART_GLYPH: Record<string, GlyphName> = {
  web: 'image',
  api: 'code',
  worker: 'stack',
  ios: 'cube',
  android: 'cube',
  desktop: 'cube',
  cli: 'terminal',
  library: 'book',
};

const ENGINE_NAME: Record<string, string> = {
  postgres: 'Postgres',
  mysql: 'MySQL',
  sqlite: 'SQLite',
  mongodb: 'MongoDB',
  redis: 'Redis',
  dynamodb: 'DynamoDB',
  elasticsearch: 'Elasticsearch',
  kafka: 'Kafka',
  rabbitmq: 'RabbitMQ',
  other: 'Data',
};

// ---------------------------------------------------------------------------
// Now

function NowView({ repoId }: { repoId: string }) {
  const now = useGauge((s) => s.now[repoId]);
  // Read again each 2 s while this view shows and the page is visible.
  useEffect(() => {
    void loadNow(repoId);
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible') void loadNow(repoId);
    }, 2000);
    return () => window.clearInterval(timer);
  }, [repoId]);
  if (!now) return <Waiting activity="reading" text="Gauge looks at the processes…" />;
  const rows = now.rows;
  const total = (key: keyof NowRow) =>
    rows.reduce((n, r) => n + (typeof r[key] === 'number' ? (r[key] as number) : 0), 0);
  return (
    <div className="rumi-gauge-now" data-testid="gauge-now">
      <div className="rumi-gauge-totals">
        <Total
          title="Processes"
          value={String(total('processes'))}
          sub={`${rows.length} started by Moss`}
        />
        <Total title="Threads" value={String(total('threads'))} sub="all processes" />
        <Total
          title="CPU"
          value={`${Math.round(total('cpuPercent'))}%`}
          sub={`of one core · ${now.machine.cores} cores`}
        />
        <Total
          title="Memory"
          value={size(total('rssMb'))}
          sub={`of ${now.machine.memoryGb} GB on ${now.machine.label}`}
        />
      </div>
      <Card title="Now on this computer" glyph="pulse" testId="gauge-now-table">
        {rows.length === 0 ? (
          <p className="rumi-gauge-quiet">
            Moss started no process for this repo now. Run it in a terminal, a task, a debug run or
            a kernel: its numbers show here.
          </p>
        ) : (
          <table className="rumi-gauge-table">
            <thead>
              <tr>
                <th scope="col">Process</th>
                <th scope="col">Threads</th>
                <th scope="col">CPU</th>
                <th scope="col">Memory</th>
                <th scope="col">Open files</th>
                <th scope="col">Sockets</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr key={`${r.kind}:${r.pid}`}>
                  <td>
                    <span className="rumi-gauge-name">{r.label.split('/').pop()}</span>{' '}
                    <span className="rumi-gauge-quiet">
                      {r.name}
                      {r.processes > 1 ? ` · ${r.processes} processes` : ''}
                    </span>
                  </td>
                  <td>{r.threads ?? '—'}</td>
                  <td>{r.cpuPercent === null ? '—' : `${Math.round(r.cpuPercent)}%`}</td>
                  <td>{r.rssMb === null ? '—' : size(r.rssMb)}</td>
                  <td>{r.openFiles ?? '—'}</td>
                  <td>{r.sockets ?? '—'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </Card>
      <div className="rumi-gauge-now-low">
        <Card title="The low level" glyph="kernel">
          {now.runtime.length === 0 ? (
            <p className="rumi-gauge-quiet">
              Run a part with the watch (Run and Debug, then Watch): its event loop, garbage
              collection and requests show here.
            </p>
          ) : (
            now.runtime.map((r) => (
              <div key={r.id} className="rumi-gauge-low">
                <p className="rumi-gauge-name">{r.program}</p>
                <dl>
                  <Low
                    title="Event loop delay"
                    value={r.metrics.loopDelayMs ? `${count(r.metrics.loopDelayMs.p50)} ms` : '—'}
                    sub={r.metrics.loopDelayMs ? `p99 ${count(r.metrics.loopDelayMs.p99)} ms` : ''}
                  />
                  <Low
                    title="Event loop use"
                    value={
                      r.metrics.loopUse === null ? '—' : `${Math.round(r.metrics.loopUse * 100)}%`
                    }
                  />
                  <Low
                    title="GC"
                    value={
                      r.metrics.gcShare === null ? '—' : `${Math.round(r.metrics.gcShare * 100)}%`
                    }
                  />
                  <Low
                    title="Heap"
                    value={r.metrics.heapMb === null ? '—' : size(r.metrics.heapMb)}
                  />
                  <Low
                    title="Requests"
                    value={r.metrics.requests === null ? '—' : count(r.metrics.requests)}
                  />
                  <Low
                    title="CPU time"
                    value={r.metrics.cpuMs === null ? '—' : `${count(r.metrics.cpuMs / 1000)} s`}
                  />
                </dl>
              </div>
            ))
          )}
        </Card>
        <Card title="DB connections" glyph="database">
          {now.db.length === 0 ? (
            <p className="rumi-gauge-quiet">No open connection to a database port now.</p>
          ) : (
            <dl className="rumi-gauge-dl">
              {now.db.map((d) => (
                <Low key={d.engine} title={d.engine} value={String(d.count)} />
              ))}
            </dl>
          )}
        </Card>
      </div>
    </div>
  );
}

/**
 * "Now on this Mac" in Load: the processes that Moss started, in short, and
 * the low level. It reads them again each 5 s while Load shows.
 */
function NowMini({ repoId, label }: { repoId: string; label: string }) {
  const now = useGauge((s) => s.now[repoId]);
  useEffect(() => {
    void loadNow(repoId);
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible') void loadNow(repoId);
    }, 5000);
    return () => window.clearInterval(timer);
  }, [repoId]);
  const rows = now?.rows ?? [];
  const sumOf = (key: 'openFiles' | 'sockets') => rows.reduce((n, r) => n + (r[key] ?? 0), 0);
  const loop = now?.runtime.find((r) => r.metrics.loopDelayMs)?.metrics ?? null;
  const gc = now?.runtime.find((r) => r.metrics.gcShare !== null)?.metrics.gcShare ?? null;
  const db = now?.db.reduce((n, d) => n + d.count, 0) ?? 0;
  return (
    <Card n={2} title={`Now on ${label}`} glyph="pulse" testId="gauge-now-mini">
      {rows.length === 0 ? (
        <p className="rumi-gauge-quiet">
          Moss started no process for this repo now. Gauge measures what you run in Moss.
        </p>
      ) : (
        <table className="rumi-gauge-table is-mini">
          <thead>
            <tr>
              <th scope="col">Process</th>
              <th scope="col">Threads</th>
              <th scope="col">CPU</th>
              <th scope="col">Memory</th>
            </tr>
          </thead>
          <tbody>
            {rows.slice(0, 6).map((r) => (
              <tr key={`${r.kind}:${r.pid}`}>
                <td>
                  <span className="rumi-gauge-name">{r.label.split('/').pop()}</span>{' '}
                  <span className="rumi-gauge-quiet">{r.name}</span>
                </td>
                <td className="is-num">{r.threads ?? '—'}</td>
                <td className="is-num">
                  {r.cpuPercent === null ? '—' : `${Math.round(r.cpuPercent)}%`}
                </td>
                <td className="is-num">{r.rssMb === null ? '—' : size(r.rssMb)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <dl className="rumi-gauge-dl is-mini">
        <Low
          title="Event loop delay"
          value={loop?.loopDelayMs ? `${count(loop.loopDelayMs.p50)} ms` : '—'}
        />
        <Low title="GC" value={gc === null ? '—' : `${Math.round(gc * 100)}%`} />
        <Low title="Open files" value={rows.length ? String(sumOf('openFiles')) : '—'} />
        <Low title="Sockets" value={rows.length ? String(sumOf('sockets')) : '—'} />
        <Low title="DB connections" value={rows.length ? String(db) : '—'} />
      </dl>
    </Card>
  );
}

function Total({ title, value, sub }: { title: string; value: string; sub: string }) {
  // The unit of a value ("vCPU", "GB") is smaller than the number, so a narrow card keeps the number.
  const m = /^([\d.,]+%?)\s*(.*)$/.exec(value);
  return (
    <div className="rumi-gauge-total">
      <p className="rumi-gauge-total-title">{title}</p>
      <p className="rumi-gauge-total-value">
        {m ? (
          <>
            {m[1]}
            {m[2] ? <span className="rumi-gauge-total-unit"> {m[2]}</span> : null}
          </>
        ) : (
          value
        )}
      </p>
      <p className="rumi-gauge-total-sub">{sub}</p>
    </div>
  );
}

function Low({ title, value, sub }: { title: string; value: string; sub?: string }) {
  return (
    <div className="rumi-gauge-lowcell">
      <dt>{title}</dt>
      <dd>
        {value}
        {sub ? <span className="rumi-gauge-quiet"> {sub}</span> : null}
      </dd>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Load

function LoadView({ repoId }: { repoId: string }) {
  const entry = useGauge((s) => s.load[repoId]);
  const loading = useGauge((s) => s.loadLoading[repoId] === true);
  const { code } = useCodeRead(repoId);
  useEffect(() => {
    void loadPlan(repoId);
  }, [repoId]);
  if (!entry)
    return (
      <Waiting
        activity="thinking"
        text={loading ? 'Gauge makes the estimate…' : 'Gauge waits for the code…'}
      />
    );
  const { plan, measured, machine } = entry;
  return (
    <div className="rumi-gauge-load" data-testid="gauge-load">
      <div className="rumi-gauge-col">
        <UsersCard repoId={repoId} />
        <MeasuredCard measured={measured} plan={plan} machineLabel={machine.label} />
        <NowMini repoId={repoId} label={machine.label} />
      </div>
      <div className="rumi-gauge-col is-wide">
        <div className="rumi-gauge-totals">
          <Total title="At the peak" value={count(plan.peakRps)} sub="requests a second" />
          <Total
            title="Compute"
            value={`${count(plan.vcpu)} vCPU`}
            sub={`with ${Math.round(plan.inputs.headroom * 100)}% headroom`}
          />
          <Total title="Memory" value={size(plan.memoryGb * 1024)} sub={memorySub(plan)} />
          <Total
            title="Storage, 1 year"
            value={size(plan.storageGbYear * 1024)}
            sub={storageSub(plan)}
          />
        </div>
        <PartsCard plan={plan} code={code} />
        {plan.warnings.map((w) => (
          <p key={w} className="rumi-gauge-warning" role="note">
            <Glyph name="problems" size={14} />
            <span>{w}</span>
          </p>
        ))}
        <GrowthCard repoId={repoId} plan={plan} />
      </div>
      <div className="rumi-gauge-col">
        <CloudsCard repoId={repoId} plan={plan} code={code} />
      </div>
    </div>
  );
}

function memorySub(plan: LoadPlan): string {
  const apps = plan.parts.reduce((n, p) => n + (p.replicas * p.memoryMb) / 1024, 0);
  const data = plan.data.reduce((n, d) => n + d.memoryGb, 0);
  return `apps ${size(apps * 1024)} · data ${size(data * 1024)}`;
}

function storageSub(plan: LoadPlan): string {
  const names = plan.data
    .filter((d) => d.storageGbYear > 0)
    .map((d) => ENGINE_NAME[d.engine] ?? d.engine);
  return names.length ? `${names.join(', ')}, with indexes` : 'no database in the code';
}

/** A number field of the inputs: a percent, or a plain number with its unit. */
function InputRow({
  repoId,
  label,
  field,
  percent = false,
  unit,
  max,
}: {
  repoId: string;
  label: string;
  field: keyof LoadInputs;
  percent?: boolean;
  unit?: string;
  max: number;
}) {
  const value = useGauge((s) => inputsOf(repoId, s)[field]);
  const shown = percent ? Math.round(value * 1000) / 10 : value;
  const [text, setText] = useState(String(shown));
  useEffect(() => setText(String(shown)), [shown]);
  const commit = () => {
    const n = Number(text.replace(/[,\s%]/g, ''));
    if (!Number.isFinite(n) || n < 0) {
      setText(String(shown));
      return;
    }
    const v = Math.min(max, percent ? n / 100 : n);
    setInput(repoId, field, v);
  };
  const id = `gauge-in-${field}`;
  return (
    <div className="rumi-gauge-input">
      <label htmlFor={id}>{label}</label>
      <span className="rumi-gauge-input-box">
        <input
          id={id}
          inputMode="decimal"
          value={text}
          onChange={(e) => setText(e.target.value)}
          onBlur={commit}
          onKeyDown={(e) => {
            if (e.key === 'Enter') commit();
          }}
          data-testid={id}
        />
        {percent ? <span>%</span> : unit ? <span>{unit}</span> : null}
      </span>
    </div>
  );
}

function UsersCard({ repoId }: { repoId: string }) {
  const n = useGauge((s) => inputsOf(repoId, s).users);
  const custom = useGauge((s) => s.inputs[repoId] !== undefined);
  const [text, setText] = useState(users(n));
  const [editing, setEditing] = useState(false);
  useEffect(() => {
    if (!editing) setText(users(n));
  }, [n, editing]);
  const commit = () => {
    setEditing(false);
    const v = Number(text.replace(/[,\s]/g, ''));
    if (Number.isFinite(v) && v >= 1)
      setInput(repoId, 'users', Math.min(10_000_000_000, Math.round(v)));
    else setText(users(n));
  };
  return (
    <Card n={1} title="Expected users" testId="gauge-users">
      <div className="rumi-gauge-users">
        <input
          className="rumi-gauge-users-input"
          aria-label="Expected users"
          inputMode="numeric"
          value={text}
          onFocus={() => setEditing(true)}
          onChange={(e) => setText(e.target.value)}
          onBlur={commit}
          onKeyDown={(e) => {
            if (e.key === 'Enter') (e.target as HTMLInputElement).blur();
          }}
          data-testid="gauge-users-input"
        />
        <span className="rumi-gauge-users-unit">users</span>
      </div>
      <input
        type="range"
        className="rumi-gauge-slider"
        min={0}
        max={1000}
        step={1}
        value={Math.round(usersToSlider(n) * 1000)}
        onChange={(e) => setInput(repoId, 'users', sliderToUsers(Number(e.target.value) / 1000))}
        aria-label="Expected users, from 100 to 100 million"
        aria-valuetext={`${users(n)} users`}
        data-testid="gauge-users-slider"
      />
      <div className="rumi-gauge-ticks" aria-hidden>
        <span>100</span>
        <span>10k</span>
        <span>1M</span>
        <span>100M</span>
      </div>
      <div className="rumi-gauge-inputs">
        <InputRow repoId={repoId} label="Online at the peak" field="onlineAtPeak" percent max={1} />
        <InputRow
          repoId={repoId}
          label="Requests per user a minute"
          field="requestsPerUserMinute"
          max={100_000}
        />
        <InputRow
          repoId={repoId}
          label="Data per user a month"
          field="dataPerUserMonthKb"
          unit="KB"
          max={100_000_000}
        />
        <InputRow repoId={repoId} label="Growth a month" field="growthPerMonth" percent max={10} />
        <InputRow repoId={repoId} label="Headroom" field="headroom" percent max={10} />
      </div>
      {custom ? (
        <button type="button" className="rumi-moss-link" onClick={() => resetInputs(repoId)}>
          Use the starting values again
        </button>
      ) : null}
    </Card>
  );
}

function MeasuredCard({
  measured,
  plan,
  machineLabel,
}: {
  measured: Array<{
    partId: string;
    cpuMsPerRequest: number | null;
    restMb: number | null;
    threads: number | null;
    how: string;
  }>;
  plan: LoadPlan;
  machineLabel: string;
}) {
  return (
    <div
      className={`rumi-gauge-measured ${measured.length ? 'is-on' : ''}`}
      data-testid="gauge-measured"
    >
      {measured.length === 0 ? (
        <p>
          <strong>Nothing measured yet.</strong> Run a part of the repo with the watch (Run and
          Debug, then Watch) while it gets requests: Gauge then uses its real numbers instead of the
          assumed ones.
        </p>
      ) : (
        measured.map((m) => (
          <p key={m.partId}>
            <strong>Measured on {machineLabel}</strong> ({m.how}): the {m.partId} used{' '}
            {m.cpuMsPerRequest !== null ? (
              <>
                <strong>{count(m.cpuMsPerRequest)} ms of CPU</strong> for each request,{' '}
              </>
            ) : null}
            {m.threads !== null ? (
              <>
                <strong>{m.threads} threads</strong>,{' '}
              </>
            ) : null}
            {m.restMb !== null ? <>and {size(m.restMb)} at rest.</> : null}
          </p>
        ))
      )}
      <p className="rumi-gauge-quiet">
        {machineLabel[0]?.toUpperCase()}
        {machineLabel.slice(1)} serves about {users(plan.local.users)} users at the same time.
      </p>
    </div>
  );
}

function PartsCard({ plan, code }: { plan: LoadPlan; code: GaugeCode | null }) {
  const partOf = (id: string) => code?.parts.find((p) => p.id === id);
  return (
    <Card n={4} title="Each part" glyph="layers" testId="gauge-parts">
      <table className="rumi-gauge-table is-parts">
        <thead>
          <tr>
            <th scope="col">Part</th>
            <th scope="col">Load</th>
            <th scope="col">vCPU</th>
            <th scope="col">Memory</th>
            <th scope="col">At the peak</th>
          </tr>
        </thead>
        <tbody>
          {plan.parts.map((p) => {
            const part = partOf(p.partId);
            const web = p.kind === 'web' && p.rps === 0;
            return (
              <tr key={p.partId}>
                <td>
                  <span className={`rumi-gauge-part-icon is-${p.kind}`} aria-hidden>
                    <Glyph name={PART_GLYPH[p.kind] ?? 'cube'} size={13} />
                  </span>
                  <span className="rumi-gauge-part">
                    <span className="rumi-gauge-name">{part?.name ?? p.partId}</span>
                    <span className="rumi-gauge-quiet">
                      {part?.runtime ?? ''}
                      {part?.entry ? ` · ${part.entry}` : web ? ' · static' : ''}
                    </span>
                  </span>
                </td>
                <td className="is-num">{web ? 'CDN' : `${count(p.rps)}/s`}</td>
                <td className="is-num">{web ? '—' : `${p.replicas} × ${count(p.cpu)}`}</td>
                <td className="is-num">{web ? '—' : `${p.replicas} × ${size(p.memoryMb)}`}</td>
                <td>
                  <Bar value={p.load} />
                </td>
              </tr>
            );
          })}
          {plan.data.map((d) => (
            <tr key={d.engine}>
              <td>
                <span className="rumi-gauge-part-icon is-data" aria-hidden>
                  <Glyph name="database" size={13} />
                </span>
                <span className="rumi-gauge-part">
                  <span className="rumi-gauge-name">{ENGINE_NAME[d.engine] ?? d.engine}</span>
                  <span className="rumi-gauge-quiet">
                    {d.engine === 'redis' || d.maxConnections >= 10_000
                      ? `${d.connections} connections`
                      : `${d.connections} of ${d.maxConnections} connections`}
                  </span>
                </span>
              </td>
              <td className="is-num">{`${count(d.rps)}/s`}</td>
              <td className="is-num">{count(d.vcpu)}</td>
              <td className="is-num">{size(d.memoryGb * 1024)}</td>
              <td>
                <Bar value={d.maxConnections ? d.connections / d.maxConnections : 0} />
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <PoolsLine code={code} plan={plan} />
    </Card>
  );
}

function PoolsLine({ code, plan }: { code: GaugeCode | null; plan: LoadPlan }) {
  if (!code) return null;
  const threads = code.pools.filter((p) => p.unit === 'threads');
  const db = plan.data.find((d) => d.connections > 0);
  const parts: string[] = [];
  if (threads.length)
    parts.push(
      `Threads: ${threads
        .slice(0, 4)
        .map((p) => `${p.name} ${p.size ?? p.defaultSize ?? '?'}`)
        .join(', ')}.`,
    );
  if (db)
    parts.push(
      `DB connections at the peak: ${db.connections} of ${db.maxConnections} (${ENGINE_NAME[db.engine] ?? db.engine}).`,
    );
  if (!parts.length) return null;
  return <p className="rumi-gauge-foot">{parts.join(' ')}</p>;
}

/** A small bar of a share (0..1): calm until 70%, then the warn color, over 90% the error color. */
function Bar({ value }: { value: number }) {
  const v = Math.max(0, Math.min(1, value));
  const tone = v >= 0.9 ? 'is-err' : v >= 0.7 ? 'is-warn' : '';
  return (
    <>
      <span className={`rumi-gauge-bar ${tone}`} aria-hidden>
        <span className="rumi-gauge-fill" style={{ width: `${Math.max(2, v * 100)}%` }} />
      </span>
      <span className="sr-only">{Math.round(v * 100)}% at the peak</span>
    </>
  );
}

/** "How it grows": the replicas of the busiest part for 1,000 to 1,000,000 users. A drag sets the users. */
function GrowthCard({ repoId, plan }: { repoId: string; plan: LoadPlan }) {
  const svg = useRef<SVGSVGElement | null>(null);
  const W = 560;
  const H = 200;
  const PAD = { l: 28, r: 20, t: 22, b: 30 };
  const points = plan.growth.length ? plan.growth : [{ users: plan.inputs.users, replicas: 1 }];
  const minX = Math.log10(Math.max(1, Math.min(...points.map((p) => p.users))));
  const maxX = Math.log10(Math.max(...points.map((p) => p.users)) || 10);
  const maxY = Math.max(1, ...points.map((p) => p.replicas));
  const x = (u: number) =>
    PAD.l +
    ((Math.log10(Math.max(1, u)) - minX) / Math.max(0.0001, maxX - minX)) * (W - PAD.l - PAD.r);
  const y = (r: number) => H - PAD.b - (r / maxY) * (H - PAD.t - PAD.b);
  const path = points
    .map((p, i) => `${i ? 'L' : 'M'}${x(p.users).toFixed(1)},${y(p.replicas).toFixed(1)}`)
    .join(' ');
  const here =
    points.find((p) => p.users === plan.inputs.users) ??
    points.reduce((a, b) =>
      Math.abs(Math.log10(b.users) - Math.log10(plan.inputs.users)) <
      Math.abs(Math.log10(a.users) - Math.log10(plan.inputs.users))
        ? b
        : a,
    );
  const busiest = [...plan.parts].sort((a, b) => b.replicas - a.replicas)[0];
  const usersAt = (clientX: number) => {
    const box = svg.current?.getBoundingClientRect();
    if (!box) return plan.inputs.users;
    const fx = ((clientX - box.left) / box.width) * W;
    const t = Math.max(0, Math.min(1, (fx - PAD.l) / (W - PAD.l - PAD.r)));
    return sliderToUsers((minX + t * (maxX - minX) - 2) / 6);
  };
  const drag = (e: ReactPointerEvent<SVGSVGElement>) => {
    if (e.buttons !== 1) return;
    setInput(repoId, 'users', usersAt(e.clientX));
  };
  return (
    <Card
      n={7}
      title="How it grows"
      glyph="chart"
      right={
        <span className="rumi-gauge-quiet">
          {busiest ? `${busiest.partId} replicas` : 'replicas'}
        </span>
      }
      testId="gauge-growth"
    >
      <input
        type="range"
        className="sr-only"
        min={0}
        max={1000}
        step={1}
        value={Math.round(usersToSlider(plan.inputs.users) * 1000)}
        onChange={(e) => setInput(repoId, 'users', sliderToUsers(Number(e.target.value) / 1000))}
        aria-label="Users in the chart of the growth"
        aria-valuetext={`${users(plan.inputs.users)} users: ${here.replicas} replicas`}
      />
      <svg
        ref={svg}
        className="rumi-gauge-growth"
        viewBox={`0 0 ${W} ${H}`}
        aria-hidden
        onPointerDown={(e) => {
          e.currentTarget.setPointerCapture(e.pointerId);
          setInput(repoId, 'users', usersAt(e.clientX));
        }}
        onPointerMove={drag}
      >
        <line className="rumi-gauge-axis" x1={PAD.l} x2={W - PAD.r} y1={H - PAD.b} y2={H - PAD.b} />
        <path className="rumi-gauge-line" d={path} />
        {points.map((p) => (
          <circle
            key={p.users}
            className="rumi-gauge-pt"
            cx={x(p.users)}
            cy={y(p.replicas)}
            r={3.2}
          />
        ))}
        <circle className="rumi-gauge-here" cx={x(here.users)} cy={y(here.replicas)} r={7} />
        <text
          className="rumi-gauge-here-label"
          x={Math.min(W - 150, Math.max(PAD.l + 60, x(here.users)))}
          y={Math.max(14, y(here.replicas) - 14)}
          textAnchor="middle"
        >
          {`${users(plan.inputs.users)} users: ${here.replicas} ${busiest?.partId ?? ''} replicas`}
        </text>
        {[1_000, 10_000, 100_000, 1_000_000].map((u) =>
          Math.log10(u) >= minX && Math.log10(u) <= maxX ? (
            <text key={u} className="rumi-gauge-tick" x={x(u)} y={H - 10} textAnchor="middle">
              {u >= 1_000_000 ? '1M users' : `${u / 1000}k users`}
            </text>
          ) : null,
        )}
      </svg>
    </Card>
  );
}

const CLOUD_NAMES: Record<Cloud | 'local', string> = {
  aws: 'AWS',
  gcp: 'GCP',
  azure: 'Azure',
  local: 'Local',
};

function CloudsCard({
  repoId,
  plan,
  code,
}: {
  repoId: string;
  plan: LoadPlan;
  code: GaugeCode | null;
}) {
  const [where, setWhere] = useState<Cloud | 'local'>('aws');
  const cloud = where === 'local' ? null : plan.clouds[where];
  const month = new Date(`${plan.pricesDate}-01T00:00:00`);
  const dated = Number.isNaN(month.getTime())
    ? plan.pricesDate
    : month.toLocaleDateString('en-US', { month: 'long', year: 'numeric' });
  return (
    <Card n={5} title="Where it runs" glyph="cube" testId="gauge-clouds">
      <div className="rumi-seg rumi-gauge-clouds" role="tablist" aria-label="Where it runs">
        {(['aws', 'gcp', 'azure', 'local'] as const).map((c) => (
          <button
            key={c}
            type="button"
            role="tab"
            aria-selected={where === c}
            onClick={() => setWhere(c)}
            data-testid={`gauge-cloud-${c}`}
          >
            {CLOUD_NAMES[c]}
          </button>
        ))}
      </div>
      {cloud ? (
        <div className="rumi-gauge-lines">
          {cloud.lines.map((l) => (
            <div key={`${l.role}:${l.type}`} className="rumi-gauge-cloudline">
              <p>
                <strong>{l.role}</strong> <span className="rumi-gauge-quiet">· {l.service}</span>
              </p>
              <p className="rumi-gauge-split">
                <span>{l.detail}</span>
                <code>
                  {l.type}
                  {l.count > 1 ? ` ×${l.count}` : ''}
                </code>
              </p>
            </div>
          ))}
        </div>
      ) : (
        <p className="rumi-gauge-local">
          {plan.local.machine.label}, {plan.local.machine.cores} cores,{' '}
          {plan.local.machine.memoryGb} GB: about{' '}
          <strong>{users(plan.local.users)} users at the same time</strong>.
        </p>
      )}
      <h4 className="rumi-gauge-sub">Side by side</h4>
      <dl className="rumi-gauge-side">
        {(['aws', 'gcp', 'azure'] as const).map((c) => (
          <div key={c}>
            <dt>{CLOUD_NAMES[c]}</dt>
            <dd>
              {plan.clouds[c].lines
                .slice(0, 2)
                .map((l) => `${l.service} · ${l.count > 1 ? `${l.count} × ` : ''}${l.type}`)
                .join(' · ')}
            </dd>
          </div>
        ))}
        <div>
          <dt>Local</dt>
          <dd>
            {plan.local.machine.label}: about {users(plan.local.users)} users at the same time
          </dd>
        </div>
      </dl>
      <h4 className="rumi-gauge-sub">About a month, at list prices</h4>
      <div className="rumi-gauge-prices">
        {(['aws', 'gcp', 'azure'] as const).map((c) => (
          <div key={c} className="rumi-gauge-price">
            <span className="rumi-gauge-price-name">{CLOUD_NAMES[c]}</span>
            <strong className="rumi-gauge-price-value">{money(plan.clouds[c].monthlyUsd)}</strong>
          </div>
        ))}
        <div className="rumi-gauge-price">
          <span className="rumi-gauge-price-name">Local</span>
          <strong className="rumi-gauge-price-value">$0</strong>
        </div>
      </div>
      <p className="rumi-gauge-foot">
        From a price table in Moss ({dated}). Gauge does not get prices from the network.
      </p>
      {code ? <AppsNote code={code} /> : null}
      <button
        type="button"
        className="rumi-moss-link"
        onClick={() => useCode.setState({ gauge: 'deploy' })}
      >
        <Glyph name="container" size={12} /> Make the deploy files for {users(plan.inputs.users)}{' '}
        users
      </button>
      <span className="sr-only">{repoId}</span>
    </Card>
  );
}

function AppsNote({ code }: { code: GaugeCode }) {
  const p = code.platforms;
  const kinds = code.parts.filter((x) => x.kind === 'web').map((x) => x.runtime);
  const have: string[] = [];
  if (p.web) have.push(`a web app${kinds.length ? ` (${kinds[0]})` : ''}`);
  if (p.ios) have.push('an iOS app');
  if (p.android) have.push('an Android app');
  if (p.desktop) have.push('a desktop app');
  const none: string[] = [];
  if (!p.ios) none.push('iOS');
  if (!p.android) none.push('Android');
  return (
    <p className="rumi-gauge-apps">
      <strong>Apps:</strong> {have.length ? have.join(', ') : 'no app'}.
      {none.length ? ` No ${none.join(' or ')} app in the repo.` : ''}
    </p>
  );
}

// ---------------------------------------------------------------------------
// Code

const RISK_GLYPH: Record<Risk['kind'], GlyphName> = {
  'blocks-event-loop': 'stop',
  'blocks-thread': 'stop',
  'lock-order': 'lock',
  'n-plus-one': 'database',
  'no-timeout': 'clock',
  'pool-edge': 'layers',
  'no-limit': 'layers',
  'unbounded-threads': 'stack',
  'reads-all-rows': 'table',
};

function CodeView({ repoId }: { repoId: string }) {
  const [all, setAll] = useState(false);
  return (
    <CodeGate repoId={repoId}>
      {(code) => {
        const order = { heavy: 0, grows: 1, ok: 2 } as const;
        const estimates = [...code.estimates].sort(
          (a, b) =>
            Math.min(order[a.timeTone], order[a.spaceTone]) -
              Math.min(order[b.timeTone], order[b.spaceTone]) ||
            a.file.localeCompare(b.file) ||
            a.line - b.line,
        );
        const shown = all ? estimates : estimates.slice(0, 30);
        return (
          <div className="rumi-gauge-code" data-testid="gauge-code">
            <Card
              n={1}
              title="Time and space, from the code"
              glyph="list"
              right={
                <span className="rumi-gauge-heads">
                  <span>Time</span>
                  <span>Space</span>
                </span>
              }
              className="is-tall"
            >
              {shown.length === 0 ? (
                <p className="rumi-gauge-quiet">
                  Gauge found no function in the code that it reads (TypeScript, JavaScript, Python,
                  Java and Go).
                </p>
              ) : (
                <ul className="rumi-gauge-estimates">
                  {shown.map((e) => (
                    <li key={`${e.file}:${e.line}:${e.name}`}>
                      <div className="rumi-gauge-split">
                        <p>
                          <strong className="rumi-gauge-code-name">{e.name}</strong>
                          {e.kind === 'class' || e.kind === 'component' ? (
                            <span className="rumi-gauge-kind">{e.kind}</span>
                          ) : null}
                          <span className="rumi-gauge-quiet"> {e.file}</span>
                        </p>
                        <span className="rumi-gauge-chips">
                          <span className={`rumi-gauge-o is-${e.timeTone}`}>{e.time}</span>
                          <span className={`rumi-gauge-o is-${e.spaceTone}`}>{e.space}</span>
                        </span>
                      </div>
                      <p className="rumi-gauge-why">
                        {sentence(e.why)}
                        {e.fix ? ` ${sentence(e.fix)}` : ''}{' '}
                        <button
                          type="button"
                          className="rumi-gauge-goto"
                          onClick={() => goTo(repoId, e.file, e.hotLine || e.line)}
                        >
                          Go to the line
                        </button>
                      </p>
                    </li>
                  ))}
                </ul>
              )}
              {estimates.length > 30 ? (
                <button type="button" className="rumi-moss-link" onClick={() => setAll(!all)}>
                  {all ? 'Show the first 30' : `Show all ${estimates.length}`}
                </button>
              ) : null}
            </Card>
            <div className="rumi-gauge-col">
              <Card n={2} title="Risks under load" glyph="problems" testId="gauge-risks">
                {code.risks.length === 0 ? (
                  <p className="rumi-gauge-quiet">Gauge found no risk under load in the code.</p>
                ) : (
                  <ul className="rumi-gauge-risks">
                    {code.risks.map((r) => (
                      <li key={`${r.kind}:${r.file}:${r.line}`} className={`is-${r.severity}`}>
                        <span className={`rumi-gauge-risk-icon is-${r.severity}`} aria-hidden>
                          <Glyph name={RISK_GLYPH[r.kind] ?? 'problems'} size={14} />
                        </span>
                        <div>
                          <p>
                            <strong>{r.title}.</strong> {r.detail}
                            {r.fix ? ` ${r.fix}` : ''}
                          </p>
                          <p className="rumi-gauge-places">
                            <button
                              type="button"
                              className="rumi-gauge-goto"
                              onClick={() => goTo(repoId, r.file, r.line)}
                            >
                              {r.file}:{r.line}
                            </button>
                            {r.other ? (
                              <button
                                type="button"
                                className="rumi-gauge-goto"
                                onClick={() =>
                                  goTo(repoId, r.other?.file ?? r.file, r.other?.line ?? 1)
                                }
                              >
                                {r.other.file}:{r.other.line}
                              </button>
                            ) : null}
                          </p>
                        </div>
                      </li>
                    ))}
                  </ul>
                )}
              </Card>
              <Card
                n={8}
                title="Threads and pools, from the code"
                glyph="stack"
                testId="gauge-pools"
              >
                {code.pools.length === 0 ? (
                  <p className="rumi-gauge-quiet">
                    Gauge found no thread pool or connection pool in the code.
                  </p>
                ) : (
                  <table className="rumi-gauge-table is-pools">
                    <tbody>
                      {code.pools.map((p) => (
                        <tr key={`${p.kind}:${p.name}:${p.file}:${p.line}`}>
                          <td>{p.name}</td>
                          <td className="is-num">
                            {p.size ?? p.defaultSize ?? '?'} {p.unit}
                            {p.size === null ? (
                              <span className="rumi-gauge-quiet"> (default)</span>
                            ) : null}
                          </td>
                          <td className="is-right">
                            {p.file ? (
                              <button
                                type="button"
                                className="rumi-gauge-goto"
                                onClick={() => goTo(repoId, p.file as string, p.line)}
                              >
                                {p.file}
                                {p.line ? `:${p.line}` : ''}
                              </button>
                            ) : (
                              <span className="rumi-gauge-quiet">the runtime</span>
                            )}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                )}
              </Card>
            </div>
            <p className="rumi-gauge-foot is-wide">
              Gauge read {code.files} files
              {code.skipped ? ` (${code.skipped} not read: too large, or too many)` : ''}. The
              numbers are estimates from the code: a test or a profile tells the real cost.
              <button
                type="button"
                className="rumi-moss-link"
                onClick={() => void loadCode(repoId, true)}
              >
                Read again
              </button>
            </p>
          </div>
        );
      }}
    </CodeGate>
  );
}

// ---------------------------------------------------------------------------
// Data

function DataPane({ repoId }: { repoId: string }) {
  const inputs = useGauge((s) => inputsOf(repoId, s));
  return (
    <CodeGate repoId={repoId}>
      {(code) => {
        const yearKb = inputs.users * inputs.dataPerUserMonthKb * 12;
        return (
          <div className="rumi-gauge-data" data-testid="gauge-data">
            <Card n={3} title="Data" glyph="database" className="is-tall">
              {code.data.length === 0 ? (
                <p className="rumi-gauge-quiet">
                  Gauge found no database, cache or queue in the code.
                </p>
              ) : (
                code.data.map((d) => {
                  const tableShare = d.tables.length ? yearKb / d.tables.length : 0;
                  return (
                    <div key={`${d.engine}:${d.file}:${d.line}`} className="rumi-gauge-store">
                      <p className="rumi-gauge-split">
                        <span>
                          <strong>{ENGINE_NAME[d.engine] ?? d.engine}</strong>{' '}
                          <span className="rumi-gauge-quiet">
                            · {d.client}
                            {d.pool !== null ? ` · pool ${d.pool}` : ''} · {d.purpose}
                          </span>
                        </span>
                        <button
                          type="button"
                          className="rumi-gauge-goto"
                          onClick={() => goTo(repoId, d.file, d.line)}
                        >
                          {d.file}
                        </button>
                      </p>
                      {d.tables.length ? (
                        <table className="rumi-gauge-table is-tables">
                          <tbody>
                            {d.tables.map((t) => (
                              <tr key={t.name}>
                                <td>
                                  <button
                                    type="button"
                                    className="rumi-gauge-goto is-plain"
                                    onClick={() => goTo(repoId, t.file, t.line)}
                                  >
                                    {t.name}
                                  </button>
                                </td>
                                <td>{t.columns.length} columns</td>
                                <td>{t.rowBytes} B a row</td>
                                <td className="is-right">
                                  ≈ {count((tableShare * 1024) / Math.max(1, t.rowBytes))} a year
                                </td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      ) : null}
                    </div>
                  );
                })
              )}
              <p className="rumi-gauge-foot">
                Rows a year: the data of your input ({inputs.dataPerUserMonthKb} KB for each user a
                month, {users(inputs.users)} users), shared by the tables.{' '}
                <Source source="assumed" />
              </p>
            </Card>
            <Card n={6} title="What this repo ships" glyph="cube" testId="gauge-ships">
              <ul className="rumi-gauge-ships">
                {code.parts.map((p) => (
                  <li key={p.id}>
                    <span className={`rumi-gauge-part-icon is-${p.kind}`} aria-hidden>
                      <Glyph name={PART_GLYPH[p.kind] ?? 'cube'} size={13} />
                    </span>
                    <p>
                      <strong>{p.name}.</strong> {p.runtime}
                      {p.dockerfile ? ' · a container' : ''}
                      {p.port ? ` · port ${p.port}` : ''}
                      {p.kind === 'worker' && p.uses.length
                        ? ` · uses ${p.uses.map((i) => ENGINE_NAME[code.data[i]?.engine ?? 'other']).join(', ')}`
                        : ''}
                    </p>
                  </li>
                ))}
                {code.data.length ? (
                  <li>
                    <span className="rumi-gauge-part-icon is-data" aria-hidden>
                      <Glyph name="database" size={13} />
                    </span>
                    <p>
                      <strong>Data.</strong>{' '}
                      {[...new Set(code.data.map((d) => ENGINE_NAME[d.engine] ?? d.engine))].join(
                        ' and ',
                      )}{' '}
                      · managed services
                    </p>
                  </li>
                ) : null}
                {!code.platforms.ios && !code.platforms.android ? (
                  <li>
                    <span className="rumi-gauge-part-icon" aria-hidden>
                      <Glyph name="cube" size={13} />
                    </span>
                    <p>
                      <strong>iOS and Android.</strong> None in this repo. An Xcode or an Android
                      Gradle project shows here.
                    </p>
                  </li>
                ) : null}
              </ul>
            </Card>
          </div>
        );
      }}
    </CodeGate>
  );
}

// ---------------------------------------------------------------------------
// Deploy

const FORMATS: ReadonlyArray<{ id: DeployFormat; title: string }> = [
  { id: 'helm', title: 'Helm' },
  { id: 'kustomize', title: 'Kustomize' },
  { id: 'terraform', title: 'Terraform' },
];

const CHECK_GLYPH: Record<string, GlyphName> = {
  secret: 'lock',
  health: 'pulse',
  dockerfile: 'container',
  port: 'flow',
  tls: 'shield',
  image: 'cube',
  migrations: 'database',
};

function DeployView({ repoId }: { repoId: string }) {
  const state = useGauge((s) => s.deploy[repoId]);
  const loading = useGauge((s) => s.deployLoading[repoId] === true);
  const format = useGauge((s) => formatOf(repoId, s));
  const cloud = useGauge((s) => cloudOf(repoId, s));
  const usersNow = useGauge((s) => inputsOf(repoId, s).users);
  const write = useAccess((s) => s.repos[repoId]?.write === true);
  const [file, setFile] = useState<string | null>(null);
  const [diff, setDiff] = useState<{ path: string; old: string } | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    void loadDeploy(repoId);
  }, [repoId]);
  const plan: DeployPlan | null = state?.plan ?? null;
  const shown =
    plan?.files.find((f) => f.path === file) ??
    plan?.files.find((f) => /values\.yaml$|main\.tf$|kustomization\.yaml$/.test(f.path)) ??
    plan?.files[0] ??
    null;
  const stateOf = (path: string) => state?.existing.find((e) => e.path === path)?.state ?? 'new';
  const changed = state?.existing.filter((e) => e.state !== 'same').length ?? 0;

  const showDiff = async () => {
    if (!shown) return;
    if (stateOf(shown.path) === 'new') {
      setDiff({ path: shown.path, old: '' });
      return;
    }
    try {
      const r = await kernel.call<{ content: string }>('fs.read', { repoId, path: shown.path });
      setDiff({ path: shown.path, old: r.content });
    } catch (e) {
      toast((e as Error).message, { tone: 'error' });
    }
  };

  return (
    <div className="rumi-gauge-deploy" data-testid="gauge-deploy">
      <Card
        n={4}
        title={`Deploy · sized for ${users(usersNow)} users`}
        glyph="container"
        className="is-tall"
        right={
          <span className="rumi-gauge-deploy-choice">
            <span className="rumi-seg" role="tablist" aria-label="Format">
              {FORMATS.map((f) => (
                <button
                  key={f.id}
                  type="button"
                  role="tab"
                  aria-selected={format === f.id}
                  onClick={() => setDeployChoice(repoId, { format: f.id })}
                  data-testid={`gauge-format-${f.id}`}
                >
                  {f.title}
                </button>
              ))}
            </span>
            <select
              className="rumi-moss-select"
              aria-label="Cloud"
              value={cloud}
              onChange={(e) => setDeployChoice(repoId, { cloud: e.target.value as Cloud })}
              data-testid="gauge-cloud-select"
            >
              <option value="aws">AWS</option>
              <option value="gcp">GCP</option>
              <option value="azure">Azure</option>
            </select>
          </span>
        }
      >
        {!plan ? (
          <Waiting
            activity="writing"
            text={loading ? 'Gauge makes the files…' : 'Gauge waits for the estimate…'}
          />
        ) : (
          <div className="rumi-gauge-files">
            <ul className="rumi-gauge-tree" aria-label="The files">
              {treeRows(plan.files.map((f) => f.path)).map((row) => {
                if (row.kind === 'dir')
                  return (
                    <li
                      key={`d:${row.path}`}
                      className="rumi-gauge-dir"
                      style={{ paddingLeft: `${8 + row.depth * 12}px` }}
                    >
                      {row.name}/
                    </li>
                  );
                const f = plan.files.find(
                  (x) => x.path === row.path,
                ) as DeployPlan['files'][number];
                const depth = row.depth;
                const st = stateOf(f.path);
                return (
                  <li key={f.path}>
                    <button
                      type="button"
                      className={`rumi-gauge-file ${shown?.path === f.path ? 'is-on' : ''}`}
                      style={{ paddingLeft: `${8 + depth * 12}px` }}
                      onClick={() => {
                        setFile(f.path);
                        setDiff(null);
                      }}
                      title={f.path}
                      data-testid={`gauge-file-${f.path.split('/').pop()}`}
                    >
                      <span className="truncate">{f.path.split('/').pop()}</span>
                      {st !== 'same' ? (
                        <span className={`rumi-gauge-filestate is-${st}`}>
                          {st === 'new' ? 'new' : 'changed'}
                        </span>
                      ) : null}
                    </button>
                  </li>
                );
              })}
            </ul>
            <div className="rumi-gauge-preview">
              {shown ? (
                <>
                  <p className="rumi-gauge-preview-path">{shown.path}</p>
                  {diff && diff.path === shown.path ? (
                    <DiffView before={diff.old} after={shown.text} />
                  ) : (
                    <pre className="rumi-gauge-pre" data-testid="gauge-file-text">
                      <Highlighted text={shown.text} />
                    </pre>
                  )}
                </>
              ) : null}
            </div>
          </div>
        )}
        <div className="rumi-gauge-actions">
          {write ? (
            <button
              type="button"
              className="rumi-moss-button is-primary"
              disabled={!plan || busy || changed === 0}
              onClick={async () => {
                setBusy(true);
                await writeDeploy(repoId);
                setBusy(false);
              }}
              data-testid="gauge-write"
            >
              {busy ? <Orb activity="writing" size={20} /> : <Glyph name="download" size={13} />}
              {changed === 0 && plan
                ? 'The repo has these files'
                : busy
                  ? 'Writing…'
                  : 'Write to the repo'}
            </button>
          ) : (
            <NeedsConsent
              repoId={repoId}
              scope="write"
              why="Writing the files of a plan changes the repo."
            />
          )}
          <button
            type="button"
            className="rumi-moss-button"
            disabled={!shown}
            onClick={() => (diff ? setDiff(null) : void showDiff())}
            data-testid="gauge-diff"
          >
            <Glyph name="compare" size={13} /> {diff ? 'Show the file' : 'Show the diff'}
          </button>
          <button
            type="button"
            className="rumi-moss-button"
            disabled={!shown}
            onClick={() => {
              if (!shown) return;
              void navigator.clipboard.writeText(shown.text).then(
                () => toast(`Copied ${shown.path.split('/').pop()}.`),
                () => toast('Moss could not copy the text.', { tone: 'error' }),
              );
            }}
          >
            <Glyph name="copy" size={13} /> Copy
          </button>
        </div>
        <p className="rumi-gauge-foot">
          Moss writes the files only with your consent for changes. It never runs kubectl, helm or
          terraform, and no file holds a secret value: the files name the secrets that the cluster
          must have.
        </p>
      </Card>
      <Card n={7} title="Before you deploy" glyph="check" testId="gauge-checks">
        {!plan ? null : plan.checks.length === 0 ? (
          <p className="rumi-gauge-quiet">Gauge found nothing more that the deploy needs.</p>
        ) : (
          <ul className="rumi-gauge-checks">
            {plan.checks.map((c) => (
              <li key={`${c.kind}:${c.title}`} className={`is-${c.severity}`}>
                <span className="rumi-gauge-check-icon" aria-hidden>
                  <Glyph name={CHECK_GLYPH[c.kind] ?? 'problems'} size={14} />
                </span>
                <p>
                  {c.detail.startsWith(c.title) ? (
                    <>
                      <strong>{c.title}</strong>
                      {c.detail.slice(c.title.length)}
                    </>
                  ) : (
                    <>
                      <strong>{c.title}.</strong> {c.detail}
                    </>
                  )}
                </p>
              </li>
            ))}
          </ul>
        )}
      </Card>
    </div>
  );
}

/** A light highlight of YAML and HCL: comments, keys, strings and numbers. Text only: no HTML. */
function Highlighted({ text }: { text: string }) {
  const lines = useMemo(() => text.split('\n').slice(0, 4000), [text]);
  return (
    <>
      {lines.map((line, i) => {
        const comment = /^(\s*)(#.*)$/.exec(line);
        if (comment)
          return (
            // biome-ignore lint/suspicious/noArrayIndexKey: the lines of a file keep their order
            <span key={i} className="rumi-gauge-hl-line">
              {comment[1]}
              <span className="rumi-gauge-hl-comment">{comment[2]}</span>
              {'\n'}
            </span>
          );
        const key = /^(\s*-?\s*)([A-Za-z0-9_."/-]+)(\s*[:=])(.*)$/.exec(line);
        if (key) {
          const value = key[4] ?? '';
          const tone = /^\s*["'].*["']\s*$/.test(value)
            ? 'string'
            : /^\s*-?\d+(\.\d+)?\s*$/.test(value)
              ? 'number'
              : /^\s*(true|false|null)\s*$/.test(value)
                ? 'literal'
                : 'value';
          return (
            // biome-ignore lint/suspicious/noArrayIndexKey: the lines of a file keep their order
            <span key={i} className="rumi-gauge-hl-line">
              {key[1]}
              <span className="rumi-gauge-hl-key">{key[2]}</span>
              {key[3]}
              <span className={`rumi-gauge-hl-${tone}`}>{value}</span>
              {'\n'}
            </span>
          );
        }
        return (
          // biome-ignore lint/suspicious/noArrayIndexKey: the lines of a file keep their order
          <span key={i} className="rumi-gauge-hl-line">
            {line}
            {'\n'}
          </span>
        );
      })}
    </>
  );
}

function DiffView({ before, after }: { before: string; after: string }) {
  const rows = useMemo(() => {
    const d = lineDiff(before, after);
    const removed = new Set(d.removed);
    const added = new Set(d.added);
    const a = before ? before.split('\n') : [];
    const b = after.split('\n');
    const out: Array<{ kind: 'same' | 'add' | 'del'; text: string }> = [];
    let i = 0;
    let j = 0;
    while (i < a.length || j < b.length) {
      if (i < a.length && removed.has(i + 1)) out.push({ kind: 'del', text: a[i++] as string });
      else if (j < b.length && added.has(j + 1)) out.push({ kind: 'add', text: b[j++] as string });
      else {
        out.push({ kind: 'same', text: b[j] ?? a[i] ?? '' });
        i++;
        j++;
      }
    }
    return out.slice(0, 6000);
  }, [before, after]);
  const changes = rows.filter((r) => r.kind !== 'same').length;
  return (
    <pre className="rumi-gauge-pre is-diff" data-testid="gauge-diff-view">
      {changes === 0 ? (
        <span className="rumi-gauge-quiet">The file in the repo is the same.</span>
      ) : null}
      {rows.map((r, n) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: the rows of a diff keep their order
        <span key={n} className={`rumi-gauge-diff is-${r.kind}`}>
          {r.kind === 'add' ? '+ ' : r.kind === 'del' ? '− ' : '  '}
          {r.text}
          {'\n'}
        </span>
      ))}
    </pre>
  );
}
