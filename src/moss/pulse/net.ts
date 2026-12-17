/**
 * The web requests of Pulse go through Rumi (the group "net" of the kernel):
 *
 * - A consent is for one repo: Rumi keys it on the app, the repo and the host
 *   (the origin). A host and a secret that you allowed for repo A do not open
 *   repo B. Each call names its repo (repoId).
 * - net.send: only to a host that the person allowed for Moss in this repo.
 *   Rumi puts in the values of the secrets ({{secret:name}}) and masks them
 *   in the answer: Moss never sees a secret value. The host gets them.
 * - net.allow: Rumi asks the person in a dialog of the system (it names the repo).
 * - net.revoke: Rumi asks first. net.hosts: the allowed hosts, their secrets and their repos.
 *
 * An older Rumi has no such calls: each send then tells it in calm, true words.
 */
import { KernelCallError, kernel } from '@engine';
import { useMemo } from 'react';
import { create } from 'zustand';
import type { Timings } from './timing.ts';

export interface NetAnswer {
  status: number;
  statusText: string;
  httpVersion: string;
  headers: Array<[string, string]>;
  body?: string;
  bodyBase64?: string;
  bytes: number;
  truncated: boolean;
  timings: Timings;
  remoteAddress: string | null;
}

export interface SendArgs {
  /** The repo of the request: its consents decide. */
  repoId: string;
  method: string;
  url: string;
  headers: Array<[string, string]>;
  body?: string;
  bodyBase64?: string;
  /** A body with files: Enigma reads each file itself. */
  pieces?: BodyPiece[];
  timeoutMs?: number;
}

/** A piece of a body: a text (with the names of its secrets), or a file of this Mac. */
export type BodyPiece = { text: string } | { file: string };

/** A host that the person allowed for Moss in one repo. */
export interface HostInfo {
  app: string;
  /** The origin: "https://api.shop.dev". */
  host: string;
  /** For people: "api.shop.dev". */
  label: string;
  secrets: string[];
  allowedAt: string;
  /** The repo of the consent. An older Rumi gives none: such a consent counts for no repo. */
  repoId?: string;
  /** The name of the repo, for people. */
  repoName?: string;
}

/** The words of Pulse for the states of a consent: exact and true. */
export const WORDS = {
  ask: 'Moss asks you first',
  waiting: 'Waiting for your answer in the dialog',
  no: 'You said no. Nothing was sent.',
  old: 'The kernel of Moss cannot send web requests yet. Update it.',
  blocked: 'The kernel does not let this Moss send web requests.',
} as const;

/** What went wrong with a call of the group "net". */
export type NetProblem =
  | { kind: 'consent'; host: string; secrets: string[]; repoId: string | null }
  /** A file outside the repo that you did not allow yet. */
  | { kind: 'file'; file: string }
  | { kind: 'no' }
  | { kind: 'old' }
  | { kind: 'blocked' }
  | { kind: 'other'; code: string; text: string };

/** The problem of an error of a call of the group "net". */
export function problemOf(error: unknown): NetProblem {
  if (!(error instanceof KernelCallError))
    return { kind: 'other', code: 'E_INTERNAL', text: (error as Error)?.message ?? String(error) };
  const d = error.details as
    | {
        consent?: string;
        host?: string;
        file?: string;
        secrets?: unknown;
        repoId?: unknown;
        issues?: unknown;
      }
    | undefined;
  if (error.code === 'E_DENIED' && d?.consent === 'needed' && typeof d.host === 'string')
    return {
      kind: 'consent',
      host: d.host,
      secrets: Array.isArray(d.secrets)
        ? d.secrets.filter((s): s is string => typeof s === 'string')
        : [],
      repoId: typeof d.repoId === 'string' ? d.repoId : null,
    };
  if (error.code === 'E_DENIED' && d?.consent === 'needed' && typeof d.file === 'string')
    return { kind: 'file', file: d.file };
  if (error.code === 'E_CONFIRM_DENIED') return { kind: 'no' };
  if (error.code === 'E_UNKNOWN_CALL') return { kind: 'old' };
  // A Rumi from before the consents of each repo refuses the repo of a call.
  if (error.code === 'E_INVALID' && JSON.stringify(d?.issues ?? '').includes('repoId'))
    return { kind: 'old' };
  // No capability for the group "net": an install of Moss from before Pulse, or a policy of Rumi.
  if (error.code === 'E_DENIED' && /capability/i.test(error.message)) return { kind: 'blocked' };
  return { kind: 'other', code: error.code, text: error.message };
}

