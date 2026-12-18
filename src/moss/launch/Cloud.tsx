/**
 * The local cloud: copies of the cloud services that the code calls, running on this Mac in
 * Docker. It opens from step 5 or from the bottom bar.
 *
 * One panel deploys it: the cloud (AWS, Azure, Google Cloud, Oracle Cloud), the path of a request
 * as a picture (your app, the port on this Mac, the local copy and its services, lit while it
 * runs), the six steps of a deploy with their state, and one button: Deploy locally. A deploy
 * reads the code, shows the files for review (nothing is written before Save), checks Docker,
 * starts the local copy, waits until it answers and makes the resources that the code needs.
 * Those resources (buckets, queues, tables ...) are listed with how sure Moss is of each one and
 * the file that names it; the assistant can check them. The files, each line in plain words and the
 * services that run their own containers fold below. The assistant's actions sit in the panel:
 * each one opens the assistant pane with the local cloud attached, and the assistant can do the
 * whole setup there, with a review of each change and each command.
 */

import { useEffect, useRef, useState } from 'react';
import { useAccess } from '../../kernel/access.ts';
import { Metal, Orb, Wait } from '../../ui/fx/index.ts';
import { Glyph } from '../../ui/icons.tsx';
import { useDialogFocus } from '../focus.ts';
import { useSheetKeys } from '../Guard.tsx';
import { actOnCloud, askAboutCloud, type StepAsk } from './actions.ts';
import {
  COMPOSE_PATH,
  calledClouds,
  callsOf,
  cardState,
  clearDeploy,
  confirmDocker,
  DEPLOY_STEPS,
  type DeployStep,
  deployLocal,
  dropAsking,
  hasComposeFile,
  heavyWords,
  learnOf,
  loadCloud,
  loadFiles,
  makeResources,
  marksOf,
  openConsole,
  PROVIDERS,
  type ProviderDef,
  providerDef,
  refreshStatus,
  resourcesOf,
  type StepMark,
  sampleCompose,
  setFront,
  setHeavy,
  statusOf,
  stopCloud,
  useCloud,
} from './cloud.ts';
import type { Certainty, CloudId, CloudResource, MadeReport, ProposedFile } from './contract.ts';
import { Scroll } from './Scroll.tsx';
import { openInCode, useGustoView } from './view.ts';

/** How often the state of the local copies is read: faster while one starts or stops. */
const POLL_MS = 3000;
const POLL_BUSY_MS = 1000;

function useCloudData(repoId: string): void {
  const busy = useCloud((s) => Object.keys(s.byRepo[repoId]?.busy ?? {}).length > 0);
  const front = useCloud((s) => s.front[repoId]);
  const heavy = useCloud((s) => s.heavy[repoId]);
  const detected = useCloud((s) => s.byRepo[repoId]?.detect ?? null);
  useEffect(() => {
    void loadCloud(repoId);
  }, [repoId]);
  // The files that Moss would write follow what the code calls and the cloud in front.
  // biome-ignore lint/correctness/useExhaustiveDependencies: the three values are the inputs of the call
  useEffect(() => {
    if (detected !== null) void loadFiles(repoId);
  }, [repoId, detected, front, heavy]);
  useEffect(() => {
    const t = window.setInterval(
      () => void refreshStatus(repoId, true),
      busy ? POLL_BUSY_MS : POLL_MS,
    );
    return () => window.clearInterval(t);
  }, [repoId, busy]);
}

