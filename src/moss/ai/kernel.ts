/**
 * The calls of the assistant panels to the kernel (the group "panels"):
 * assist.*, proof.* and security.*. Each call names what it sends; the
 * kernel checks every argument again.
 */
import { KernelCallError, kernel } from '@rumi/app-sdk';
import type { Effort, Extras, ProviderId, SessionInfo } from './model.ts';

export interface ProfileInfo {
  id: string;
  name: string;
  createdAt: string;
  hasKey: boolean;
  auth: {
    signedIn: boolean;
    method: 'subscription' | 'apiKey' | null;
    plan: string | null;
    account: string | null;
  };
  problem: string | null;
  budget: { dailyUsd: number | null; dailyTokens: number | null };
}

export interface ProviderInfo {
  id: ProviderId;
  name: string;
  installed: boolean;
  version: string | null;
  install: string | null;
  models: Array<{ value: string; name: string; description: string }>;
  problem: string | null;
  consentScope: string;
  canFork: boolean;
  profiles: ProfileInfo[];
}

/** An error in plain words, and whether the repo needs a consent first. */
export class AiProblem extends Error {
  readonly code: string | null;
  readonly consent: boolean;
  constructor(message: string, code: string | null = null, consent = false) {
    super(message);
    this.code = code;
    this.consent = consent;
  }
}

export function problemOf(error: unknown): AiProblem {
  if (error instanceof AiProblem) return error;
  if (error instanceof KernelCallError) {
    const consent = error.code === 'E_DENIED' && error.details?.consent === 'needed';
    if (error.code === 'E_DENIED' && /capabilit|panels/i.test(error.message) && !consent)
      return new AiProblem(
        'This version of Rumi has no assistant panels yet. Update Rumi.',
        error.code,
      );
    return new AiProblem(error.message, error.code, consent);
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

export const providers = (deep = false) =>
  call<{ providers: ProviderInfo[] }>('assist.providers', deep ? { deep } : {}, 120_000);

/** The consent of a provider for a repo: Rumi shows its own dialog. */
export const consent = (repoId: string, provider: ProviderId) =>
  call('assist.consent', { repoId, provider }, 180_000);

/** Take back the consent of a provider for a repo: no dialog; its turns in the repo stop. */
export const revokeConsent = (repoId: string, provider: ProviderId) =>
  call<{ granted: boolean }>('assist.consent', { repoId, provider, allow: false });

export const setKey = (provider: ProviderId, profileId: string, value: string | null) =>
  call<{ hasKey: boolean }>('assist.auth.key', { provider, profileId, value }, 180_000);

export const login = (provider: ProviderId, profileId: string, repoId: string) =>
  call('assist.auth.login', { provider, profileId, repoId, cols: 100, rows: 30 }, 180_000);

export const install = (provider: ProviderId, repoId: string) =>
  call('assist.install', { provider, repoId, cols: 100, rows: 30 }, 180_000);

export const addProfile = (provider: ProviderId, name: string) =>
  call<{ profile: { id: string; name: string } }>('assist.profile.add', { provider, name });

export const removeProfile = (provider: ProviderId, profileId: string) =>
  call('assist.profile.remove', { provider, profileId }, 180_000);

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
}) => call<{ session: SessionInfo }>('assist.session.start', args);

export const updateSession = (
  sessionId: string,
  patch: {
    model?: string | null;
    effort?: Effort | null;
    commands?: boolean;
    skills?: string[];
    mcp?: string[];
  },
) => call<{ session: SessionInfo }>('assist.session.update', { sessionId, ...patch });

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

export const cancel = (sessionId: string) => call('assist.cancel', { sessionId });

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
}

export const runProof = (args: {
  repoId: string;
  changes: Array<{ path: string; content: string | null }>;
  command: string;
  browser?: { serve: string; url: string; paths?: string[] };
}) => call<{ proofId: string }>('proof.run', args, 180_000);

export const getProof = (proofId: string) => call<{ proof: ProofInfo }>('proof.get', { proofId });

export const cancelProof = (proofId: string) => call('proof.cancel', { proofId });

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

/** Write a file against the sha that it had ("create" for a new file). Needs the write consent. */
export const writeText = (repoId: string, path: string, content: string, base: string | 'create') =>
  call<{ sha: string }>('fs.write', {
    repoId,
    path,
    content,
    ...(base === 'create' ? { create: true } : { baseSha: base }),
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
