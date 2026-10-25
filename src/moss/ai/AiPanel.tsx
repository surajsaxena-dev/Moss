/**
 * The assistant pane (pane id "ai"): the right slot of every IDE of Moss.
 *
 * - The header is a bead rail: the open assistant is a named pill, each
 *   other one is a dot (its name on hover). It takes any number of them.
 * - A new session blooms in from the + button in the hue of the assistant.
 * - Below 900 px the pane is a sheet over the editor; below 640 px it takes
 *   the whole width. Esc closes the sheet.
 */
import { useEffect, useRef, useState } from 'react';
import { useWindowFit } from '../layout/fit.ts';
import { Accounts } from './Accounts.tsx';
import { Composer } from './Composer.tsx';
import { BriefView, ChangesView, DuetView, OutboxView, ProofView, RelayView } from './Extras.tsx';
import { PROVIDER_NAME, PROVIDERS, runningTurn, type SessionInfo } from './model.ts';
import { Glint, Icon, timeOf } from './parts.tsx';
import { SecurityView } from './Security.tsx';
import { Hello, Stream } from './Stream.tsx';
import {
  type AiView,
  answer,
  chooseProvider,
  closeAi,
  closeSession,
  listen,
  loadProviders,
  loadSessions,
  newSession,
  openSession,
  resume,
  setView,
  useAi,
  useThread,
  useWaiting,
} from './store.ts';

/** The window widths where the pane folds: a sheet below 900 px, the whole width below 640 px. */
export const AI_SHEET = 900;
export const AI_FULL = 640;

function Beads({ repoId }: { repoId: string }) {
  const provider = useAi((s) => s.provider);
  const providers = useAi((s) => s.providers);
  return (
    <div className="ai-beads" role="tablist" aria-label="Assistant">
      {PROVIDERS.map((p) => {
        const info = providers?.find((x) => x.id === p);
        const plan = info?.profiles[0]?.auth.plan;
        const on = p === provider;
        return (
          <button
            type="button"
            key={p}
            role="tab"
            aria-selected={on}
            data-hue={p}
            className={`ai-bead${on ? ' is-on' : ''}`}
            aria-label={on ? undefined : PROVIDER_NAME[p]}
            title={on ? undefined : `${PROVIDER_NAME[p]}${plan ? ` · ${plan}` : ''}`}
            data-testid={`ai-bead-${p}`}
            onClick={() => chooseProvider(p, repoId)}
          >
            <i />
            {on ? PROVIDER_NAME[p] : null}
          </button>
        );
      })}
    </div>
  );
}

function SessionsView({ repoId }: { repoId: string }) {
  const all = useAi((s) => s.sessions);
  const sessions = all.filter((x) => x.repoId === repoId);
  const current = useAi((s) => s.current);
  const [q, setQ] = useState('');
  useEffect(() => {
    void loadSessions(repoId);
  }, [repoId]);
  const today = new Date().toDateString();
  const shown = sessions
    .filter((x) => !q || x.title.toLowerCase().includes(q.toLowerCase()))
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  const groups: Array<[string, SessionInfo[]]> = [
    ['TODAY', shown.filter((x) => new Date(x.updatedAt).toDateString() === today)],
    ['EARLIER', shown.filter((x) => new Date(x.updatedAt).toDateString() !== today)],
  ];
  const isOn = (x: SessionInfo) => current[`${x.repoId}:${x.provider}`] === x.id;
  // A branch comes right under its parent.
  const ordered = (xs: SessionInfo[]) => {
    const roots = xs.filter((x) => !x.parent || !xs.some((y) => y.id === x.parent?.sessionId));
    return roots.flatMap((r) => [r, ...xs.filter((x) => x.parent?.sessionId === r.id)]);
  };
  return (
    <div className="ai-body-in">
      <div className="ai-head-row">
        <h2 className="ai-h2">Sessions</h2>
        <Glint tone="p" size="sm" onClick={() => void newSession(repoId)}>
          <Icon name="plus" size={14} />
          New
        </Glint>
      </div>
      <label className="ai-search">
        <Icon name="search" size={14} />
        <input
          aria-label="Find a session"
          placeholder="Find a session"
          value={q}
          onChange={(e) => setQ(e.target.value)}
        />
      </label>
      {groups.map(([label, xs]) =>
        xs.length ? (
          <div key={label}>
            <h3 className="ai-sect">{label}</h3>
            <div className="ai-sess2">
              {ordered(xs).map((x) => (
                <div
                  key={x.id}
                  className={`ai-srow${isOn(x) ? ' is-on' : ''}${x.parent ? ' is-br' : ''}`}
                  data-hue={x.provider}
                >
                  <button type="button" className="ai-srow-b" onClick={() => void openSession(x)}>
                    <i />
                    <strong>{x.title || 'New session'}</strong>
                    <time>{timeOf(x.updatedAt)}</time>
                    <small>
                      {x.parent ? 'Branch · ' : ''}
                      {PROVIDER_NAME[x.provider]}
                      {x.model ? ` · ${x.model}` : ''} · {x.usage.turns} turn
                      {x.usage.turns === 1 ? '' : 's'}
                      {x.usage.costUsd !== null && x.usage.costUsd > 0
                        ? ` · ≈ $${x.usage.costUsd.toFixed(2)}`
                        : ''}
                    </small>
                  </button>
                  <button
                    type="button"
                    className="ai-sx"
                    aria-label={`Close ${x.title || 'the session'}`}
                    title="Close: removes its turns"
                    onClick={() => void closeSession(x.id)}
                  >
                    <Icon name="close" size={13} />
                  </button>
                </div>
              ))}
            </div>
          </div>
        ) : null,
      )}
      {shown.length === 0 ? <p className="ai-note">No session yet.</p> : null}
      <p className="ai-note">Sessions stay sealed on this Mac. Closing one removes its turns.</p>
    </div>
  );
}

