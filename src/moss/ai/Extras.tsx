/**
 * The new features of the panels: Relay (plan, write, review), Duet (one
 * question, two assistants), what leaves your Mac, the result of a proof
 * run, and one brief for every program.
 */
import { kernel } from '@engine';
import { useEffect, useState } from 'react';
import { Orb, Wait } from '../../ui/fx/index.ts';
import { ensureWrite } from '../files/actions.ts';
import { useCode } from '../store.ts';
import { ChangeCard } from './ChangeCard.tsx';
import * as k from './kernel.ts';
import {
  BRIEF_FILES,
  BUILT_IN,
  type BuiltIn,
  boundVerdict,
  briefStart,
  compareChanges,
  failuresOf,
  fmtTokens,
  fmtUsd,
  PROVIDER_NAME,
  PROVIDERS,
  type ProofBinding,
  type ProofVerdict,
  type ProviderId,
  proofVerdict,
  ROLE_NOTE,
  ROLES,
  type Role,
  reviewOf,
} from './model.ts';
import { Glint, Icon, type IconName, ModelText } from './parts.tsx';
import {
  ask,
  assistantName,
  cancelProof,
  duetTurn,
  nextLeg,
  proofBinding,
  proveChanges,
  settleDuet,
  startDuet,
  startRelay,
  stopRelay,
  useAi,
  useWaiting,
  writeAll,
} from './store.ts';

/** Relay and Duet take the assistants of Moss: an assistant of your own has no part in them yet. */
const nextProvider = (p: ProviderId): ProviderId =>
  BUILT_IN[(BUILT_IN.indexOf(p as BuiltIn) + 1) % BUILT_IN.length] as ProviderId;

// ---- Relay ----------------------------------------------------------------------------------------

const ROLE_ICON: Record<Role, 'list' | 'attach' | 'search'> = {
  plan: 'list',
  write: 'attach',
  review: 'search',
};

function Track({ roles, step }: { roles: Record<Role, ProviderId>; step: Role | 'done' | null }) {
  const at = step === null ? -1 : step === 'done' ? 3 : ROLES.indexOf(step);
  return (
    <div className="ai-track" aria-hidden>
      {ROLES.map((r, i) => (
        <div
          key={r}
          className={`ai-stn${i < at ? ' is-done' : i === at ? ' is-now' : step === null ? '' : ' is-idle'}`}
          data-hue={roles[r]}
        >
          <span className="ai-knob">
            <Icon name={i < at ? 'check' : ROLE_ICON[r]} size={20} />
          </span>
          <em>{r.toUpperCase()}</em>
          <small>{PROVIDER_NAME[roles[r]]}</small>
        </div>
      ))}
    </div>
  );
}

