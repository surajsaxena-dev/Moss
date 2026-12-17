/**
 * The local cloud: copies of the cloud services that the code calls, running
 * on this Mac in Docker. It opens from step 5 or from the bottom bar.
 *
 * It shows what the code calls, four cards (AWS, Azure, Google Cloud, Oracle
 * Cloud), the path of a request, the files that Moss writes with each line in
 * plain words, Start and Stop, the state, and the console of the emulator.
 * The toggle for services that run their own containers is off; turning it on
 * gives the local cloud control of Docker, and Moss asks again before it starts.
 */

import { useEffect, useRef } from 'react';
import { useAccess } from '../../kernel/access.ts';
import { Metal, Orb, Wait } from '../../ui/fx/index.ts';
import { useDialogFocus } from '../focus.ts';
import { useSheetKeys } from '../Guard.tsx';
import {
  COMPOSE_PATH,
  calledClouds,
  callsOf,
  cannotStart,
  cardState,
  confirmDocker,
  dropAsking,
  hasComposeFile,
  heavyWords,
  learnOf,
  loadCloud,
  loadFiles,
  openConsole,
  PROVIDERS,
  providerDef,
  refreshStatus,
  sampleCompose,
  setFront,
  setHeavy,
  startCloud,
  statusOf,
  stopCloud,
  useCloud,
} from './cloud.ts';
import type { CloudId, ProposedFile } from './contract.ts';
import { type CardAction, HelperCard } from './Helper.tsx';
import { Scroll } from './Scroll.tsx';
import { useGustoView } from './view.ts';

/** How often the state of the emulators is read: faster while one starts or stops. */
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

