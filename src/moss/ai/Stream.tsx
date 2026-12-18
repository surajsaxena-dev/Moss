/**
 * The turns of a session: your words on a plate, then the thread line with
 * its bead, the thinking, the steps, the words, the changes, the question
 * or the error, and the receipt with next steps.
 */
import { useEffect, useState } from 'react';
import { Orb } from '../../ui/fx/index.ts';
import { stepActivity, turnActivity } from './activity.ts';
import { ChangeCard } from './ChangeCard.tsx';
import { modelOf } from './levels.ts';
import {
  fmtTokens,
  fmtUsd,
  modelsOf,
  nameOf,
  PROGRAM,
  programTitle,
  type Question,
  receiptShares,
  type Step,
  type Thread,
  type Turn,
  type Waiting,
} from './model.ts';
import { PlanCard } from './PlanCard.tsx';
import { Glint, Icon, ModelText } from './parts.tsx';
import { Saved } from './Saved.tsx';
import { SignInFirst } from './SignIn.tsx';
import {
  accountFor,
  answer,
  ask,
  assistantName,
  forkAt,
  newSession,
  runInPanel,
  useAi,
} from './store.ts';

/** Seconds since a time, ticking while `on`. */
export function useSeconds(from: string, on: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!on) return;
    const t = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(t);
  }, [on]);
  const at = Date.parse(from);
  return Number.isNaN(at) ? 0 : Math.max(0, Math.round((now - at) / 1000));
}

const VERB: Record<string, [string, string]> = {
  Read: ['Reading', 'Read'],
  Grep: ['Searching', 'Searched'],
  Glob: ['Finding files', 'Found files'],
  Bash: ['Running', 'Ran'],
  suggest_change: ['Proposing a change to', 'Proposed a change to'],
  WebFetch: ['Fetching', 'Fetched'],
};

function stepWords(s: Step): string {
  const tool = s.tool.replace(/^mcp__\w+__/, '');
  const [now, done] = VERB[tool] ?? [tool, tool];
  return s.state === 'running' ? now : done;
}

function Steps({ steps, live }: { steps: Step[]; live: boolean }) {
  const [open, setOpen] = useState(true);
  if (steps.length === 0) return null;
  return (
    <div className="ai-steps">
      <button
        type="button"
        className="ai-stepsh"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
      >
        <span>Steps · {steps.length}</span>
        <Icon name={open ? 'up' : 'down'} size={12} />
      </button>
      {open
        ? steps.map((s) => (
            <div key={s.id} className={`ai-step is-${s.state}`}>
              {s.state === 'running' && live ? (
                <Orb activity={stepActivity(s.tool)} size={20} />
              ) : (
                <Icon name={s.state === 'done' ? 'check' : 'stop'} size={14} />
              )}
              <span>
                {stepWords(s)} {s.target ? <code>{s.target}</code> : null}
                {s.auto ? (
                  <i className="ai-autotag" title="Auto ran this command on its own">
                    on its own
                  </i>
                ) : null}
                {s.reason ? <em> · {s.reason}</em> : null}
              </span>
            </div>
          ))
        : null}
    </div>
  );
}

function Receipt({ turn, plan }: { turn: Turn; plan: boolean }) {
  const u = turn.usage;
  const [a, b, c] = receiptShares(u);
  const secs =
    turn.finishedAt && turn.at
      ? Math.max(0, (Date.parse(turn.finishedAt) - Date.parse(turn.at)) / 1000)
      : null;
  if (a + b + c === 0) return null;
  return (
    <section className="ai-receipt" aria-label="Receipt of this run">
      <div className="ai-rtop">
        <div className="ai-bar" aria-hidden>
          <i className="k1" style={{ flex: a }} />
          <i className="k2" style={{ flex: b }} />
          <i className="k3" style={{ flex: c }} />
        </div>
        <div className="ai-rl">
          <span>
            <u className="k1" />
            {fmtTokens(u.inputTokens)} fresh
          </span>
          <span>
            <u className="k2" />
            {fmtTokens(u.cachedTokens)} cached
          </span>
          <span>
            <u className="k3" />
            {fmtTokens(u.outputTokens)} out
          </span>
        </div>
      </div>
      <div className="ai-perf" aria-hidden />
      <div className="ai-rbot">
        <strong>{u.costUsd === null ? 'No cost reported' : `≈ ${fmtUsd(u.costUsd)}`}</strong>
        <span>
          {u.costUsd === null ? '' : plan ? 'if billed by the token' : 'billed to the key'}
          {secs !== null ? ` · ${secs.toFixed(1)} s` : ''}
        </span>
        {plan ? <span className="ai-pill">Included</span> : null}
      </div>
    </section>
  );
}