export function RelayView({ repoId }: { repoId: string }) {
  const relay = useAi((s) => s.relay);
  const threads = useAi((s) => s.threads);
  const [task, setTask] = useState('');
  const [roles, setRoles] = useState<Record<Role, ProviderId>>({
    plan: 'claude',
    write: 'chatgpt',
    review: 'antigravity',
  });
  const [wait, setWait] = useState(true);
  if (!relay)
    return (
      <div className="ai-body-in">
        <h2 className="ai-h2">Relay</h2>
        <textarea
          className="ai-field ai-area"
          aria-label="The task"
          placeholder="What should the relay do?"
          value={task}
          onChange={(e) => setTask(e.target.value)}
        />
        <Track roles={roles} step={null} />
        {ROLES.map((r) => (
          <div className="ai-prole" key={r}>
            <b>{r.toUpperCase()}</b>
            <span>{ROLE_NOTE[r]}</span>
            <button
              type="button"
              className="ai-src"
              data-hue={roles[r]}
              aria-label={`${r} by ${PROVIDER_NAME[roles[r]]}. Change`}
              onClick={() => setRoles({ ...roles, [r]: nextProvider(roles[r]) })}
            >
              <span className="ai-dot" />
              {PROVIDER_NAME[roles[r]]}
            </button>
          </div>
        ))}
        <div className="ai-tog">
          <div>
            <strong>Wait for me after each role</strong>
            <small>You read the plan before anything is written.</small>
          </div>
          <button
            type="button"
            className={`ai-sw${wait ? ' is-on' : ''}`}
            role="switch"
            aria-checked={wait}
            aria-label="Wait for me after each role"
            onClick={() => setWait(!wait)}
          />
        </div>
        <Glint
          tone="p"
          disabled={!task.trim()}
          onClick={() => void startRelay(repoId, task.trim(), roles, wait)}
        >
          Start the relay
        </Glint>
        <p className="ai-note">
          Each assistant needs its consent for this repo. The plan and the changes pass on as text.
          Changes still wait in Changes to write.
        </p>
      </div>
    );
  const legTurn = (r: Role) => {
    const leg = relay.legs[r];
    return leg ? (threads[leg.sessionId]?.turns.find((t) => t.id === leg.turnId) ?? null) : null;
  };
  const review = legTurn('review');
  const parsed = review && review.state !== 'running' ? reviewOf(review.text) : null;
  return (
    <div className="ai-body-in" aria-live="polite">
      <h2 className="ai-h2">Relay</h2>
      <Track roles={relay.roles} step={relay.step} />
      {ROLES.map((r) => {
        const t = legTurn(r);
        if (!t) return null;
        const cost = t.usage.costUsd;
        return (
          <section className="ai-leg" key={r} data-hue={relay.roles[r]}>
            <header>
              <span className="ai-src" data-hue={relay.roles[r]}>
                <span className="ai-dot" />
                {PROVIDER_NAME[relay.roles[r]]}
              </span>
              <em>{r.toUpperCase()}</em>
              <small>
                {t.state === 'running'
                  ? 'working'
                  : cost !== null
                    ? `≈ ${fmtUsd(cost)}`
                    : `${fmtTokens(t.usage.inputTokens + t.usage.cachedTokens + t.usage.outputTokens)} tokens`}
              </small>
            </header>
            {r === 'review' && parsed ? (
              <>
                {parsed.verdict ? (
                  <div className="ai-verdict" role="status">
                    {parsed.verdict}
                  </div>
                ) : null}
                <div className="ai-rnote">
                  {parsed.notes.map((n, i) => (
                    // biome-ignore lint/suspicious/noArrayIndexKey: the notes of one review.
                    <p key={i}>
                      <span className={`ai-sev ${n.level === 'must' ? 'is-high' : 'is-medium'}`}>
                        {n.level === 'must' ? 'MUST' : 'MAYBE'}
                      </span>
                      {n.text}
                    </p>
                  ))}
                </div>
              </>
            ) : t.text ? (
              <ModelText text={t.text} live={t.state === 'running'} />
            ) : (
              <p className="ai-note">
                <Wait activity="relay">Working…</Wait>
              </p>
            )}
            {r === 'write' && t.changes.length ? (
              <p className="ai-note">
                {t.changes.length} change{t.changes.length === 1 ? '' : 's'} wait in Changes to
                write.
              </p>
            ) : null}
          </section>
        );
      })}
      {relay.paused ? (
        <Glint tone="p" onClick={() => void nextLeg()}>
          Go on to {relay.step}
        </Glint>
      ) : null}
      {relay.step === 'done' ? (
        <div className="ai-row2">
          <Glint onClick={stopRelay}>Keep it as it is</Glint>
          <Glint tone="p" onClick={() => void nextLeg(true)}>
            Send back to Write
          </Glint>
        </div>
      ) : (
        <Glint onClick={stopRelay}>Stop the relay</Glint>
      )}
      <p className="ai-note">Nothing is written until you press Write.</p>
    </div>
  );
}

// ---- Duet -----------------------------------------------------------------------------------------

