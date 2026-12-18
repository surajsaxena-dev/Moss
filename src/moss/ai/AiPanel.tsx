/**
 * The assistant pane (pane id "ai"): the right slot of every IDE of Moss.
 *
 * - The header is a bead rail: the open assistant is a named pill, each
 *   other one is a dot (its name on hover). It takes any number of them:
 *   Moss's three, then each assistant of your own, then a + that adds one.
 * - A new session blooms in from the + button in the hue of the assistant.
 * - Below 900 px the pane is a sheet over the editor; below 640 px it takes
 *   the whole width. Esc closes the sheet.
 */
import { useEffect, useRef, useState } from 'react';
import { useBerthForm } from '../layout/Dock.tsx';
import { Accounts } from './Accounts.tsx';
import { Composer } from './Composer.tsx';
import { BriefView, ChangesView, DuetView, OutboxView, ProofView, RelayView } from './Extras.tsx';
import { ModesView } from './Modes.tsx';
import { BUILT_IN, nameOf, type ProfileInfo, runningTurn, type SessionInfo } from './model.ts';
import { OwnAssistants } from './Own.tsx';
import { describeOwn } from './own.ts';
import { Glint, Icon, timeOf } from './parts.tsx';
import { SecurityView } from './Security.tsx';
import { Hello, Stream } from './Stream.tsx';
import {
  type AiView,
  addAssistant,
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
  sessionKey,
  setFocus,
  setView,
  useAi,
  useThread,
  useWaiting,
} from './store.ts';

const NO_OWN: ProfileInfo[] = [];

function Beads({ repoId }: { repoId: string }) {
  const provider = useAi((s) => s.provider);
  const ownId = useAi((s) => s.profileOf.own);
  const providers = useAi((s) => s.providers);
  const own = providers?.find((x) => x.id === 'own')?.profiles ?? NO_OWN;
  const bead = (
    key: string,
    hue: string,
    name: string,
    more: string | null,
    on: boolean,
    go: () => void,
  ) => (
    <button
      type="button"
      key={key}
      role="tab"
      aria-selected={on}
      data-hue={hue}
      className={`ai-bead${on ? ' is-on' : ''}`}
      aria-label={on ? undefined : name}
      title={on ? undefined : `${name}${more ? ` · ${more}` : ''}`}
      data-testid={`ai-bead-${key}`}
      onClick={go}
    >
      <i />
      {on ? name : null}
    </button>
  );
  return (
    <div className="ai-beads">
      <div className="ai-beads" role="tablist" aria-label="Assistant">
        {BUILT_IN.map((p) =>
          bead(
            p,
            p,
            nameOf(providers, p, null),
            providers?.find((x) => x.id === p)?.profiles[0]?.auth.plan ?? null,
            p === provider,
            () => chooseProvider(p, repoId),
          ),
        )}
        {own.map((p) =>
          bead(
            `own-${p.id}`,
            'own',
            p.name,
            describeOwn(p.own),
            provider === 'own' && p.id === ownId,
            () => chooseProvider('own', repoId, p.id),
          ),
        )}
      </div>
      <button
        type="button"
        className="ai-bead is-add"
        aria-label="Add an assistant…"
        title="Add an assistant of your own"
        data-testid="ai-bead-add"
        onClick={addAssistant}
      >
        <Icon name="plus" size={12} />
      </button>
    </div>
  );
}

