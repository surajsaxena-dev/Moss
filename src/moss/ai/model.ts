/**
 * The assistant panels: the pure model.
 *
 * - The kernel runs Claude Code, Codex or the Antigravity CLI for a session
 *   (assist.session.start) and sends the events of each turn as
 *   "assist.event". `reduceEvent` folds them into the turns of a thread
 *   (text, thinking, steps, changes, the plan of a Plan turn, questions).
 * - A change of an assistant is a list of edits: each edit is one hunk that
 *   you keep or skip. `keptEdits` gives the edits to write.
 * - Duet sends one question to two assistants; `compareChanges` finds the
 *   same and the different hunks with no extra run.
 * - Relay passes one task through three roles: plan, write and review.
 *
 * Text from a model is data: the views render it as text, never as HTML.
 */

import type { ProofInfo, ProofStale } from './kernel.ts';
import type { ModelInfo } from './levels.ts';
import { isMode, type Mode, START_MODE } from './modes.ts';

export type { Mode } from './modes.ts';

/** The assistants that Moss knows: each one is a program of this Mac, with its own sign-in. */
export const BUILT_IN = ['claude', 'chatgpt', 'antigravity'] as const;
export type BuiltIn = (typeof BUILT_IN)[number];

/**
 * "own" holds the assistants that you add yourself: each of its profiles is one assistant (a
 * program that speaks the Agent Client Protocol, or a model behind an address with the chat API of
 * OpenAI). It has no default profile.
 */
export const PROVIDERS = [...BUILT_IN, 'own'] as const;
export type ProviderId = (typeof PROVIDERS)[number];

export const PROVIDER_NAME: Record<ProviderId, string> = {
  claude: 'Claude',
  chatgpt: 'ChatGPT',
  antigravity: 'Antigravity',
  own: 'Your own',
};

/** The program that the kernel runs for each provider. */
export const PROGRAM: Record<ProviderId, string> = {
  claude: 'Claude Code',
  chatgpt: 'Codex',
  antigravity: 'the Antigravity CLI',
  own: 'your own assistant',
};

/** A name of a program at the start of a sentence: "The Antigravity CLI is missing." */
export const programTitle = (p: ProviderId) => {
  const name = PROGRAM[p];
  return name.charAt(0).toUpperCase() + name.slice(1);
};

export function isProvider(value: unknown): value is ProviderId {
  return (PROVIDERS as readonly unknown[]).includes(value);
}

export { effortBars } from './levels.ts';

/**
 * A thinking level is a word that the program of the model lists ("low", "xhigh", "max", and
 * whatever a new model brings). null is Auto: the model uses its own default.
 */
export type Effort = string;

/** The sign-in of a profile, as `assist.providers` tells it. The screens mask the email. */
export interface AuthInfo {
  signedIn: boolean;
  method: 'subscription' | 'apiKey' | null;
  plan: string | null;
  /** The email as the kernel masks it ("s•••@gmail.com"). */
  account: string | null;
  /** The email as the program tells it. It shows only after Show. */
  email?: string | null | undefined;
  accountId?: string | null | undefined;
  orgId?: string | null | undefined;
  /** The name of the organization, when the program tells it. */
  org?: string | null | undefined;
}

/** What an assistant of your own is: a program that Moss starts, or the address of a model. */
export type OwnSpec =
  | { kind: 'agent'; command: string; args: string[] }
  | { kind: 'model'; baseUrl: string; model: string };

export interface ProfileInfo {
  id: string;
  name: string;
  createdAt: string;
  hasKey: boolean;
  auth: AuthInfo;
  problem: string | null;
  budget: { dailyUsd: number | null; dailyTokens: number | null };
  /** An assistant of your own: what it is, whether its program is on this Mac, and its model. */
  own?: OwnSpec | undefined;
  installed?: boolean | undefined;
  models?: ModelInfo[] | undefined;
}

/** The models of a profile: an assistant of your own has its own; the others share their program's. */
export function modelsOf(
  info: ProviderInfo | undefined,
  profileId: string | null | undefined,
): ModelInfo[] {
  const profile = info?.profiles.find((p) => p.id === profileId);
  return profile?.models ?? info?.models ?? [];
}

/**
 * The name of an assistant: "Claude", or the name that you gave an assistant of your own
 * ("Gemini"). An own one that is gone keeps "Your own".
 */
export function nameOf(
  providers: readonly ProviderInfo[] | null | undefined,
  provider: ProviderId,
  profileId: string | null | undefined,
): string {
  if (provider === 'own') {
    const p = providers?.find((x) => x.id === 'own')?.profiles.find((x) => x.id === profileId);
    if (p?.name) return p.name;
  }
  return providers?.find((x) => x.id === provider)?.name ?? PROVIDER_NAME[provider];
}