/** A command that the assistant wants to run, in the place of the question (the launch path shows it in its card). */
export function ApprovalCard({
  sessionId,
  w,
  who,
}: {
  sessionId: string;
  w: Extract<Waiting, { kind: 'approval' }>;
  who: string;
}) {
  return (
    <section
      className="ai-ask"
      aria-label={`${who} wants to run a command`}
      data-testid="ai-approval-inline"
    >
      <header>
        <Icon name="prompt" />
        {who} wants to run a command
      </header>
      <div className="ai-cmd">{w.command}</div>
      {w.description ? <p className="ai-note">{w.description}</p> : null}
      <div className="ai-row2">
        <Glint onClick={() => void answer(sessionId, w.requestId, 'deny')}>Deny</Glint>
        <Glint
          tone="p"
          data-testid="ai-run-once"
          onClick={() => void answer(sessionId, w.requestId, 'allow')}
        >
          Run once
        </Glint>
      </div>
      <button
        type="button"
        className="ai-lnk"
        onClick={() => void answer(sessionId, w.requestId, 'allow-session')}
      >
        Allow this command for this chat
      </button>
      <p className="ai-note">It runs in your shell, in {w.cwd.split('/').pop() || 'the repo'}.</p>
    </section>
  );
}

/** A skill or a tool of an MCP server that the user turned on asks before each use. */
export function ToolCard({
  sessionId,
  w,
  who,
}: {
  sessionId: string;
  w: Extract<Waiting, { kind: 'tool' }>;
  who: string;
}) {
  const what =
    w.source === 'skill'
      ? `${who} wants to use the skill ${w.name}`
      : `${who} wants to call ${w.tool ?? 'a tool'} of ${w.name}`;
  return (
    <section className="ai-ask" aria-label={what} data-testid="ai-tool-ask">
      <header>
        <Icon name="tools" />
        {what}
      </header>
      {w.input && w.input !== 'null' ? <div className="ai-cmd">{w.input}</div> : null}
      <div className="ai-row2">
        <Glint onClick={() => void answer(sessionId, w.requestId, 'deny')}>Deny</Glint>
        <Glint
          tone="p"
          data-testid="ai-tool-allow"
          onClick={() => void answer(sessionId, w.requestId, 'allow')}
        >
          Allow once
        </Glint>
      </div>
      <p className="ai-note">
        Each use asks you.{' '}
        {w.source === 'skill'
          ? `The text of the skill goes to ${who}.`
          : `What ${w.name} gives back goes to ${who}.`}
      </p>
    </section>
  );
}

export function QuestionCard({
  sessionId,
  requestId,
  questions,
  who,
}: {
  sessionId: string;
  requestId: string;
  questions: Question[];
  who: string;
}) {
  const [picked, setPicked] = useState<Record<string, string[]>>({});
  const [own, setOwn] = useState('');
  return (
    <section className="ai-ask" aria-label={`${who} asks a question`} data-testid="ai-question">
      <header>
        <Icon name="ask" />
        {who} asks
      </header>
      {questions.map((q) => (
        <fieldset key={q.question} className="ai-q">
          <legend>{q.question}</legend>
          {q.options.map((o, i) => {
            const on = (picked[q.question] ?? []).includes(o.label);
            return (
              <button
                type="button"
                key={o.label}
                className={`ai-choice${on ? ' is-on' : ''}`}
                aria-pressed={on}
                onClick={() =>
                  setPicked((p) => {
                    const now = p[q.question] ?? [];
                    const next = q.multiSelect
                      ? on
                        ? now.filter((x) => x !== o.label)
                        : [...now, o.label]
                      : [o.label];
                    return { ...p, [q.question]: next };
                  })
                }
              >
                <i aria-hidden />
                <span>{o.label}</span>
                {i === 0 ? <small>Suggested</small> : null}
              </button>
            );
          })}
        </fieldset>
      ))}
      <input
        className="ai-field"
        aria-label="Your own answer"
        placeholder="Or type your own answer"
        value={own}
        onChange={(e) => setOwn(e.target.value)}
      />
      <Glint
        tone="p"
        data-testid="ai-answer"
        onClick={() => {
          const answers: Record<string, string> = {};
          for (const q of questions)
            answers[q.question] = own.trim() || (picked[q.question] ?? []).join(', ');
          void answer(sessionId, requestId, 'allow', answers);
        }}
      >
        Send the answer
      </Glint>
      <p className="ai-note">{who} waits for you. Nothing else runs.</p>
    </section>
  );
}

