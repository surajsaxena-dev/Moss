/**
 * Assist in the room of Pulse: a switch in the head of the page, and a dock
 * under the answer where you ask. Rumi runs Claude with the consent of the
 * repo; Claude only proposes. A card shows each proposal, and you choose:
 * send an idea as a try (the file stays), or let a change wait in "Changes
 * to write". Assist never writes a file and never sends a request by itself.
 */

import { type CSSProperties, useEffect, useRef, useState } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { Orb } from '../../../ui/fx/index.ts';
import { toast } from '../../../ui/toast.ts';
// Assistant panels: ask from anywhere, and sign in.
import { askAbout } from '../../ai/index.tsx';
import { PROVIDER_NAME } from '../../ai/model.ts';
import { SigninCard } from '../../ai/SignIn.tsx';
import { signinKey } from '../../ai/signin.ts';
import {
  accountFor,
  askSignin,
  chooseProvider,
  loadProviders,
  readyOthers,
  startTask,
  useAi,
} from '../../ai/store.ts';
import { openRoom } from '../../moss.ts';
import { useCode } from '../../store.ts';
import {
  AssistProblem,
  askAssist,
  type CheckProposal,
  contextOf,
  type ExplainProposal,
  type FixProposal,
  type NameProposal,
  type ScriptProposal,
  stopAssist,
} from '../assist.ts';
import { addChecks, parseRequest, setScript } from '../format.ts';
import { type RequestInfo, textOf } from '../repo.ts';
import { runKey, runOf, usePulse } from '../run.ts';
import { tryKey, useTries } from '../tries.ts';
import { proposeEdit, sendTry } from './act.ts';
import { applyOps, type Op, queryOps } from './edits.ts';
import { Ico } from './icons.tsx';
import {
  type AssistCard,
  type AssistTask,
  openStudio,
  pageOf,
  patchPage,
  setAssist,
  usePage,
  useRoomUi,
} from './state.ts';

/** The switch of Assist, in the head of the page. */
export function AssistToggle() {
  const on = useRoomUi((s) => s.assist);
  return (
    <button
      type="button"
      className="pr-astog"
      aria-pressed={on}
      title="Assist: ask Claude about this request"
      onClick={() => setAssist(!on)}
      data-testid="pulse-assist"
    >
      <Ico name="spark" size={13} stroke={1.7} />
      Assist
    </button>
  );
}

/** Words that appear one by one (once, for a new card). */
export function Words({ text, start = 0 }: { text: string; start?: number }) {
  return (
    <span className="pr-words">
      {text.split(' ').map((w, i) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: the words of a text keep their order
        <span key={i} style={{ '--w': start + i } as CSSProperties}>
          {w}{' '}
        </span>
      ))}
    </span>
  );
}

/** Say why Assist did not answer. Signed out, or no Claude Code: the toast leads to the panel, where the sign-in runs. */
export function tellAssist(error: unknown): void {
  const text = error instanceof Error ? error.message : 'Assist did not answer.';
  if (error instanceof AssistProblem && (error.need === 'signed-out' || error.need === 'missing'))
    toast(text, {
      tone: 'error',
      action: {
        label: error.need === 'missing' ? 'Get Claude Code' : 'Sign in',
        run: () => {
          openRoom(useCode.getState().ide);
          askSignin('claude');
        },
      },
    });
  else toast(text, { tone: 'error' });
}

function patchCard(repoId: string, path: string, n: number, patch: Partial<AssistCard>): void {
  const card = pageOf(repoId, path).card;
  if (!card || card.n !== n) return;
  patchPage(repoId, path, { card: { ...card, ...patch } });
}