/** An assistant on this Mac, with its models, its modes and its profiles (assist.providers). */
export interface ProviderInfo {
  id: ProviderId;
  name: string;
  installed: boolean;
  version: string | null;
  install: string | null;
  models: ModelInfo[];
  /** Where the levels of the models come from: "initialize", "model/list", "help", "none" ... */
  effortSource?: string | undefined;
  problem: string | null;
  consentScope: string;
  canFork: boolean;
  modes?: Mode[] | undefined;
  /** Ultracode: `available` is false in the kernel, with the reason. Null: this assistant has none. */
  ultracode?: { available: boolean; reason: string | null } | undefined;
  profiles: ProfileInfo[];
}

export interface Usage {
  inputTokens: number;
  cachedTokens: number;
  outputTokens: number;
  costUsd: number | null;
}

export const NO_USAGE: Usage = { inputTokens: 0, cachedTokens: 0, outputTokens: 0, costUsd: null };

export interface SessionInfo {
  id: string;
  provider: ProviderId;
  profileId: string;
  repoId: string;
  title: string;
  model: string | null;
  /** The thinking level, or null for Auto. */
  effort: Effort | null;
  /** How much the assistant does on its own. Older kernels send none: that is Ask. */
  mode?: Mode | undefined;
  /** Ultracode is off in the kernel: this is always false. */
  ultracode?: boolean | undefined;
  commands: boolean;
  /** The skills that the user turned on (older kernels send none). */
  skills?: string[] | undefined;
  /** The MCP servers that the user turned on. */
  mcp?: string[] | undefined;
  budget: { maxUsd: number | null; maxTokens: number | null };
  state: 'idle' | 'running';
  usage: Usage & { turns: number };
  parent: { sessionId: string; turnId: string } | null;
  createdAt: string;
  updatedAt: string;
}

export interface Step {
  id: string;
  tool: string;
  target: string | null;
  state: 'running' | 'done' | 'denied' | 'failed';
  reason?: string;
  /** A command that the Auto mode ran on its own, with no question. */
  auto?: boolean;
}

export interface Edit {
  old: string;
  new: string;
}

export interface Change {
  id: string;
  path: string;
  summary: string;
  isNew: boolean;
  baseSha: string | null;
  edits: Edit[];
  diff: string;
  added: number;
  removed: number;
  createdAt: string;
  state: 'waiting' | 'kept' | 'skipped';
}

export interface Question {
  question: string;
  header: string;
  options: Array<{ label: string; description: string }>;
  multiSelect: boolean;
}

export type Waiting =
  | {
      kind: 'approval';
      requestId: string;
      command: string;
      description: string | null;
      cwd: string;
    }
  | { kind: 'question'; requestId: string; questions: Question[] }
  /** A skill, or a tool of an MCP server, that the user turned on: each use asks. */
  | {
      kind: 'tool';
      requestId: string;
      source: 'skill' | 'mcp';
      name: string;
      tool: string | null;
      input: string;
    };

/** What a session can turn on (assist.extras): no definition, only the command and the host. */
export interface Extras {
  skills: Array<{
    name: string;
    description: string;
    source: 'user' | 'repo';
    files: number;
    on: boolean;
  }>;
  mcp: Array<{
    name: string;
    source: 'user' | 'repo';
    command: string | null;
    host: string | null;
    on: boolean;
  }>;
  skillsNote: string | null;
  mcpNote: string | null;
}

export interface Limit {
  status: string;
  resetsAt: string | null;
  usedPercent: number | null;
  window: string | null;
}

export type TurnErrorCode =
  | 'auth'
  | 'limit'
  | 'budget'
  | 'missing'
  | 'cancelled'
  | 'network'
  | 'failed';

export type TurnState = 'running' | 'done' | 'failed' | 'cancelled' | 'limited';

export interface Turn {
  id: string;
  prompt: string;
  at: string;
  text: string;
  thinking: string;
  steps: Step[];
  changes: Change[];
  usage: Usage;
  state: TurnState;
  error: { code: TurnErrorCode; message: string } | null;
  waiting: Waiting | null;
  limit: Limit | null;
  resetsAt: string | null;
  finishedAt: string | null;
  /** The mode that the turn ran in (older records have none). */
  mode: Mode | null;
  /** The plan that a turn of the Plan mode ended with, or null. */
  plan: string | null;
  /** The last event of the turn that the panel folded in. */
  seq: number;
}

export interface Thread {
  session: SessionInfo;
  turns: Turn[];
}