function AskDocker({ repoId, name }: { repoId: string; name: string }) {
  const box = useRef<HTMLDivElement | null>(null);
  const stay = useRef<HTMLButtonElement | null>(null);
  useDialogFocus(box, stay);
  useSheetKeys(box);
  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: a click outside the sheet closes it
    // biome-ignore lint/a11y/useKeyWithClickEvents: Escape closes it too
    <div className="rumi-dialog-back rumi-sheet-back" onClick={() => dropAsking(repoId)}>
      <div
        ref={box}
        tabIndex={-1}
        className="rumi-sheet lp-sheet is-small"
        role="alertdialog"
        aria-modal="true"
        aria-labelledby="lp-docker-title"
        aria-describedby="lp-docker-text"
        onClick={(e) => e.stopPropagation()}
        onKeyDown={(e) => {
          if (e.key === 'Escape') {
            e.preventDefault();
            e.stopPropagation();
            dropAsking(repoId);
          }
        }}
        data-testid="cloud-docker-sheet"
      >
        <header className="rumi-sheet-head">
          <div className="min-w-0 flex-1">
            <h2 id="lp-docker-title" className="rumi-sheet-title">
              Let the local cloud control Docker?
            </h2>
            <p id="lp-docker-text" className="rumi-sheet-sub">
              Starting {name} with the services that run their own containers gives it control of
              Docker on this Mac. It can start and stop containers, and nothing else.
            </p>
          </div>
        </header>
        <footer className="rumi-sheet-foot">
          <button
            ref={stay}
            type="button"
            className="lp-btn"
            onClick={() => dropAsking(repoId)}
            data-testid="cloud-docker-no"
          >
            Not now
          </button>
          <button
            type="button"
            className="lp-btn is-primary"
            onClick={() => void confirmDocker(repoId)}
            data-testid="cloud-docker-yes"
          >
            Start with Docker control
          </button>
        </footer>
      </div>
    </div>
  );
}

/** The text of a file by its name, from the files that Moss would write. */
function textOf(files: readonly ProposedFile[] | null, name: string): string | null {
  return files?.find((f) => f.path === name)?.text ?? null;
}

/** The services that a cloud offers, from the words of its card ("S3, SQS … and more"). */
function offersOf(def: ProviderDef): string[] {
  return def.offers
    .replace(/\s+and more$/, '')
    .split(/,\s*|\s+and\s+/)
    .map((x) => x.trim())
    .filter(Boolean);
}

const MARK_WORDS: Record<StepMark, string> = {
  todo: 'Not yet',
  doing: 'Now',
  done: 'Done',
  wait: 'Waits for you',
  fail: 'Stopped here',
};

/** The six steps of a deploy, each with its state in a word and a mark. */
function Pipeline({ marks }: { marks: Record<DeployStep, StepMark> }) {
  return (
    <ol className="lp-pipe" aria-label="The steps of a deploy" data-testid="cloud-steps">
      {DEPLOY_STEPS.map((st, i) => {
        const m = marks[st.id];
        return (
          <li key={st.id} className={`is-${m}`} aria-current={m === 'doing' ? 'step' : undefined}>
            <span className="lp-pipe-dot" aria-hidden>
              {m === 'doing' ? (
                <Orb activity="running" size={20} />
              ) : m === 'done' ? (
                <Glyph name="check" size={12} />
              ) : m === 'fail' ? (
                <Glyph name="close" size={12} />
              ) : (
                i + 1
              )}
            </span>
            <span className="lp-pipe-text">
              <b>{st.name}</b>
              <small>{st.does}</small>
              <em>{MARK_WORDS[m]}</em>
            </span>
          </li>
        );
      })}
    </ol>
  );
}

/**
 * The path of a request as a picture: your app, the port on this Mac, the local copy in Docker
 * and its services. The services that the code calls come first and stand out; the wires carry
 * light while the local copy runs (a still line with "reduce motion").
 */
