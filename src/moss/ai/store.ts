/**
 * The assistant panels: one store.
 *
 * - One conversation for each repo and provider (`current`); older ones
 *   stay in Sessions. A new session blooms in (`bloom` counts the opens).
 * - The events of the kernel fold into the threads (model.ts). A message
 *   that you send while a turn runs waits in the queue of its session.
 * - Keep or Skip for each hunk; Write puts the kept hunks into the editor
 *   (applySuggestion), saves the file after the write consent and tells the
 *   kernel (assist.change.mark).
 * - Relay, Duet, proof runs and the security check keep their state here.
 * - The mode, the model and the thinking level of a session change through `patchSession`: a mode
 *   that needs a consent (Keep, Auto) asks for it once, in Moss's own sheet.
 * - A sign-in or an install runs in a terminal of the kernel. Its card (`signins`) shows that
 *   terminal; one task is one card and one terminal.
 *
 * For the Assistant pill of the bottom bar: `useAi` (`open`, `provider`, `providers[].name`,
 * `threads`, `current`), `assistantWorking` and `assistantName`, `toggleAi`, `openAi` and `closeAi`.
 */
import { kernel } from '@engine';
import { useMemo } from 'react';
import { create } from 'zustand';
import { allowAccess, loadAccess, useAccess } from '../../kernel/access.ts';
import { toast } from '../../ui/toast.ts';
import { applySuggestion, save } from '../docs.ts';
import { ensureWrite } from '../files/actions.ts';
import { tabId, useCode } from '../store.ts';
import { type AccountState, stateOfAccount } from './account.ts';
import * as k from './kernel.ts';
import {
  type AskKind,
  applyEdits,
  askText,
  type Change,
  compareChanges,
  isAssistEvent,
  keptEdits,
  mergeHunks,
  modeOfSession,
  nameOf,
  type ProofBinding,
  type ProviderId,
  type Role,
  reduceEvent,
  relayPrompt,
  runningTurn,
  type SessionInfo,
  type StaleReason,
  settleProof,
  type Thread,
  turnOfRecord,
} from './model.ts';
import { type Mode, missingScopes, modeRefused, modeWhy, START_MODE } from './modes.ts';
import {
  CLOSE_AFTER_MS,
  isActive,
  linkOf,
  OUTPUT_KEPT,
  reduceSignin,
  type Signin,
  type SigninEvent,
  signinKey,
  startSignin,
  type TaskKind,
} from './signin.ts';
import { type ThriftReport, thrift } from './thrift.ts';

export type AiView =
  | 'chat'
  | 'sessions'
  | 'changes'
  | 'accounts'
  | 'modes'
  | 'security'
  | 'duet'
  | 'relay'
  | 'outbox'
  | 'brief'
  | 'proof'
  | 'own';

export interface Selection {
  path: string;
  from: number;
  to: number;
  text: string;
}

export interface RelayState {
  repoId: string;
  task: string;
  roles: Record<Role, ProviderId>;
  wait: boolean;
  step: Role | 'done';
  /** The turn of each role that ran (the last one for Write). */
  legs: Partial<Record<Role, { sessionId: string; turnId: string }>>;
  /** True when the role in `step` waits for you before it starts. */
  paused: boolean;
}

export interface DuetSide {
  provider: ProviderId;
  sessionId: string;
  turnId: string | null;
}

export interface DuetState {
  repoId: string;
  question: string;
  a: DuetSide;
  b: DuetSide;
}

/** A change from the security check: it has no session. */
export interface LooseChange extends Change {
  repoId: string;
  from: 'security';
}

/** A question that waits for its assistant: the words, and the assistant that they wait for. */
interface Held {
  text: string;
  files: string[];
  repoId: string;
  provider: ProviderId;
  /** Which assistant of your own (the provider "own" only). */
  profileId?: string | undefined;
  origin?: string | undefined;
}

/**
 * Words that wait in the queue of a session while a turn runs. `origin` names the place that
 * asked (a step of Gusto, the local cloud), so that place finds its turn when the words go.
 */
export interface Queued {
  text: string;
  files: string[];
  origin?: string | undefined;
  /** The words that the stream shows for this question, when they are not the words sent. */
  shown?: string | undefined;
}

/**
 * What a part of Moss attaches to a session in the pane: its place ("Step 4 · Test"), and the
 * context that it adds to your own words (the command of the step, its output, its files).
 */
export interface Focus {
  label: string;
  wrap: ((text: string) => { text: string; files: string[] }) | null;
}

interface AiStore {
  open: boolean;
  view: AiView;
  provider: ProviderId;
  providers: k.ProviderInfo[] | null;
  /**
   * The session in front for each repo and provider ("repoId:provider" → session id). An assistant
   * of your own is one for each profile ("repoId:own:profileId").
   */
  current: Record<string, string>;
  threads: Record<string, Thread>;
  sessions: SessionInfo[];
  /** The hunks that you skipped, for each change id. */
  skipped: Record<string, number[]>;
  queue: Record<string, Queued[]>;
  /** Where each question with an origin went, once it was sent: origin → its session and turn. */
  sent: Record<string, { sessionId: string; turnId: string }>;
  /** What `thrift` took out of each question, by turn id. */
  thrift: Record<string, ThriftReport>;
  /** The sessions that a part of Moss keeps for itself, with the name of their group ("Gusto · Launch"). */
  side: Record<string, string>;
  /** The place that each session in the pane is about now, by session id. */
  focus: Record<string, Focus>;
  /** The words that the stream shows for a turn whose prompt holds more (a question of a step), by turn id. */
  shown: Record<string, string>;
  /** A question that waits for a sign-in (by `frontKey`): it goes when the assistant is ready. */
  held: Record<string, Held>;
  attachments: Record<string, Array<{ id: string; name: string; size: number; masked: number }>>;
  selection: Selection | null;
  bloom: number;
  busy: boolean;
  problem: { message: string; code: string | null } | null;
  loose: LooseChange[];
  proofs: Record<string, k.ProofInfo>;
  /** The proof run in front of the panel. */
  proof: string | null;
  scan: k.ScanInfo | null;
  relay: RelayState | null;
  duet: DuetState | null;
  /** The profile that new sessions of each provider use. For "own": the assistant of your own that is open. */
  profileOf: Partial<Record<ProviderId, string>>;
  /** The sign-ins and installs that run, each with its terminal ("kind:provider:profile"). */
  signins: Record<string, Signin>;
  /** When the list of models was last read from the programs themselves, in ms. */
  deepAt: number | null;
  /** True while the models and their levels are read from the programs. */
  reading: boolean;
}

