/**
 * The access of each repo beyond reading: changes ("write") and terminals
 * ("shell"). The kernel asks you in a native dialog before it gives either
 * one. All IDEs of Moss read this store.
 */
import { KernelCallError, kernel } from '@rumi/app-sdk';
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

/** Ask for a consent. The kernel shows a native dialog; this waits for your answer. */
export async function allowAccess(repoId: string, scope: AccessScope): Promise<boolean> {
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
  else useAccess.setState({ repos: {}, asking: {} });
});
