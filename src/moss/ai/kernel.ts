/**
 * The calls of the assistant panels to the kernel (the group "panels"):
 * assist.*, proof.* and security.*. Each call names what it sends; the
 * kernel checks every argument again.
 */
import { KernelCallError, kernel } from '@engine';
import type {
  Effort,
  Extras,
  Mode,
  OwnSpec,
  ProviderId,
  ProviderInfo,
  SessionInfo,
} from './model.ts';

export type { ProfileInfo, ProviderInfo } from './model.ts';

/** What `term.open` gives, and so `assist.auth.login` and `assist.install`: a terminal of a task. */
export interface TermOpen {
  terminal: {
    id: string;
    repoId: string;
    state: 'running' | 'exited';
    exitCode: number | null;
  };
  /** The output so far, as text. */
  scrollback: string;
  /** The number of its last chunk. */
  seq: number;
}

/** An error in plain words, and whether the repo needs a consent first. */
export class AiProblem extends Error {
  readonly code: string | null;
  readonly consent: boolean;
  /** The consent of the repo that is missing: "write" or "shell" (a provider has its own name). */
  readonly scope: string | null;
  constructor(
    message: string,
    code: string | null = null,
    consent = false,
    scope: string | null = null,
  ) {
    super(message);
    this.code = code;
    this.consent = consent;
    this.scope = scope;
  }
}

export function problemOf(error: unknown): AiProblem {
  if (error instanceof AiProblem) return error;
  if (error instanceof KernelCallError) {
    const consent = error.code === 'E_DENIED' && error.details?.consent === 'needed';
    if (error.code === 'E_DENIED' && /capabilit|panels/i.test(error.message) && !consent)
      return new AiProblem(
        'The kernel of Moss has no assistant panels yet. Update it.',
        error.code,
      );
    const scope = typeof error.details?.scope === 'string' ? error.details.scope : null;
    return new AiProblem(error.message, error.code, consent, scope);
  }
  return new AiProblem(error instanceof Error ? error.message : 'The assistant did not answer.');
}

async function call<T>(name: string, args: Record<string, unknown>, ms = 30_000): Promise<T> {
  try {
    return await kernel.call<T>(name, args, ms);
  } catch (error) {
    throw problemOf(error);
  }
}

// ---- providers, consents, profiles ----------------------------------------------------------------

/**
 * The assistants on this Mac. `deep` asks each program for its models and their levels (it takes
 * a few seconds; the kernel keeps the answer for ten minutes). `refresh` skips the kernel's cache of
 * 30 seconds: use it after a sign-in or an install.
 */
export const providers = (opts: { deep?: boolean; refresh?: boolean } = {}) =>
  call<{ providers: ProviderInfo[] }>(
    'assist.providers',
    { ...(opts.deep ? { deep: true } : {}), ...(opts.refresh ? { refresh: true } : {}) },
    120_000,
  );

/**
 * The consent of a provider for a repo: the kernel shows its own dialog. Each assistant of your own
 * has its own consent, so "own" names the profile too.
 */
export const consent = (repoId: string, provider: ProviderId, profileId?: string) =>
  call(
    'assist.consent',
    { repoId, provider, ...(provider === 'own' && profileId ? { profileId } : {}) },
    180_000,
  );

/** Take back the consent of a provider for a repo: no dialog; its turns in the repo stop. */
export const revokeConsent = (repoId: string, provider: ProviderId, profileId?: string) =>
  call<{ granted: boolean }>('assist.consent', {
    repoId,
    provider,
    ...(provider === 'own' && profileId ? { profileId } : {}),
    allow: false,
  });

export const setKey = (provider: ProviderId, profileId: string, value: string | null) =>
  call<{ hasKey: boolean }>('assist.auth.key', { provider, profileId, value }, 180_000);

/**
 * Open the sign-in of a profile in a terminal of the repo. One task is one terminal: a second call
 * gives the same terminal back and starts no other program.
 */
export const login = (provider: ProviderId, profileId: string, repoId: string) =>
  call<TermOpen>('assist.auth.login', { provider, profileId, repoId, cols: 80, rows: 10 }, 180_000);

/** Open the official install of a program in a terminal of the repo, after the dialog of the kernel. */
export const install = (provider: ProviderId, repoId: string) =>
  call<TermOpen>('assist.install', { provider, repoId, cols: 80, rows: 10 }, 180_000);

export const closeTerminal = (repoId: string, id: string) =>
  call<{ closed: boolean }>('term.close', { repoId, id });

export const addProfile = (provider: ProviderId, name: string) =>
  call<{ profile: { id: string; name: string } }>('assist.profile.add', { provider, name });

export const removeProfile = (provider: ProviderId, profileId: string) =>
  call('assist.profile.remove', { provider, profileId }, 180_000);

/**
 * Add an assistant of your own. A program asks first, in a dialog that shows what will run; a key
 * asks too, and goes to the vault.
 */