/** The line for people of a problem. */
export function problemText(p: NetProblem): string {
  switch (p.kind) {
    case 'consent':
    case 'file':
      return WORDS.ask;
    case 'no':
      return WORDS.no;
    case 'old':
      return WORDS.old;
    case 'blocked':
      return WORDS.blocked;
    case 'other':
      return p.text;
  }
}

/** The longest time of a request: Rumi stops it after 120 s. */
const SEND_TIMEOUT = 135_000;
/** The dialog of the system waits for the person; Rumi gives up after a minute. */
const DIALOG_TIMEOUT = 100_000;

export function netSend(args: SendArgs): Promise<NetAnswer> {
  return kernel.call<NetAnswer>('net.send', args, SEND_TIMEOUT);
}

/** Ask Rumi for a host and its secrets, for one repo (Rumi asks the person in its dialog). */
export async function netAllow(
  host: string,
  secrets: readonly string[],
  repoId: string,
): Promise<HostInfo> {
  const r = await kernel.call<{ consent: HostInfo; changed: boolean }>(
    'net.allow',
    { host, secrets: [...secrets], repoId },
    DIALOG_TIMEOUT,
  );
  putHost({ ...r.consent, repoId: r.consent.repoId ?? repoId });
  return r.consent;
}

/** End the consent of a host for one repo. Rumi asks first. */
export async function netRevoke(host: string, repoId: string): Promise<boolean> {
  const r = await kernel.call<{ revoked: boolean }>('net.revoke', { host, repoId }, DIALOG_TIMEOUT);
  if (r.revoked) dropHost(host, repoId);
  return r.revoked;
}

/** The consents of Moss: of one repo, or of each repo. */
export async function netHosts(repoId?: string): Promise<HostInfo[]> {
  const r = await kernel.call<{ hosts: HostInfo[] }>('net.hosts', repoId ? { repoId } : {});
  return r.hosts;
}

// ---- The files that a request sends ---------------------------------------------------------------

/** A file of this Mac: its path from the root of the repo, or "~/…" outside of it. */
export interface SentFile {
  path: string;
  name: string | null;
  bytes: number;
  inRepo: boolean;
}

/** Choose a file in the file chooser of the Mac: that is its consent too. Null when you cancel. */
export async function filePick(repoId: string): Promise<SentFile | null> {
  const r = await kernel.call<{ file: SentFile | null }>('net.file.pick', { repoId }, 600_000);
  return r.file;
}

/** Ask for a file outside the repo that a request names (Enigma asks in its dialog). */
export async function fileAllow(repoId: string, path: string): Promise<SentFile> {
  const r = await kernel.call<{ file: SentFile }>(
    'net.file.allow',
    { repoId, path },
    DIALOG_TIMEOUT,
  );
  return r.file;
}

export type FileState =
  | { state: 'ready'; file: SentFile }
  | { state: 'ask'; path: string }
  | { state: 'missing' };

/** Whether a file is there, and whether it may go. */
export function fileStat(repoId: string, path: string): Promise<FileState> {
  return kernel.call<FileState>('net.file.stat', { repoId, path });
}

/** The files outside the repo that you allowed for its requests. */
export async function filesAllowed(
  repoId: string,
): Promise<Array<{ path: string; allowedAt: string }>> {
  const r = await kernel.call<{ files: Array<{ path: string; allowedAt: string }> }>(
    'net.file.list',
    { repoId },
  );
  return r.files;
}

/** Take the consent of a file back. */
export async function fileForget(repoId: string, path: string): Promise<void> {
  await kernel.call('net.file.forget', { repoId, path });
}

// ---- The hosts that the person allowed -----------------------------------------------------------

interface HostsStore {
  /** The consents of Moss in each repo, or null before the first answer of Rumi. */
  hosts: HostInfo[] | null;
  /** "old": this Rumi has no group "net"; "blocked": Moss may not use it. */
  support: 'unknown' | 'yes' | 'old' | 'blocked';
  /** The consent that waits for its End dialog (endingKey), or null. */
  ending: string | null;
}