const SIDE_KEY = 'moss.ai.side.v1';
const SHOWN_KEY = 'moss.ai.shown.v1';
/** The shown words of this many turns stay on this Mac; older turns show their whole prompt. */
const SHOWN_MAX = 300;

function readShown(): Record<string, string> {
  try {
    const raw = globalThis.localStorage?.getItem(SHOWN_KEY);
    const v = raw ? (JSON.parse(raw) as unknown) : null;
    return v && typeof v === 'object' ? (v as Record<string, string>) : {};
  } catch {
    return {};
  }
}

function writeShown(shown: Record<string, string>): void {
  try {
    const keep = Object.entries(shown).slice(-SHOWN_MAX);
    globalThis.localStorage?.setItem(SHOWN_KEY, JSON.stringify(Object.fromEntries(keep)));
  } catch {
    // A full storage only shows the whole prompt of a turn.
  }
}

function readSide(): Record<string, string> {
  try {
    const raw = globalThis.localStorage?.getItem(SIDE_KEY);
    const v = raw ? (JSON.parse(raw) as unknown) : null;
    return v && typeof v === 'object' ? (v as Record<string, string>) : {};
  } catch {
    return {};
  }
}

function writeSide(side: Record<string, string>): void {
  try {
    globalThis.localStorage?.setItem(SIDE_KEY, JSON.stringify(side));
  } catch {
    // A full storage only loses the group names.
  }
}

export const useAi = create<AiStore>(() => ({
  open: false,
  view: 'chat',
  provider: 'claude',
  providers: null,
  current: {},
  threads: {},
  sessions: [],
  skipped: {},
  queue: {},
  sent: {},
  thrift: {},
  side: readSide(),
  focus: {},
  shown: readShown(),
  held: {},
  attachments: {},
  selection: null,
  bloom: 0,
  busy: false,
  problem: null,
  loose: [],
  proofs: {},
  proof: null,
  scan: null,
  relay: null,
  duet: null,
  profileOf: {},
  signins: {},
  deepAt: null,
  reading: false,
}));

const set = useAi.setState;
const get = useAi.getState;

/**
 * The key of an assistant in a repo. Each assistant of your own has its own (its profile), so two of
 * them never share a conversation; with no profile, the one that is open.
 */
const keyOf = (repoId: string, provider: ProviderId, profileId = get().profileOf.own) =>
  provider === 'own' ? `${repoId}:own:${profileId ?? ''}` : `${repoId}:${provider}`;

/** The key of the assistant in front of a repo, in a state of the store. */
export const frontKey = (s: AiStore, repoId: string, provider = s.provider): string =>
  keyOf(repoId, provider, s.profileOf.own);

/** The key under which a session can be in front. */
export const sessionKey = (session: SessionInfo): string =>
  keyOf(session.repoId, session.provider, session.profileId);

function fail(error: unknown): void {
  const p = k.problemOf(error);
  set({ problem: { message: p.message, code: p.code } });
}

// ---- the panel ------------------------------------------------------------------------------------

export function openAi(view: AiView = 'chat'): void {
  set({ open: true, view });
  if (!get().providers) void loadProviders();
}

/** For the Assistant pill: true while the assistant of this repo works on a turn. */
export function assistantWorking(s: AiStore, repoId: string | null): boolean {
  return repoId ? runningTurn(threadOf(s, repoId)) !== null : false;
}

/** For the Assistant pill: the name of the open assistant, also before the list of them is read. */
export function assistantName(s: AiStore): string {
  return nameOf(s.providers, s.provider, s.profileOf.own);
}

export function closeAi(): void {
  set({ open: false });
}

export function toggleAi(): void {
  if (get().open) closeAi();
  else openAi();
}

export function setView(view: AiView): void {
  set({ view });
}

let providersSeq = 0;
let providersApplied = 0;

/**
 * Read the assistants on this Mac. `deep` asks each program for its models and their thinking
 * levels (slower; the kernel keeps the answer ten minutes). `refresh` skips the 30 seconds that the
 * kernel keeps a status: it is for after a sign-in or an install. An older answer never replaces
 * a newer one.
 */
export async function loadProviders(deep = false, refresh = false): Promise<void> {
  const mine = ++providersSeq;
  try {
    const { providers } = await k.providers({ deep, refresh });
    if (mine < providersApplied) return;
    providersApplied = mine;
    set((s) => {
      // An assistant of your own that you removed is no longer in front.
      const own = providers.find((p) => p.id === 'own')?.profiles ?? [];
      const gone = s.provider === 'own' && !own.some((p) => p.id === s.profileOf.own);
      return {
        providers,
        deepAt: deep ? Date.now() : s.deepAt,
        ...(gone ? { provider: 'claude' as const } : {}),
      };
    });
    sendHeld();
  } catch (error) {
    // A deep look that fails keeps the list that is there.
    if (!deep) fail(error);
  }
}

/** The state of the account that the next question of a repo uses (null: not read yet). */
export function accountFor(s: AiStore, repoId: string, provider = s.provider): AccountState | null {
  const profileId = threadOf(s, repoId, provider)?.session.profileId ?? s.profileOf[provider];
  return stateOfAccount(
    s.providers?.find((p) => p.id === provider),
    profileId,
  );
}

/**
 * Is the assistant ready to answer? A list that says "signed out" can be old (you signed in from a
 * terminal), so Moss reads it again before it asks you to sign in.
 */
async function readyFor(repoId: string, provider: ProviderId): Promise<boolean> {
  const ok = () => {
    const state = accountFor(get(), repoId, provider);
    return state === null || state === 'signed-in';
  };
  if (!get().providers) await loadProviders();
  if (!ok()) await loadProviders(false, true);
  return ok();
}

/** The assistants of Moss that could answer now in place of one that is signed out. */
export function readyOthers(s: AiStore, repoId: string, provider = s.provider): ProviderId[] {
  return (s.providers ?? [])
    .map((p) => p.id)
    .filter((id) => id !== provider && id !== 'own' && accountFor(s, repoId, id) === 'signed-in');
}

/** Send each question that waited for its sign-in, now that its assistant is ready. */
function sendHeld(): void {
  for (const q of Object.values(get().held)) {
    const { repoId, provider } = q;
    // A question for an assistant of your own waits while another one of yours is open.
    if (provider === 'own' && q.profileId !== get().profileOf.own) continue;
    if (accountFor(get(), repoId, provider) !== 'signed-in') continue;
    dropHeld(repoId, provider);
    if (get().provider === provider) set({ view: 'chat' });
    void ask(repoId, q.text, q.files, provider, q.origin);
  }
}

export function dropHeld(repoId: string, provider = get().provider): void {
  set((s) => {
    const held = { ...s.held };
    delete held[keyOf(repoId, provider)];
    return { held };
  });
}