/** An "assist.event": the fields of the session, the kind and the data of that kind. */
export interface AssistEvent {
  sessionId: string;
  turnId: string;
  seq: number;
  kind: string;
  [key: string]: unknown;
}

export function isAssistEvent(value: unknown): value is AssistEvent {
  if (!value || typeof value !== 'object') return false;
  const e = value as Record<string, unknown>;
  return (
    typeof e.sessionId === 'string' &&
    typeof e.turnId === 'string' &&
    typeof e.seq === 'number' &&
    typeof e.kind === 'string'
  );
}

export function newTurn(id: string, prompt: string, at: string): Turn {
  return {
    id,
    prompt,
    at,
    text: '',
    thinking: '',
    steps: [],
    changes: [],
    usage: NO_USAGE,
    state: 'running',
    error: null,
    waiting: null,
    limit: null,
    resetsAt: null,
    finishedAt: null,
    mode: null,
    plan: null,
    seq: 0,
  };
}

/** The mode of a session: Ask when the kernel tells none. */
export const modeOfSession = (s: Pick<SessionInfo, 'mode'>): Mode => s.mode ?? START_MODE;

/** A turn as the kernel keeps it (assist.session.get). */
export function turnOfRecord(r: Record<string, unknown>): Turn {
  const t = newTurn(String(r.id), String(r.prompt ?? ''), String(r.at ?? ''));
  return {
    ...t,
    text: String(r.text ?? ''),
    thinking: String(r.thinking ?? ''),
    steps: Array.isArray(r.steps) ? (r.steps as Step[]) : [],
    changes: Array.isArray(r.changes) ? (r.changes as Change[]) : [],
    usage: (r.usage as Usage | undefined) ?? NO_USAGE,
    state: (r.state as TurnState | undefined) ?? 'done',
    error: (r.error as Turn['error'] | undefined) ?? null,
    finishedAt: typeof r.finishedAt === 'string' ? r.finishedAt : null,
    mode: isMode(r.mode) ? r.mode : null,
    plan: typeof r.plan === 'string' ? r.plan : null,
  };
}

const str = (v: unknown): string => (typeof v === 'string' ? v : '');

function foldTurn(turn: Turn, e: AssistEvent): Turn {
  switch (e.kind) {
    case 'text':
      return { ...turn, text: turn.text + str(e.delta) };
    case 'thinking':
      return { ...turn, thinking: turn.thinking + str(e.delta) };
    case 'step': {
      const known = turn.steps.find((s) => s.id === str(e.stepId));
      const step: Step = {
        id: str(e.stepId),
        tool: str(e.tool),
        target: typeof e.target === 'string' ? e.target : null,
        state: (e.state as Step['state']) ?? 'running',
        ...(typeof e.reason === 'string' ? { reason: e.reason } : {}),
        // A later update keeps the mark of a step that ran on its own.
        ...(e.auto === true || known?.auto === true ? { auto: true } : {}),
      };
      const at = turn.steps.findIndex((s) => s.id === step.id);
      const steps =
        at < 0 ? [...turn.steps, step] : turn.steps.map((s, i) => (i === at ? step : s));
      return { ...turn, steps };
    }
    case 'usage':
      return { ...turn, usage: (e.usage as Usage | undefined) ?? turn.usage };
    case 'limit':
      return {
        ...turn,
        limit: {
          status: str(e.status),
          resetsAt: typeof e.resetsAt === 'string' ? e.resetsAt : null,
          usedPercent: typeof e.usedPercent === 'number' ? e.usedPercent : null,
          window: typeof e.window === 'string' ? e.window : null,
        },
      };
    case 'approval':
      return {
        ...turn,
        waiting: {
          kind: 'approval',
          requestId: str(e.requestId),
          command: str(e.command),
          description: typeof e.description === 'string' ? e.description : null,
          cwd: str(e.cwd),
        },
      };
    case 'question':
      return {
        ...turn,
        waiting: {
          kind: 'question',
          requestId: str(e.requestId),
          questions: Array.isArray(e.questions) ? (e.questions as Question[]) : [],
        },
      };
    case 'tool':
      return {
        ...turn,
        waiting: {
          kind: 'tool',
          requestId: str(e.requestId),
          source: e.source === 'skill' ? 'skill' : 'mcp',
          name: str(e.name),
          tool: typeof e.tool === 'string' ? e.tool : null,
          input: str(e.input),
        },
      };
    case 'plan':
      return { ...turn, plan: typeof e.text === 'string' ? e.text : turn.plan };
    case 'answered':
      return turn.waiting?.requestId === e.requestId ? { ...turn, waiting: null } : turn;
    case 'change': {
      const change = e.change as Change | undefined;
      if (!change || typeof change.id !== 'string') return turn;
      const rest = turn.changes.filter((c) => c.id !== change.id);
      return { ...turn, changes: [...rest, change] };
    }
    case 'done':
    case 'error':
      return {
        ...turn,
        state: (e.state as TurnState | undefined) ?? (e.kind === 'done' ? 'done' : 'failed'),
        usage: (e.usage as Usage | undefined) ?? turn.usage,
        error: (e.error as Turn['error'] | undefined) ?? null,
        resetsAt: typeof e.resetsAt === 'string' ? e.resetsAt : null,
        waiting: null,
        finishedAt: new Date().toISOString(),
      };
    default:
      return turn;
  }
}