export function CloudRoom({
  repoId,
  stepNumber,
  stepName,
  onAct,
  onAsk,
  onReview,
  busy,
  onOpenStep,
}: {
  repoId: string;
  stepNumber: number;
  stepName: string;
  /** An action of the assistant card: "setup", "teach" or "example". */
  onAct: (id: string, cloud: CloudId) => void;
  onAsk: (text: string, cloud: CloudId) => void;
  onReview: (files: ProposedFile[]) => void;
  busy: string | null;
  /** Review the files of the engine in the preview (the files of `cloud.files`). */
  onOpenStep: () => void;
}) {
  useCloudData(repoId);
  const entry = useCloud((s) => s.byRepo[repoId]);
  const asking = useCloud((s) => s.asking[repoId] ?? null);
  const heavy = useCloud((s) => s.heavy[repoId] === true);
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
  const why = cannotStart(repoId);
  // Google Cloud and Oracle Cloud have no web console yet: the button says so, in one line.
  const noConsoleHere = status?.hasConsole === false;
  const noConsole = `${def.name} has no web console yet.`;

  const actions: CardAction[] =
    myCalls.length > 0
      ? [
          { id: 'setup', name: 'Write the setup script', primary: true, engine: false },
          { id: 'teach', name: `Teach me ${def.name}`, primary: false, engine: false },
        ]
      : [
          { id: 'example', name: def.teach.action, primary: true, engine: false },
          { id: 'teach', name: `Teach me ${def.name}`, primary: false, engine: false },
        ];
  const services = [...new Set(myCalls.map((c) => c.svc))];
  const intro =
    myCalls.length > 0
      ? {
          title: `Your code calls ${services.join(' and ')}.`,
          text: `${myCalls.map((c) => c.from).join(' and ')} send${myCalls.length === 1 ? 's' : ''} requests to ${def.name}. I can write a short script that makes the resources it expects each time the local cloud starts.`,
        }
      : { title: def.teach.title, text: def.teach.text };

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
          Copies of the cloud services that your code calls, running on this Mac in Docker. Your
          code sends its requests to this Mac and not to the cloud. Nothing leaves your Mac, and no
          account is needed.
        </p>
      </header>

      <div className="lp-calls" data-testid="cloud-calls">
        <span className="lp-calls-lead">Your code calls</span>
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
      </div>

      {/* biome-ignore lint/a11y/useSemanticElements: a group of cards that work as a choice */}
      <div className="lp-cards" role="group" aria-label="Clouds">
        {PROVIDERS.map((p) => {
          const st = cardState(statusOf(entry, p.id), entry?.busy[p.id]);
          return (
            <button
              key={p.id}
              type="button"
              className={`lp-card ${front === p.id ? 'is-on' : ''}`}
              aria-pressed={front === p.id}
              onClick={() => setFront(repoId, p.id)}
              data-testid={`cloud-card-${p.id}`}
              data-state={st}
            >
              <span className="lp-card-top">
                <span className="lp-card-name">{p.name}</span>
                <span
                  className={`lp-card-state is-${st === 'Running' ? 'ok' : st === 'Stopped' || st === 'Not checked' ? 'dim' : 'note'}`}
                >
                  <i aria-hidden />
                  {st}
                </span>
              </span>
              <span className="lp-card-sub">
                {p.emulator} · port {p.port}
              </span>
              <span className="lp-card-offers">{p.offers}</span>
              {called.includes(p.id) ? (
                <span className="lp-card-called">Your code calls it</span>
              ) : null}
            </button>
          );
        })}
      </div>

      <div className="lp-work">
        <section
          className="lp-panel lp-cloud-main"
          aria-label={`${def.name} on this Mac`}
          data-testid="cloud-panel"
        >
          <div className="lp-panel-head">
            <h2 className="lp-panel-title">{def.name} on this Mac</h2>
            <button
              type="button"
              className="lp-btn"
              disabled={!status?.console || !running}
              title={
                status?.hasConsole === false ? noConsole : !running ? 'Start it first.' : undefined
              }
              aria-describedby={noConsoleHere ? 'lp-no-console' : undefined}
              onClick={() => openConsole(repoId, front)}
              data-testid="cloud-console"
            >
              Open its console
            </button>
            <Metal surface="var(--hue-fill)" ink="var(--hue-ink)">
              <button
                type="button"
                className="lp-btn is-primary"
                disabled={working || (!running && why !== null)}
                title={!running && why ? why : undefined}
                onClick={() =>
                  void (running ? stopCloud(repoId, front) : startCloud(repoId, front))
                }
                data-testid="cloud-toggle"
              >
                {state === 'Starting' || state === 'Stopping' ? (
                  <Orb activity="running" size={20} />
                ) : null}
                {state === 'Starting'
                  ? 'Starting…'
                  : state === 'Stopping'
                    ? 'Stopping…'
                    : running
                      ? 'Stop'
                      : 'Start'}
              </button>
            </Metal>
          </div>
          {entry?.engine && entry.engine.kind !== null && entry.engine.version === null ? (
            <p className="lp-ai-note" data-testid="cloud-engine-off">
              {entry.engine.message ?? 'Docker does not run. Start it, then look again.'}
            </p>
          ) : null}
          {noConsoleHere ? (
            <p id="lp-no-console" className="lp-ai-note" data-testid="cloud-no-console">
              {noConsole}
            </p>
          ) : null}
          {!shell ? (
            <p className="lp-ai-note">
              Starting it needs terminals for this repo, as any run does.
            </p>
          ) : null}

          <ol className="lp-route" aria-label="The path of a request" data-testid="cloud-path">
            <li>Your app</li>
            <li aria-hidden>→</li>
            <li className="is-port">localhost:{def.port}</li>
            <li aria-hidden>→</li>
            <li>{def.emulator} in Docker</li>
            <li aria-hidden>→</li>
            <li>{def.copies}</li>
          </ol>

          {entry?.problem ? (
            <div className="lp-problem" role="alert" data-testid="cloud-problem">
              <p>{entry.problem}</p>
              {entry.log ? <pre className="lp-out">{entry.log}</pre> : null}
            </div>
          ) : null}

          <div className="lp-write">
            <div className="lp-write-head">
              <h3 className="lp-h3">What Moss writes in the repo</h3>
              <button
                type="button"
                className="lp-btn"
                disabled={files === null || files.length === 0}
                onClick={() => files && onReview(files)}
                data-testid="cloud-write"
              >
                {hasComposeFile(repoId) ? 'Review the files' : 'Write these files'}
              </button>
            </div>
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
          </div>

          <div className="lp-learn">
            <h3 className="lp-h3">Each line, in plain words</h3>
            <ul>
              {learnOf(files, front).map((l) => (
                <li key={l}>{l}</li>
              ))}
            </ul>
          </div>

          <label className={`lp-heavy ${heavy ? 'is-on' : ''}`} data-testid="cloud-heavy-label">
            <input
              type="checkbox"
              checked={heavy}
              onChange={(e) => setHeavy(repoId, e.target.checked)}
              data-testid="cloud-heavy"
            />
            <span>
              <b>Services that run their own containers: {def.heavy}</b>
              <span className="lp-heavy-words">{heavyWords(heavy)}</span>
            </span>
          </label>
        </section>

        <HelperCard
          repoId={repoId}
          where="cloud"
          title="Assistant · local cloud"
          label="The assistant for the local cloud"
          field="Ask about the local cloud"
          intro={intro}
          actions={actions}
          busy={busy}
          onAct={(a) => onAct(a.id, front)}
          onAsk={(t) => onAsk(t, front)}
          onReview={onReview}
        >
          <div className="lp-safe">
            <span className="lp-safe-h">Safe by default</span>
            <span>The image has a fixed version, never "latest".</span>
            <span>
              The port opens on 127.0.0.1 only: other computers on your network cannot reach it.
            </span>
            <span>Starting it needs terminals for this repo, as any run does.</span>
          </div>
        </HelperCard>
      </div>
      {asking ? <AskDocker repoId={repoId} name={providerDef(asking).name} /> : null}
    </div>
  );
}