export const addOwn = (name: string, spec: OwnSpec, apiKey?: string) =>
  call<{ profile: { id: string; name: string; own: OwnSpec } }>(
    'assist.own.add',
    { name, spec, ...(apiKey ? { apiKey } : {}) },
    180_000,
  );

/** Change one: another program or address asks again, and ends its consents in each repo. */
export const updateOwn = (profileId: string, name: string, spec: OwnSpec) =>
  call<{ profile: { id: string; name: string; own: OwnSpec }; consentsEnded: boolean }>(
    'assist.own.update',
    { profileId, name, spec },
    180_000,
  );

export const setBudget = (
  provider: ProviderId,
  profileId: string,
  dailyUsd: number | null,
  dailyTokens: number | null,
) => call('assist.budget', { provider, profileId, dailyUsd, dailyTokens });

// ---- sessions and turns ---------------------------------------------------------------------------

export const startSession = (args: {
  provider: ProviderId;
  repoId: string;
  profileId?: string;
  model?: string;
  effort?: Effort;
  mode?: Mode;
}) => call<{ session: SessionInfo }>('assist.session.start', args, 60_000);

/** What a session can change. A level that the model lacks is refused: its message names the levels. */
export interface SessionPatch {
  model?: string | null;
  /** A level of the model, or null for Auto. */
  effort?: Effort | null;
  mode?: Mode;
  ultracode?: boolean;
  commands?: boolean;
  skills?: string[];
  mcp?: string[];
}

export const updateSession = (sessionId: string, patch: SessionPatch) =>
  call<{ session: SessionInfo }>('assist.session.update', { sessionId, ...patch }, 60_000);

/** The skills and the MCP servers that a session can turn on. */
export const extras = (sessionId: string) => call<Extras>('assist.extras', { sessionId });

export const forkSession = (sessionId: string, turnId: string) =>
  call<{ session: SessionInfo }>('assist.session.fork', { sessionId, turnId });

export const closeSession = (sessionId: string) => call('assist.session.close', { sessionId });

export const listSessions = (repoId?: string) =>
  call<{ sessions: SessionInfo[] }>('assist.sessions', repoId ? { repoId } : {});

export const getSession = (sessionId: string) =>
  call<{ session: SessionInfo; turns: Array<Record<string, unknown>> }>('assist.session.get', {
    sessionId,
  });

export interface SendContext {
  files?: string[];
  selection?: { path: string; from: number; to: number; text: string };
  attachments?: string[];
}

export const send = (sessionId: string, text: string, context: SendContext) =>
  call<{ turnId: string }>('assist.send', { sessionId, text, context }, 60_000);

export const attach = (sessionId: string, name: string, data: string) =>
  call<{ attachment: { id: string; name: string; size: number; masked: number } }>(
    'assist.attach',
    { sessionId, name, data },
    120_000,
  );

export const approve = (
  sessionId: string,
  requestId: string,
  decision: 'allow' | 'allow-session' | 'deny',
  answers?: Record<string, string>,
) => call('assist.approve', { sessionId, requestId, decision, ...(answers ? { answers } : {}) });

export const cancel = (sessionId: string) =>
  call<{ cancelled?: boolean }>('assist.cancel', { sessionId });

export const markChange = (sessionId: string, changeId: string, state: 'kept' | 'skipped') =>
  call('assist.change.mark', { sessionId, changeId, state });

export const ledger = (days = 14) =>
  call<{
    days: unknown[];
    sent: Array<{ at: string; provider: ProviderId; files: string[]; sessionId: string }>;
  }>('assist.ledger', { days });

// ---- proof runs -----------------------------------------------------------------------------------

export interface ProofPage {
  path: string;
  name: string | null;
  width: number;
  height: number;
  console: string[];
  errors: string[];
  requests: Array<{ url: string; reason: string }>;
}

export interface ProofInfo {
  id: string;
  repoId: string;
  state: 'running' | 'done' | 'failed' | 'cancelled';
  command: string;
  files: number;
  steps: Array<{
    step: 'copy' | 'apply' | 'run' | 'serve' | 'browse' | 'clean';
    state: 'running' | 'done' | 'failed';
    message: string | null;
  }>;
  startedAt: string;
  endedAt: string | null;
  exitCode: number | null;
  durationMs: number | null;
  summary: { passed: number; failed: number; skipped: number } | null;
  message: string | null;
  output: string;
  browser: { url: string; pages: ProofPage[] } | null;
  /**
   * What the run tested, as prints of the changes, the checks, the project and the toolchain.
   * Null when the run ended before its copy, missing from an older engine: history only.
   */
  receipt?: { patch: string; checks: string; base: string; toolchain: string } | null;
}

/** What changed since a run: its kept hunks on their base, the project, the toolchain. */
export type ProofStale = 'patch' | 'base' | 'toolchain';

