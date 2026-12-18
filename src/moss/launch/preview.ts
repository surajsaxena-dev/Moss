/**
 * The preview before anything is written.
 *
 * Every file that the assistant, the local cloud or Ship wants to write shows
 * first, as a list of files with their added lines. Save writes them with
 * `fs.write`, under the consent "write"; Cancel leaves the repo as it was.
 * Nothing in this module writes before `savePreview`.
 */
import { KernelCallError, kernel } from '@engine';
import { create } from 'zustand';
import { allowAccess, neededConsent, useAccess } from '../../kernel/access.ts';
import { toast } from '../../ui/toast.ts';
import type { ProposedFile } from './contract.ts';
import { type PreviewFile, previewOf, safePath } from './diff.ts';

/** Who wants to write: it gives the title of the sheet. */
export type Who = 'assistant' | 'cloud' | 'ship';

export interface PreviewRequest {
  repoId: string;
  who: Who;
  files: readonly ProposedFile[];
  /** Called with the paths that were written, after a save. */
  onSaved?: (paths: string[]) => void;
  /** Called when the sheet closes with nothing written (Cancel). */
  onCancel?: () => void;
}

interface PreviewState {
  request: PreviewRequest | null;
  items: PreviewFile[];
  /** The paths that were saved already (a save that stopped halfway goes on from there). */
  saved: string[];
  busy: boolean;
  error: string | null;
  /** Files that Moss left out, with the reason (a path that is not allowed, a binary file). */
  skipped: Array<{ path: string; reason: string }>;
}

const CLOSED: PreviewState = {
  request: null,
  items: [],
  saved: [],
  busy: false,
  error: null,
  skipped: [],
};

export const usePreview = create<PreviewState>(() => CLOSED);

export const WHO_WORDS: Record<Who, string> = {
  assistant: 'The assistant',
  cloud: 'The local cloud',
  ship: 'Ship',
};

/** The title of the sheet: "The assistant wants to write 3 files". */
export function titleOf(who: Who, n: number): string {
  return `${WHO_WORDS[who]} wants to write ${n} ${n === 1 ? 'file' : 'files'}`;
}

/** Read what is in the repo now for a path: its text and its SHA, or null for a new file. */
async function current(
  repoId: string,
  path: string,
): Promise<{ text: string; sha: string | null } | 'binary' | null> {
  try {
    const r = await kernel.call<{
      content?: string;
      encoding?: string;
      sha?: string | null;
      truncated?: boolean;
    }>('fs.read', { repoId, path, maxBytes: 1_000_000 });
    if (r.encoding === 'base64' || r.truncated) return 'binary';
    return { text: r.content ?? '', sha: r.sha ?? null };
  } catch (error) {
    if (error instanceof KernelCallError && error.code === 'E_NOT_FOUND') return null;
    throw error;
  }
}

/** The text to write for a file: the proposal, or, for a line to add, the file with the line at its end. */
export function textFor(f: Pick<ProposedFile, 'text' | 'append'>, before: string | null): string {
  if (!f.append || before === null) return f.text;
  const line = f.text.replace(/\n+$/, '');
  if (before.split('\n').some((l) => l.trim() === line.trim())) return before;
  return `${before}${before === '' || before.endsWith('\n') ? '' : '\n'}${line}\n`;
}

/** Show the preview of some files. Nothing is written. */
export async function openPreview(request: PreviewRequest): Promise<boolean> {
  const items: PreviewFile[] = [];
  const skipped: PreviewState['skipped'] = [];
  const seen = new Set<string>();
  for (const f of request.files) {
    const path = safePath(f.path);
    if (!path) {
      skipped.push({ path: f.path.slice(0, 80), reason: 'The path is not inside the repo.' });
      continue;
    }
    if (seen.has(path)) continue;
    seen.add(path);
    try {
      const now = await current(request.repoId, path);
      if (now === 'binary') {
        skipped.push({ path, reason: 'The file there now is not text.' });
        continue;
      }
      items.push(
        previewOf(path, textFor(f, now?.text ?? null), f.why, now?.text ?? null, now?.sha ?? null),
      );
    } catch (error) {
      toast(error instanceof Error ? error.message : 'Moss could not read a file.', {
        tone: 'error',
      });
      return false;
    }
  }
  if (items.length === 0 && skipped.length === 0) return false;
  const replaced = usePreview.getState().request;
  usePreview.setState({ request, items, saved: [], busy: false, error: null, skipped });
  if (replaced && replaced !== request) replaced.onCancel?.();
  return true;
}

/** Cancel: the sheet closes and the repo stays as it was. */
export function cancelPreview(): void {
  const st = usePreview.getState();
  if (st.busy) return;
  usePreview.setState(CLOSED);
  st.request?.onCancel?.();
}

async function writeOne(repoId: string, f: PreviewFile): Promise<void> {
  const args =
    f.before === null
      ? { repoId, path: f.path, content: f.text, create: true }
      : { repoId, path: f.path, content: f.text, ...(f.sha ? { baseSha: f.sha } : {}) };
  try {
    await kernel.call('fs.write', args, 60_000);
  } catch (error) {
    const scope = neededConsent(error);
    if (scope !== 'write') throw error;
    if (!(await allowAccess(repoId, 'write', `Save writes ${f.path}.`)))
      throw new Error('Changes are not allowed in this repo.');
    await kernel.call('fs.write', args, 60_000);
  }
}

/** Save: write each file that changes. Gives true when all are written. */
export async function savePreview(): Promise<boolean> {
  const st = usePreview.getState();
  const request = st.request;
  if (!request || st.busy) return false;
  const todo = st.items.filter((f) => !f.same && !st.saved.includes(f.path));
  usePreview.setState({ busy: true, error: null });
  // The consent first, so the dialog comes before the first line is written.
  if (todo.length > 0 && useAccess.getState().repos[request.repoId]?.write !== true) {
    const n = todo.length;
    const why = `${WHO_WORDS[request.who]} wants to write ${n} ${n === 1 ? 'file' : 'files'}.`;
    if (!(await allowAccess(request.repoId, 'write', why))) {
      usePreview.setState({
        busy: false,
        error: 'Changes are not allowed in this repo. Nothing was written.',
      });
      return false;
    }
  }
  const written: string[] = [...st.saved];
  for (const f of todo) {
    try {
      await writeOne(request.repoId, f);
      written.push(f.path);
      usePreview.setState({ saved: [...written] });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'The write did not work.';
      usePreview.setState({
        busy: false,
        error: `Moss wrote ${written.length} of ${st.items.filter((x) => !x.same).length} files. ${f.path}: ${message}`,
      });
      return false;
    }
  }
  usePreview.setState(CLOSED);
  toast(
    todo.length === 0
      ? 'Every file is there already.'
      : written.length === 1
        ? 'Wrote 1 file.'
        : `Wrote ${written.length} files.`,
  );
  request.onSaved?.(written);
  return true;
}