function ErrorCard({ turn, thread, repoId }: { turn: Turn; thread: Thread; repoId: string }) {
  const provider = thread.session.provider;
  const who = useAi((s) => nameOf(s.providers, provider, thread.session.profileId));
  // An assistant of your own has no sign-in or install of Moss: its form fixes both.
  const own = provider === 'own';
  if (turn.state === 'cancelled')
    return (
      <div className="ai-notice" role="status">
        <span className="ai-ni is-e">
          <Icon name="stop" />
        </span>
        <div>
          <strong>You stopped the reply</strong>
          <p>Nothing was written.</p>
        </div>
      </div>
    );
  const code = turn.error?.code ?? 'failed';
  const at = turn.resetsAt ? new Date(turn.resetsAt) : null;
  const when = at ? at.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }) : null;
  const words: Record<string, [string, string, 'w' | 'e' | 'i']> = {
    limit: [
      'Plan limit reached',
      `${who} is back${when ? ` at ${when}` : ' later'}. Your chat and its changes are safe.`,
      'w',
    ],
    budget: [
      'Over the budget',
      turn.error?.message ?? 'Raise the budget in Settings to go on.',
      'w',
    ],
    auth: own
      ? ['Sign in again', `${who} wants its sign-in, or a key. Your sessions stay.`, 'i']
      : ['Sign in again', 'The sign-in on this Mac expired. Your sessions stay.', 'i'],
    missing: own
      ? [`Moss does not find ${who}`, turn.error?.message ?? 'Change it in its form.', 'i']
      : [
          `${programTitle(provider)} is missing`,
          'Moss opens a terminal with the official install command.',
          'i',
        ],
    network: ['The reply stopped', 'The connection dropped. Nothing was written.', 'e'],
    failed: ['The reply stopped', turn.error?.message ?? 'Nothing was written.', 'e'],
    cancelled: ['You stopped the reply', 'Nothing was written.', 'e'],
  };
  const [title, body, tone] = words[code] ?? (words.failed as [string, string, 'e']);
  return (
    <div className="ai-notice" role="status" data-testid="ai-error">
      <span className={`ai-ni is-${tone}`}>
        <Icon
          name={
            tone === 'e' ? 'stop' : code === 'auth' ? 'key' : code === 'missing' ? 'get' : 'warn'
          }
        />
      </span>
      <div>
        <strong>{title}</strong>
        <p>{body}</p>
        <div className="ai-acts">
          {code === 'network' || code === 'failed' ? (
            <Glint tone="p" size="sm" onClick={() => void ask(repoId, turn.prompt)}>
              Try again
            </Glint>
          ) : null}
          {own && (code === 'auth' || code === 'missing') ? (
            <Glint tone="p" size="sm" onClick={() => useAi.setState({ view: 'accounts' })}>
              Change {who}
            </Glint>
          ) : null}
          {!own && (code === 'auth' || code === 'missing') ? (
            <Glint
              tone="p"
              size="sm"
              onClick={() =>
                void runInPanel(
                  code === 'auth' ? 'login' : 'install',
                  provider,
                  thread.session.profileId,
                  repoId,
                )
              }
            >
              {code === 'auth' ? 'Sign in' : `Get ${PROGRAM[provider]}`}
            </Glint>
          ) : null}
          {code === 'limit' ? (
            <Glint tone="p" size="sm" onClick={() => useAi.setState({ view: 'accounts' })}>
              Use another profile
            </Glint>
          ) : null}
          {code === 'network' || code === 'failed' ? (
            <Glint
              size="sm"
              onClick={() => void navigator.clipboard?.writeText(turn.error?.message ?? '')}
            >
              Copy the log
            </Glint>
          ) : null}
        </div>
      </div>
    </div>
  );
}

