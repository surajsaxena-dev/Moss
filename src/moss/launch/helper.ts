/**
 * The assistant of Gusto's launch path, for each step and for the local cloud. This is the only
 * file of the launch path that reaches the store of the assistant panels (`../ai/store.ts`).
 *
 * - Gusto keeps one session of its own for each repo and assistant: the launch session ("Gusto ·
 *   Launch" in Sessions). It is not the chat you had in front, so a question of a step never lands
 *   in the middle of your chat, and it stays across restarts: its id is kept on this Mac, the
 *   kernel keeps its turns.
 * - A question opens the assistant pane on the launch session, with its place attached ("Step 4 ·
 *   Test"): your follow-ups there carry the context of the place until you take it off. A bubble
 *   flies from the button to the pane.
 * - Each question carries its place and a tag of its own; the node of the step follows the last
 *   one (answering, waiting for you, changes to review). A question that comes while another one
 *   runs waits in the queue of the session.
 * - The assistant writes files and runs commands with its own tools, as in the panel: each change
 *   is a card with Keep and Skip (nothing is written before Write), and each command asks first.
 *
 * When no assistant can answer (none installed, none signed in), the pane opens on its accounts,
 * the status bar says so, and the steps go on working: no other part of the launch path needs it.
 */
import { useEffect } from 'react';
import { create } from 'zustand';
import { allowAccess, useAccess } from '../../kernel/access.ts';
import { bubbleFrom } from '../ai/bubble.ts';
import type { ProviderId, Thread, Turn } from '../ai/model.ts';
import {
  askIn,
  fetchThread,
  loadProviders,
  openAi,
  openSession,
  patchSession,
  setFocus,
  startSide,
  useAi,
} from '../ai/store.ts';
import type { ProposedFile } from './contract.ts';
import { type HelperState, helperState } from './helperstate.ts';
import { filesOfReply, type HelpKind, proseOfReply } from './prompts.ts';

/** The name of the group of the launch sessions in the panel. */
export const LAUNCH_GROUP = 'Gusto · Launch';

/** One look for the providers at a time: the parts of a room ask together. */
let looking = false;

/** The state of the assistant, live. It looks once for the providers when the page has none. */
export function useHelper(): HelperState {
  const providers = useAi((s) => s.providers);
  const problem = useAi((s) => s.problem);
  const open = useAi((s) => s.provider);
  const model = useAi((s) => {
    for (const t of Object.values(s.threads))
      if (t.session.provider === s.provider) return t.session.model;
    return null;
  });
  useEffect(() => {
    if (useAi.getState().providers !== null || looking) return;
    looking = true;
    void loadProviders().finally(() => {
      looking = false;
    });
  }, []);
  return helperState(providers, problem, open, model);
}

// ---- the launch session -------------------------------------------------------------------------

const SESSIONS_KEY = 'moss.launch.sessions.v1';

function readJson<T>(key: string, empty: T): T {
  try {
    const raw = globalThis.localStorage?.getItem(key);
    return raw ? (JSON.parse(raw) as T) : empty;
  } catch {
    return empty;
  }
}

function writeJson(key: string, value: unknown): void {
  try {
    globalThis.localStorage?.setItem(key, JSON.stringify(value));
  } catch {
    // A full storage only forgets the questions of the nodes.
  }
}

/** The assistant that answers the launch path: the one in front when it can answer, else the first that can. */
export function pickAssistant(): { provider: ProviderId; profileId: string | undefined } | null {
  const s = useAi.getState();
  const usable = (s.providers ?? []).filter(
    (p) => p.installed && p.profiles.some((x) => x.auth.signedIn || x.hasKey),
  );
  const p = usable.find((x) => x.id === s.provider) ?? usable[0];
  if (!p) return null;
  const signed = p.profiles.find((x) => x.auth.signedIn || x.hasKey);
  return { provider: p.id, profileId: s.profileOf[p.id] ?? signed?.id };
}

const sessionKeyOf = (repoId: string, provider: ProviderId, profileId: string | undefined) =>
  `${repoId}:${provider}:${profileId ?? ''}`;

/** The id of the launch session of a repo, when there is one. */
export function launchSessionId(repoId: string): string | null {
  const pick = pickAssistant();
  if (!pick) return null;
  return (
    readJson<Record<string, string>>(SESSIONS_KEY, {})[
      sessionKeyOf(repoId, pick.provider, pick.profileId)
    ] ?? null
  );
}