function Topology({
  def,
  running,
  state,
  called,
  callers,
}: {
  def: ProviderDef;
  running: boolean;
  state: string;
  called: string[];
  callers: string[];
}) {
  const others = offersOf(def).filter((x) => !called.includes(x));
  const services = [...called, ...others].slice(0, 8);
  const label = `The path of a request: your app, localhost:${def.port}, ${def.emulator} in Docker, then ${services.join(', ')}.`;
  return (
    <figure
      className={`lp-topo${running ? ' is-on' : ''}`}
      aria-label={label}
      data-testid="cloud-path"
    >
      <div className="lp-topo-node is-app">
        <span className="lp-topo-ic" aria-hidden>
          <Glyph name="code" size={16} />
        </span>
        <b>Your app</b>
        <small>
          {callers.length === 0
            ? 'reads .env.local'
            : `${callers[0]}${callers.length > 1 ? ` +${callers.length - 1}` : ''}`}
        </small>
      </div>
      <span className="lp-topo-wire" aria-hidden>
        <i className="lp-topo-light" />
      </span>
      <div className="lp-topo-node is-port">
        <span className="lp-topo-ic" aria-hidden>
          <Glyph name="lock" size={16} />
        </span>
        <b className="lp-topo-port">localhost:{def.port}</b>
        <small>this Mac only</small>
      </div>
      <span className="lp-topo-wire is-late" aria-hidden>
        <i className="lp-topo-light" />
      </span>
      <div className="lp-topo-node is-cloud">
        <span className="lp-topo-ic" aria-hidden>
          <Glyph name="container" size={16} />
        </span>
        <b>{def.emulator}</b>
        <small>
          in Docker · <span className={`lp-topo-state is-${running ? 'ok' : 'dim'}`}>{state}</span>
        </small>
        <ul className="lp-topo-svcs">
          {services.map((x) => (
            <li key={x} className={called.includes(x) ? 'is-called' : undefined}>
              {x}
            </li>
          ))}
        </ul>
      </div>
      <figcaption className="lp-topo-cap">
        Your code sends its requests to this Mac, not to {def.name}. Nothing leaves your Mac and no
        account is needed.
      </figcaption>
    </figure>
  );
}

/** The addresses that the app reads, ready to copy, while the local copy runs. */
function Endpoint({ text }: { text: string }) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const t = window.setTimeout(() => setCopied(false), 1400);
    return () => window.clearTimeout(t);
  }, [copied]);
  const lines = text
    .split('\n')
    .filter((l) => l.trim() && !l.trim().startsWith('#'))
    .slice(0, 6);
  if (lines.length === 0) return null;
  return (
    <section className="lp-endpoint" aria-label="Point your app here" data-testid="cloud-endpoint">
      <header>
        <b>Point your app here</b>
        <button
          type="button"
          className="lp-btn is-ring"
          onClick={() => {
            void navigator.clipboard?.writeText(lines.join('\n'));
            setCopied(true);
          }}
        >
          <Glyph name="copy" size={14} />
          {copied ? 'Copied' : 'Copy'}
        </button>
      </header>
      <pre>{lines.join('\n')}</pre>
    </section>
  );
}

// ---- what the code needs --------------------------------------------------------------------------

/** Where Moss found a resource, in a word. */
const FROM_WORDS: Record<string, string> = {
  terraform: 'Terraform',
  cloudformation: 'CloudFormation',
  serverless: 'serverless.yml',
  cdk: 'AWS CDK',
  call: 'SDK call',
  settings: 'Settings',
  env: 'Setting the code reads',
  sdk: 'SDK in use',
};

const SURE_WORDS: Record<Certainty, string> = { sure: 'Sure', likely: 'Likely', guess: 'Guess' };

/** At most this many rows: the assistant sees the whole list. */
const MAX_NEEDS = 60;

type NeedTone = 'ok' | 'bad' | 'dim' | 'todo';

/** What a resource is now, in a word, and why. */
function needState(
  r: CloudResource,
  report: MadeReport | undefined,
): { word: string; tone: NeedTone; why: string | null } {
  if (!r.name)
    return {
      word: 'No name yet',
      tone: 'dim',
      why: `Your code uses ${r.service}, but no file names the ${r.kind}. The assistant can find it.`,
    };
  if (!r.make)
    return r.kind === 'function'
      ? {
          word: 'Deploy its code',
          tone: 'dim',
          why: 'A function runs your code: Moss does not make one from a name.',
        }
      : {
          word: "Moss can't make it",
          tone: 'dim',
          why: `Moss cannot make a ${r.service} ${r.kind} in the local cloud yet, or the name does not follow the rules of ${r.service}.`,
        };
  const m = report?.results.find(
    (x) => x.service === r.service && x.kind === r.kind && x.name === r.name,
  );
  if (m?.state === 'made') return { word: 'Ready', tone: 'ok', why: null };
  if (m?.state === 'there') return { word: 'Already there', tone: 'ok', why: null };
  if (m?.state === 'failed')
    return { word: 'Not made', tone: 'bad', why: m.message || 'The local cloud said no.' };
  return { word: 'To make', tone: 'todo', why: null };
}