/**
 * What the model thought: quiet text that folds. It is open while the model thinks and shows
 * nothing else yet; it folds when the words start, and you can open it again.
 */
function Thought({ text, following }: { text: string; following: boolean }) {
  const [open, setOpen] = useState<boolean | null>(null);
  const shown = open ?? following;
  return (
    <div className="ai-thinking" data-testid="ai-thinking">
      <button
        type="button"
        className="ai-disc"
        aria-expanded={shown}
        onClick={() => setOpen(!shown)}
      >
        {shown ? 'Hide thinking' : 'Show thinking'}
        <Icon name={shown ? 'up' : 'down'} size={12} />
      </button>
      {shown ? <p className="ai-thought">{text}</p> : null}
    </div>
  );
}

/**
 * Your words in a turn. A question of a step was sent with the context of the step (its command,
 * its output, its files): the plate shows your words, and the fold shows everything that was sent.
 */
function Plate({ turnId, prompt }: { turnId: string; prompt: string }) {
  const shown = useAi((s) => s.shown[turnId]);
  if (!shown || shown === prompt) return <div className="ai-plate">{prompt}</div>;
  return (
    <div className="ai-plate is-ctx" data-testid="ai-plate">
      <span>{shown}</span>
      <details className="ai-sent">
        <summary>What was sent</summary>
        <pre>{prompt}</pre>
      </details>
    </div>
  );
}

function TurnView({
  turn,
  thread,
  repoId,
  last,
  plan,
  canFork,
}: {
  turn: Turn;
  thread: Thread;
  repoId: string;
  last: boolean;
  plan: boolean;
  canFork: boolean;
}) {
  const live = turn.state === 'running';
  const secs = useSeconds(turn.at, live);
  const who = useAi((s) => nameOf(s.providers, thread.session.provider, thread.session.profileId));
  const waiting = turn.waiting;
  const thinking = live && !turn.text && turn.steps.every((s) => s.state !== 'running');
  // The orb on the rail follows what the assistant does; it rests while the turn waits for you.
  const doing = turnActivity(turn);
  const shown = useAi((s) => s.shown[turn.id]);
  return (
    <article
      className="ai-turn"
      aria-label={`Turn: ${(shown ?? turn.prompt).slice(0, 60)}`}
      data-testid="ai-turn"
      data-state={turn.state}
    >
      {turn.prompt ? <Plate turnId={turn.id} prompt={turn.prompt} /> : null}
      <div className="ai-row">
        <div className={`ai-rail${live ? (waiting ? ' is-wait' : ' is-busy') : ''}`} aria-hidden>
          <i />
          {doing ? <Orb activity={doing} size={20} /> : <b />}
        </div>
        <div className="ai-turnb" aria-live={last ? 'polite' : undefined}>
          {thinking ? (
            <div className="ai-live">
              Thinking<time>{secs} s</time>
            </div>
          ) : null}
          {turn.thinking ? <Thought text={turn.thinking} following={live && !turn.text} /> : null}
          <Steps steps={turn.steps} live={live} />
          {turn.text ? (
            <ModelText text={turn.text} live={live && !waiting} repoId={repoId} />
          ) : null}
          {turn.changes.map((change) => (
            <ChangeCard
              key={change.id}
              repoId={repoId}
              w={{ change, sessionId: thread.session.id, provider: thread.session.provider }}
              assemble={live}
            />
          ))}
          {!live && last && turn.plan ? <PlanCard thread={thread} turn={turn} /> : null}
          {waiting?.kind === 'question' ? (
            <QuestionCard
              sessionId={thread.session.id}
              requestId={waiting.requestId}
              questions={waiting.questions}
              who={who}
            />
          ) : null}
          {waiting?.kind === 'tool' ? (
            <ToolCard sessionId={thread.session.id} w={waiting} who={who} />
          ) : null}
          {waiting?.kind === 'approval' ? (
            <div className="ai-tool">
              <Icon name="ask" size={14} />
              Waiting for your answer
            </div>
          ) : null}
          {!live && turn.state !== 'done' ? (
            <ErrorCard turn={turn} thread={thread} repoId={repoId} />
          ) : null}
          {!live ? <Receipt turn={turn} plan={plan} /> : null}
          {!live ? (
            <Saved
              turnId={turn.id}
              usage={turn.usage}
              provider={thread.session.provider}
              model={thread.session.model}
            />
          ) : null}
          {!live && last && turn.state === 'done' ? (
            <div className="ai-next">
              {turn.changes.length ? (
                <Glint size="sm" onClick={() => void ask(repoId, 'Write a test for this change.')}>
                  Write a test for it
                </Glint>
              ) : null}
              <Glint size="sm" onClick={() => void ask(repoId, 'Explain that in simpler words.')}>
                Explain it
              </Glint>
              {canFork ? (
                <Glint
                  size="sm"
                  title="A new session goes on from this turn"
                  onClick={() => void forkAt(thread.session.id, turn.id)}
                >
                  <Icon name="branch" size={14} />
                  Branch from here
                </Glint>
              ) : null}
            </div>
          ) : null}
        </div>
      </div>
    </article>
  );
}