/** Fold one event into a thread. An event that came before (its seq) changes nothing. */
export function reduceEvent(thread: Thread, e: AssistEvent): Thread {
  if (e.sessionId !== thread.session.id) return thread;
  const at = thread.turns.findIndex((t) => t.id === e.turnId);
  if (e.kind === 'turn') {
    if (at >= 0) return thread;
    const turn = {
      ...newTurn(e.turnId, str(e.prompt), str(e.at)),
      mode: isMode(e.mode) ? e.mode : null,
      seq: e.seq,
    };
    return { session: { ...thread.session, state: 'running' }, turns: [...thread.turns, turn] };
  }
  const base = at >= 0 ? thread.turns[at] : newTurn(e.turnId, '', '');
  if (!base || e.seq <= base.seq) return thread;
  const turn = { ...foldTurn(base, e), seq: e.seq };
  const turns =
    at >= 0 ? thread.turns.map((t, i) => (i === at ? turn : t)) : [...thread.turns, turn];
  const ended = e.kind === 'done' || e.kind === 'error';
  const session: SessionInfo = ended
    ? {
        ...thread.session,
        state: 'idle',
        usage: {
          ...thread.session.usage,
          inputTokens: thread.session.usage.inputTokens + turn.usage.inputTokens,
          cachedTokens: thread.session.usage.cachedTokens + turn.usage.cachedTokens,
          outputTokens: thread.session.usage.outputTokens + turn.usage.outputTokens,
          turns: thread.session.usage.turns + 1,
        },
      }
    : thread.session;
  return { session, turns };
}

/** The turn that runs now, or null. */
export function runningTurn(thread: Thread | null): Turn | null {
  const last = thread?.turns[thread.turns.length - 1];
  return last && last.state === 'running' ? last : null;
}

// ---- hunks ----------------------------------------------------------------------------------------

/** The hunks that you keep: an edit is kept unless you skipped it. */
export function keptEdits(change: Pick<Change, 'edits'>, skipped: ReadonlySet<number>): Edit[] {
  return change.edits.filter((_, i) => !skipped.has(i));
}

/** The text of a file after its kept edits. Each old text must be in the file once. */
export function applyEdits(text: string, edits: readonly Edit[], isNew = false): string {
  if (isNew) return edits[0]?.new ?? '';
  let out = text;
  for (const [i, e] of edits.entries()) {
    const at = out.indexOf(e.old);
    if (at < 0 || out.indexOf(e.old, at + 1) >= 0)
      throw new Error(
        `The file changed after the assistant read it: hunk ${i + 1} does not fit now.`,
      );
    out = out.slice(0, at) + e.new + out.slice(at + e.old.length);
  }
  return out;
}

export type HunkLine = ['+' | '-', string];

/** The lines of a hunk: the old lines, then the new ones. */
export function hunkLines(edit: Edit): HunkLine[] {
  const split = (s: string) => (s === '' ? [] : s.replace(/\n$/, '').split('\n'));
  return [
    ...split(edit.old).map((l): HunkLine => ['-', l]),
    ...split(edit.new).map((l): HunkLine => ['+', l]),
  ];
}

/** The first line of a hunk in a text (1-based), or null when its old text is not there once. */
export function lineOfEdit(text: string, edit: Edit): number | null {
  if (edit.old === '') return null;
  const at = text.indexOf(edit.old);
  if (at < 0 || text.indexOf(edit.old, at + 1) >= 0) return null;
  let line = 1;
  for (let i = 0; i < at; i++) if (text.charCodeAt(i) === 10) line++;
  return line;
}

/** The line of a hunk from the unified diff of its change, or null. */
export function lineInDiff(diff: string, edit: Edit): number | null {
  const first = edit.old.split('\n')[0] ?? '';
  if (!first.trim()) return null;
  let line = 0;
  for (const l of diff.split('\n')) {
    const h = /^@@ -(\d+)/.exec(l);
    if (h) {
      line = Number(h[1]);
      continue;
    }
    if (line === 0 || l.startsWith('+')) continue;
    if (l.startsWith('-') && l.slice(1) === first) return line;
    line++;
  }
  return null;
}