export const runProof = (args: {
  repoId: string;
  changes: Array<{ path: string; content: string | null }>;
  command: string;
  browser?: { serve: string; url: string; paths?: string[] };
}) => call<{ proofId: string }>('proof.run', args, 180_000);

export const getProof = (proofId: string) => call<{ proof: ProofInfo }>('proof.get', { proofId });

export const cancelProof = (proofId: string) => call('proof.cancel', { proofId });

/** Compare a run with the changes that would be written now (the input of `runProof`). */
export const checkProof = (
  proofId: string,
  changes: Array<{ path: string; content: string | null }>,
) => call<{ bound: boolean; stale: ProofStale[] }>('proof.check', { proofId, changes }, 60_000);

export const proofShot = (proofId: string, name: string) =>
  call<{ name: string; width: number; height: number; data: string }>('proof.shot', {
    proofId,
    name,
  });

// ---- the security check ---------------------------------------------------------------------------

export type Severity = 'low' | 'medium' | 'high' | 'critical' | 'unknown';

export interface DepFinding {
  id: string;
  aliases: string[];
  summary: string;
  severity: Severity;
  malicious: boolean;
  package: { ecosystem: string; name: string; version: string; file: string };
  fixed: string | null;
  references: string[];
}

export interface SecretFinding {
  id: string;
  kind: string;
  label: string;
  where: 'tree' | 'history';
  path: string;
  line: number | null;
  commit: string | null;
  preview: string | null;
}

export interface ToolUpdate {
  id: string;
  tool: string;
  /** "self": the program updates itself; Rumi tells its version and command, no latest. */
  source: 'npm' | 'open-vsx' | 'self';
  installed: string | null;
  latest: string | null;
  update: boolean;
  command: string | null;
}

export interface ScanInfo {
  id: string;
  repoId: string;
  state: 'running' | 'done' | 'failed' | 'cancelled';
  startedAt: string;
  endedAt: string | null;
  message: string | null;
  steps: Array<{ part: 'deps' | 'secrets' | 'updates'; state: string; message: string | null }>;
  deps: { files: string[]; packages: number; truncated: boolean; findings: DepFinding[] } | null;
  secrets: {
    files: number;
    commits: number;
    git: boolean;
    truncated: boolean;
    findings: SecretFinding[];
  } | null;
  updates: ToolUpdate[] | null;
  counts: {
    packages: number;
    problems: number;
    malicious: number;
    critical: number;
    high: number;
    secrets: number;
    updates: number;
  };
}

export const securityConsent = (repoId: string) =>
  call<{ granted: boolean }>('security.consent', { repoId }, 180_000);

export const scan = (repoId: string) => call<{ scanId: string }>('security.scan', { repoId });

export const getScan = (scanId: string) => call<{ scan: ScanInfo }>('security.get', { scanId });

export const lastScan = (repoId: string) =>
  call<{ scan: ScanInfo | null }>('security.last', { repoId });

export const upgrade = (repoId: string, findingIds: string[]) =>
  call<{
    changes: Array<Record<string, unknown>>;
    skipped: Array<{ findingId: string; reason: string }>;
  }>('security.upgrade', { repoId, findingIds }, 60_000);

// ---- files ----------------------------------------------------------------------------------------

/** The text of a file of the repo and its sha, or null when there is no such file. */
export async function readText(
  repoId: string,
  path: string,
): Promise<{ content: string; sha: string | null } | null> {
  try {
    const r = await kernel.call<{ content: string; encoding: string; sha: string | null }>(
      'fs.read',
      { repoId, path, maxBytes: 1024 * 1024 },
    );
    return r.encoding === 'utf8' ? { content: r.content, sha: r.sha } : null;
  } catch (error) {
    if (error instanceof KernelCallError && error.code === 'E_NOT_FOUND') return null;
    throw problemOf(error);
  }
}

/**
 * Write a file against the sha that it had ("create" for a new file, null for a file whose sha is
 * not known). Needs the write consent.
 */
export const writeText = (
  repoId: string,
  path: string,
  content: string,
  base: string | 'create' | null,
) =>
  call<{ sha: string }>('fs.write', {
    repoId,
    path,
    content,
    ...(base === 'create' ? { create: true } : base ? { baseSha: base } : {}),
  });

// ---- events ---------------------------------------------------------------------------------------

let subscribed = false;

/** The events of the panels: one subscription for each link to the kernel. */
export function onPanelEvent(fn: (topic: string, data: unknown) => void): () => void {
  if (!subscribed) {
    subscribed = true;
    const topics = ['assist.*', 'proof.*', 'security.*'];
    kernel.onState((s) => {
      if (s === 'online') void kernel.call('bus.subscribe', { topics }).catch(() => {});
    });
    void kernel.call('bus.subscribe', { topics }).catch(() => {});
  }
  return kernel.onEvent((e) => {
    if (/^(assist|proof|security)\./.test(e.event)) fn(e.event, e.data);
  });
}
