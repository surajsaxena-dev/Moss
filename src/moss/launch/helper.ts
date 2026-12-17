/**
 * The assistant beside each step. This is the only file of Gusto's launch
 * path that reaches the assistant engine, and it keeps the reach thin:
 *
 * - `useAi`, `loadProviders`, `ask` and `openAi` of `../ai/store.ts` (the
 *   store of the assistant panels), to see whether an assistant can answer,
 *   to ask in the session of the repo, and to open its panel;
 * - `PROVIDER_NAME` and the type `Turn` of `../ai/model.ts`.
 *
 * The answer is read from the turn of the session. When the assistant is not
 * there (not installed, not signed in, or the engine has no assistant), the
 * card says so and the steps go on working: no other part of the launch path
 * needs it.
 */
import { useEffect } from 'react';
import { create } from 'zustand';
import type { Turn } from '../ai/model.ts';
import { ask, loadProviders, openAi, useAi } from '../ai/store.ts';
import type { ProposedFile } from './contract.ts';
import { type HelperState, helperState } from './helperstate.ts';
import { filesOfReply, type HelpKind, proseOfReply } from './prompts.ts';

/** One look for the providers at a time: the cards of a room ask together. */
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

/** What the card shows for one step: the question that was asked and where the answer is. */
export interface Asked {
  kind: HelpKind;
  /** The title of the action, for the card ("Explain", "Fix"). */
  label: string;
  sessionId: string | null;
  turnId: string | null;
  /** Said when the assistant did not take the question. */
  problem: string | null;
  /** The question waits behind a turn that runs. */
  queued: boolean;
}

export const useAsked = create<{ byKey: Record<string, Asked> }>(() => ({ byKey: {} }));

export const askedKey = (repoId: string, where: string) => `${repoId}:${where}`;

export function clearAsked(key: string): void {
  useAsked.setState((s) => {
    const byKey = { ...s.byKey };
    delete byKey[key];
    return { byKey };
  });
}

/** Ask the assistant a question of a step (or of the local cloud). The answer shows in the card. */
export async function askHelper(
  repoId: string,
  key: string,
  kind: HelpKind,
  label: string,
  prompt: string,
  files: string[] = [],
): Promise<void> {
  useAsked.setState((s) => ({
    byKey: {
      ...s.byKey,
      [key]: { kind, label, sessionId: null, turnId: null, problem: null, queued: false },
    },
  }));
  const turnId = await ask(repoId, prompt, files.slice(0, 12));
  const st = useAi.getState();
  const thread = Object.values(st.threads).find(
    (t) =>
      t.session.repoId === repoId &&
      t.session.provider === st.provider &&
      t.session.id === st.current[`${repoId}:${st.provider}`],
  );
  const problem = turnId === null ? (st.problem?.message ?? null) : null;
  useAsked.setState((s) => ({
    byKey: {
      ...s.byKey,
      [key]: {
        kind,
        label,
        sessionId: thread?.session.id ?? null,
        turnId,
        problem,
        queued: turnId === null && problem === null,
      },
    },
  }));
}

/** The turn that answers a question, live. */
export function useTurn(asked: Asked | undefined): Turn | null {
  return useAi((s) => {
    if (!asked?.sessionId || !asked.turnId) return null;
    return s.threads[asked.sessionId]?.turns.find((t) => t.id === asked.turnId) ?? null;
  });
}

/** What the card shows of a turn: its words, its files and its state. */
export interface Answer {
  /** The words of the answer, with the file blocks taken out. */
  words: string;
  files: ProposedFile[];
  running: boolean;
  /** The assistant waits for a permission in its own panel. */
  waiting: boolean;
  /** The assistant made changes with its own tools: they wait in its panel. */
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
        ? (turn.error?.message ??
          (turn.state === 'cancelled'
            ? 'The question was stopped.'
            : 'The assistant did not answer.'))
        : null,
  };
}

/** Open the panel of the assistant: its accounts, or its changes. */
export function openAssistant(view: 'chat' | 'accounts' | 'changes' = 'chat'): void {
  openAi(view);
}