export type WordPart = ['=' | '-' | '+', string];

/** A change of one line in words: the same start and end, and what goes out and comes in. */
export function wordDiff(before: string, after: string): WordPart[] {
  const words = (s: string) => s.match(/\w+|\s+|[^\w\s]/g) ?? [];
  const a = words(before);
  const b = words(after);
  let s = 0;
  while (s < a.length && s < b.length && a[s] === b[s]) s++;
  let e = 0;
  while (e < a.length - s && e < b.length - s && a[a.length - 1 - e] === b[b.length - 1 - e]) e++;
  // A changed part keeps its brackets whole: "joinLines(out)", not "joinLines(out".
  const open = (xs: string[]) =>
    xs.reduce((n, w) => n + (w === '(' || w === '[' || w === '{' ? 1 : 0), 0) !==
    xs.reduce((n, w) => n + (w === ')' || w === ']' || w === '}' ? 1 : 0), 0);
  while (e > 0 && (open(a.slice(s, a.length - e)) || open(b.slice(s, b.length - e)))) e--;
  const parts: WordPart[] = [];
  const push = (kind: WordPart[0], list: string[]) => {
    if (list.length) parts.push([kind, list.join('')]);
  };
  push('=', a.slice(0, s));
  push('-', a.slice(s, a.length - e));
  push('+', b.slice(s, b.length - e));
  push('=', a.slice(a.length - e));
  return parts;
}

// ---- Duet -----------------------------------------------------------------------------------------

export interface HunkRef {
  path: string;
  edit: Edit;
}

export interface Comparison {
  /** Hunks that both made, the same way. */
  same: HunkRef[];
  /** Hunks that change the same old text in different ways. */
  clash: Array<{ path: string; a: Edit; b: Edit }>;
  onlyA: HunkRef[];
  onlyB: HunkRef[];
}

const norm = (s: string) =>
  s
    .split('\n')
    .map((l) => l.trimEnd())
    .join('\n')
    .trim();

function hunksOf(changes: ReadonlyArray<Pick<Change, 'path' | 'edits'>>): HunkRef[] {
  return changes.flatMap((c) => c.edits.map((edit) => ({ path: c.path, edit })));
}

/** Compare the changes of two assistants, hunk by hunk. */
export function compareChanges(
  a: ReadonlyArray<Pick<Change, 'path' | 'edits'>>,
  b: ReadonlyArray<Pick<Change, 'path' | 'edits'>>,
): Comparison {
  const out: Comparison = { same: [], clash: [], onlyA: [], onlyB: [] };
  const rest = hunksOf(b);
  for (const h of hunksOf(a)) {
    const same = rest.findIndex(
      (o) =>
        o.path === h.path &&
        norm(o.edit.old) === norm(h.edit.old) &&
        norm(o.edit.new) === norm(h.edit.new),
    );
    if (same >= 0) {
      out.same.push(h);
      rest.splice(same, 1);
      continue;
    }
    const clash = rest.findIndex((o) => o.path === h.path && norm(o.edit.old) === norm(h.edit.old));
    if (clash >= 0) {
      const o = rest[clash] as HunkRef;
      out.clash.push({ path: h.path, a: h.edit, b: o.edit });
      rest.splice(clash, 1);
      continue;
    }
    out.onlyA.push(h);
  }
  out.onlyB = rest;
  return out;
}

/** "Merge both": the same hunks once, and the hunks that only one made. A clash waits for you. */
export function mergeHunks(c: Comparison): HunkRef[] {
  return [...c.same, ...c.onlyA, ...c.onlyB];
}

// ---- Relay ----------------------------------------------------------------------------------------

export const ROLES = ['plan', 'write', 'review'] as const;
export type Role = (typeof ROLES)[number];

export const ROLE_NOTE: Record<Role, string> = {
  plan: 'Reads the repo. Writes steps, no changes.',
  write: 'Turns the plan into changes.',
  review: 'Reads the changes. Gives a verdict.',
};

export function relayPrompt(
  role: Role,
  task: string,
  parts: {
    plan?: string;
    changes?: ReadonlyArray<Pick<Change, 'path' | 'diff'>>;
    review?: string;
  } = {},
): string {
  if (role === 'plan')
    return `Plan this task for the repo. Read what you need. Write short numbered steps. Propose no changes.\n\nTask: ${task}`;
  if (role === 'write') {
    const review = parts.review
      ? `\n\nA review of your last changes. Fix what it asks:\n${parts.review}`
      : '';
    return `Make the changes for this task. Propose each change.\n\nTask: ${task}\n\nPlan:\n${parts.plan ?? '(no plan)'}${review}`;
  }
  const diffs = (parts.changes ?? []).map((c) => `--- ${c.path}\n${c.diff}`).join('\n\n');
  return `Review these changes for the task. Start with one line: your verdict. Then list notes, one a line, each starting with MUST or MAYBE, then path:line and the note. Propose no changes.\n\nTask: ${task}\n\nChanges:\n${diffs || '(no changes)'}`;
}