/** The context of a request for Assist: its file, the last try as it went and the answer of now. */
export async function contextFor(repoId: string, path: string, extra?: string): Promise<string> {
  const fileText = await textOf(repoId, path);
  const tries = useTries.getState().byKey[tryKey(repoId, path)] ?? [];
  const last = tries[tries.length - 1];
  const shot = runOf(repoId, path).shot;
  return contextOf({
    file: path,
    fileText,
    sent: last
      ? { method: last.method, url: last.url, headers: last.headers, body: last.body }
      : null,
    answer: shot
      ? {
          status: shot.answer.status,
          statusText: shot.answer.statusText,
          headers: shot.answer.headers,
          ...(shot.answer.body !== undefined ? { body: shot.answer.body } : {}),
        }
      : null,
    ...(extra ? { extra } : {}),
  });
}

let cardN = 0;

/** Ask Assist a thing about a request: its card thinks under the answer, then shows the proposals. */
export async function askFor(
  repoId: string,
  info: RequestInfo,
  task: AssistTask,
  prompt?: string,
): Promise<void> {
  const path = info.path;
  const old = pageOf(repoId, path).card;
  if (old?.state === 'thinking' && old.runId) stopAssist(old.runId);
  const n = ++cardN;
  useRoomUi.setState({ assist: true });
  patchPage(repoId, path, {
    card: { task, runId: null, state: 'thinking', text: null, items: [], n, prompt },
    pop: null,
    lens: null,
    tries: false,
    copy: false,
  });
  try {
    const context = await contextFor(repoId, path);
    const res = await askAssist(
      { repoId, task, context, ...(prompt?.trim() ? { prompt: prompt.trim() } : {}) },
      (runId) => patchCard(repoId, path, n, { runId }),
    );
    const items = res[task] as unknown[];
    patchCard(repoId, path, n, {
      state: 'ready',
      items,
      text: items.length === 0 ? res.note || 'Assist found nothing to propose for this.' : null,
    });
  } catch (error) {
    const p = error instanceof AssistProblem ? error : new AssistProblem((error as Error).message);
    patchCard(repoId, path, n, { state: 'failed', text: p.message, need: p.need });
  }
}

/** Ask Assist for a script (the studio). Returns the proposals, or throws an AssistProblem. */
export async function askScript(
  repoId: string,
  path: string,
  phase: 'pre' | 'post',
  prompt: string,
  onRun?: (runId: string) => void,
): Promise<ScriptProposal[]> {
  const context = await contextFor(repoId, path);
  const res = await askAssist({ repoId, task: 'script', context, prompt, phase }, onRun);
  return res.script;
}

/** The change of a fix, as a change of the request. */
function opsOfFix(fix: FixProposal, doc: ReturnType<typeof parseRequest>): Op[] {
  const c = fix.change;
  if (c.where === 'query' && c.name) return [{ kind: 'query', name: c.name, value: c.to }];
  if (c.where === 'header' && c.name) return [{ kind: 'header', name: c.name, value: c.to }];
  if (c.where === 'url') return [{ kind: 'url', value: c.to }];
  if (c.where === 'body') {
    const body = doc.body ?? '';
    return [
      { kind: 'body', value: c.from && body.includes(c.from) ? body.replace(c.from, c.to) : c.to },
    ];
  }
  return [];
}

function fixLabel(fix: FixProposal): string {
  const c = fix.change;
  const name = c.name ?? c.where;
  const short = (s: string) => (s.length > 40 ? `${s.slice(0, 39)}…` : s);
  return c.from !== undefined
    ? `${name} ${short(c.from)} → ${short(c.to)}`
    : `${name} → ${short(c.to)}`;
}

function setTitle(text: string, title: string): string {
  const doc = parseRequest(text);
  const rows = text.split('\n');
  if (doc.titleLine !== null) rows[doc.titleLine - 1] = `# ${title}`;
  else rows.unshift(`# ${title}`);
  return rows.join('\n');
}

const HEADS: Record<AssistTask, [string, string]> = {
  checks: ['Checks for this answer', 'from its shape and the code'],
  explain: ['About this answer', 'read with each secret masked'],
  fix: ['Why it failed', 'from the answer and the code'],
  script: ['A script', 'it runs in a sealed worker'],
  name: ['A name', 'from the request and the code'],
};

