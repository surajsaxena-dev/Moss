/**
 * Assist in Pulse: small, cited answers of Claude about one request and its
 * answer. Rumi runs the agent (pulse.assist) with the Claude consent of the
 * repo; Claude answers only with proposals (pulse.proposals), never with a
 * change of a file. Pulse shows each proposal; you choose what to keep, and
 * a change of a file still waits in "Changes to write".
 *
 * - The context holds the text of the request file, the request as it went
 *   and a part of the answer. Secrets are names there ({{secret:name}}):
 *   Rumi masks their values in each answer.
 * - A run takes a few seconds; the card shows that Assist thinks.
 * - A run that cannot start says what it needs: your OK, a sign-in or Claude Code (AssistNeed).
 */
import { KernelCallError, kernel } from '@engine';

export type AssistKind = 'places' | 'checks' | 'explain' | 'fix' | 'script' | 'name';

export interface PlaceProposal {
  env: string;
  origin: string;
  basePath?: string;
  path: string;
  line: number;
  quote: string;
  why: string;
}
export interface CheckProposal {
  line: string;
  why: string;
}
export interface ExplainProposal {
  text: string;
  actions?: Array<{ label: string; query?: string }>;
}
export interface FixProposal {
  text: string;
  change: { where: 'query' | 'header' | 'body' | 'url'; name?: string; from?: string; to: string };
}
export interface ScriptProposal {
  phase: 'pre' | 'post';
  code: string;
  why: string;
}
export interface NameProposal {
  title: string;
  file: string;
}

export interface Proposals {
  places: PlaceProposal[];
  checks: CheckProposal[];
  explain: ExplainProposal[];
  fix: FixProposal[];
  script: ScriptProposal[];
  name: NameProposal[];
  /** The items that Rumi dropped (a wrong citation, a script that uses the network). */
  dropped: number;
  /** The words of Claude after its proposals, or why it found nothing. */
  note: string;
}

interface RunOut {
  id: string;
  state: string;
  error: string | null;
}

/** What a run needs first: your OK for this repo, a sign-in, or Claude Code itself. */
export type AssistNeed = 'consent' | 'signed-out' | 'missing';

/** The problem of a run in plain words, with what you can do about it. */
export class AssistProblem extends Error {
  readonly need: AssistNeed | null;
  constructor(message: string, need: AssistNeed | null = null) {
    super(message);
    this.need = need;
  }
}

function problemOf(error: unknown): AssistProblem {
  if (error instanceof AssistProblem) return error;
  if (error instanceof KernelCallError) {
    const consent =
      error.code === 'E_DENIED' &&
      (error.details?.consent === 'needed' || /give consent/i.test(error.message));
    if (error.code === 'E_DENIED' && /capabilit|assist/i.test(error.message) && !consent)
      return new AssistProblem('The kernel of Moss cannot ask Claude yet. Update it.');
    const connect = error.details?.connect;
    if (connect === 'signed-out')
      return new AssistProblem('You are not signed in to Claude on this Mac.', 'signed-out');
    if (connect === 'missing')
      return new AssistProblem(
        'Assist runs your own Claude Code. It is not on this Mac.',
        'missing',
      );
    return new AssistProblem(error.message, consent ? 'consent' : null);
  }
  return new AssistProblem(error instanceof Error ? error.message : 'Assist did not answer.');
}

/** Ask for the Claude consent of a repo (Moss shows its own dialog). */
async function allowClaude(repoId: string): Promise<boolean> {
  try {
    await kernel.call('agent.consent', { repoId }, 120_000);
    return true;
  } catch {
    return false;
  }
}

function collect(
  raw: Array<{ kind: string; items: unknown[]; dropped?: unknown[] }>,
  note: string,
): Proposals {
  const out: Proposals = {
    places: [],
    checks: [],
    explain: [],
    fix: [],
    script: [],
    name: [],
    dropped: 0,
    note,
  };
  for (const p of raw) {
    const list = (out as unknown as Record<string, unknown[]>)[p.kind];
    if (!Array.isArray(list)) continue;
    // Claude may give its explanation or its name twice: the last one counts.
    if (p.kind === 'explain' || p.kind === 'name')
      list.splice(0, list.length, ...p.items.slice(-1));
    else list.push(...p.items);
    out.dropped += p.dropped?.length ?? 0;
  }
  return out;
}