export interface ReviewNote {
  level: 'must' | 'maybe';
  text: string;
}

/** The verdict and the notes of a review. */
export function reviewOf(text: string): { verdict: string; notes: ReviewNote[] } {
  const lines = text
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
  const notes: ReviewNote[] = [];
  let verdict = '';
  for (const l of lines) {
    const m = /^[-*\d.)\s]*(MUST|MAYBE)\b[:\s-]*(.*)$/i.exec(l);
    if (m) {
      const level = (m[1] ?? '').toLowerCase() === 'must' ? 'must' : 'maybe';
      notes.push({ level, text: m[2] ?? '' });
    } else if (!verdict) verdict = l;
  }
  return { verdict, notes };
}

// ---- receipts and usage ---------------------------------------------------------------------------

/** 12400 → "12.4k", 980 → "980", 1250000 → "1.3M". */
export function fmtTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1000) return `${(n / 1000).toFixed(1)}k`;
  return String(Math.round(n));
}

export function fmtUsd(n: number): string {
  return n < 0.01 && n > 0 ? '< $0.01' : `$${n.toFixed(2)}`;
}

/** The three parts of a receipt bar, as whole shares of 100 (none smaller than 1 when it is there). */
export function receiptShares(u: Usage): [number, number, number] {
  const all = u.inputTokens + u.cachedTokens + u.outputTokens;
  if (all === 0) return [0, 0, 0];
  const part = (n: number) => (n === 0 ? 0 : Math.max(1, Math.round((n / all) * 100)));
  return [part(u.inputTokens), part(u.cachedTokens), part(u.outputTokens)];
}

export interface DayTotal {
  date: string;
  provider: ProviderId;
  profileId: string;
  /** The model of the runs, or null when the program did not tell it (older rows have none). */
  model?: string | null | undefined;
  turns: number;
  inputTokens: number;
  cachedTokens: number;
  outputTokens: number;
  costUsd: number | null;
}

export interface UsageView {
  today: { costUsd: number | null; tokens: number; cachedShare: number; turns: number };
  /** One entry for each of the last days, oldest first. */
  days: Array<{ date: string; input: number; cached: number; output: number }>;
  byProvider: Array<{ provider: ProviderId; tokens: number; costUsd: number | null }>;
  /** Today, one row for each model of each assistant, most tokens first. */
  byModel: Array<{
    provider: ProviderId;
    model: string | null;
    tokens: number;
    costUsd: number | null;
  }>;
}