function baseName(path: string): string {
  return path.slice(path.lastIndexOf('/') + 1);
}

/**
 * The resources that the code needs in the cloud in front, by service: the kind, the name, how
 * sure Moss is, where it found it (a press opens that line) and what the local cloud has now.
 */
function Needs({
  repoId,
  cloudName,
  list,
  others,
  report,
  running,
  making,
  checking,
  onMake,
  onCheck,
  onSwitch,
}: {
  repoId: string;
  cloudName: string;
  list: CloudResource[];
  /** The other clouds that the code needs resources in, with how many. */
  others: Array<{ id: CloudId; name: string; count: number }>;
  report: MadeReport | undefined;
  running: boolean;
  making: boolean;
  /** The assistant checks them now. */
  checking: boolean | 'busy';
  onMake: () => void;
  onCheck: (from: Element) => void;
  onSwitch: (id: CloudId) => void;
}) {
  const shown = list.slice(0, MAX_NEEDS);
  const groups = new Map<string, CloudResource[]>();
  for (const r of shown) groups.set(r.service, [...(groups.get(r.service) ?? []), r]);
  const makeable = list.filter((r) => r.make).length;
  const done = report
    ? [
        report.made ? `${report.made} made` : '',
        report.there ? `${report.there} already there` : '',
        report.failed ? `${report.failed} not made` : '',
      ]
        .filter(Boolean)
        .join(' · ') || 'Nothing to make'
    : null;
  const why = !running
    ? 'Deploy it first: Moss makes them in the running local cloud.'
    : makeable === 0
      ? 'Nothing here has a name that Moss can make.'
      : undefined;
  return (
    <section className="lp-needs" aria-labelledby="lp-needs-title" data-testid="cloud-needs">
      <header className="lp-needs-head">
        <h2 id="lp-needs-title" className="lp-needs-title">
          What your code needs
        </h2>
        <p className="lp-needs-sub">
          {list.length === 0
            ? `Moss found no resource for ${cloudName} in the code.`
            : `${list.length} resource${list.length === 1 ? '' : 's'} in ${cloudName}, read from the infrastructure code, the SDK calls and the settings.`}
        </p>
        <p className="lp-needs-key">
          <span className="lp-need-sure is-sure">Sure</span> named in infrastructure code or a call
          <span className="lp-need-sure is-likely">Likely</span> a setting or a default
          <span className="lp-need-sure is-guess">Guess</span> made from a sign: check it
        </p>
      </header>
      {[...groups].map(([service, rows]) => (
        <div key={service} className="lp-needs-group">
          <h3 className="lp-needs-svc">{service}</h3>
          <ul className="lp-needs-list">
            {rows.map((r) => {
              const st = needState(r, report);
              const at = r.line ? `:${r.line}` : '';
              return (
                <li
                  key={`${r.kind}:${r.name ?? ''}:${r.file}`}
                  className="lp-need"
                  data-testid="cloud-need"
                  data-sure={r.sure}
                >
                  <span className="lp-need-kind">{r.kind}</span>
                  {r.name ? (
                    <code className="lp-need-name" title={r.env ? `Setting ${r.env}` : undefined}>
                      {r.name}
                    </code>
                  ) : (
                    <span className="lp-need-name is-none">no name found</span>
                  )}
                  <span className={`lp-need-sure is-${r.sure}`}>{SURE_WORDS[r.sure]}</span>
                  {r.file ? (
                    <button
                      type="button"
                      className="lp-need-from"
                      title={`Open ${r.file}${at}`}
                      onClick={() => openInCode(repoId, r.file, r.line)}
                    >
                      {FROM_WORDS[r.from] ?? r.from} · {baseName(r.file)}
                      {at}
                    </button>
                  ) : (
                    <span className="lp-need-from">{FROM_WORDS[r.from] ?? r.from}</span>
                  )}
                  <span className={`lp-need-state is-${st.tone}`} title={st.why ?? undefined}>
                    {st.word}
                  </span>
                  {st.tone === 'bad' && st.why ? (
                    <small className="lp-need-why">{st.why}</small>
                  ) : null}
                </li>
              );
            })}
          </ul>
        </div>
      ))}
      {list.length > shown.length ? (
        <p className="lp-ai-fine">
          {list.length - shown.length} more: the assistant sees the whole list.
        </p>
      ) : null}
      {others.map((o) => (
        <p key={o.id} className="lp-ai-note lp-needs-other">
          Your code also needs {o.count} resource{o.count === 1 ? '' : 's'} in {o.name}.{' '}
          <button type="button" className="lp-link" onClick={() => onSwitch(o.id)}>
            Show {o.name}
          </button>
        </p>
      ))}
      <div className="lp-needs-acts">
        <button
          type="button"
          className="lp-btn is-soft"
          disabled={!running || makeable === 0 || making}
          title={why}
          onClick={onMake}
          data-testid="cloud-make"
        >
          {making ? <Orb activity="running" size={20} /> : <Glyph name="play" size={14} />}
          {making ? 'Making…' : 'Make them'}
        </button>
        <button
          type="button"
          className="lp-btn"
          disabled={checking !== false}
          onClick={(e) => onCheck(e.currentTarget)}
          data-testid="cloud-act-resources"
        >
          {checking === 'busy' ? (
            <Orb activity="thinking" size={20} />
          ) : (
            <Glyph name="sparkle" size={14} />
          )}
          Check with the assistant
        </button>
        {done ? (
          <span className="lp-needs-done" role="status" data-testid="cloud-made">
            {done}
          </span>
        ) : null}
      </div>
    </section>
  );
}