export const useHosts = create<HostsStore>(() => ({
  hosts: null,
  support: 'unknown',
  ending: null,
}));

/** The key of a consent: its repo and its host. */
export const endingKey = (repoId: string, host: string) => `${repoId}\n${host}`;

const byDate = (a: HostInfo, b: HostInfo) => a.allowedAt.localeCompare(b.allowedAt);

function putHost(h: HostInfo): void {
  useHosts.setState((s) => ({
    support: 'yes',
    hosts: [
      ...(s.hosts ?? []).filter((x) => !(x.host === h.host && x.repoId === h.repoId)),
      h,
    ].sort(byDate),
  }));
}

function dropHost(host: string, repoId: string): void {
  useHosts.setState((s) => ({
    hosts: (s.hosts ?? []).filter((x) => !(x.host === host && x.repoId === repoId)),
  }));
}

/** Read the consents of each repo again. */
export async function loadHosts(): Promise<void> {
  if (kernel.state !== 'online') return;
  try {
    const hosts = await netHosts();
    useHosts.setState({ hosts: [...hosts].sort(byDate), support: 'yes' });
  } catch (error) {
    const p = problemOf(error);
    if (p.kind === 'old' || p.kind === 'blocked') useHosts.setState({ hosts: [], support: p.kind });
  }
}

/** The consents of one repo (a list of all the consents, or null). */
export function hostsOf(all: readonly HostInfo[] | null, repoId: string | null): HostInfo[] | null {
  if (all === null) return null;
  return repoId ? all.filter((h) => h.repoId === repoId) : [];
}

/** The consents of one repo, for a component (null before the first answer of Rumi). */
export function useHostsOf(repoId: string | null): HostInfo[] | null {
  const all = useHosts((s) => s.hosts);
  return useMemo(() => hostsOf(all, repoId), [all, repoId]);
}

/** The consent of a host in a repo, or null. A consent of another repo does not count. */
export function allowedHost(repoId: string, origin: string): HostInfo | null {
  return useHosts.getState().hosts?.find((h) => h.host === origin && h.repoId === repoId) ?? null;
}

/** End the consent of a host in one repo. Rumi asks first; a "no" keeps it. */
export async function endHost(host: string, repoId: string): Promise<'ended' | 'kept' | 'failed'> {
  useHosts.setState({ ending: endingKey(repoId, host) });
  try {
    const revoked = await netRevoke(host, repoId);
    if (revoked) return 'ended';
    // Rumi revoked nothing (the consent was gone already): show its list again.
    await loadHosts();
    return 'kept';
  } catch (error) {
    const p = problemOf(error);
    return p.kind === 'no' ? 'kept' : 'failed';
  } finally {
    useHosts.setState({ ending: null });
  }
}

/** "Oct 2", or "today, 14:20", for the date of a consent. */
export function sinceText(iso: string, now = Date.now()): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const day = (x: Date) => `${x.getFullYear()}-${x.getMonth()}-${x.getDate()}`;
  const time = d.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
  if (day(d) === day(new Date(now))) return `today, ${time}`;
  if (day(d) === day(new Date(now - 86_400_000))) return `yesterday, ${time}`;
  return d.toLocaleDateString('en-US', {
    month: 'short',
    day: 'numeric',
    ...(d.getFullYear() === new Date(now).getFullYear() ? {} : { year: 'numeric' }),
  });
}

/**
 * Listen to Rumi: the events of the group "net" (a host allowed or ended in
 * a repo, also from the Settings of the desktop), and a new link to the kernel.
 * The events are a subscription of their own: an older Rumi refuses it and
 * Moss still works.
 */
let started = false;
export function startHosts(): void {
  if (started) return;
  started = true;
  const online = () => {
    void loadHosts();
    void kernel.call('bus.subscribe', { topics: ['net.*'] }).catch(() => {});
  };
  kernel.onState((s) => {
    if (s === 'online') online();
    else if (s === 'closed') useHosts.setState({ hosts: null, support: 'unknown' });
  });
  kernel.onEvent((e) => {
    if (e.event === 'net.changed') void loadHosts();
  });
  if (kernel.state === 'online') online();
}