/** Go on with another assistant: the question that waited for a sign-in goes to it. */
export function goOnWith(provider: ProviderId, repoId: string): void {
  const q = get().held[keyOf(repoId, get().provider)];
  dropHeld(repoId);
  chooseProvider(provider, repoId);
  if (q) void ask(repoId, q.text, q.files, provider);
}

/** Show the sign-in of an assistant in the panel (the chat of a signed-out assistant asks for it). */
export function askSignin(provider: ProviderId): void {
  set({ open: true, view: 'chat', provider, problem: null });
  void loadProviders();
}

/** How long a deep look stays good: the kernel keeps the models of Claude Code ten minutes. */
const DEEP_TTL_MS = 10 * 60_000;

/** Read the models and their levels from the programs, unless that happened lately. The chooser calls it. */
export function ensureModels(): void {
  const { deepAt, reading } = get();
  if (reading || (deepAt !== null && Date.now() - deepAt < DEEP_TTL_MS)) return;
  set({ reading: true });
  void loadProviders(true).finally(() => set({ reading: false }));
}

/** The thread in front for a repo and the open provider. */
export function threadOf(s: AiStore, repoId: string, provider = s.provider): Thread | null {
  const id = s.current[frontKey(s, repoId, provider)];
  return id ? (s.threads[id] ?? null) : null;
}

export function useThread(repoId: string): Thread | null {
  return useAi((s) => threadOf(s, repoId));
}

function putThread(thread: Thread): void {
  set((s) => ({
    threads: { ...s.threads, [thread.session.id]: thread },
    sessions: [thread.session, ...s.sessions.filter((x) => x.id !== thread.session.id)],
  }));
}

function makeCurrent(session: SessionInfo): void {
  set((s) => ({
    current: { ...s.current, [sessionKey(session)]: session.id },
  }));
}

/** Bring an assistant to the front. An assistant of your own names its profile. */
export function chooseProvider(
  provider: ProviderId,
  repoId: string | null,
  profileId?: string,
): void {
  set((s) => ({
    provider,
    view: 'chat',
    problem: null,
    ...(provider === 'own' && profileId ? { profileOf: { ...s.profileOf, own: profileId } } : {}),
  }));
  if (repoId) void resume(repoId, provider);
}

/** Open the form that adds an assistant of your own. */
export function addAssistant(): void {
  set({ open: true, view: 'own', problem: null });
  if (!get().providers) void loadProviders();
}

async function loadThread(sessionId: string): Promise<Thread> {
  const { session, turns } = await k.getSession(sessionId);
  const thread: Thread = { session, turns: turns.map(turnOfRecord) };
  putThread(thread);
  return thread;
}

/** Show the last session of a repo with a provider, with its turns. */
export async function resume(repoId: string, provider: ProviderId): Promise<void> {
  const own = get().profileOf.own;
  if (provider === 'own' && !own) return;
  const key = keyOf(repoId, provider, own);
  if (get().current[key]) return;
  try {
    const { sessions } = await k.listSessions(repoId);
    set({ sessions });
    const last = sessions
      .filter((x) => x.provider === provider && (provider !== 'own' || x.profileId === own))
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0];
    // A session that came to the front meanwhile (you asked, or opened a new one) stays in front.
    if (!last || get().current[key]) return;
    makeCurrent(last);
    await loadThread(last.id);
  } catch (error) {
    fail(error);
  }
}

/** Use a profile for the next sessions of a provider. */
export function chooseProfile(provider: ProviderId, profileId: string): void {
  set((s) => ({ profileOf: { ...s.profileOf, [provider]: profileId } }));
}

export async function loadSessions(repoId: string): Promise<void> {
  try {
    const { sessions } = await k.listSessions(repoId);
    set({ sessions });
  } catch (error) {
    fail(error);
  }
}

/** Open a session of the list: it comes to the front of its provider. */
export async function openSession(session: SessionInfo): Promise<void> {
  makeCurrent(session);
  set((s) => ({
    provider: session.provider,
    view: 'chat',
    ...(session.provider === 'own'
      ? { profileOf: { ...s.profileOf, own: session.profileId } }
      : {}),
  }));
  if (!get().threads[session.id]) await loadThread(session.id).catch(fail);
}

/** Start a new session of the open provider: the last one stays in Sessions. */
export async function newSession(
  repoId: string,
  provider = get().provider,
  profileId?: string,
): Promise<Thread | null> {
  try {
    const { session } = await k.startSession({
      provider,
      repoId,
      ...((profileId ?? get().profileOf[provider])
        ? { profileId: profileId ?? get().profileOf[provider] }
        : {}),
    });
    const thread: Thread = { session, turns: [] };
    putThread(thread);
    makeCurrent(session);
    set((s) => ({ bloom: s.bloom + 1, view: 'chat', problem: null }));
    return thread;
  } catch (error) {
    fail(error);
    return null;
  }
}

/**
 * Start a session that does not come to the front of the panel. Gusto's launch path keeps one of
 * its own for each repo, so the questions of its steps never land in the middle of your chat.
 */
export async function startSide(
  repoId: string,
  provider: ProviderId,
  group: string,
  profileId?: string,
): Promise<Thread | null> {
  try {
    const { session } = await k.startSession({
      provider,
      repoId,
      ...(profileId ? { profileId } : {}),
    });
    const thread: Thread = { session, turns: [] };
    putThread(thread);
    set((s) => ({ side: { ...s.side, [session.id]: group } }));
    writeSide(get().side);
    return thread;
  } catch (error) {
    fail(error);
    return null;
  }
}

/** A session with its turns, read from the kernel when the page does not have it. Null when it is gone. */
export async function fetchThread(sessionId: string): Promise<Thread | null> {
  const known = get().threads[sessionId];
  if (known) return known;
  try {
    return await loadThread(sessionId);
  } catch {
    return null;
  }
}

async function sessionFor(repoId: string, provider: ProviderId): Promise<Thread | null> {
  const s = get();
  const thread = threadOf(s, repoId, provider);
  if (thread) return thread;
  await resume(repoId, provider);
  return threadOf(get(), repoId, provider) ?? newSession(repoId, provider);
}

export async function closeSession(sessionId: string): Promise<void> {
  try {
    await k.closeSession(sessionId);
    set((s) => {
      const threads = { ...s.threads };
      delete threads[sessionId];
      const current = Object.fromEntries(
        Object.entries(s.current).filter(([, id]) => id !== sessionId),
      );
      const side = { ...s.side };
      delete side[sessionId];
      const focus = { ...s.focus };
      delete focus[sessionId];
      return {
        threads,
        current,
        side,
        focus,
        sessions: s.sessions.filter((x) => x.id !== sessionId),
      };
    });
    writeSide(get().side);
  } catch (error) {
    fail(error);
  }
}