export function CloudRoom({
  repoId,
  stepNumber,
  stepName,
  ask,
  onReview,
  onOpenStep,
}: {
  repoId: string;
  stepNumber: number;
  stepName: string;
  /** The path and the step of the local cloud, for the questions to the assistant. */
  ask: StepAsk;
  onReview: (files: ProposedFile[]) => void;
  /** Go to the step of the launch path that the local cloud belongs to. */
  onOpenStep: () => void;
}) {
  useCloudData(repoId);
  const entry = useCloud((s) => s.byRepo[repoId]);
  const asking = useCloud((s) => s.asking[repoId] ?? null);
  const heavy = useCloud((s) => s.heavy[repoId] === true);
  const run = useCloud((s) => s.deploy[repoId] ?? null);
  // The two folds open by what Moss knows (no files yet, the heavy choice on) until you open or
  // close one yourself; then each one stays as you left it.
  const [filesOpen, setFilesOpen] = useState<boolean | null>(null);
  const [advOpen, setAdvOpen] = useState<boolean | null>(null);
  const front = useCloud(
    (s) => s.front[repoId] ?? calledClouds(s.byRepo[repoId]?.detect ?? [])[0] ?? 'aws',
  );
  const shell = useAccess((s) => s.repos[repoId]?.shell === true);
  const def = providerDef(front);
  const status = statusOf(entry, front);
  const state = cardState(status, entry?.busy[front]);
  const calls = callsOf(entry?.detect ?? []);
  const called = calledClouds(entry?.detect ?? []);
  const myCalls = calls.filter((c) => c.provider === front);
  const files = entry?.files ?? null;
  const compose =
    textOf(files, COMPOSE_PATH) ?? sampleCompose(def, status) ?? 'Moss reads the local cloud…';
  const env = textOf(files, '.env.local') ?? def.env;
  const sample = files === null;
  const running = state === 'Running';
  const working = state === 'Starting' || state === 'Stopping';
  const deploying = run?.busy === true;
  const marks = run?.marks ?? marksOf(entry, front);
  const engineOff = entry?.engine && entry.engine.kind !== null && entry.engine.version === null;
  // Google Cloud and Oracle Cloud have no web console yet: the button says so, in one line.
  const noConsoleHere = status?.hasConsole === false;
  const noConsole = `${def.name} has no web console yet.`;
  const services = [...new Set(myCalls.map((c) => c.svc))];
  const callers = [...new Set(myCalls.map((c) => c.from))];
  const needs = resourcesOf(entry, front);
  const otherNeeds = PROVIDERS.filter((p) => p.id !== front)
    .map((p) => ({ id: p.id, name: p.name, count: resourcesOf(entry, p.id).length }))
    .filter((o) => o.count > 0);
  // With nothing that the code calls or needs, the list would only say so: it is left out.
  const showNeeds =
    entry?.resources != null && (needs.length > 0 || otherNeeds.length > 0 || myCalls.length > 0);

  const [busy, setBusy] = useState<string | null>(null);
  // The resources have their own check, in the list of what the code needs.
  const actions: Array<{ id: string; name: string; primary: boolean }> = [
    { id: 'auto', name: 'Set it up for me', primary: true },
    ...(myCalls.length > 0 ? [] : [{ id: 'example', name: def.teach.action, primary: false }]),
    { id: 'teach', name: `Teach me ${def.name}`, primary: false },
  ];
  const act = (id: string, from: Element) => {
    setBusy(id);
    void actOnCloud(ask, id, front, from).finally(() => setBusy(null));
  };
  const intro =
    myCalls.length > 0
      ? `The assistant can do the whole setup: write the files, start ${def.emulator} and make the resources that ${callers.join(' and ')} expect${callers.length === 1 ? 's' : ''}. You review each change and each command.`
      : `${def.teach.text} The assistant can also set up ${def.emulator} for you, with a review of each change and each command.`;

  const primary =
    running || state === 'Stopping' ? (
      <button
        type="button"
        className="lp-btn lp-deploy-btn"
        disabled={working || deploying}
        onClick={() => {
          clearDeploy(repoId);
          void stopCloud(repoId, front);
        }}
        data-testid="cloud-toggle"
      >
        {state === 'Stopping' ? (
          <Orb activity="running" size={20} />
        ) : (
          <Glyph name="stop" size={14} />
        )}
        {state === 'Stopping' ? 'Stopping…' : 'Stop'}
      </button>
    ) : (
      <Metal surface="var(--hue-fill)" ink="var(--hue-ink)">
        <button
          type="button"
          className="lp-btn is-primary lp-deploy-btn"
          disabled={working || deploying || entry?.old === true}
          onClick={() => void deployLocal(repoId, front)}
          data-testid="cloud-toggle"
        >
          {deploying || working ? (
            <Orb activity="running" size={20} />
          ) : (
            <Glyph name="play" size={14} />
          )}
          {deploying || working ? 'Deploying…' : 'Deploy locally'}
        </button>
      </Metal>
    );

  return (
    <div className="lp-cloud" data-testid="cloud-room">
      <header className="lp-cloud-head">
        <nav className="lp-crumbs" aria-label="Where you are">
          <button
            type="button"
            className="lp-link"
            onClick={() => useGustoView.getState().setView('launch')}
            data-testid="cloud-back"
          >
            Launch
          </button>
          <span aria-hidden>›</span>
          <button type="button" className="lp-link" onClick={onOpenStep}>
            {stepNumber} · {stepName}
          </button>
          <span aria-hidden>›</span>
          <span aria-current="page">Local cloud</span>
        </nav>
        <h1 className="lp-h1">Local cloud</h1>
        <p className="lp-lead">
          The cloud services that your code calls, running on this Mac in Docker. One press deploys
          them; you review every file first.
        </p>
      </header>

      <div className="lp-work lp-cloud-work">
        <section
          className="lp-panel lp-deploy"
          aria-label={`${def.name} on this Mac`}
          data-testid="cloud-panel"
        >
          {/* biome-ignore lint/a11y/useSemanticElements: a group of buttons that work as a choice */}
          <div className="lp-pick" role="group" aria-label="Cloud">
            {PROVIDERS.map((p) => {
              const st = cardState(statusOf(entry, p.id), entry?.busy[p.id]);
              return (
                <button
                  key={p.id}
                  type="button"
                  className={`lp-pick-btn${front === p.id ? ' is-on' : ''}`}
                  aria-pressed={front === p.id}
                  onClick={() => setFront(repoId, p.id)}
                  data-testid={`cloud-card-${p.id}`}
                  data-state={st}
                  title={`${p.emulator} · port ${p.port} · ${st}`}
                >
                  <i
                    className={`lp-pick-dot is-${st === 'Running' ? 'ok' : st === 'Starting' || st === 'Stopping' ? 'note' : 'dim'}`}
                    aria-hidden
                  />
                  <span className="lp-pick-name">{p.name}</span>
                  <span className="lp-pick-port">{p.port}</span>
                  {called.includes(p.id) ? (
                    <span className="lp-pick-called">in your code</span>
                  ) : null}
                </button>
              );
            })}
          </div>

          <p className="lp-calls" data-testid="cloud-calls">
            <span className="lp-calls-lead">Your code calls</span>{' '}
            {calls.length === 0 ? (
              <span className="lp-calls-none">
                {entry?.detect === null ? (
                  <Wait activity="reading">Looking at the code…</Wait>
                ) : (
                  'no cloud service that Moss knows'
                )}
              </span>
            ) : (
              calls.map((c) => (
                <span key={`${c.provider}:${c.svc}:${c.file}`} className="lp-call">
                  <b>{c.svc}</b>
                  <span>{c.from}</span>
                </span>
              ))
            )}
          </p>

          <Topology def={def} running={running} state={state} called={services} callers={callers} />

          <Pipeline marks={marks} />

          <div className="lp-deploy-acts">
            {primary}
            <button
              type="button"
              className="lp-btn"
              disabled={!status?.console || !running}
              title={noConsoleHere ? noConsole : !running ? 'Deploy it first.' : undefined}
              aria-describedby={noConsoleHere ? 'lp-no-console' : undefined}
              onClick={() => openConsole(repoId, front)}
              data-testid="cloud-console"
            >
              <Glyph name="seek" size={14} />
              Open its console
            </button>
            <button
              type="button"
              className="lp-btn"
              disabled={files === null || files.length === 0}
              onClick={() => files && onReview(files)}
              data-testid="cloud-write"
            >
              <Glyph name="file" size={14} />
              {hasComposeFile(repoId) ? 'Review the files' : 'Write these files'}
            </button>
          </div>

          {run?.note ? (
            <p
              className={`lp-deploy-note${Object.values(run.marks).includes('fail') ? ' is-bad' : ''}`}
              role={Object.values(run.marks).includes('fail') ? 'alert' : 'status'}
              data-testid="cloud-deploy-note"
            >
              {run.note}
            </p>
          ) : null}
          {engineOff ? (
            <p className="lp-ai-note" data-testid="cloud-engine-off">
              {entry?.engine?.message ?? 'Docker does not run. Start it, then look again.'}
            </p>
          ) : null}
          {noConsoleHere ? (
            <p id="lp-no-console" className="lp-ai-note" data-testid="cloud-no-console">
              {noConsole}
            </p>
          ) : null}
          {!shell ? (
            <p className="lp-ai-note">
              A deploy asks for terminals for this repo, as any run does.
            </p>
          ) : null}
          {entry?.problem ? (
            <div className="lp-problem" role="alert" data-testid="cloud-problem">
              <p>{entry.problem}</p>
              {entry.log ? <pre className="lp-out">{entry.log}</pre> : null}
            </div>
          ) : null}

          {running ? <Endpoint text={env} /> : null}

          {showNeeds ? (
            <Needs
              repoId={repoId}
              cloudName={def.name}
              list={needs}
              others={otherNeeds}
              report={running ? entry?.made[front] : undefined}
              running={running}
              making={entry?.making != null}
              checking={busy === 'resources' ? 'busy' : busy !== null}
              onMake={() =>
                void makeResources(repoId, front).then((r) => {
                  // All made after a deploy that stopped at this step: its marks are old now.
                  if (r?.failed === 0 && !useCloud.getState().deploy[repoId]?.busy)
                    clearDeploy(repoId);
                })
              }
              onCheck={(from) => act('resources', from)}
              onSwitch={(id) => setFront(repoId, id)}
            />
          ) : null}

          <section className="lp-assist is-cloud" aria-label="The assistant for the local cloud">
            <span className="lp-assist-mark" aria-hidden>
              <Glyph name="sparkle" size={13} />
            </span>
            <p className="lp-assist-text">{intro}</p>
            <div className="lp-assist-acts">
              {actions.map((a) => (
                <button
                  key={a.id}
                  type="button"
                  className={`lp-btn${a.primary ? ' is-soft' : ''}`}
                  disabled={busy !== null}
                  onClick={(e) => act(a.id, e.currentTarget)}
                  data-testid={`cloud-act-${a.id}`}
                >
                  {busy === a.id ? <Orb activity="thinking" size={20} /> : null}
                  {a.name}
                </button>
              ))}
              <button
                type="button"
                className="lp-btn"
                onClick={(e) => askAboutCloud(ask, front, e.currentTarget)}
                data-testid="cloud-ask"
              >
                Ask about the local cloud
              </button>
            </div>
          </section>

          <ul className="lp-safe" aria-label="Safe by default">
            <li>
              <Glyph name="pin" size={12} />
              Fixed image version, never "latest"
            </li>
            <li>
              <Glyph name="lock" size={12} />
              Port on 127.0.0.1 only
            </li>
            <li>
              <Glyph name="shield" size={12} />
              Your real keys are never read
            </li>
          </ul>
        </section>
      </div>

      <details
        className="lp-more"
        open={filesOpen ?? !hasComposeFile(repoId)}
        onToggle={(e) => {
          const open = e.currentTarget.open;
          if (open !== (filesOpen ?? !hasComposeFile(repoId))) setFilesOpen(open);
        }}
      >
        <summary data-testid="cloud-more-files">
          <b>The files that Moss writes</b>
          <span>{COMPOSE_PATH} and .env.local, with each line in plain words</span>
        </summary>
        <div className="lp-more-body">
          <div className="lp-boxes">
            <div className="lp-box">
              <span className="lp-box-name">{COMPOSE_PATH}</span>
              <Scroll
                className="lp-box-text is-compose"
                label={COMPOSE_PATH}
                data-testid="cloud-compose"
              >
                {compose}
              </Scroll>
            </div>
            <div className="lp-box">
              <span className="lp-box-name">.env.local</span>
              <Scroll className="lp-box-text is-env" label=".env.local" data-testid="cloud-env">
                {env}
              </Scroll>
            </div>
          </div>
          {sample ? (
            <p className="lp-ai-fine">
              This is an example. Moss writes the files for your code when it has read it.
            </p>
          ) : null}
          <div className="lp-learn">
            <h3 className="lp-h3">Each line, in plain words</h3>
            <ul>
              {learnOf(files, front).map((l) => (
                <li key={l}>{l}</li>
              ))}
            </ul>
          </div>
        </div>
      </details>

      <details
        className="lp-more"
        open={advOpen ?? heavy}
        onToggle={(e) => {
          const open = e.currentTarget.open;
          if (open !== (advOpen ?? heavy)) setAdvOpen(open);
        }}
      >
        <summary data-testid="cloud-more-advanced">
          <b>Advanced</b>
          <span>Services that run their own containers: {def.heavy}</span>
        </summary>
        <div className="lp-more-body">
          <label className={`lp-heavy ${heavy ? 'is-on' : ''}`} data-testid="cloud-heavy-label">
            <input
              type="checkbox"
              checked={heavy}
              onChange={(e) => {
                setAdvOpen(true);
                setHeavy(repoId, e.target.checked);
              }}
              data-testid="cloud-heavy"
            />
            <span>
              <b>Services that run their own containers: {def.heavy}</b>
              <span className="lp-heavy-words">{heavyWords(heavy)}</span>
            </span>
          </label>
        </div>
      </details>
      {asking ? <AskDocker repoId={repoId} name={providerDef(asking).name} /> : null}
    </div>
  );
}