function CardHead({
  repoId,
  path,
  task,
  extra,
}: {
  repoId: string;
  path: string;
  task: AssistTask;
  extra?: string;
}) {
  const [title, sub] = HEADS[task];
  return (
    <div className="pr-ah">
      <Ico name="spark" size={14} stroke={1.7} />
      <b>{extra ?? title}</b>
      <span className="pr-cap">{sub}</span>
      <button
        type="button"
        className="pr-btn is-ghost is-sm is-icon"
        aria-label="Close"
        onClick={() => {
          const card = pageOf(repoId, path).card;
          if (card?.state === 'thinking' && card.runId) stopAssist(card.runId);
          patchPage(repoId, path, { card: null });
        }}
      >
        <Ico name="x" size={11} />
      </button>
    </div>
  );
}

function ChecksIdeas({
  repoId,
  info,
  items,
}: {
  repoId: string;
  info: RequestInfo;
  items: CheckProposal[];
}) {
  const [off, setOff] = useState<number[]>([]);
  const chosen = items.filter((_, i) => !off.includes(i)).map((c) => c.line);
  return (
    <>
      {items.map((c, i) => (
        <label
          key={c.line}
          className="pr-aln"
          style={{ '--w': i * 4 + 2 } as CSSProperties}
          title={c.why}
        >
          <input
            type="checkbox"
            checked={!off.includes(i)}
            onChange={(e) =>
              setOff((o) => (e.target.checked ? o.filter((x) => x !== i) : [...o, i]))
            }
          />
          <span className="pr-mono">&gt; {c.line}</span>
          <span className="pr-why">{c.why}</span>
        </label>
      ))}
      <div className="pr-abtns">
        <button
          type="button"
          className="pr-btn is-pri is-sm"
          disabled={chosen.length === 0}
          onClick={() =>
            void proposeEdit(repoId, info.path, 'Checks that Assist proposed.', (t) =>
              addChecks(t, chosen),
            ).then((ok) => ok && patchPage(repoId, info.path, { card: null }))
          }
          data-testid="pulse-assist-add"
        >
          Add {chosen.length} to Changes to write
        </button>
        <button
          type="button"
          className="pr-btn is-ghost is-sm"
          onClick={() => patchPage(repoId, info.path, { card: null })}
        >
          Not now
        </button>
      </div>
    </>
  );
}