export async function forkAt(sessionId: string, turnId: string): Promise<void> {
  try {
    const { session } = await k.forkSession(sessionId, turnId);
    makeCurrent(session);
    await loadThread(session.id);
    // A copy of a session starts in Ask, whatever mode the first one was in.
    if (modeOfSession(session) !== START_MODE) await patchSession(session.id, { mode: START_MODE });
    set((s) => ({ bloom: s.bloom + 1, view: 'chat' }));
  } catch (error) {
    fail(error);
  }
}

function putSession(session: SessionInfo): void {
  set((s) => {
    const t = s.threads[session.id];
    return {
      ...(t ? { threads: { ...s.threads, [session.id]: { ...t, session } } } : {}),
      sessions: s.sessions.map((x) => (x.id === session.id ? session : x)),
    };
  });
}

export type PatchResult = { ok: true } | { ok: false; message: string };

/**
 * Ask for the consents that a mode needs, once, in Moss's own sheet. Keep needs "write"; Auto
 * needs "write" and "shell". Said no: the mode does not change.
 */
export async function gateMode(repoId: string, mode: Mode): Promise<PatchResult> {
  await loadAccess(repoId);
  for (const scope of missingScopes(mode, useAccess.getState().repos[repoId])) {
    if (!(await allowAccess(repoId, scope, modeWhy(mode, scope))))
      return { ok: false, message: modeRefused(mode, scope) };
  }
  return { ok: true };
}

/**
 * Change the mode, the model, the thinking level or the tools of a session. A switch to Keep or
 * Auto asks for its consents first. The answer of the kernel is the session as it is now (a new
 * model that lacks the level sets Auto), so the screens never guess it. A refusal comes back as
 * words, for the chooser to show.
 */
export async function patchSession(sessionId: string, patch: k.SessionPatch): Promise<PatchResult> {
  const thread = get().threads[sessionId];
  const repoId = thread?.session.repoId;
  if (patch.mode && thread && repoId && patch.mode !== modeOfSession(thread.session)) {
    const gate = await gateMode(repoId, patch.mode);
    if (!gate.ok) return gate;
  }
  try {
    let result: { session: SessionInfo };
    try {
      result = await k.updateSession(sessionId, patch);
    } catch (error) {
      const p = k.problemOf(error);
      // The page was behind the kernel on the consents: read them again, ask once, try once more.
      if (!(p.consent && patch.mode && repoId && (p.scope === 'write' || p.scope === 'shell')))
        throw p;
      await loadAccess(repoId);
      const gate = await gateMode(repoId, patch.mode);
      if (!gate.ok) return gate;
      result = await k.updateSession(sessionId, patch);
    }
    putSession(result.session);
    return { ok: true };
  } catch (error) {
    return { ok: false, message: k.problemOf(error).message };
  }
}

/** The older name: a change that fails shows in the banner of the panel. */
export async function setModel(sessionId: string, patch: k.SessionPatch): Promise<void> {
  const r = await patchSession(sessionId, patch);
  if (!r.ok) set({ problem: { message: r.message, code: null } });
}

/** "Start in Ask" or "Start in Keep" on the card of a plan: set the mode, then tell the assistant to go. */
export async function startPlan(sessionId: string, mode: 'ask' | 'keep'): Promise<PatchResult> {
  const thread = get().threads[sessionId];
  if (!thread) return { ok: false, message: 'This session is not open.' };
  const r = await patchSession(sessionId, { mode });
  if (!r.ok) return r;
  const id = await ask(
    thread.session.repoId,
    'Start this plan. Follow its steps in order.',
    [],
    thread.session.provider,
  );
  return id === null && get().problem
    ? { ok: false, message: get().problem?.message ?? 'The assistant did not start.' }
    : { ok: true };
}

// ---- signing in and installing, in a card ---------------------------------------------------------

/** What each running task listens to: its terminal events, and the output that it has shown. */
const watching = new Map<string, { off: () => void; output: string }>();
const closing = new Map<string, number>();

function putTask(key: string, task: Signin): void {
  set((s) => ({ signins: { ...s.signins, [key]: task } }));
}

function taskEvent(key: string, e: SigninEvent): void {
  const before = get().signins[key];
  if (!before) return;
  const after = reduceSignin(before, e);
  if (after === before) return;
  putTask(key, after);
  if (after.phase === 'signed') {
    // The account is read again, so the card of the account shows who signed in. The card closes by itself.
    void loadProviders(true, true);
    closing.set(
      key,
      window.setTimeout(() => void closeTask(key), CLOSE_AFTER_MS),
    );
  }
}

/** Stop listening to the terminal of a task. */
function unwatch(key: string): void {
  watching.get(key)?.off();
  watching.delete(key);
}

function watch(key: string, terminalId: string): void {
  unwatch(key);
  const mine = { off: () => {}, output: '' };
  mine.off = kernel.onEvent((e) => {
    const d = (e.data ?? {}) as { id?: string; data?: string; exitCode?: number | null };
    if (d.id !== terminalId) return;
    if (e.event === 'term.data' && typeof d.data === 'string') {
      // The link is in the first lines of the output: keep reading until it is there.
      if (mine.output.length >= OUTPUT_KEPT) return;
      mine.output += d.data;
      const link = linkOf(mine.output);
      if (link && link !== get().signins[key]?.link) taskEvent(key, { type: 'link', link });
    } else if (e.event === 'term.exit') taskEvent(key, { type: 'exit', code: d.exitCode ?? null });
    else if (e.event === 'term.closed') taskEvent(key, { type: 'closed' });
  });
  watching.set(key, mine);
}

/** Ask for the consent "shell" of the repo: a sign-in and an install run in a terminal. */
async function ensureShell(repoId: string, kind: TaskKind): Promise<boolean> {
  await loadAccess(repoId);
  return allowAccess(
    repoId,
    'shell',
    kind === 'install' ? 'The install runs in a terminal.' : 'The sign-in runs in a terminal.',
  );
}

/**
 * Open the card of a sign-in or an install, with its terminal. One task at a time for each
 * assistant and profile: while one runs, the same card stays and no second terminal opens. A card
 * that ended (it did not finish) is replaced by a new one.
 */