function SessionsView({ repoId }: { repoId: string }) {
  const all = useAi((s) => s.sessions);
  const sessions = all.filter((x) => x.repoId === repoId);
  const current = useAi((s) => s.current);
  const providers = useAi((s) => s.providers);
  const side = useAi((s) => s.side);
  const threads = useAi((s) => s.threads);
  const [q, setQ] = useState('');
  /** The session that waits for "Delete" to be pressed a second time. */
  const [confirm, setConfirm] = useState<string | null>(null);
  useEffect(() => {
    void loadSessions(repoId);
  }, [repoId]);
  const today = new Date().toDateString();
  const shown = sessions
    .filter((x) => !q || x.title.toLowerCase().includes(q.toLowerCase()))
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  // A session that a part of Moss keeps for itself (the launch path of Gusto) has a group of its own.
  const labels = [...new Set(shown.map((x) => side[x.id]).filter((l): l is string => !!l))];
  const mine = shown.filter((x) => !side[x.id]);
  const groups: Array<[string, SessionInfo[]]> = [
    ...labels.map((l): [string, SessionInfo[]] => [
      l.toUpperCase(),
      shown.filter((x) => side[x.id] === l),
    ]),
    ['TODAY', mine.filter((x) => new Date(x.updatedAt).toDateString() === today)],
    ['EARLIER', mine.filter((x) => new Date(x.updatedAt).toDateString() !== today)],
  ];
  const isOn = (x: SessionInfo) => current[sessionKey(x)] === x.id;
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
                      {nameOf(providers, x.provider, x.profileId)}
                      {x.model ? ` · ${x.model}` : ''} · {x.usage.turns} turn
                      {x.usage.turns === 1 ? '' : 's'}
                      {x.usage.costUsd !== null && x.usage.costUsd > 0
                        ? ` · ≈ $${x.usage.costUsd.toFixed(2)}`
                        : ''}
                    </small>
                  </button>
                  {confirm === x.id ? null : (
                    <button
                      type="button"
                      className="ai-sx"
                      aria-label={`Delete ${x.title || 'the session'}…`}
                      title="Delete this session…"
                      onClick={() => setConfirm(x.id)}
                    >
                      <Icon name="close" size={13} />
                    </button>
                  )}
                  {confirm === x.id ? (
                    // biome-ignore lint/a11y/useSemanticElements: a question and its two buttons, not a form (Escape cancels)
                    <div
                      className="ai-sdel"
                      role="group"
                      aria-label={`Delete ${x.title || 'the session'}`}
                      onKeyDown={(e) => {
                        if (e.key === 'Escape') {
                          e.stopPropagation();
                          setConfirm(null);
                        }
                      }}
                    >
                      <span>
                        Delete this session? Its {x.usage.turns}{' '}
                        {x.usage.turns === 1 ? 'turn is' : 'turns are'} removed from this Mac.
                        {runningTurn(threads[x.id] ?? null) || x.state === 'running'
                          ? ' It is answering now: it stops first.'
                          : ''}{' '}
                        This cannot be undone.
                      </span>
                      <Glint size="sm" data-first onClick={() => setConfirm(null)}>
                        Cancel
                      </Glint>
                      <Glint
                        tone="p"
                        size="sm"
                        data-testid="ai-session-delete"
                        onClick={() => {
                          setConfirm(null);
                          void closeSession(x.id);
                        }}
                      >
                        Delete
                      </Glint>
                    </div>
                  ) : null}
                </div>
              ))}
            </div>
          </div>
        ) : null,
      )}
      {shown.length === 0 ? <p className="ai-note">No session yet.</p> : null}
      <p className="ai-note">
        Sessions stay sealed on this Mac. Deleting one removes its turns, after you confirm.
      </p>
    </div>
  );
}

function ApprovalSheet({ repoId }: { repoId: string }) {
  const thread = useThread(repoId);
  const turn = runningTurn(thread);
  const w = turn?.waiting;
  const sheet = useRef<HTMLDivElement | null>(null);
  const providers = useAi((s) => s.providers);
  useEffect(() => {
    if (w?.kind === 'approval')
      sheet.current?.querySelector<HTMLButtonElement>('[data-first]')?.focus();
  }, [w]);
  if (!thread || !w || w.kind !== 'approval') return null;
  const who = nameOf(providers, thread.session.provider, thread.session.profileId);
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
  ['modes', 'The four modes'],
  ['relay', 'Relay'],
  ['duet', 'Duet'],
  ['proof', 'Proof run'],
  ['outbox', 'What leaves your Mac'],
  ['brief', 'One brief for all'],
  ['security', 'Security check'],
  ['accounts', 'Accounts'],
  ['own', 'Your own assistants'],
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

/**
 * The session in front belongs to a part of Moss ("Gusto · Launch"): its group, and the place it is
 * about now ("Step 4 · Test"). Your words go with the context of that place; × takes the place away.
 */
function SideStrip({ sessionId }: { sessionId: string }) {
  const group = useAi((s) => s.side[sessionId]);
  const focus = useAi((s) => s.focus[sessionId]);
  if (!group && !focus) return null;
  return (
    <div className="ai-side" data-testid="ai-side">
      {group ? <span className="ai-side-g">{group}</span> : null}
      {focus ? (
        <span className="ai-side-f" data-testid="ai-side-focus">
          <span>{focus.label}</span>
          <button
            type="button"
            aria-label={`Ask without ${focus.label}`}
            title="Ask without the context of this place"
            onClick={() => setFocus(sessionId, null)}
          >
            <Icon name="close" size={11} />
          </button>
        </span>
      ) : null}
    </div>
  );
}

export function AiPanel({ repoId }: { repoId: string }) {
  const provider = useAi((s) => s.provider);
  const view = useAi((s) => s.view);
  const bloom = useAi((s) => s.bloom);
  const problem = useAi((s) => s.problem);
  const thread = useThread(repoId);
  const waiting = useWaiting(repoId).length;
  const [menu, setMenu] = useState(false);
  const body = useRef<HTMLDivElement | null>(null);
  // A pane at its place, or a sheet over the editor in a window where it does not fit (layout/fit.ts).
  const fold = useBerthForm();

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
      {view === 'chat' && thread ? <SideStrip sessionId={thread.session.id} /> : null}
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
          <Accounts repoId={repoId} provider={provider} inPanel />
        ) : view === 'own' ? (
          <OwnAssistants repoId={repoId} inPanel />
        ) : view === 'modes' ? (
          <ModesView thread={thread} />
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
