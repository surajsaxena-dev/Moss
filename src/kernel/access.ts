/**
 * The access of each repo beyond reading: changes ("write") and terminals
 * ("shell"). Moss asks you in its own sheet (a question over the top bar,
 * bar/Ask.tsx), and then the engine asks in a native dialog before it gives
 * either one. All IDEs of Moss read this store.
 */
import { KernelCallError, kernel } from '@engine';
import { create } from 'zustand';
import { toast } from '../ui/toast.ts';

export type AccessScope = 'write' | 'shell';

export interface RepoAccess {
  repoId: string;
  agent: boolean;
  write: boolean;
  shell: boolean;
}

interface AccessStore {
  repos: Record<string, RepoAccess>;
  /** The scope that waits for its dialog, for each repo. */
  asking: Record<string, AccessScope | null>;
}

export const useAccess = create<AccessStore>(() => ({ repos: {}, asking: {} }));

function put(access: RepoAccess): void {
  useAccess.setState((s) => ({ repos: { ...s.repos, [access.repoId]: access } }));
}

/** Read the access of all repos (or of one repo) from the kernel. */
export async function loadAccess(repoId?: string): Promise<void> {
  if (kernel.state !== 'online') return;
  try {
    const r = await kernel.call<{ access: RepoAccess[] }>('repo.access', repoId ? { repoId } : {});
    for (const a of r.access) put(a);
  } catch {
    // The next event or the next open tries again.
  }
}

/** Said when the kernel has shown its dialogs for this minute. */
export const DIALOG_CAP =
  'Moss shows at most three dialogs in a minute. Wait a moment, then press the button again.';

const WORDS: Record<AccessScope, { asked: string; given: string; taken: string }> = {
  write: {
    asked: 'Moss asks you in a dialog: allow changes?',
    given: 'Changes are allowed in this repo.',
    taken: 'Changes are not allowed now.',
  },
  shell: {
    asked: 'Moss asks you in a dialog: allow terminals?',
    given: 'Terminals are allowed in this repo.',
    taken: 'Terminals are not allowed now. Their shells stopped.',
  },
};

/** What the sheet asks. `why` is the first line under the question: what needs the right. */
export interface AccessQuestion {
  repoId: string;
  scope: AccessScope;
  why: string | null;
  /** True after "Allow": the native dialog of the engine shows now. */
  waiting: boolean;
}

interface AskStore {
  /** The questions of the sheet, the one in front first. */
  queue: AccessQuestion[];
}

/** The questions that wait for an answer in Moss's own sheet (bar/Ask.tsx). */
export const useAsk = create<AskStore>(() => ({ queue: [] }));

/** What each question waits for: its resolve, by "repoId:scope". */
const answers = new Map<string, Array<(allowed: boolean) => void>>();
const askKey = (repoId: string, scope: AccessScope) => `${repoId}:${scope}`;

function drop(repoId: string, scope: AccessScope): void {
  useAsk.setState((s) => ({
    queue: s.queue.filter((q) => !(q.repoId === repoId && q.scope === scope)),
  }));
}

/**
 * Put a question in the sheet. It resolves with true after "Allow for this repo" (the native
 * dialog comes next, in `allowAccess`), and with false after "Not now" or Escape. A question that
 * shows already is not asked twice: the second caller waits for the same answer.
 */
export function askAccess(repoId: string, scope: AccessScope, why?: string): Promise<boolean> {
  const key = askKey(repoId, scope);
  return new Promise<boolean>((resolve) => {
    const waiting = answers.get(key);
    if (waiting) {
      waiting.push(resolve);
      return;
    }
    answers.set(key, [resolve]);
    useAsk.setState((s) => ({
      queue: [...s.queue, { repoId, scope, why: why ?? null, waiting: false }],
    }));
  });
}

/** Answer the question in front: "Allow for this repo" (true) or "Not now" (false). */
export function answerAsk(repoId: string, scope: AccessScope, allowed: boolean): void {
  const key = askKey(repoId, scope);
  const list = answers.get(key);
  answers.delete(key);
  if (allowed) {
    useAsk.setState((s) => ({
      queue: s.queue.map((q) =>
        q.repoId === repoId && q.scope === scope ? { ...q, waiting: true } : q,
      ),
    }));
  } else drop(repoId, scope);
  for (const resolve of list ?? []) resolve(allowed);
}

/** The asks that go on now, so two callers of one ask share its answer. */
const flights = new Map<string, Promise<boolean>>();

/** Ask for a consent: Moss's sheet first, then the native dialog of the engine. */
export function allowAccess(repoId: string, scope: AccessScope, why?: string): Promise<boolean> {
  if (useAccess.getState().repos[repoId]?.[scope] === true) return Promise.resolve(true);
  const key = askKey(repoId, scope);
  const going = flights.get(key);
  if (going) return going;
  const run = (async () => {
    try {
      if (!(await askAccess(repoId, scope, why))) return false;
      return await requestAccess(repoId, scope);
    } finally {
      drop(repoId, scope);
      flights.delete(key);
    }
  })();
  flights.set(key, run);
  return run;
}

/** Ask the engine for a consent. It shows a native dialog; this waits for your answer. */
async function requestAccess(repoId: string, scope: AccessScope): Promise<boolean> {
  useAccess.setState((s) => ({ asking: { ...s.asking, [repoId]: scope } }));
  toast(WORDS[scope].asked);
  try {
    const r = await kernel.call<{ access: RepoAccess }>('repo.allow', { repoId, scope }, 95_000);
    put(r.access);
    toast(WORDS[scope].given);
    return true;
  } catch (error) {
    const e = error as KernelCallError;
    toast(
      e.code === 'E_CONFIRM_DENIED'
        ? 'You did not allow it.'
        : e.code === 'E_RATE'
          ? DIALOG_CAP
          : e.message,
      { tone: 'error' },
    );
    return false;
  } finally {
    useAccess.setState((s) => ({ asking: { ...s.asking, [repoId]: null } }));
  }
}

/** Take a consent back. */
export async function revokeAccess(repoId: string, scope: AccessScope): Promise<void> {
  try {
    const r = await kernel.call<{ access: RepoAccess }>('repo.revoke', { repoId, scope });
    put(r.access);
    toast(WORDS[scope].taken);
  } catch (error) {
    toast((error as Error).message, { tone: 'error' });
  }
}

/** The consent that an error asks for, when the kernel refused a call for a missing consent. */
export function neededConsent(error: unknown): AccessScope | null {
  if (!(error instanceof KernelCallError)) return null;
  const d = error.details as { consent?: string; scope?: string } | undefined;
  return d?.consent === 'needed' && (d.scope === 'write' || d.scope === 'shell') ? d.scope : null;
}

kernel.onEvent((e) => {
  if (e.event === 'repo.access') put(e.data as RepoAccess);
  else if (e.event === 'repo.unmounted') {
    const id = (e.data as { repoId?: string }).repoId;
    if (id)
      useAccess.setState((s) => ({
        repos: Object.fromEntries(Object.entries(s.repos).filter(([k]) => k !== id)),
      }));
  }
});

kernel.onState((s) => {
  if (s === 'online') void loadAccess();
  // A drop of the link keeps what you see (you can read); the next "online" reads it again.
  else if (s === 'closed') {
    useAccess.setState({ repos: {}, asking: {} });
    // A question that waits cannot be answered now: it ends as "Not now".
    for (const [key] of answers) {
      const [repoId, scope] = [
        key.slice(0, key.lastIndexOf(':')),
        key.slice(key.lastIndexOf(':') + 1),
      ];
      answerAsk(repoId, scope as AccessScope, false);
    }
  }
});