export async function startTask(
  kind: TaskKind,
  provider: ProviderId,
  profileId: string,
  repoId: string,
): Promise<void> {
  const key = signinKey(kind, provider, profileId);
  if (isActive(get().signins[key])) return;
  window.clearTimeout(closing.get(key));
  closing.delete(key);
  if (!(await ensureShell(repoId, kind))) {
    toast(
      kind === 'install'
        ? 'The install needs Allow terminals for this repo.'
        : 'The sign-in needs Allow terminals for this repo.',
      { tone: 'error' },
    );
    return;
  }
  // The consent took a while: another click may have started the same task meanwhile.
  if (isActive(get().signins[key])) return;
  unwatch(key);
  putTask(key, startSignin(kind, provider, profileId, repoId));
  try {
    const r =
      kind === 'install'
        ? await k.install(provider, repoId)
        : await k.login(provider, profileId, repoId);
    watch(key, r.terminal.id);
    const mine = watching.get(key);
    if (mine) mine.output = r.scrollback.slice(0, OUTPUT_KEPT);
    taskEvent(key, { type: 'opened', terminalId: r.terminal.id, link: linkOf(r.scrollback) });
    if (r.terminal.state === 'exited') taskEvent(key, { type: 'exit', code: r.terminal.exitCode });
  } catch (error) {
    taskEvent(key, { type: 'error', message: k.problemOf(error).message });
  }
}

/** Close a card, and its terminal with it: nothing stays behind. */
export async function closeTask(key: string): Promise<void> {
  const task = get().signins[key];
  window.clearTimeout(closing.get(key));
  closing.delete(key);
  unwatch(key);
  set((s) => {
    const signins = { ...s.signins };
    delete signins[key];
    return { signins };
  });
  if (task?.terminalId) await k.closeTerminal(task.repoId, task.terminalId).catch(() => {});
}

/**
 * A sign-in or an install from the panel: the accounts of the assistant open, and the card with
 * them, so the terminal is in front.
 */
export async function runInPanel(
  kind: TaskKind,
  provider: ProviderId,
  profileId: string,
  repoId: string,
): Promise<void> {
  set({ open: true, view: 'accounts', provider, problem: null });
  await startTask(kind, provider, profileId, repoId);
}

/** After the link was away: a task that ended meanwhile is found from the list of terminals. */
async function recheckTasks(): Promise<void> {
  for (const [key, task] of Object.entries(get().signins)) {
    if (task.phase !== 'waiting' || !task.terminalId) continue;
    try {
      const { terminals } = await kernel.call<{
        terminals: Array<{ id: string; state: string; exitCode: number | null }>;
      }>('term.list', { repoId: task.repoId });
      const t = terminals.find((x) => x.id === task.terminalId);
      if (!t) taskEvent(key, { type: 'closed' });
      else if (t.state === 'exited') taskEvent(key, { type: 'exit', code: t.exitCode });
    } catch {
      // The next event tries again.
    }
  }
}
kernel.onState((state) => {
  if (state !== 'online') return;
  void recheckTasks();
  // Events of the time away are lost: a turn that ended meanwhile takes its record.
  for (const t of Object.values(get().threads))
    if (runningTurn(t)) void settle(t.session.id, false);
});

// ---- asking ---------------------------------------------------------------------------------------

export function setSelection(selection: Selection | null): void {
  set({ selection });
}

/**
 * Ask in the session in front (a new one when there is none). While a turn
 * runs, the words wait in the queue. An assistant that is signed out asks
 * you to sign in first: the words wait. A repo without the consent of the
 * provider asks for it (Rumi's dialog) and asks again once. `origin` names
 * the place that asked: `sent` tells it the turn when the words go.
 */
export async function ask(
  repoId: string,
  text: string,
  files: string[] = [],
  provider = get().provider,
  origin?: string,
): Promise<string | null> {
  listen();
  // Nobody is signed in: the question waits under the sign-in, and goes when the account is there.
  if (!(await readyFor(repoId, provider))) {
    const profileId = provider === 'own' ? get().profileOf.own : undefined;
    set((s) => ({
      held: {
        ...s.held,
        [keyOf(repoId, provider, profileId)]: { text, files, repoId, provider, profileId, origin },
      },
    }));
    return null;
  }
  const thread = await sessionFor(repoId, provider);
  if (!thread) return null;
  // The place that the session is about adds its context to your words; the stream shows yours.
  const wrap = get().focus[thread.session.id]?.wrap;
  if (wrap) {
    const w = wrap(text);
    return sendIn(thread.session.id, w.text, [...files, ...w.files], origin, true, text);
  }
  return sendIn(thread.session.id, text, files, origin, true);
}

/** Attach a place to a session in the pane, or take it away (null). */
export function setFocus(sessionId: string, focus: Focus | null): void {
  set((s) => {
    const next = { ...s.focus };
    if (focus) next[sessionId] = focus;
    else delete next[sessionId];
    return { focus: next };
  });
}

/**
 * Ask in one session, whatever is in front of the panel (the launch path keeps a session of its
 * own). A signed-out assistant says so in `problem`; the words do not wait for a sign-in here.
 */
export async function askIn(
  sessionId: string,
  text: string,
  files: string[] = [],
  origin?: string,
  shown?: string,
): Promise<string | null> {
  listen();
  const thread = get().threads[sessionId];
  if (!thread) {
    set({ problem: { message: 'This session is not open.', code: null } });
    return null;
  }
  const { repoId, provider, profileId } = thread.session;
  if (!(await readyFor(repoId, provider))) {
    const who = nameOf(get().providers, provider, profileId);
    set({ problem: { message: `${who} is not signed in on this Mac.`, code: 'E_AUTH' } });
    return null;
  }
  return sendIn(sessionId, text, files, origin, false, shown);
}

/**
 * Send words to a session, or put them in its queue while a turn runs. The words go through
 * `thrift` first: what it took out is kept for the receipt of the turn.
 */
async function sendIn(
  id: string,
  text: string,
  files: string[],
  origin: string | undefined,
  withSelection: boolean,
  shown?: string,
): Promise<string | null> {
  const thread = get().threads[id];
  if (!thread) return null;
  if (runningTurn(thread)) {
    set((s) => ({
      queue: { ...s.queue, [id]: [...(s.queue[id] ?? []), { text, files, origin, shown }] },
    }));
    return null;
  }
  const { repoId, provider, profileId } = thread.session;
  const lean = thrift(text, files);
  const selection = withSelection ? get().selection : null;
  const attachments = (get().attachments[id] ?? []).map((a) => a.id);
  const context: k.SendContext = {
    ...(lean.files.length ? { files: lean.files } : {}),
    ...(selection ? { selection } : {}),
    ...(attachments.length ? { attachments } : {}),
  };
  set({ busy: true, problem: null });
  try {
    let turnId: string;
    try {
      ({ turnId } = await k.send(id, lean.text, context));
    } catch (error) {
      const p = k.problemOf(error);
      if (!p.consent) throw p;
      await k.consent(repoId, provider, profileId);
      ({ turnId } = await k.send(id, lean.text, context));
    }
    set((s) => ({
      ...(withSelection ? { selection: null } : {}),
      thrift: { ...s.thrift, [turnId]: lean.report },
      ...(origin ? { sent: { ...s.sent, [origin]: { sessionId: id, turnId } } } : {}),
      ...(shown ? { shown: { ...s.shown, [turnId]: shown } } : {}),
    }));
    if (shown) writeShown(get().shown);
    return turnId;
  } catch (error) {
    fail(error);
    return null;
  } finally {
    set({ busy: false });
  }
}