const starting = new Map<string, Promise<Thread | null>>();

/**
 * The launch session of a repo: the one kept on this Mac, read from the kernel when the page does
 * not have it, or a new one. Two questions at once share one start.
 */
export async function launchThread(repoId: string): Promise<Thread | null> {
  if (useAi.getState().providers === null) await loadProviders();
  const pick = pickAssistant();
  if (!pick) return null;
  const key = sessionKeyOf(repoId, pick.provider, pick.profileId);
  const busy = starting.get(key);
  if (busy) return busy;
  const run = (async () => {
    const ids = readJson<Record<string, string>>(SESSIONS_KEY, {});
    const known = ids[key];
    if (known) {
      const t = await fetchThread(known);
      if (t && t.session.repoId === repoId) return t;
    }
    const t = await startSide(repoId, pick.provider, LAUNCH_GROUP, pick.profileId);
    writeJson(SESSIONS_KEY, {
      ...readJson<Record<string, string>>(SESSIONS_KEY, {}),
      [key]: t?.session.id,
    });
    return t;
  })();
  starting.set(key, run);
  try {
    return await run;
  } finally {
    starting.delete(key);
  }
}

/** Read the launch session of a repo when there is one, for its history and its numbers. It starts none. */
export async function restoreLaunch(repoId: string): Promise<void> {
  if (useAi.getState().providers === null) await loadProviders();
  const id = launchSessionId(repoId);
  if (id) await fetchThread(id);
}

/** Open the launch session in the panel, with its whole history. */
export async function openLaunchInPanel(repoId: string): Promise<void> {
  const t = await launchThread(repoId);
  if (t) await openSession(t.session);
  openAi('chat');
}

/**
 * Let the assistant run commands in the launch session (a setup starts the local cloud, or runs
 * a script). The consent "shell" of the repo comes first; each command still asks in the pane.
 */
async function allowCommands(thread: Thread): Promise<boolean> {
  if (thread.session.commands) return true;
  const { repoId } = thread.session;
  const shell =
    useAccess.getState().repos[repoId]?.shell === true ||
    (await allowAccess(
      repoId,
      'shell',
      'The assistant runs the commands of the setup. Each one asks you first.',
    ));
  if (!shell) return false;
  const r = await patchSession(thread.session.id, { commands: true });
  return r.ok;
}

// ---- the questions of each place ------------------------------------------------------------------

/** One question of a place. */
export interface Asked {
  /** The tag of the question: its origin in the store of the panels. */
  tag: string;
  kind: HelpKind;
  /** The title of the action ("Explain", "Fix"). */
  label: string;
  sessionId: string | null;
  turnId: string | null;
  /** Said when the assistant did not take the question. */
  problem: string | null;
  at: number;
}

const ASKED_KEY = 'moss.launch.asked.v2';
const MAX_PER_PLACE = 20;

export const useAsked = create<{ byKey: Record<string, Asked[]> }>(() => ({
  byKey: readJson<Record<string, Asked[]>>(ASKED_KEY, {}),
}));

useAsked.subscribe((s) => writeJson(ASKED_KEY, s.byKey));

export const askedKey = (repoId: string, where: string) => `${repoId}:${where}`;

const NO_ASKED: Asked[] = [];

/** The questions of a place, oldest first. */
export function useAskedOf(key: string): Asked[] {
  return useAsked((s) => s.byKey[key] ?? NO_ASKED);
}

function patchAsked(key: string, tag: string, patch: Partial<Asked>): void {
  useAsked.setState((s) => ({
    byKey: {
      ...s.byKey,
      [key]: (s.byKey[key] ?? []).map((a) => (a.tag === tag ? { ...a, ...patch } : a)),
    },
  }));
}

let counter = 0;

/** The place a question is about: its name on the pane ("Step 4 · Test") and its context. */
export interface Place {
  label: string;
  /** Your own words, with the context of the place around them. */
  wrap: (question: string) => { text: string; files: string[] };
}

/** The pane opens on the launch session, with the place attached, and the bubble flies to it. */
async function openOn(thread: Thread, place: Place | undefined, from: Element | null) {
  await openSession(thread.session);
  openAi('chat');
  setFocus(thread.session.id, place ? { label: place.label, wrap: place.wrap } : null);
  void bubbleFrom(from);
}