export function DuetView({ repoId }: { repoId: string }) {
  const duet = useAi((s) => s.duet);
  const ta = useAi((s) => (s.duet ? duetTurn(s, s.duet.a) : null));
  const tb = useAi((s) => (s.duet ? duetTurn(s, s.duet.b) : null));
  const [q, setQ] = useState('');
  const [pair, setPair] = useState<[ProviderId, ProviderId]>(['claude', 'chatgpt']);
  if (!duet)
    return (
      <div className="ai-body-in">
        <h2 className="ai-h2">Duet</h2>
        <textarea
          className="ai-field ai-area"
          aria-label="The question"
          placeholder="One question for two assistants"
          value={q}
          onChange={(e) => setQ(e.target.value)}
        />
        <div className="ai-row2">
          {([0, 1] as const).map((i) => (
            <button
              type="button"
              key={i}
              className="ai-src"
              data-hue={pair[i]}
              onClick={() => {
                const next: [ProviderId, ProviderId] = [...pair];
                let p = nextProvider(pair[i]);
                if (p === pair[1 - i]) p = nextProvider(p);
                next[i] = p;
                setPair(next);
              }}
            >
              <span className="ai-dot" />
              {PROVIDER_NAME[pair[i]]}
            </button>
          ))}
        </div>
        <Glint
          tone="p"
          disabled={!q.trim()}
          onClick={() => void startDuet(repoId, q.trim(), pair[0], pair[1])}
        >
          Ask both
        </Glint>
        <p className="ai-note">
          Duet sends your question and its context to both. Each repo asks for each consent first.
        </p>
      </div>
    );
  const done = ta && tb && ta.state !== 'running' && tb.state !== 'running';
  const cmp = done ? compareChanges(ta.changes, tb.changes) : null;
  const side = (t: typeof ta, p: ProviderId) => (
    <div className="ai-dcol">
      <div className="ai-dtop" data-hue={p}>
        <span className="ai-dot" />
        <span>{PROVIDER_NAME[p]}</span>
        <small>
          {t
            ? t.state === 'running'
              ? 'working'
              : t.usage.costUsd !== null
                ? `≈ ${fmtUsd(t.usage.costUsd)}`
                : ''
            : ''}
        </small>
      </div>
      <div className="ai-dbody">
        {t?.text ? (
          <ModelText text={t.text} live={t.state === 'running'} />
        ) : (
          <p className="ai-note">
            <Wait activity="duet">Working…</Wait>
          </p>
        )}
        {t?.changes.map((c) => (
          <div className="ai-mini" key={c.id}>
            {c.path} <b>+{c.added}</b> <i>−{c.removed}</i>
          </div>
        ))}
      </div>
    </div>
  );
  return (
    <div className="ai-body-in">
      <h2 className="ai-h2">Duet</h2>
      <div className="ai-plate">{duet.question}</div>
      <div className="ai-duo">
        {side(ta, duet.a.provider)}
        {side(tb, duet.b.provider)}
      </div>
      {cmp ? (
        <>
          <div className="ai-same">
            <Icon name="check" />
            {cmp.same.length} hunk{cmp.same.length === 1 ? '' : 's'} the same
            {cmp.clash.length ? ` · ${cmp.clash.length} differ` : ''}
          </div>
          <p className="ai-note">
            Only {PROVIDER_NAME[duet.a.provider]}: {cmp.onlyA.length}. Only{' '}
            {PROVIDER_NAME[duet.b.provider]}: {cmp.onlyB.length}. Moss compares the hunks itself,
            with no extra run.
          </p>
          <div className="ai-row3">
            <Glint onClick={() => void settleDuet('a')}>
              Keep {PROVIDER_NAME[duet.a.provider]}'s
            </Glint>
            <Glint onClick={() => void settleDuet('b')}>
              Keep {PROVIDER_NAME[duet.b.provider]}'s
            </Glint>
            <Glint tone="p" onClick={() => void settleDuet('both')}>
              Merge both
            </Glint>
          </div>
        </>
      ) : null}
      <button type="button" className="ai-lnk" onClick={() => useAi.setState({ duet: null })}>
        New duet
      </button>
    </div>
  );
}

// ---- what leaves your Mac -------------------------------------------------------------------------