/** The events of the runs of Moss (agent.*): one subscription for each link to the kernel. */
let subscribed = false;
function ensureEvents(): void {
  if (subscribed) return;
  subscribed = true;
  kernel.onState((s) => {
    if (s === 'online') void kernel.call('bus.subscribe', { topics: ['agent.*'] }).catch(() => {});
  });
  void kernel.call('bus.subscribe', { topics: ['agent.*'] }).catch(() => {});
}

/**
 * Ask Assist and wait for its proposals (a run of Rumi stops after 3 minutes). `onRun` gets the
 * id of the run at once, so a card can stop it. In a repo that Claude may not read yet, Moss asks
 * you first, then the run goes on.
 */
export async function askAssist(
  args: {
    repoId: string;
    task: AssistKind;
    context: string;
    prompt?: string;
    phase?: 'pre' | 'post';
  },
  onRun?: (runId: string) => void,
): Promise<Proposals> {
  ensureEvents();
  const start = async (): Promise<RunOut> => {
    try {
      const r = await kernel.call<{ run: RunOut }>(
        'pulse.assist',
        args as unknown as Record<string, unknown>,
        45_000,
      );
      return r.run;
    } catch (error) {
      throw problemOf(error);
    }
  };
  const run = await start().catch(async (error: AssistProblem) => {
    if (error.need !== 'consent') throw error;
    if (!(await allowClaude(args.repoId)))
      throw new AssistProblem(
        'Claude did not get your OK to read this repo, so nothing was sent.',
        'consent',
      );
    return start();
  });
  onRun?.(run.id);
  const until = Date.now() + 200_000;
  for (;;) {
    const done = await new Promise<boolean>((resolve) => {
      let finished = false;
      const off = kernel.onEvent((e) => {
        const d = e.data as { run?: { id?: string }; runId?: string };
        if (
          (e.event === 'agent.done' && d.run?.id === run.id) ||
          (e.event === 'agent.proposal' && d.runId === run.id)
        ) {
          finished = e.event === 'agent.done';
          off();
          resolve(finished);
        }
      });
      window.setTimeout(() => {
        off();
        resolve(false);
      }, 1500);
    });
    let res: {
      run: RunOut;
      proposals: Array<{ kind: string; items: unknown[]; dropped?: unknown[] }>;
      note: string;
    };
    try {
      res = await kernel.call('pulse.proposals', { runId: run.id }, 20_000);
    } catch (error) {
      throw problemOf(error);
    }
    const state = res.run.state;
    if (state === 'failed' || state === 'cancelled' || state === 'limited')
      throw new AssistProblem(
        state === 'limited'
          ? 'Assist reached the limit of a run. Ask a smaller thing.'
          : (res.run.error ?? 'Assist stopped before it answered.'),
      );
    if (done || state === 'done') return collect(res.proposals, res.note ?? '');
    if (Date.now() > until) throw new AssistProblem('Assist took too long. Try again.');
  }
}

/** Stop a run of Assist. */
export function stopAssist(runId: string): void {
  void kernel.call('pulse.cancel', { runId }, 10_000).catch(() => {});
}

/** The context of a request for Assist: its file, the request as it went and a part of the answer. */
export function contextOf(parts: {
  file: string;
  fileText: string;
  sent?: {
    method: string;
    url: string;
    headers: Array<[string, string]>;
    body: string | null;
  } | null;
  answer?: {
    status: number;
    statusText: string;
    headers: Array<[string, string]>;
    body?: string;
  } | null;
  extra?: string;
}): string {
  const out: string[] = [`The request file ${parts.file}:`, parts.fileText.slice(0, 12_000)];
  if (parts.sent)
    out.push(
      '',
      'The request as it went (secrets are names):',
      `${parts.sent.method} ${parts.sent.url}`,
      ...parts.sent.headers.map(([n, v]) => `${n}: ${v}`),
      ...(parts.sent.body ? ['', parts.sent.body.slice(0, 4000)] : []),
    );
  if (parts.answer)
    out.push(
      '',
      `The answer: ${parts.answer.status} ${parts.answer.statusText}`,
      ...parts.answer.headers.slice(0, 30).map(([n, v]) => `${n}: ${v}`),
      ...(parts.answer.body !== undefined ? ['', parts.answer.body.slice(0, 12_000)] : []),
    );
  if (parts.extra) out.push('', parts.extra);
  return out.join('\n').slice(0, 30_000);
}
