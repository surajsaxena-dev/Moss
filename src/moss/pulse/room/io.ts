/**
 * The file work of the room of Pulse: read, write with a check of the sha,
 * copy, remove (to the trash of the repo) and bring back. Each write asks
 * for the consent "write" first. Each helper gives a plain message on failure.
 */
import { KernelCallError, kernel } from '@rumi/app-sdk';
import { ensureWrite } from '../../files/actions.ts';
import { forgetFiles } from '../../Palette.tsx';
import { forgetTexts } from '../repo.ts';
import { loadRequests } from '../sets.ts';

export const say = (error: unknown): string =>
  error instanceof KernelCallError || error instanceof Error ? error.message : 'It did not work.';

export async function call<T>(
  name: string,
  args: Record<string, unknown>,
  ms = 60_000,
): Promise<T> {
  return kernel.call<T>(name, args, ms);
}

/** The text and the sha of a file, or null when it is not there. */
export async function readFile(
  repoId: string,
  path: string,
): Promise<{ text: string; sha: string } | null> {
  try {
    const r = await call<{ content: string; encoding: string; sha?: string }>('fs.read', {
      repoId,
      path,
      maxBytes: 2 * 1024 * 1024,
    });
    return { text: r.encoding === 'base64' ? atob(r.content) : r.content, sha: r.sha ?? '' };
  } catch {
    return null;
  }
}

/**
 * Write a file. `base`: the sha the file must still have (a change since
 * then stops the write), "create" for a new file, or null to write as it is.
 */
export async function writeFile(
  repoId: string,
  path: string,
  text: string,
  base: string | 'create' | null,
): Promise<string> {
  const r = await call<{ sha: string }>('fs.write', {
    repoId,
    path,
    content: text,
    ...(base === 'create' ? { create: true } : base ? { baseSha: base } : {}),
  });
  forgetTexts(repoId, [path]);
  return r.sha;
}

export async function copyPath(repoId: string, from: string, to: string): Promise<void> {
  await call('fs.copy', { repoId, from, to });
}

/** Remove a file or folder to the trash of the repo. Returns its place in the trash. */
export async function removePath(repoId: string, path: string): Promise<string> {
  const r = await call<{ trash: string }>('fs.remove', { repoId, path });
  forgetTexts(repoId, [path]);
  return r.trash;
}

export async function restorePath(repoId: string, trash: string): Promise<void> {
  await call('fs.restore', { repoId, trash });
}

/** The consent "write" of the repo (Rumi asks in its dialog when it is not given). */
export function canWrite(repoId: string): Promise<boolean> {
  return ensureWrite(repoId);
}

/** Read the requests of the repo again (after a change that Pulse made itself). */
export function reload(repoId: string): Promise<unknown> {
  forgetTexts(repoId);
  forgetFiles(repoId);
  return loadRequests(repoId).catch(() => null);
}