export function OutboxView({ repoId }: { repoId: string }) {
  const provider = useAi((s) => s.provider);
  const who = useAi(assistantName);
  const selection = useAi((s) => s.selection);
  const [sent, setSent] = useState<Array<{
    at: string;
    provider: ProviderId;
    files: string[];
  }> | null>(null);
  useEffect(() => {
    void k
      .ledger(1)
      .then((r) => setSent(r.sent))
      .catch(() => setSent([]));
  }, []);
  const today = new Date().toDateString();
  const byProvider = PROVIDERS.map((p) => {
    const rows = (sent ?? []).filter(
      (r) => r.provider === p && new Date(r.at).toDateString() === today,
    );
    return { p, files: new Set(rows.flatMap((r) => r.files)).size };
  }).filter((x) => x.files > 0);
  const latest = (sent ?? []).filter((r) => r.provider === provider).slice(-1)[0];
  return (
    <div className="ai-body-in">
      <h2 className="ai-h2">What {who} sees</h2>
      <div>
        <div className="ai-ctxrow">
          <Icon name="list" />
          <span>Repo map</span>
          <em>
            <span className="ai-tag is-warm">WARM</span>
          </em>
        </div>
        {(latest?.files ?? []).slice(0, 12).map((f) => (
          <div className="ai-ctxrow" key={f}>
            <Icon name={f.startsWith('stage:') ? 'lock' : 'list'} />
            <span>{f.replace(/^stage:/, '')}</span>
            <em>
              <span className="ai-tag is-warm">SENT</span>
            </em>
          </div>
        ))}
        {selection ? (
          <div className="ai-ctxrow">
            <Icon name="search" />
            <span>selection of {selection.path}</span>
            <em>
              <span className="ai-tag is-fresh">FRESH</span>
            </em>
          </div>
        ) : null}
      </div>
      <div className="ai-shield">
        <span className="ai-ni is-i">
          <Icon name="shield" />
        </span>
        <div>
          <strong>Secret shield</strong>
          <p>
            .env files, keys and the vault are never read by Claude or Antigravity: Moss checks each
            read. Codex reads files with its own tools, so the shield is weaker for it. Values of
            the vault are masked in dropped files.
          </p>
        </div>
      </div>
      <div className="ai-out">
        <h3 className="ai-sect">SENT FROM THIS MAC TODAY · {repoId ? 'ALL REPOS' : ''}</h3>
        {sent === null ? (
          <p className="ai-note">
            <Wait activity="reading">Loading…</Wait>
          </p>
        ) : null}
        {sent !== null && byProvider.length === 0 ? <p className="ai-note">Nothing yet.</p> : null}
        {byProvider.map((x) => (
          <div className="ai-orow" key={x.p} data-hue={x.p}>
            <span className="ai-dot" />
            <span>{x.p === 'claude' ? 'Anthropic' : x.p === 'chatgpt' ? 'OpenAI' : 'Google'}</span>
            <em>
              {x.files} file{x.files === 1 ? '' : 's'}
            </em>
          </div>
        ))}
      </div>
    </div>
  );
}

// ---- proof runs -----------------------------------------------------------------------------------

const STEP_WORDS: Record<string, string> = {
  copy: 'Scratch copy made',
  apply: 'Kept hunks applied',
  run: 'Ran the command',
  serve: 'Started the dev server',
  browse: 'Opened the pages',
  clean: 'Scratch copy deleted',
};

/** The look of each verdict: only a pass has the check. */
const VERDICT_LOOK: Record<ProofVerdict['kind'], ['ai-pass' | 'ai-fail' | 'ai-held', IconName]> = {
  running: ['ai-held', 'prompt'],
  passed: ['ai-pass', 'check'],
  'no-tests': ['ai-held', 'prompt'],
  failed: ['ai-fail', 'stop'],
  stopped: ['ai-held', 'warn'],
  unknown: ['ai-held', 'warn'],
  checking: ['ai-held', 'prompt'],
  stale: ['ai-held', 'warn'],
};

/**
 * Whether a result still matches the change of now. It is checked again when the kept hunks or
 * an unsaved edit change (no result until the answer), and quietly when a file of the repo
 * changes on disk.
 */