const dayKey = (d: Date) =>
  `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

/** The view of Settings › Assistant usage: the totals of a profile (or of all), today and by day. */
export function usageView(
  totals: readonly DayTotal[],
  today: string,
  count: number,
  profileId: string | null,
): UsageView {
  const rows = totals.filter((t) => profileId === null || t.profileId === profileId);
  const sumCost = (xs: readonly DayTotal[]) =>
    xs.some((x) => x.costUsd !== null) ? xs.reduce((a, x) => a + (x.costUsd ?? 0), 0) : null;
  const now = rows.filter((r) => r.date === today);
  const tokens = now.reduce((a, r) => a + r.inputTokens + r.cachedTokens + r.outputTokens, 0);
  const input = now.reduce((a, r) => a + r.inputTokens + r.cachedTokens, 0);
  const cached = now.reduce((a, r) => a + r.cachedTokens, 0);
  const end = new Date(`${today}T12:00:00`);
  const dates: string[] = [];
  for (let i = count - 1; i >= 0; i--) {
    const d = new Date(end);
    d.setDate(d.getDate() - i);
    dates.push(dayKey(d));
  }
  return {
    today: {
      costUsd: sumCost(now),
      tokens,
      cachedShare: input === 0 ? 0 : Math.round((cached / input) * 100),
      turns: now.reduce((a, r) => a + r.turns, 0),
    },
    days: dates.map((date) => {
      const xs = rows.filter((r) => r.date === date);
      return {
        date,
        input: xs.reduce((a, r) => a + r.inputTokens, 0),
        cached: xs.reduce((a, r) => a + r.cachedTokens, 0),
        output: xs.reduce((a, r) => a + r.outputTokens, 0),
      };
    }),
    byProvider: PROVIDERS.map((provider) => {
      const xs = now.filter((r) => r.provider === provider);
      return {
        provider,
        tokens: xs.reduce((a, r) => a + r.inputTokens + r.cachedTokens + r.outputTokens, 0),
        costUsd: sumCost(xs),
      };
    }).filter((p) => p.tokens > 0),
    byModel: [
      ...now
        .reduce((m, r) => {
          const key = `${r.provider}|${r.model ?? ''}`;
          m.set(key, [...(m.get(key) ?? []), r]);
          return m;
        }, new Map<string, DayTotal[]>())
        .values(),
    ]
      .map((xs) => ({
        provider: (xs[0] as DayTotal).provider,
        model: (xs[0] as DayTotal).model ?? null,
        tokens: xs.reduce((a, r) => a + r.inputTokens + r.cachedTokens + r.outputTokens, 0),
        costUsd: sumCost(xs),
      }))
      .filter((m) => m.tokens > 0)
      .sort((a, b) => b.tokens - a.tokens),
  };
}

export const todayKey = (now = new Date()) => dayKey(now);

// ---- proof runs -----------------------------------------------------------------------------------

/**
 * The verdict of a proof run, the one reading for every view of it. Only "passed" is a positive
 * result: "no-tests" ran a command that ended well with no test results, "stopped" and
 * "unknown" are no result at all. "checking" and "stale" come from `boundVerdict`: a result
 * that is not confirmed for the change of now.
 */
export interface ProofVerdict {
  kind: 'running' | 'passed' | 'no-tests' | 'failed' | 'stopped' | 'unknown' | 'checking' | 'stale';
  title: string;
  detail: string | null;
}

const failedTests = (n: number) => `${n} test${n === 1 ? '' : 's'} failed`;

/**
 * Read a proof run. The state of the native runner comes first: a stopped or failed run never
 * passes, whatever its counts say (they are a detail, often of a part of the run). A run that the
 * runner calls done passes only when the command ended with code 0, every check of the run ended
 * well and the output has passing tests and no failed one. Anything else gives no verdict.
 */
export function proofVerdict(proof: ProofInfo): ProofVerdict {
  const s = proof.summary;
  switch (proof.state) {
    case 'running':
      return { kind: 'running', title: 'Running', detail: null };
    case 'cancelled': {
      const counts = s ? `${s.passed} passed and ${s.failed} failed before the stop.` : null;
      const detail = [proof.message, counts].filter(Boolean).join(' ');
      return { kind: 'stopped', title: 'The run stopped', detail: detail || null };
    }
    case 'failed':
      return s && s.failed > 0
        ? { kind: 'failed', title: failedTests(s.failed), detail: proof.message }
        : { kind: 'failed', title: 'The run failed', detail: proof.message };
    case 'done': {
      const checks = proof.browser
        ? ['copy', 'apply', 'run', 'serve', 'browse']
        : ['copy', 'apply', 'run'];
      const complete = checks.every((c) =>
        proof.steps.some((x) => x.step === c && x.state === 'done'),
      );
      if (proof.exitCode !== 0 || !complete)
        return {
          kind: 'unknown',
          title: 'No verdict',
          detail: 'The run ended, but not every check of it ended well. Read the output.',
        };
      if (s && s.failed > 0)
        return {
          kind: 'failed',
          title: failedTests(s.failed),
          detail: 'The command ended with code 0.',
        };
      if (!s || s.passed === 0)
        return {
          kind: 'no-tests',
          title: 'The command succeeded',
          detail: s?.skipped
            ? `${s.skipped} skipped and none passed.`
            : 'Moss found no test results in its output.',
        };
      return { kind: 'passed', title: `${s.passed} passed`, detail: null };
    }
    default:
      return {
        kind: 'unknown',
        title: 'No verdict',
        detail: `The run ended in a state that Moss does not know ("${String(proof.state)}"). Read the output.`,
      };
  }
}

/** What changed since a run (from `proof.check`), and unsaved edits of the editor. */
export type StaleReason = ProofStale | 'unsaved';

/** Whether a run still describes the change of now. */
export type ProofBinding =
  | { state: 'checking' }
  | { state: 'fresh' }
  | { state: 'stale'; stale: StaleReason[] }
  | { state: 'unbound' };

const STALE_WORDS: Record<StaleReason, string> = {
  patch: 'the kept hunks changed',
  base: 'the project changed',
  toolchain: 'a program of the toolchain changed',
  unsaved: 'a file has unsaved edits',
};

/**
 * A result counts only for the change that the run tested. A pass, or a command that succeeded,
 * shows as such only while the receipt of the run matches the change of now; until the check
 * answers, after a change, or for a run with no receipt (history), it is no result. A failure
 * or a stop makes no claim to withdraw.
 */
export function boundVerdict(verdict: ProofVerdict, binding: ProofBinding): ProofVerdict {
  if (verdict.kind !== 'passed' && verdict.kind !== 'no-tests') return verdict;
  switch (binding.state) {
    case 'fresh':
      return verdict;
    case 'checking':
      return {
        kind: 'checking',
        title: 'Checking the result',
        detail: `${verdict.title}. Moss checks that the run matches the change of now.`,
      };
    case 'stale': {
      const words = binding.stale.map((r) => STALE_WORDS[r]);
      const why =
        words.length > 1 ? `${words.slice(0, -1).join(', ')} and ${words.at(-1)}` : words[0];
      return {
        kind: 'stale',
        title: 'Out of date',
        detail: `${verdict.title} for an earlier version: ${why}. Run the proof again.`,
      };
    }
    case 'unbound':
      return {
        kind: 'stale',
        title: 'Historical result',
        detail: `${verdict.title}, but Moss cannot match this run with the change of now. Run the proof again.`,
      };
  }
}

/**
 * The record of a run after a new answer of the kernel. A run ends once: an answer that says
 * something else after the end (a slow answer from before it, a late event) changes nothing.
 * The same end with more detail (the clean step) is taken.
 */
export function settleProof(before: ProofInfo | undefined, next: ProofInfo): ProofInfo {
  return before && before.state !== 'running' && next.state !== before.state ? before : next;
}

export interface Failure {
  name: string;
  where: string | null;
  detail: string | null;
}

/**
 * The failed tests in the output of a test run (Vitest, Jest and pytest
 * write them this way). At most 12; the rest stay in the output.
 */
export function failuresOf(output: string): Failure[] {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: the colors of a terminal start with ESC.
  const lines = output.replace(/\x1b\[[0-9;]*m/g, '').split('\n');
  const out: Failure[] = [];
  for (let i = 0; i < lines.length && out.length < 12; i++) {
    const l = lines[i] ?? '';
    const m =
      /^\s*(?:FAIL|×|✕|✗)\s+(\S+?\.\w+)\s*(?:>|›)\s*(.+?)\s*(?:\d+ms)?$/.exec(l) ??
      /^\s*●\s+(?:(\S+?\.\w+)\s*›\s*)?(.+)$/.exec(l) ??
      /^FAILED\s+(\S+?)::(\S+)/.exec(l);
    if (!m) continue;
    const name = (m[2] ?? '').replace(/\s*>\s*/g, ' › ').trim();
    if (!name || out.some((f) => f.name === name)) continue;
    let where: string | null = m[1] ?? null;
    let detail: string | null = null;
    for (let j = i + 1; j < Math.min(lines.length, i + 30); j++) {
      const n = lines[j] ?? '';
      if (/^\s*(?:FAIL|×|✕|✗|●)\s/.test(n)) break;
      const at = /(\S+\.\w+:\d+)/.exec(n);
      if (at && (!where || !/:\d+/.test(where))) where = at[1] ?? where;
      if (/^\s*(Expected|Received|AssertionError)\b/i.test(n))
        detail = detail ? `${detail}\n${n.trim()}` : n.trim();
    }
    out.push({ name, where, detail });
  }
  return out;
}

// ---- Ask from anywhere ----------------------------------------------------------------------------

export type AskKind = 'terminal' | 'tests' | 'pulse' | 'conflict' | 'selection';

/** The words of a question from another part of Moss. The text of the source stays a quote. */
export function askText(kind: AskKind, what: string, body: string): string {
  const quote = body.length > 6000 ? `${body.slice(0, 6000)}\n…` : body;
  const lead: Record<AskKind, string> = {
    terminal: `Why does this command fail: ${what}? Find the cause in the repo.`,
    tests: `Fix the failing tests in ${what}. Propose the change.`,
    pulse: `Explain this error response of ${what}, and find the code that sends it.`,
    conflict: `Resolve the Git conflict in ${what}. Keep the intent of both sides and propose the change.`,
    selection: `About ${what}:`,
  };
  return `${lead[kind]}\n\n\`\`\`\n${quote}\n\`\`\``;
}

// ---- one brief for all ----------------------------------------------------------------------------

/** The files that each program reads as the brief of a repo. */
export const BRIEF_FILES = ['CLAUDE.md', 'AGENTS.md', 'GEMINI.md'] as const;
export type BriefFile = (typeof BRIEF_FILES)[number];

/** The brief of the repo to start from: the longest of the briefs that are there. */
export function briefStart(texts: Partial<Record<BriefFile, string>>): string {
  return BRIEF_FILES.map((f) => texts[f] ?? '').reduce((a, t) => (t.length > a.length ? t : a), '');
}
