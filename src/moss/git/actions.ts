/**
 * What the Git sheet does: stage, commit, share, switch, merge and fix a
 * conflict. Each action asks the kernel, one at a time, and tells what
 * happened in a note of the sheet.
 *
 * - A commit goes through the commit guard first: a secret in the staged
 *   change stops it until you decide (Guard.tsx).
 * - A call that talks to a remote needs the consent "shell" too. When a
 *   consent is missing, the note says which one, and the sheet offers it.
 * - A merge, a move, a pull and a commit have an Undo for a few seconds.
 */
import { type KernelCallError, kernel } from '@engine';
import { DIALOG_CAP, neededConsent } from '../../kernel/access.ts';
import { toast } from '../../ui/toast.ts';
import { guardBeforeCommit } from '../Guard.tsx';
import {
  type Changes,
  changesOf,
  chunks,
  type GitStatusFull,
  gitReason,
  type MergePreview,
} from './model.ts';
import {
  type Notice,
  openGit,
  refreshAll,
  refreshStatus,
  repoGit,
  setNotice,
  useGit,
} from './store.ts';

export interface Outcome<T = unknown> {
  ok: boolean;
  value?: T;
  /** Why it did not work, in words, or null. */
  message: string | null;
  /** The consent that is missing, or null. */
  need: 'write' | 'shell' | null;
}

/** The result of an action of the Simple mode of the kernel (gitx.run). */
export interface RunResult {
  ok: boolean;
  actionId: string;
  title: string;
  summary: string;
  output: string;
  commands: string[];
  historyId: string | null;
  undo: boolean;
  missing: string[];
}

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** Words for an error: the consent that is missing, a "no" in a dialog, the pause of the dialogs. */
function wordsOf(error: unknown): { text: string; need: 'write' | 'shell' | null } {
  const need = neededConsent(error);
  const e = error as KernelCallError;
  if (need)
    return {
      text:
        need === 'shell'
          ? 'Allow terminals for this repo first. Pushing and pulling talk to a remote.'
          : 'Allow changes for this repo first.',
      need,
    };
  if (e?.code === 'E_CONFIRM_DENIED') return { text: 'You did not allow it.', need: null };
  if (e?.code === 'E_RATE') return { text: DIALOG_CAP, need: null };
  return { text: message(error), need: null };
}

/**
 * What git or a hook wrote before a call failed: `details.output` (a commit), or an error of several lines
 * (a switch, a new branch). Null when the error is only a sentence of the kernel.
 */
function outputOf(error: unknown, words: string): string | null {
  const said = (error as KernelCallError | undefined)?.details?.output;
  if (typeof said === 'string' && said.trim() !== '') return said.trim();
  return words.trim().includes('\n') ? words.trim() : null;
}

/**
 * Run an action: one at a time, with a word in the sheet while it runs, and a note when it fails. The
 * status is read again at the end, because git tells the page too late for a quick change.
 */