export function dropQueued(sessionId: string, index: number): void {
  set((s) => ({
    queue: { ...s.queue, [sessionId]: (s.queue[sessionId] ?? []).filter((_, i) => i !== index) },
  }));
}

/** Send words of the queue now, when nothing runs (after a Stop, the queue waits for you). */
export async function sendQueued(sessionId: string, index: number): Promise<void> {
  const thread = get().threads[sessionId];
  const item = get().queue[sessionId]?.[index];
  if (!thread || !item || runningTurn(thread)) return;
  dropQueued(sessionId, index);
  await askIn(sessionId, item.text, item.files, item.origin, item.shown);
}

/**
 * A session as the kernel keeps it, for a turn that the page still shows as running: the page
 * missed its end (the link to the kernel was away, or nothing listened). A turn that ended in the
 * kernel takes its record; with `force`, a turn that the kernel no longer runs ends as stopped.
 */
async function settle(sessionId: string, force: boolean): Promise<void> {
  const local = get().threads[sessionId];
  const live = runningTurn(local ?? null);
  if (!local || !live) return;
  let record: Thread | null = null;
  try {
    const { session, turns } = await k.getSession(sessionId);
    record = { session, turns: turns.map(turnOfRecord) };
  } catch {
    // The session is gone from the kernel: only `force` ends the turn here.
  }
  const ended = record?.turns.find((t) => t.id === live.id && t.state !== 'running');
  const turns = local.turns.map((t) => {
    if (t.id !== live.id) return t;
    // A late event of this turn changes nothing now.
    if (ended) return { ...ended, seq: Number.MAX_SAFE_INTEGER };
    if (!force) return t;
    return {
      ...t,
      state: 'cancelled' as const,
      waiting: null,
      error: { code: 'cancelled' as const, message: 'You stopped the reply.' },
      finishedAt: new Date().toISOString(),
      seq: Number.MAX_SAFE_INTEGER,
    };
  });
  if (!ended && !force) return;
  const session = { ...(record?.session ?? local.session), state: 'idle' as const };
  set((s) => ({
    threads: { ...s.threads, [sessionId]: { session, turns } },
    sessions: s.sessions.map((x) => (x.id === sessionId ? session : x)),
  }));
}

/**
 * Stop the turn that runs. The kernel answers whether it had a turn to stop: when it had none, the
 * page was behind, so the turn ends here as the kernel keeps it. Words in the queue stay, and wait
 * for you (they do not start by themselves after a Stop).
 */
export async function stop(sessionId: string): Promise<void> {
  try {
    const r = await k.cancel(sessionId);
    if (r?.cancelled === false) await settle(sessionId, true);
  } catch (error) {
    fail(error);
    await settle(sessionId, true);
  }
}

export async function answer(
  sessionId: string,
  requestId: string,
  decision: 'allow' | 'allow-session' | 'deny',
  answers?: Record<string, string>,
): Promise<void> {
  try {
    await k.approve(sessionId, requestId, decision, answers);
  } catch (error) {
    fail(error);
  }
}

/** A file from Finder: a read-only copy in the stage of the session. */
export async function attachFile(repoId: string, file: File): Promise<void> {
  const thread = await sessionFor(repoId, get().provider);
  if (!thread) return;
  if (file.size > 10 * 1024 * 1024) {
    set({ problem: { message: `${file.name} is larger than 10 MB.`, code: 'E_LIMIT' } });
    return;
  }
  const bytes = new Uint8Array(await file.arrayBuffer());
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000)
    bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  try {
    const { attachment } = await k.attach(thread.session.id, file.name, btoa(bin));
    const id = thread.session.id;
    set((s) => ({
      attachments: { ...s.attachments, [id]: [...(s.attachments[id] ?? []), attachment] },
    }));
  } catch (error) {
    fail(error);
  }
}

export function dropAttachment(sessionId: string, id: string): void {
  set((s) => ({
    attachments: {
      ...s.attachments,
      [sessionId]: (s.attachments[sessionId] ?? []).filter((a) => a.id !== id),
    },
  }));
}

/** Ask from anywhere: a terminal error, failing tests, a Pulse error, a Git conflict. */
export async function askAbout(
  repoId: string,
  kind: AskKind,
  what: string,
  body: string,
): Promise<void> {
  openAi('chat');
  await ask(repoId, askText(kind, what, body));
}

// ---- changes --------------------------------------------------------------------------------------

export function toggleHunk(changeId: string, index: number): void {
  set((s) => {
    const now = new Set(s.skipped[changeId] ?? []);
    if (now.has(index)) now.delete(index);
    else now.add(index);
    return { skipped: { ...s.skipped, [changeId]: [...now] } };
  });
}

export const skippedOf = (s: AiStore, changeId: string): ReadonlySet<number> =>
  new Set(s.skipped[changeId] ?? []);

const NO_SKIPS: number[] = [];

/** The hunks that you skipped in a change, as a set that stays the same until it changes. */
export function useSkipped(changeId: string): ReadonlySet<number> {
  const list = useAi((s) => s.skipped[changeId] ?? NO_SKIPS);
  return useMemo(() => new Set(list), [list]);
}

/** "Changes to write" of a repo, the same list until a thread or a loose change changes. */
export function useWaiting(repoId: string): Waiting[] {
  const threads = useAi((s) => s.threads);
  const loose = useAi((s) => s.loose);
  return useMemo(() => waitingChanges({ threads, loose }, repoId), [threads, loose, repoId]);
}

export interface Waiting {
  change: Change;
  sessionId: string | null;
  provider: ProviderId | null;
}

/** "Changes to write": the changes of every assistant of a repo that wait, and the loose ones. */
export function waitingChanges(s: Pick<AiStore, 'threads' | 'loose'>, repoId: string): Waiting[] {
  const out: Waiting[] = [];
  for (const t of Object.values(s.threads)) {
    if (t.session.repoId !== repoId) continue;
    for (const turn of t.turns)
      for (const change of turn.changes)
        if (change.state === 'waiting')
          out.push({ change, sessionId: t.session.id, provider: t.session.provider });
  }
  for (const change of s.loose)
    if (change.repoId === repoId && change.state === 'waiting')
      out.push({ change, sessionId: null, provider: null });
  return out;
}