function CardBody({ repoId, info, card }: { repoId: string; info: RequestInfo; card: AssistCard }) {
  const close = () => patchPage(repoId, info.path, { card: null });
  if (card.task === 'checks')
    return <ChecksIdeas repoId={repoId} info={info} items={card.items as CheckProposal[]} />;
  if (card.task === 'explain') {
    const e = card.items[0] as ExplainProposal | undefined;
    if (!e) return null;
    return (
      <>
        <Words text={e.text} />
        {e.actions?.length ? (
          <div className="pr-abtns">
            {e.actions.map((a) =>
              a.query ? (
                <button
                  key={a.label}
                  type="button"
                  className="pr-btn is-pri is-sm"
                  title={`Send with ${a.query} as a try. The file does not change.`}
                  onClick={() => void sendTry(repoId, info.path, queryOps(a.query as string))}
                >
                  <Ico name="send" size={11} />
                  {a.label}
                </button>
              ) : (
                <span key={a.label} className="pr-dch">
                  {a.label}
                </span>
              ),
            )}
          </div>
        ) : null}
      </>
    );
  }
  if (card.task === 'fix')
    return (
      <>
        {(card.items as FixProposal[]).map((f, i) => (
          <div key={`${f.change.where}:${f.change.name ?? ''}:${f.change.to}`} className="pr-afix">
            <Words text={f.text} start={i * 12} />
            <div className="pr-aln">
              <span className="pr-dch">{fixLabel(f)}</span>
            </div>
            <div className="pr-abtns">
              <button
                type="button"
                className="pr-btn is-pri is-sm"
                onClick={() => void sendTry(repoId, info.path, opsOfFix(f, info.doc))}
                data-testid="pulse-assist-fix-try"
              >
                Try it
              </button>
              <button
                type="button"
                className="pr-btn is-sm"
                onClick={() =>
                  void proposeEdit(repoId, info.path, 'A fix that Assist proposed.', (t) => {
                    const ops = opsOfFix(f, parseRequest(t));
                    return applyOps(t, ops);
                  })
                }
              >
                Keep it in the file
              </button>
            </div>
          </div>
        ))}
      </>
    );
  if (card.task === 'script')
    return (
      <>
        {(card.items as ScriptProposal[]).map((s) => (
          <div key={s.code} className="pr-afix">
            <Words text={s.why} />
            <pre className="pr-code is-sm">{s.code}</pre>
            <div className="pr-abtns">
              <button
                type="button"
                className="pr-btn is-pri is-sm"
                onClick={() =>
                  void proposeEdit(
                    repoId,
                    info.path,
                    `A ${s.phase === 'pre' ? 'pre-request' : 'post-response'} script that Assist wrote.`,
                    (t) => {
                      const doc = parseRequest(t);
                      const ref = s.phase === 'pre' ? doc.pre : doc.post;
                      const now = ref?.kind === 'inline' ? `${ref.code}\n` : '';
                      return setScript(t, s.phase, `${now}${s.code}`);
                    },
                  )
                }
              >
                Add to Changes to write
              </button>
              <button
                type="button"
                className="pr-btn is-sm"
                onClick={() => openStudio(repoId, info.path, s.phase)}
              >
                Open the studio
              </button>
            </div>
          </div>
        ))}
      </>
    );
  const name = card.items[0] as NameProposal | undefined;
  if (!name) return null;
  return (
    <>
      <Words text={`Call it "${name.title}".`} />
      <div className="pr-abtns">
        <button
          type="button"
          className="pr-btn is-pri is-sm"
          onClick={() =>
            void proposeEdit(repoId, info.path, 'A name that Assist proposed.', (t) =>
              setTitle(t, name.title),
            ).then((ok) => ok && close())
          }
        >
          Use this name
        </button>
        <span className="pr-quiet">
          file name: <span className="pr-mono">{name.file}.http</span>
        </span>
      </div>
    </>
  );
}

/** A run that did not start: your OK, the sign-in or Claude Code, then the same question again. */
function CardNeeds({
  repoId,
  info,
  card,
}: {
  repoId: string;
  info: RequestInfo;
  card: AssistCard;
}) {
  const state = useAi((s) => accountFor(s, repoId, 'claude'));
  const others = useAi(useShallow((s) => readyOthers(s, repoId, 'claude')));
  const again = () => void askFor(repoId, info, card.task, card.prompt);
  const wait = card.need === 'signed-out' || card.need === 'missing';
  useEffect(() => {
    if (wait && !useAi.getState().providers) void loadProviders();
  }, [wait]);
  // You signed in: the question goes on by itself.
  const was = useRef(state);
  // biome-ignore lint/correctness/useExhaustiveDependencies: only the sign-in starts the question again
  useEffect(() => {
    if (wait && was.current !== 'signed-in' && state === 'signed-in') again();
    was.current = state;
  }, [state]);
  const profileId = useAi((s) => s.profileOf.claude ?? 'default');
  const kind = card.need === 'missing' ? 'install' : 'login';
  return (
    <>
      <div className="pr-abtns">
        {wait ? (
          <button
            type="button"
            className="pr-btn is-pri is-sm"
            // The sign-in runs in its card right here: its terminal takes the code from the browser.
            onClick={() => void startTask(kind, 'claude', profileId, repoId)}
            data-testid="pulse-assist-signin"
          >
            {card.need === 'missing' ? 'Get Claude Code' : 'Sign in to Claude'}
          </button>
        ) : (
          <button
            type="button"
            className="pr-btn is-pri is-sm"
            onClick={again}
            data-testid="pulse-assist-again"
          >
            {card.need === 'consent' ? 'Allow Claude to read this repo' : 'Try again'}
          </button>
        )}
        {wait
          ? others.map((p) => (
              <button
                key={p}
                type="button"
                className="pr-btn is-sm"
                onClick={() => {
                  chooseProvider(p, repoId);
                  void askAbout(
                    repoId,
                    'pulse',
                    info.path,
                    card.prompt?.trim() || `${HEADS[card.task][0]}: the request ${info.path}.`,
                  );
                }}
              >
                Ask {PROVIDER_NAME[p]} in the panel
              </button>
            ))
          : null}
      </div>
      {wait ? <SigninCard taskKey={signinKey(kind, 'claude', profileId)} /> : null}
    </>
  );
}