async function attempt<T>(
  repoId: string,
  label: string,
  fn: () => Promise<T>,
): Promise<Outcome<T>> {
  const busy = useGit.getState().working;
  if (busy) return { ok: false, message: `Wait: Moss is still ${busy.toLowerCase()}.`, need: null };
  useGit.setState({ working: label, notice: null });
  try {
    const value = await fn();
    return { ok: true, value, message: null, need: null };
  } catch (error) {
    const { text: words, need } = wordsOf(error);
    const output = outputOf(error, words);
    const text = (output && gitReason(output)) ?? words;
    setNotice({ tone: 'error', text, output, need });
    if (useGit.getState().openFor === null) toast(text, { tone: 'error' });
    return { ok: false, message: text, need };
  } finally {
    useGit.setState({ working: null });
    void refreshStatus(repoId);
  }
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/**
 * Tell what happened, with a way back. The sheet shows the note and an "Undo" button in its header. With the
 * sheet closed, a toast shows both.
 */
function announce(text: string, undo?: () => void): void {
  setNotice({ tone: 'info', text, need: null, undo: undo ? { label: 'Undo', run: undo } : null });
  if (useGit.getState().openFor === null)
    toast(text, undo ? { action: { label: 'Undo', run: undo } } : {});
}

/**
 * Tell what happened: a note in the sheet. With the sheet closed (a command of the palette, a key), a toast
 * tells it instead, unless the caller shows its own toast.
 */
function say(text: string, tone: 'info' | 'error' = 'info', loud = true): void {
  setNotice({ tone, text, need: null });
  if (loud && useGit.getState().openFor === null) toast(text, tone === 'error' ? { tone } : {});
}

/**
 * Tell why git stopped: its own reason, and all that it wrote under it in the sheet. With the sheet closed,
 * a toast gives the reason and opens the sheet, where the output waits. Returns the reason.
 */
function tellStopped(repoId: string, r: RunResult, otherwise = 'Git stopped.'): string {
  const output = r.output.trim();
  const text = (gitReason(output) ?? (r.summary.trim() || otherwise)).slice(0, 600);
  const notice: Notice = { tone: 'error', text, output: output || null, need: null };
  setNotice(notice);
  if (useGit.getState().openFor === null) {
    const show = () => {
      openGit(repoId);
      setNotice(notice);
    };
    toast(text, { tone: 'error', action: { label: 'Show', run: show } });
  }
  return text;
}

/** The status as it is now (the sheet shows the one that it has; an action reads again). */
async function freshStatus(repoId: string): Promise<GitStatusFull | null> {
  await refreshStatus(repoId);
  return repoGit(repoId).status;
}

// ---- Stage ------------------------------------------------------------------------------------

export async function stagePaths(repoId: string, paths: readonly string[]): Promise<Outcome> {
  if (paths.length === 0) return { ok: true, message: null, need: null };
  return attempt(repoId, 'Staging', async () => {
    for (const part of chunks(paths))
      await kernel.call('git.stage', { repoId, paths: part }, 130_000);
  });
}

export async function unstagePaths(repoId: string, paths: readonly string[]): Promise<Outcome> {
  if (paths.length === 0) return { ok: true, message: null, need: null };
  return attempt(repoId, 'Unstaging', async () => {
    for (const part of chunks(paths))
      await kernel.call('git.unstage', { repoId, paths: part }, 60_000);
  });
}

/** Stage every change that has no conflict, 1000 files at a time. */
export async function stageAll(repoId: string): Promise<Outcome> {
  const status = await freshStatus(repoId);
  const rows: Changes = changesOf(status?.entries ?? []);
  const paths = [...new Set(rows.unstaged.map((r) => r.path))];
  if (paths.length === 0) {
    say('Nothing to stage.');
    return { ok: true, message: null, need: null };
  }
  const r = await stagePaths(repoId, paths);
  if (r.ok) say(`Staged ${plural(paths.length, 'file')}.`);
  return r;
}

export async function unstageAll(repoId: string): Promise<Outcome> {
  const status = await freshStatus(repoId);
  const paths = [...new Set(changesOf(status?.entries ?? []).staged.map((r) => r.path))];
  if (paths.length === 0) {
    say('Nothing is staged.');
    return { ok: true, message: null, need: null };
  }
  const r = await unstagePaths(repoId, paths);
  if (r.ok) say(`Unstaged ${plural(paths.length, 'file')}.`);
  return r;
}

/** Throw away the changes of files that are not staged. The kernel keeps a copy of each file in the trash of the repo. */
export async function discardPaths(repoId: string, paths: readonly string[]): Promise<Outcome> {
  if (paths.length === 0) return { ok: true, message: null, need: null };
  const r = await attempt(repoId, 'Discarding', async () => {
    for (const part of chunks(paths))
      await kernel.call('git.discard', { repoId, paths: part }, 130_000);
  });
  if (r.ok)
    say(
      `Discarded the changes of ${plural(paths.length, 'file')}. A copy is in the trash of the repo.`,
    );
  return r;
}

// ---- Commit -----------------------------------------------------------------------------------

interface CommitResult {
  hash: string;
  branch: string | null;
  files: number;
  insertions: number;
  deletions: number;
  hooks: 'ran' | 'skipped' | 'none';
  output: string;
}

/** Take back the last action of the Simple mode (a merge, a move, a pull). */
export async function undoLast(repoId: string): Promise<Outcome> {
  const r = await attempt(repoId, 'Undoing', () =>
    kernel.call<RunResult>('gitx.undo', { repoId }, 5 * 60_000),
  );
  if (r.ok) say(r.value?.summary || 'Undone.');
  return r;
}

/** Take the last commit back and keep its changes, staged. */
async function undoCommit(repoId: string): Promise<void> {
  const r = await attempt(repoId, 'Undoing the commit', () =>
    kernel.call<RunResult>(
      'gitx.run',
      { repoId, action: 'undo.last-save', values: {} },
      5 * 60_000,
    ),
  );
  if (r.ok && r.value?.ok) say('The commit is undone. Its changes are staged again.');
  else if (r.ok && r.value) tellStopped(repoId, r.value, 'Moss could not undo the commit.');
}

/**
 * Make a commit of what is staged. The commit guard looks first. With `push`, the branch goes to its remote
 * after the commit. Returns the outcome of the commit.
 */
export async function commit(
  repoId: string,
  text: string,
  options: { amend?: boolean; push?: boolean } = {},
): Promise<Outcome<CommitResult>> {
  // The guard asks you when it finds a secret; "no" stops the commit, with no note.
  if (!(await guardBeforeCommit(repoId))) return { ok: false, message: null, need: null };
  const r = await attempt(repoId, 'Committing', () =>
    kernel.call<CommitResult>(
      'git.commit',
      { repoId, message: text, ...(options.amend ? { amend: true } : {}) },
      11 * 60_000,
    ),
  );
  if (!r.ok || !r.value) return r;
  const v = r.value;
  announce(
    `Committed ${v.hash.slice(0, 7)} on ${v.branch ?? 'a detached head'}: ${plural(v.files, 'file')}, +${v.insertions} −${v.deletions}.`,
    options.amend || options.push ? undefined : () => void undoCommit(repoId),
  );
  if (options.push) await push(repoId);
  return r;
}

// ---- Share ------------------------------------------------------------------------------------

/** The remote to talk to: the one of the upstream, then "origin", then the first remote. */
export function remoteOf(repoId: string): string {
  const g = repoGit(repoId);
  const up = g.status?.upstream?.split('/')[0];
  if (up) return up;
  const names = new Set((g.branches?.remote ?? []).map((b) => b.name.split('/')[0] ?? ''));
  return names.has('origin') ? 'origin' : ([...names][0] ?? 'origin');
}

async function run(
  repoId: string,
  label: string,
  action: string,
  values: Record<string, string | boolean | string[]> = {},
): Promise<Outcome<RunResult>> {
  const r = await attempt(repoId, label, () =>
    kernel.call<RunResult>('gitx.run', { repoId, action, values }, 12 * 60_000),
  );
  if (r.ok && r.value && !r.value.ok) {
    // The action ran and git stopped: its own output says why.
    return { ...r, ok: false, message: tellStopped(repoId, r.value) };
  }
  return r;
}

/** The way back of an action of the Simple mode, when the kernel kept a snapshot for it. */
const backOf = (repoId: string, r: Outcome<RunResult>) =>
  r.value?.undo ? () => void undoLast(repoId) : undefined;

/** Look for new commits on the remotes. Nothing in your files changes. */
export async function fetchAll(repoId: string): Promise<Outcome<RunResult>> {
  const r = await run(repoId, 'Checking the remotes', 'share.check');
  if (r.ok) say('Checked the remotes.');
  return r;
}

/** Get the new commits of the remote and put them together with the branch. */
export async function pull(repoId: string): Promise<Outcome<RunResult>> {
  const r = await run(repoId, 'Getting the latest', 'share.get', { way: 'merge' });
  if (r.ok) announce('Got the latest from the remote.', backOf(repoId, r));
  return r;
}

/** Send the commits of the branch to its remote (the first time, it also makes the branch there). */
export async function push(repoId: string): Promise<Outcome<RunResult>> {
  const status = repoGit(repoId).status;
  const sent = status?.upstream ? status.ahead : null;
  const remote = remoteOf(repoId);
  const r = await run(repoId, `Sending to ${remote}`, 'share.send', { remote });
  if (r.ok)
    say(
      sent === null
        ? `Published the branch on ${remote}.`
        : `Sent ${plural(sent, 'commit')} to ${remote}.`,
    );
  return r;
}

// ---- Branches ---------------------------------------------------------------------------------

export async function switchBranch(repoId: string, name: string): Promise<Outcome> {
  const r = await attempt(repoId, `Going to ${name}`, () =>
    kernel.call('git.switch', { repoId, name }, 130_000),
  );
  if (r.ok) say(`Now on ${name}.`);
  return r;
}

export async function newBranch(repoId: string, name: string, from?: string): Promise<Outcome> {
  const r = await attempt(repoId, 'Making the branch', () =>
    kernel.call(
      'git.branch.create',
      { repoId, name, switch: true, ...(from ? { from } : {}) },
      130_000,
    ),
  );
  if (r.ok) say(`Made the branch ${name}, and went to it.`);
  return r;
}

// ---- Merge ------------------------------------------------------------------------------------

/** What a merge of `from` into `into` would do. It changes nothing. */
export async function previewMerge(
  repoId: string,
  from: string,
  into: string,
): Promise<MergePreview> {
  return kernel.call<MergePreview>('git.merge.preview', { repoId, from, into }, 90_000);
}

/**
 * A merge or a move that stops for a conflict is not a failure: the sheet opens the conflicts view. The
 * note says so, in place of the words that git gave. Returns true when the repo waits for you.
 */
function stoppedFor(repoId: string, what: string): boolean {
  if (!repoGit(repoId).status?.operation) return false;
  say(`${what} stopped. Choose what to keep in each file.`);
  return true;
}

/** Bring `from` into `into`. When `into` is not the branch that you are on, Rumi goes there first. */
export async function merge(
  repoId: string,
  from: string,
  into: string,
): Promise<Outcome<RunResult>> {
  const current = (await freshStatus(repoId))?.branch ?? null;
  if (current !== into) {
    const s = await switchBranch(repoId, into);
    if (!s.ok) return { ok: false, message: s.message, need: s.need };
  }
  const r = await run(repoId, `Bringing ${from} into ${into}`, 'ideas.bring-in', { branch: from });
  await refreshAll(repoId);
  if (stoppedFor(repoId, 'The merge'))
    return { ok: true, value: r.value, message: null, need: null };
  if (r.ok) announce(`Merged ${from} into ${into}.`, backOf(repoId, r));
  return r;
}

/** Move `from` on top of `onto` (a rebase). When `from` is not the branch that you are on, Rumi goes there first. */
export async function rebase(
  repoId: string,
  from: string,
  onto: string,
): Promise<Outcome<RunResult>> {
  const current = (await freshStatus(repoId))?.branch ?? null;
  if (current !== from) {
    const s = await switchBranch(repoId, from);
    if (!s.ok) return { ok: false, message: s.message, need: s.need };
  }
  const r = await run(repoId, `Moving ${from} onto ${onto}`, 'ideas.move-onto', { onto });
  await refreshAll(repoId);
  if (stoppedFor(repoId, 'The move'))
    return { ok: true, value: r.value, message: null, need: null };
  if (r.ok) announce(`Moved ${from} on top of ${onto}.`, backOf(repoId, r));
  return r;
}

/** Finish, stop or skip a merge or a move that waits. */
export async function finishOperation(
  repoId: string,
  how: 'finish' | 'stop' | 'skip',
): Promise<Outcome<RunResult>> {
  const action = { finish: 'fix.finish', stop: 'fix.stop', skip: 'fix.skip' }[how];
  const label = { finish: 'Finishing', stop: 'Stopping', skip: 'Skipping' }[how];
  const r = await run(repoId, label, action);
  await refreshAll(repoId);
  if (r.ok)
    say(
      how === 'finish'
        ? 'Finished.'
        : how === 'stop'
          ? 'Stopped. The branch is as it was before.'
          : 'Skipped that commit.',
    );
  return r;
}

// ---- Conflicts --------------------------------------------------------------------------------

export interface ConflictBlock {
  line: number;
  oursLabel: string;
  theirsLabel: string;
  ours: string;
  base: string | null;
  theirs: string;
}

export interface ConflictFile {
  path: string;
  sha: string | null;
  blocks: ConflictBlock[];
  note: string | null;
}

export type Choice = 'ours' | 'theirs' | 'both' | 'both-theirs-first';

export async function loadConflicts(repoId: string): Promise<ConflictFile[]> {
  const r = await kernel.call<{ files: ConflictFile[] }>('gitx.conflicts', { repoId }, 60_000);
  return r.files;
}

/** Fix one file: a choice for each block, or one whole version. */
export async function resolveFile(
  repoId: string,
  file: ConflictFile,
  how: { choices: Choice[] } | { whole: 'ours' | 'theirs' },
): Promise<Outcome<{ left: number }>> {
  const r = await attempt(repoId, 'Fixing the file', () =>
    kernel.call<{ resolved: boolean; left: number }>(
      'gitx.resolve',
      { repoId, path: file.path, ...(file.sha ? { sha: file.sha } : {}), ...how },
      120_000,
    ),
  );
  return r;
}