function markLocal(changeId: string, state: Change['state']): void {
  set((s) => {
    const threads: Record<string, Thread> = {};
    for (const [id, t] of Object.entries(s.threads))
      threads[id] = {
        ...t,
        turns: t.turns.map((turn) =>
          turn.changes.some((c) => c.id === changeId)
            ? {
                ...turn,
                changes: turn.changes.map((c) => (c.id === changeId ? { ...c, state } : c)),
              }
            : turn,
        ),
      };
    return {
      threads,
      loose: s.loose.map((c) => (c.id === changeId ? { ...c, state } : c)),
    };
  });
}

/** Skip a whole change: nothing is written. */
export async function skipChange(w: Waiting): Promise<void> {
  markLocal(w.change.id, 'skipped');
  if (w.sessionId) await k.markChange(w.sessionId, w.change.id, 'skipped').catch(fail);
}

/**
 * Write the kept hunks of a change: they go into the editor as an edit
 * (applySuggestion), and Moss saves the file after the write consent.
 */
export async function writeChange(repoId: string, w: Waiting): Promise<boolean> {
  const kept = keptEdits(w.change, skippedOf(get(), w.change.id));
  if (kept.length === 0) {
    await skipChange(w);
    return true;
  }
  if (!(await ensureWrite(repoId))) return false;
  try {
    await applySuggestion(repoId, { path: w.change.path, isNew: w.change.isNew, edits: kept });
    if (!(await save(tabId(repoId, w.change.path)))) return false;
  } catch (error) {
    toast(error instanceof Error ? error.message : 'Moss could not write the change.', {
      tone: 'error',
    });
    return false;
  }
  markLocal(w.change.id, 'kept');
  if (w.sessionId) await k.markChange(w.sessionId, w.change.id, 'kept').catch(fail);
  return true;
}

export async function writeAll(repoId: string): Promise<void> {
  for (const w of waitingChanges(get(), repoId)) if (!(await writeChange(repoId, w))) return;
}

/** The text of each file after the kept hunks: the input of a proof run. */
async function keptFiles(
  repoId: string,
  list: Waiting[],
): Promise<Array<{ path: string; content: string | null }>> {
  const byPath = new Map<string, string>();
  for (const w of list) {
    const kept = keptEdits(w.change, skippedOf(get(), w.change.id));
    if (kept.length === 0) continue;
    const before =
      byPath.get(w.change.path) ??
      (w.change.isNew ? '' : ((await k.readText(repoId, w.change.path))?.content ?? ''));
    byPath.set(w.change.path, applyEdits(before, kept, w.change.isNew));
  }
  return [...byPath].map(([path, content]) => ({ path, content }));
}

// ---- proof runs -----------------------------------------------------------------------------------

export async function proveChanges(
  repoId: string,
  command: string,
  browser?: { serve: string; url: string; paths?: string[] },
): Promise<void> {
  try {
    const changes = await keptFiles(repoId, waitingChanges(get(), repoId));
    const { proofId } = await k.runProof({
      repoId,
      changes,
      command,
      ...(browser ? { browser } : {}),
    });
    set({ proof: proofId, view: 'proof', open: true });
    await refreshProof(proofId);
  } catch (error) {
    fail(error);
  }
}

async function refreshProof(proofId: string): Promise<void> {
  try {
    const { proof } = await k.getProof(proofId);
    set((s) => ({ proofs: { ...s.proofs, [proofId]: settleProof(s.proofs[proofId], proof) } }));
  } catch (error) {
    fail(error);
  }
}

export async function cancelProof(proofId: string): Promise<void> {
  await k.cancelProof(proofId).catch(fail);
}

/**
 * Whether a run still describes the change of now: the kernel compares its receipt with the
 * changes that would be written (the same input as the run), the project and the toolchain, and
 * an unsaved edit in the editor means the files on disk are not what you see. A run that the
 * kernel cannot match (no receipt, forgotten, a project that is closed) is history.
 */
export async function proofBinding(repoId: string, proof: k.ProofInfo): Promise<ProofBinding> {
  if (!proof.receipt) return { state: 'unbound' };
  try {
    const changes = await keptFiles(repoId, waitingChanges(get(), repoId));
    const r = await k.checkProof(proof.id, changes);
    if (!r.bound) return { state: 'unbound' };
    const stale: StaleReason[] = [...r.stale];
    if (useCode.getState().tabs.some((t) => t.repoId === repoId && t.dirty)) stale.push('unsaved');
    return stale.length ? { state: 'stale', stale } : { state: 'fresh' };
  } catch {
    return { state: 'unbound' };
  }
}

// ---- the security check ---------------------------------------------------------------------------

export async function loadScan(repoId: string): Promise<void> {
  try {
    const { scan } = await k.lastScan(repoId);
    set({ scan });
  } catch (error) {
    fail(error);
  }
}

export async function startScan(repoId: string): Promise<void> {
  try {
    const { scanId } = await k.scan(repoId);
    const { scan } = await k.getScan(scanId);
    set({ scan });
  } catch (error) {
    const p = k.problemOf(error);
    if (p.consent || /osv/i.test(p.message)) {
      const { granted } = await k.securityConsent(repoId).catch(() => ({ granted: false }));
      if (granted) return startScan(repoId);
    }
    fail(error);
  }
}

/** Upgrade: the version bumps (and the removal of a malicious package) wait in Changes to write. */
export async function upgradeFindings(repoId: string, findingIds: string[]): Promise<number> {
  try {
    const { changes, skipped } = await k.upgrade(repoId, findingIds);
    const loose = changes.map(
      (c): LooseChange => ({
        ...(c as unknown as Change),
        state: 'waiting',
        repoId,
        from: 'security',
      }),
    );
    set((s) => ({
      loose: [...s.loose.filter((x) => !loose.some((n) => n.id === x.id)), ...loose],
    }));
    if (skipped.length) toast(skipped.map((x) => x.reason).join(' '), { tone: 'info' });
    return loose.length;
  } catch (error) {
    fail(error);
    return 0;
  }
}

// ---- Relay ----------------------------------------------------------------------------------------

function legText(relay: RelayState, role: Role): string {
  const leg = relay.legs[role];
  const t = leg ? get().threads[leg.sessionId]?.turns.find((x) => x.id === leg.turnId) : null;
  return t?.text ?? '';
}

function legChanges(relay: RelayState): Change[] {
  const leg = relay.legs.write;
  const t = leg ? get().threads[leg.sessionId]?.turns.find((x) => x.id === leg.turnId) : null;
  return t?.changes ?? [];
}