function ApprovalSheet({ repoId }: { repoId: string }) {
  const thread = useThread(repoId);
  const turn = runningTurn(thread);
  const w = turn?.waiting;
  const sheet = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    if (w?.kind === 'approval')
      sheet.current?.querySelector<HTMLButtonElement>('[data-first]')?.focus();
  }, [w]);
  if (!thread || !w || w.kind !== 'approval') return null;
  const who = PROVIDER_NAME[thread.session.provider];
  const sid = thread.session.id;
  return (
    <>
      <div className="ai-scrim is-sheet" aria-hidden />
      <div
        ref={sheet}
        className="ai-sheet"
        role="dialog"
        aria-modal="true"
        aria-label="Allow a command"
        data-testid="ai-approval"
      >
        <div className="ai-grab" aria-hidden />
        <h3>{who} wants to run a command</h3>
        <div className="ai-cmd">{w.command}</div>
        {w.description ? <p className="ai-note">{w.description}</p> : null}
        <p className="ai-note">
          It runs in your shell, in {w.cwd.split('/').pop()}. The output stays in this panel.
        </p>
        <div className="ai-row2">
          <Glint onClick={() => void answer(sid, w.requestId, 'deny')}>Deny</Glint>
          <Glint
            tone="p"
            data-first
            onClick={() => void answer(sid, w.requestId, 'allow')}
            data-testid="ai-allow"
          >
            Allow once
          </Glint>
        </div>
        <button
          type="button"
          className="ai-lnk"
          onClick={() => void answer(sid, w.requestId, 'allow-session')}
        >
          Allow this command for this chat
        </button>
      </div>
    </>
  );
}

const MENU: Array<[AiView, string]> = [
  ['changes', 'Changes to write'],
  ['relay', 'Relay'],
  ['duet', 'Duet'],
  ['proof', 'Proof run'],
  ['outbox', 'What leaves your Mac'],
  ['brief', 'One brief for all'],
  ['security', 'Security check'],
  ['accounts', 'Accounts'],
];

function ViewMenu({ onClose }: { onClose(): void }) {
  const view = useAi((s) => s.view);
  return (
    <>
      <button type="button" className="ai-scrim" aria-label="Close" onClick={onClose} />
      <div className="ai-menu" role="menu" aria-label="Views of the panel">
        {MENU.map(([id, label]) => (
          <button
            type="button"
            role="menuitemradio"
            aria-checked={view === id}
            key={id}
            className={view === id ? 'is-on' : ''}
            onClick={() => {
              setView(id);
              onClose();
            }}
          >
            {label}
          </button>
        ))}
      </div>
    </>
  );
}