export function Stream({ thread, repoId }: { thread: Thread; repoId: string }) {
  const providers = useAi((s) => s.providers);
  const p = providers?.find((x) => x.id === thread.session.provider);
  const profile = p?.profiles.find((x) => x.id === thread.session.profileId);
  const plan = profile?.auth.method === 'subscription';
  return (
    <div className="ai-stream" data-testid="ai-stream">
      {thread.session.parent ? (
        <span className="ai-sess">
          <i />
          Branch of an earlier session
        </span>
      ) : null}
      {thread.turns.map((turn, i) => (
        <TurnView
          key={turn.id}
          turn={turn}
          thread={thread}
          repoId={repoId}
          last={i === thread.turns.length - 1}
          plan={plan}
          canFork={p?.canFork === true}
        />
      ))}
      <SignInFirst repoId={repoId} />
    </div>
  );
}

/** A new session: the greeting and the first steps, that rise in after the bloom. */
export function Hello({ thread, repoId }: { thread: Thread | null; repoId: string }) {
  const provider = useAi((s) => s.provider);
  const who = useAi(assistantName);
  const providers = useAi((s) => s.providers);
  const account = useAi((s) => accountFor(s, repoId));
  const ready = account === null || account === 'signed-in';
  const picked = thread?.session.model ?? null;
  const model = picked
    ? (modelOf(
        modelsOf(
          providers?.find((p) => p.id === provider),
          thread?.session.profileId,
        ),
        picked,
      )?.name ?? picked)
    : null;
  return (
    <div className="ai-hello" data-testid="ai-hello">
      <h2>A new session with {who}</h2>
      <p>{model ? `${model} · ` : ''}reads this repo. Nothing has left your Mac yet.</p>
      {ready ? null : <SignInFirst repoId={repoId} />}
      {ready ? (
        <div className="ai-starts">
          <Glint size="sm" onClick={() => void ask(repoId, 'Explain the file that I have open.')}>
            Explain this file
          </Glint>
          <Glint
            size="sm"
            onClick={() => void ask(repoId, 'Find the most likely bug in the files I have open.')}
          >
            Find the bug
          </Glint>
          <Glint
            size="sm"
            onClick={() => void ask(repoId, 'Write a test for the file I have open.')}
          >
            Write a test
          </Glint>
        </div>
      ) : null}
      {thread || !ready ? null : (
        <Glint size="sm" onClick={() => void newSession(repoId)}>
          Start a session
        </Glint>
      )}
      <p className="ai-note">Earlier sessions stay in Sessions.</p>
    </div>
  );
}