async function runLeg(relay: RelayState, role: Role, review?: string): Promise<void> {
  const prompt = relayPrompt(role, relay.task, {
    plan: legText(relay, 'plan'),
    changes: legChanges(relay),
    ...(review ? { review } : {}),
  });
  const provider = relay.roles[role];
  const thread = await sessionFor(relay.repoId, provider);
  if (!thread) return;
  const turnId = await ask(relay.repoId, prompt, [], provider);
  if (!turnId) return;
  set((s) =>
    s.relay
      ? {
          relay: {
            ...s.relay,
            step: role,
            paused: false,
            legs: { ...s.relay.legs, [role]: { sessionId: thread.session.id, turnId } },
          },
        }
      : {},
  );
}

export async function startRelay(
  repoId: string,
  task: string,
  roles: Record<Role, ProviderId>,
  wait: boolean,
): Promise<void> {
  const relay: RelayState = { repoId, task, roles, wait, step: 'plan', legs: {}, paused: false };
  set({ relay, view: 'relay' });
  await runLeg(relay, 'plan');
}

/** Go on to the next role (after a pause), or send the review back to Write. */
export async function nextLeg(sendBack = false): Promise<void> {
  const relay = get().relay;
  if (!relay) return;
  if (sendBack) return runLeg(relay, 'write', legText(relay, 'review'));
  const next: Record<Role, Role | 'done'> = { plan: 'write', write: 'review', review: 'done' };
  const role = relay.paused ? relay.step : next[relay.step as Role];
  if (role === 'done' || relay.step === 'done') {
    set({ relay: { ...relay, step: 'done', paused: false } });
    return;
  }
  await runLeg(relay, role as Role);
}

export function stopRelay(): void {
  const relay = get().relay;
  const leg = relay && relay.step !== 'done' ? relay.legs[relay.step] : null;
  if (leg) void stop(leg.sessionId);
  set({ relay: null });
}

function relayTurnEnded(sessionId: string, turnId: string): void {
  const relay = get().relay;
  if (!relay || relay.step === 'done') return;
  const leg = relay.legs[relay.step];
  if (!leg || leg.sessionId !== sessionId || leg.turnId !== turnId) return;
  if (relay.step === 'review') {
    set({ relay: { ...relay, step: 'done' } });
    return;
  }
  const next: Role = relay.step === 'plan' ? 'write' : 'review';
  if (relay.wait) set({ relay: { ...relay, step: next, paused: true } });
  else void runLeg(relay, next);
}

// ---- Duet -----------------------------------------------------------------------------------------

export async function startDuet(
  repoId: string,
  question: string,
  a: ProviderId,
  b: ProviderId,
): Promise<void> {
  const ta = await sessionFor(repoId, a);
  const tb = await sessionFor(repoId, b);
  if (!ta || !tb) return;
  set({
    view: 'duet',
    duet: {
      repoId,
      question,
      a: { provider: a, sessionId: ta.session.id, turnId: null },
      b: { provider: b, sessionId: tb.session.id, turnId: null },
    },
  });
  const [ia, ib] = await Promise.all([ask(repoId, question, [], a), ask(repoId, question, [], b)]);
  set((s) =>
    s.duet
      ? { duet: { ...s.duet, a: { ...s.duet.a, turnId: ia }, b: { ...s.duet.b, turnId: ib } } }
      : {},
  );
}

export function duetTurn(s: AiStore, side: DuetSide) {
  return side.turnId
    ? (s.threads[side.sessionId]?.turns.find((t) => t.id === side.turnId) ?? null)
    : null;
}

/** Keep one side, or merge both: the other hunks are skipped. A clash waits for you. */
export async function settleDuet(pick: 'a' | 'b' | 'both'): Promise<void> {
  const s = get();
  const duet = s.duet;
  if (!duet) return;
  const ta = duetTurn(s, duet.a);
  const tb = duetTurn(s, duet.b);
  if (!ta || !tb) return;
  const keep = pick === 'both' ? mergeHunks(compareChanges(ta.changes, tb.changes)) : null;
  for (const [side, turn] of [
    ['a', ta],
    ['b', tb],
  ] as const) {
    const sessionId = duet[side].sessionId;
    for (const change of turn.changes) {
      const skipped = change.edits
        .map((e, i) =>
          keep
            ? keep.some((h) => h.path === change.path && h.edit === e)
              ? -1
              : i
            : side === pick
              ? -1
              : i,
        )
        .filter((i) => i >= 0);
      set((st) => ({ skipped: { ...st.skipped, [change.id]: skipped } }));
      if (skipped.length === change.edits.length)
        await skipChange({ change, sessionId, provider: duet[side].provider });
    }
  }
  set({ view: 'changes' });
}

// ---- events ---------------------------------------------------------------------------------------

function onAssist(data: unknown): void {
  if (!isAssistEvent(data)) return;
  const thread = get().threads[data.sessionId];
  if (!thread) return;
  const next = reduceEvent(thread, data);
  if (next === thread) return;
  set((s) => ({
    threads: { ...s.threads, [data.sessionId]: next },
    sessions: s.sessions.map((x) => (x.id === data.sessionId ? next.session : x)),
  }));
  if (data.kind !== 'done' && data.kind !== 'error') return;
  relayTurnEnded(data.sessionId, data.turnId);
  // After a Stop the queue waits for you; after any other end, its first words go.
  const ended = next.turns.find((t) => t.id === data.turnId);
  if (ended?.state === 'cancelled') return;
  const queued = get().queue[data.sessionId] ?? [];
  const [first, ...rest] = queued;
  if (first !== undefined) {
    set((s) => ({ queue: { ...s.queue, [data.sessionId]: rest } }));
    void askIn(data.sessionId, first.text, first.files, first.origin, first.shown);
  }
}

let listening = false;

/** Listen to the events of the panels once. */
export function listen(): void {
  if (listening) return;
  listening = true;
  k.onPanelEvent((topic, data) => {
    const d = (data ?? {}) as { id?: string; kind?: string };
    if (topic === 'assist.event') onAssist(data);
    else if (
      topic === 'proof.event' &&
      typeof d.id === 'string' &&
      get().proofs[d.id] !== undefined
    )
      void refreshProof(d.id);
    else if (topic === 'proof.event' && typeof d.id === 'string' && get().proof === d.id)
      void refreshProof(d.id);
    else if (topic === 'security.event' && typeof d.id === 'string' && get().scan?.id === d.id) {
      if (d.kind === 'done' || d.kind === 'error' || d.kind === 'finding' || d.kind === 'step')
        void k
          .getScan(d.id)
          .then(({ scan }) => set({ scan }))
          .catch(() => {});
    }
  });
}