/**
 * Ask the assistant a question of a step (or of the local cloud), in the launch session. The pane
 * opens on it with the place attached, so the answer and any follow-up stay there. `commands` lets
 * the assistant run commands (each one asks first).
 */
export async function askHelper(
  repoId: string,
  key: string,
  kind: HelpKind,
  label: string,
  prompt: string,
  files: string[] = [],
  opts: { commands?: boolean; place?: Place; from?: Element | null } = {},
): Promise<void> {
  const tag = `${key}#${Date.now().toString(36)}${(counter++).toString(36)}`;
  const asked: Asked = {
    tag,
    kind,
    label,
    sessionId: null,
    turnId: null,
    problem: null,
    at: Date.now(),
  };
  useAsked.setState((s) => ({
    byKey: { ...s.byKey, [key]: [...(s.byKey[key] ?? []), asked].slice(-MAX_PER_PLACE) },
  }));
  const thread = await launchThread(repoId);
  if (!thread) {
    patchAsked(key, tag, {
      problem: useAi.getState().problem?.message ?? 'No assistant can answer on this Mac now.',
    });
    openAi('accounts');
    return;
  }
  const sessionId = thread.session.id;
  patchAsked(key, tag, { sessionId });
  await openOn(thread, opts.place, opts.from ?? null);
  const runs = opts.commands ? await allowCommands(thread) : false;
  const words =
    opts.commands && !runs
      ? `${prompt}\n\nDo not run any command: I did not allow terminals.`
      : prompt;
  const shown = opts.place ? `${label} · ${opts.place.label}` : label;
  const turnId = await askIn(sessionId, words, files.slice(0, 12), tag, shown);
  const queued = (useAi.getState().queue[sessionId] ?? []).some((q) => q.origin === tag);
  patchAsked(key, tag, {
    turnId,
    problem:
      turnId === null && !queued
        ? (useAi.getState().problem?.message ?? 'The assistant did not take the question.')
        : null,
  });
}

/**
 * Ask about a place in your own words: the pane opens on the launch session with the place
 * attached, and the cursor waits in the box. Nothing is sent until you press Send.
 */
export async function askAbout(repoId: string, place: Place, from: Element | null): Promise<void> {
  const thread = await launchThread(repoId);
  if (!thread) {
    openAi('accounts');
    return;
  }
  await openOn(thread, place, from);
  window.setTimeout(
    () =>
      globalThis.document?.querySelector<HTMLTextAreaElement>('[data-testid="ai-input"]')?.focus(),
    60,
  );
}

/** Where a question is now, live: its turn, or its place in the queue. */
export function useWhere(a: Asked): { turn: Turn | null; queued: boolean } {
  const turn = useAi((s) => {
    const at =
      a.sessionId && a.turnId ? { sessionId: a.sessionId, turnId: a.turnId } : s.sent[a.tag];
    if (!at) return null;
    return s.threads[at.sessionId]?.turns.find((t) => t.id === at.turnId) ?? null;
  });
  const queued = useAi(
    (s) => !!a.sessionId && (s.queue[a.sessionId] ?? []).some((q) => q.origin === a.tag),
  );
  return { turn, queued };
}

// ---- what a node shows of a turn ------------------------------------------------------------------

/** What the node of a step shows of a turn: its state, and the files of a reply with no file tools. */
export interface Answer {
  /** The words of the answer, with the file blocks taken out. */
  words: string;
  files: ProposedFile[];
  running: boolean;
  /** The assistant waits for you: a command, a question or a tool. */
  waiting: boolean;
  /** Changes of the assistant that wait for Keep or Skip. */
  changes: number;
  error: string | null;
}

export function answerOf(turn: Turn | null): Answer | null {
  if (!turn) return null;
  return {
    words: proseOfReply(turn.text),
    files: filesOfReply(turn.text),
    running: turn.state === 'running',
    waiting: turn.waiting !== null,
    changes: turn.changes.filter((c) => c.state === 'waiting').length,
    error:
      turn.state === 'failed' || turn.state === 'limited' || turn.state === 'cancelled'
        ? turn.state === 'cancelled'
          ? 'You stopped the reply. Nothing was written.'
          : (turn.error?.message ?? 'The assistant did not answer.')
        : null,
  };
}

/** Open the panel of the assistant: its accounts, or its changes. */
export function openAssistant(view: 'chat' | 'accounts' | 'changes' = 'chat'): void {
  openAi(view);
}