function useBinding(repoId: string, proof: k.ProofInfo, needed: boolean): ProofBinding {
  const waiting = useWaiting(repoId);
  const skipped = useAi((s) => s.skipped);
  const dirty = useCode((s) => s.tabs.some((t) => t.repoId === repoId && t.dirty));
  const inputs = `${waiting.map((w) => `${w.change.id}:${skipped[w.change.id] ?? ''}`).join('|')}/${dirty}`;
  const receipt = proof.receipt?.base ?? null;
  const [disk, setDisk] = useState(0);
  const [binding, setBinding] = useState<ProofBinding>({ state: 'checking' });
  useEffect(() => {
    let timer = 0;
    const off = kernel.onEvent((e) => {
      if (e.event !== 'fs.changed' || (e.data as { repoId?: string }).repoId !== repoId) return;
      window.clearTimeout(timer);
      timer = window.setTimeout(() => setDisk((n) => n + 1), 400);
    });
    return () => {
      off();
      window.clearTimeout(timer);
    };
  }, [repoId]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: a new run or new inputs: no result until the check answers
  useEffect(() => setBinding({ state: 'checking' }), [proof.id, inputs, needed]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: the inputs, the files on disk and the receipt are what the check reads
  useEffect(() => {
    if (!needed) return;
    let live = true;
    void proofBinding(repoId, proof).then((b) => {
      if (live) setBinding(b);
    });
    return () => {
      live = false;
    };
  }, [repoId, proof.id, receipt, needed, inputs, disk]);
  return binding;
}

/** A stand-in before a run, so the hooks of the view run in the same order. */
const NO_PROOF = { id: '', receipt: null } as unknown as k.ProofInfo;

/** The end of the output of a run, for a result that the counts do not explain. */
const outputTail = (output: string) => output.slice(-3000).split('\n').slice(-30).join('\n').trim();

function Shot({ proofId, name, label }: { proofId: string; name: string; label: string }) {
  const [src, setSrc] = useState<string | null>(null);
  useEffect(() => {
    void k
      .proofShot(proofId, name)
      .then((s) => setSrc(`data:image/png;base64,${s.data}`))
      .catch(() => setSrc(null));
  }, [proofId, name]);
  return src ? (
    <img className="ai-shotimg" src={src} alt={`Screenshot of ${label}`} />
  ) : (
    <span className="ai-shotph" />
  );
}

export function ProofView({ repoId }: { repoId: string }) {
  const id = useAi((s) => s.proof);
  const proof = useAi((s) => (s.proof ? s.proofs[s.proof] : undefined));
  const waiting = useWaiting(repoId);
  const [command, setCommand] = useState('pnpm test');
  const [serve, setServe] = useState('');
  const [page, setPage] = useState<number | null>(null);
  const writer = waiting.find((w) => w.provider)?.provider ?? 'claude';
  const ended = proof ? proofVerdict(proof).kind : null;
  const binding = useBinding(repoId, proof ?? NO_PROOF, ended === 'passed' || ended === 'no-tests');
  if (!id || !proof)
    return (
      <div className="ai-body-in">
        <h2 className="ai-h2">Proof run</h2>
        <p className="ai-note">
          {waiting.length
            ? `Moss tries the ${waiting.length} waiting change${waiting.length === 1 ? '' : 's'} in a scratch copy and runs your command before it writes. Needs the shell consent.`
            : 'No change waits. Keep a change of an assistant first; then Moss tries it here before it writes.'}
        </p>
        <input
          className="ai-field"
          aria-label="Command"
          value={command}
          onChange={(e) => setCommand(e.target.value)}
        />
        <input
          className="ai-field"
          aria-label="Dev server command for a browser run (optional)"
          placeholder="Browser run: dev server command, e.g. pnpm dev"
          value={serve}
          onChange={(e) => setServe(e.target.value)}
        />
        <Glint
          tone="p"
          disabled={!command.trim() || waiting.length === 0}
          onClick={() =>
            void proveChanges(
              repoId,
              command.trim(),
              serve.trim() ? { serve: serve.trim(), url: 'http://127.0.0.1:5173/' } : undefined,
            )
          }
        >
          Start the proof run
        </Glint>
      </div>
    );
  const verdict = proofVerdict(proof);
  const failed = verdict.kind === 'failed';
  const fails = failed ? failuresOf(proof.output) : [];
  // A pass shows only while the run matches the change of now.
  const shown = boundVerdict(verdict, binding);
  const [tone, icon] = VERDICT_LOOK[shown.kind];
  const tail = shown.kind !== 'passed' && fails.length === 0 ? outputTail(proof.output) : '';
  const pages = proof.browser?.pages ?? [];
  const one = page !== null ? pages[page] : undefined;
  if (one)
    return (
      <div className="ai-body-in">
        <div className="ai-head-row">
          <Glint size="sm" onClick={() => setPage(null)}>
            Browser run
          </Glint>
          <strong className="ai-mono">{one.path}</strong>
        </div>
        <Shot proofId={proof.id} name={`shot-${(page ?? 0) + 1}.png`} label={one.path} />
        <p className="ai-note">
          {one.width} × {one.height} · kept for 24 hours
        </p>
        <h3 className="ai-sect">
          CONSOLE · {one.errors.length} ERROR{one.errors.length === 1 ? '' : 'S'}
        </h3>
        {one.errors.length || one.console.length ? (
          <pre className="ai-logl">{[...one.errors, ...one.console].slice(0, 20).join('\n')}</pre>
        ) : null}
        <h3 className="ai-sect">BLOCKED REQUESTS · {one.requests.length}</h3>
        {one.requests.slice(0, 20).map((r) => (
          <div className="ai-blk" key={r.url}>
            <code>{r.url}</code>
            <small>{r.reason}</small>
          </div>
        ))}
      </div>
    );
  return (
    <div className="ai-body-in" aria-live="polite" data-testid="ai-proof">
      <h2 className="ai-h2">{proof.browser ? 'Browser run' : 'Proof run'}</h2>
      <p className="ai-note">
        {proof.files} file{proof.files === 1 ? '' : 's'} in a scratch copy ·{' '}
        <code>{proof.command}</code>
      </p>
      <div className="ai-steps">
        {proof.steps.map((s) => (
          <div key={s.step} className={`ai-step is-${s.state}`}>
            {s.state === 'running' ? (
              <Orb activity="proving" size={20} />
            ) : (
              <Icon name={s.state === 'done' ? 'check' : 'stop'} size={14} />
            )}
            <span>
              {STEP_WORDS[s.step] ?? s.step}
              {s.step === 'run' && proof.exitCode !== null ? ` · exit ${proof.exitCode}` : ''}
              {s.message ? ` · ${s.message}` : ''}
            </span>
          </div>
        ))}
      </div>
      {verdict.kind === 'running' ? (
        <Glint onClick={() => void cancelProof(proof.id)}>Stop the run</Glint>
      ) : (
        <>
          <div className={tone} role="status" data-verdict={shown.kind}>
            <Icon name={icon} />
            <strong>{shown.title}</strong>
            <small>
              {proof.durationMs !== null ? `${(proof.durationMs / 1000).toFixed(1)} s` : ''}
            </small>
          </div>
          {shown.detail ? <p className="ai-note">{shown.detail}</p> : null}
          {/* The counts of a stop, of a run with no verdict and of an unconfirmed result are only a part: the detail says them. */}
          {proof.summary &&
          (shown.kind === 'passed' || shown.kind === 'failed' || shown.kind === 'no-tests') ? (
            <div className="ai-sum">
              <div className="is-ok">
                <strong>{proof.summary.passed}</strong>
                <small>passed</small>
              </div>
              <div className={proof.summary.failed ? 'is-no' : ''}>
                <strong>{proof.summary.failed}</strong>
                <small>failed</small>
              </div>
              <div>
                <strong>{proof.summary.skipped}</strong>
                <small>skipped</small>
              </div>
            </div>
          ) : null}
          {fails.map((f) => (
            <div className="ai-ftest" key={f.name}>
              <strong>{f.name}</strong>
              {f.where ? <code>{f.where}</code> : null}
              {f.detail ? <pre>{f.detail}</pre> : null}
            </div>
          ))}
          {tail ? (
            <>
              <h3 className="ai-sect">END OF THE OUTPUT</h3>
              <pre className="ai-logl">{tail}</pre>
            </>
          ) : null}
          {pages.length ? (
            <div className="ai-shots">
              {pages.map((p, i) => (
                <button type="button" className="ai-shot" key={p.path} onClick={() => setPage(i)}>
                  <Shot proofId={proof.id} name={`shot-${i + 1}.png`} label={p.path} />
                  {p.path}
                  <small>
                    {p.width} × {p.height} ·{' '}
                    <span className={`ai-cnt2${p.errors.length ? '' : ' is-z'}`}>
                      {p.errors.length} error{p.errors.length === 1 ? '' : 's'}
                    </span>
                  </small>
                </button>
              ))}
            </div>
          ) : null}
          {pages.some((p) => p.requests.length) ? (
            <div className="ai-shield">
              <span className="ai-ni is-i">
                <Icon name="shield" />
              </span>
              <div>
                <strong>{pages.reduce((a, p) => a + p.requests.length, 0)} requests blocked</strong>
                <p>The browser reached only the dev server of the copy.</p>
              </div>
            </div>
          ) : null}
          {failed ? (
            <>
              <div className="ai-row2">
                <Glint onClick={() => useAi.setState({ proof: null })}>Discard</Glint>
                <Glint
                  tone="p"
                  data-hue={writer}
                  onClick={() => {
                    useAi.setState({ provider: writer, view: 'chat' });
                    void ask(
                      repoId,
                      `The proof run failed. Fix the change.\n\n\`\`\`\n${proof.output.slice(-4000)}\n\`\`\``,
                      [],
                      writer,
                    );
                  }}
                >
                  Ask {PROVIDER_NAME[writer]} to fix
                </Glint>
              </div>
              <button
                type="button"
                className="ai-lnk"
                onClick={() => useAi.setState({ view: 'changes' })}
              >
                Write to the repo anyway
              </button>
            </>
          ) : (
            <div className="ai-row2">
              <Glint onClick={() => useAi.setState({ proof: null })}>Discard</Glint>
              {/* Only a pass leads to the write; the write keeps its own consent either way. */}
              <Glint
                tone={shown.kind === 'passed' ? 'p' : 'q'}
                onClick={() => useAi.setState({ view: 'changes' })}
              >
                Write to the repo
              </Glint>
            </div>
          )}
        </>
      )}
    </div>
  );
}

// ---- one brief for all ----------------------------------------------------------------------------

export function BriefView({ repoId }: { repoId: string }) {
  const [text, setText] = useState<string | null>(null);
  const [shas, setShas] = useState<Record<string, string | null>>({});
  const [note, setNote] = useState<string | null>(null);
  useEffect(() => {
    void Promise.all(BRIEF_FILES.map((f) => k.readText(repoId, f).catch(() => null))).then((rs) => {
      const texts: Record<string, string> = {};
      const s: Record<string, string | null> = {};
      rs.forEach((r, i) => {
        const f = BRIEF_FILES[i] as string;
        s[f] = r?.sha ?? null;
        if (r) texts[f] = r.content;
      });
      setShas(s);
      setText(briefStart(texts));
    });
  }, [repoId]);
  return (
    <div className="ai-body-in">
      <h2 className="ai-h2">One brief for all</h2>
      <p className="ai-note">
        Claude reads CLAUDE.md, Codex reads AGENTS.md, and Antigravity reads GEMINI.md. Write the
        brief once; Moss writes the same text to the three files after the write consent.
      </p>
      <textarea
        className="ai-field ai-area is-tall"
        aria-label="The brief of the repo"
        value={text ?? ''}
        disabled={text === null}
        onChange={(e) => setText(e.target.value)}
      />
      <Glint
        tone="p"
        disabled={text === null}
        onClick={async () => {
          if (!(await ensureWrite(repoId))) return;
          try {
            for (const f of BRIEF_FILES) {
              const base = shas[f];
              await k.writeText(repoId, f, text ?? '', base ?? 'create');
            }
            setNote('The three files have the brief now.');
          } catch (error) {
            setNote(k.problemOf(error).message);
          }
        }}
      >
        Write the brief
      </Glint>
      {note ? (
        <p className="ai-note" role="status">
          {note}
        </p>
      ) : null}
    </div>
  );
}

// ---- Changes to write -----------------------------------------------------------------------------

export function ChangesView({ repoId }: { repoId: string }) {
  const waiting = useWaiting(repoId);
  const skipped = useAi((s) => s.skipped);
  const kept = waiting.reduce(
    (a, w) => a + w.change.edits.length - (skipped[w.change.id]?.length ?? 0),
    0,
  );
  return (
    <div className="ai-body-in">
      <h2 className="ai-h2">Changes to write</h2>
      <p className="ai-sub">
        Every assistant adds here. Each one sees the others' changes before its next turn.
      </p>
      {waiting.length === 0 ? <p className="ai-note">Nothing waits.</p> : null}
      {waiting.map((w) => (
        <ChangeCard key={w.change.id} repoId={repoId} w={w} />
      ))}
      {waiting.length ? (
        <div className="ai-dock">
          <small>
            {kept} hunk{kept === 1 ? '' : 's'} kept ·{' '}
            {new Set(waiting.map((w) => w.change.path)).size} file
            {waiting.length === 1 ? '' : 's'} · needs the write consent
          </small>
          <div className="ai-row2">
            <Glint onClick={() => useAi.setState({ view: 'proof', proof: null })}>
              Proof run first
            </Glint>
            <Glint tone="p" onClick={() => void writeAll(repoId)} data-testid="ai-write-all">
              Write <span className="ai-cnt">{kept}</span>
            </Glint>
          </div>
        </div>
      ) : null}
    </div>
  );
}