export function AiPanel({ repoId }: { repoId: string }) {
  const provider = useAi((s) => s.provider);
  const view = useAi((s) => s.view);
  const bloom = useAi((s) => s.bloom);
  const problem = useAi((s) => s.problem);
  const thread = useThread(repoId);
  const waiting = useWaiting(repoId).length;
  const width = useWindowFit((s) => s.width);
  const [menu, setMenu] = useState(false);
  const body = useRef<HTMLDivElement | null>(null);
  const fold = width < AI_FULL ? 'full' : width < AI_SHEET ? 'sheet' : 'pane';

  useEffect(() => {
    listen();
    void loadProviders();
  }, []);
  useEffect(() => {
    void resume(repoId, provider);
  }, [repoId, provider]);
  // The stream follows the newest words, unless you scrolled up.
  const turns = thread?.turns;
  const last = turns?.[turns.length - 1];
  const grown = `${last?.id}:${last?.text.length}:${last?.steps.length}:${last?.changes.length}:${last?.state}`;
  // biome-ignore lint/correctness/useExhaustiveDependencies: the stream scrolls when the last turn grows
  useEffect(() => {
    const el = body.current;
    if (!el) return;
    if (el.scrollHeight - el.scrollTop - el.clientHeight < 160) el.scrollTop = el.scrollHeight;
  }, [grown]);
  useEffect(() => {
    if (fold === 'pane') return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') closeAi();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [fold]);

  const fresh = thread !== null && thread.turns.length === 0;
  const title =
    view === 'chat'
      ? thread?.session.title || (thread ? 'New session' : '')
      : MENU.find((m) => m[0] === view)?.[1];
  return (
    <aside
      className={`ai-scope ai-panel is-${fold}`}
      data-hue={provider}
      aria-label="Assistant"
      data-testid="ai-panel"
    >
      {bloom > 0 && fresh && view === 'chat' ? (
        <div key={bloom} className="ai-bloom" aria-hidden />
      ) : null}
      <header className="ai-bh">
        <Beads repoId={repoId} />
        <button
          type="button"
          className="ai-ttl"
          aria-haspopup="menu"
          aria-expanded={menu}
          onClick={() => setMenu(!menu)}
          title="Views of the panel"
        >
          {title}
          {waiting && view === 'chat' ? <span className="ai-cnt2">{waiting}</span> : null}
        </button>
        <Glint
          size="ico"
          aria-label="Sessions"
          aria-pressed={view === 'sessions'}
          onClick={() => setView(view === 'sessions' ? 'chat' : 'sessions')}
        >
          <Icon name="list" />
        </Glint>
        <Glint
          size="ico"
          aria-label="New session"
          data-testid="ai-new"
          onClick={() => void newSession(repoId)}
        >
          <Icon name="plus" />
        </Glint>
        {fold !== 'pane' ? (
          <Glint size="ico" aria-label="Close the assistant" onClick={closeAi}>
            <Icon name="close" />
          </Glint>
        ) : null}
      </header>
      {menu ? <ViewMenu onClose={() => setMenu(false)} /> : null}
      <div ref={body} className="ai-body">
        {problem ? (
          <div className="ai-notice" role="alert">
            <span className="ai-ni is-e">
              <Icon name="warn" />
            </span>
            <div>
              <strong>The assistant could not go on</strong>
              <p>{problem.message}</p>
              <div className="ai-acts">
                <Glint size="sm" onClick={() => useAi.setState({ problem: null })}>
                  Close
                </Glint>
                {problem.code === 'E_DENIED' || /sign in|key/i.test(problem.message) ? (
                  <Glint size="sm" onClick={() => setView('accounts')}>
                    Accounts
                  </Glint>
                ) : null}
              </div>
            </div>
          </div>
        ) : null}
        {view === 'chat' ? (
          thread?.turns.length ? (
            <Stream thread={thread} repoId={repoId} />
          ) : (
            <div key={bloom} className={bloom % 2 ? 'ai-runA' : 'ai-runB'}>
              <Hello thread={thread} repoId={repoId} />
            </div>
          )
        ) : view === 'sessions' ? (
          <SessionsView repoId={repoId} />
        ) : view === 'changes' ? (
          <ChangesView repoId={repoId} />
        ) : view === 'accounts' ? (
          <Accounts repoId={repoId} provider={provider} />
        ) : view === 'security' ? (
          <SecurityView repoId={repoId} />
        ) : view === 'duet' ? (
          <DuetView repoId={repoId} />
        ) : view === 'relay' ? (
          <RelayView repoId={repoId} />
        ) : view === 'outbox' ? (
          <OutboxView repoId={repoId} />
        ) : view === 'brief' ? (
          <BriefView repoId={repoId} />
        ) : (
          <ProofView repoId={repoId} />
        )}
      </div>
      {view === 'chat' ? <Composer repoId={repoId} thread={thread} /> : null}
      <ApprovalSheet repoId={repoId} />
    </aside>
  );
}