/** The card of Assist: it thinks, then shows its proposals, or why it stopped. */
function Card({ repoId, info, card }: { repoId: string; info: RequestInfo; card: AssistCard }) {
  const bad = card.state === 'failed' || (card.task === 'fix' && card.state === 'ready');
  if (card.state === 'thinking')
    return (
      <div className="pr-acard is-think" role="status" data-testid="pulse-assist-thinking">
        <CardHead repoId={repoId} path={info.path} task={card.task} extra="Assist is thinking…" />
        <div className="pr-think">
          <Orb activity="thinking" size={64} />
        </div>
      </div>
    );
  return (
    <div
      key={card.n}
      className={`pr-acard is-new ${bad ? 'is-bad' : ''}`}
      data-testid="pulse-assist-card"
    >
      <CardHead repoId={repoId} path={info.path} task={card.task} />
      {card.text ? <Words text={card.text} /> : null}
      {card.state === 'failed' ? <CardNeeds repoId={repoId} info={info} card={card} /> : null}
      {card.state === 'ready' ? <CardBody repoId={repoId} info={info} card={card} /> : null}
    </div>
  );
}

/** The dock of Assist under the answer: its card, the ask line and three quick asks. */
export function AssistDock({ repoId, info }: { repoId: string; info: RequestInfo }) {
  const page = usePage(repoId, info.path);
  const status = usePulse((s) => s.runs[runKey(repoId, info.path)]?.shot?.answer.status ?? 0);
  const [q, setQ] = useState('');
  const bad = status >= 400;
  const ask = () => {
    if (!q.trim()) return;
    void askFor(repoId, info, bad ? 'fix' : 'explain', q);
    setQ('');
  };
  return (
    <div className="pr-dock is-in" data-testid="pulse-assist-dock">
      {page.card ? <Card repoId={repoId} info={info} card={page.card} /> : null}
      <div className="pr-ask">
        <Ico name="spark" size={15} stroke={1.7} />
        <input
          type="text"
          value={q}
          placeholder="Ask Assist about this request or its answer"
          aria-label="Ask Assist"
          onChange={(e) => setQ(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') ask();
          }}
          data-testid="pulse-assist-ask"
        />
        <div className="pr-sugs">
          {bad ? (
            <button
              type="button"
              className="pr-sug"
              onClick={() => void askFor(repoId, info, 'fix')}
            >
              Why it failed
            </button>
          ) : null}
          {/* Assistant panels: ask from anywhere, with the code of the repo. */}
          {bad ? (
            <button
              type="button"
              className="pr-sug"
              onClick={() =>
                void askAbout(
                  repoId,
                  'pulse',
                  info.path,
                  `The request ${info.path} got the status ${status}.`,
                )
              }
            >
              Find the code
            </button>
          ) : (
            <>
              <button
                type="button"
                className="pr-sug"
                onClick={() => void askFor(repoId, info, 'checks')}
              >
                Suggest checks
              </button>
              <button
                type="button"
                className="pr-sug"
                onClick={() => void askFor(repoId, info, 'explain')}
              >
                Explain
              </button>
            </>
          )}
          <button
            type="button"
            className="pr-sug"
            onClick={() => void askFor(repoId, info, 'name')}
          >
            Name it
          </button>
        </div>
      </div>
      <p className="pr-dfoot">
        Assist sees the request and the answer with each secret masked. It changes no file by
        itself.
      </p>
    </div>
  );
}
