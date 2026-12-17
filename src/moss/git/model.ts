/**
 * The model of the Git sheet, as pure functions: the chip in the status bar,
 * the changes (staged and not), the check of a commit, the lanes of the
 * graph, the pleats that fold a straight run of commits, the tides that
 * group commits by time, and the words of a merge.
 */
import type { Activity } from '../../ui/fx/index.ts';

/**
 * The one line of git's output that says why it stopped: the first "fatal:" or "error:" line, then a
 * conflict, then the last line that is not a hint. Null when git wrote nothing.
 */
export function gitReason(output: string): string | null {
  const lines = output
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l !== '' && !l.startsWith('hint:'));
  const line =
    lines.find((l) => /^(fatal|error): /.test(l)) ??
    lines.find((l) => l.startsWith('CONFLICT ')) ??
    lines.at(-1);
  if (!line) return null;
  const words = line.replace(/^(fatal|error): /, '').replace(/:$/, '.');
  return words.charAt(0).toUpperCase() + words.slice(1);
}

// ---------------------------------------------------------------------------
// What the kernel tells

export interface StatusEntry {
  path: string;
  orig: string | null;
  index: string;
  work: string;
  kind: 'changed' | 'renamed' | 'conflict' | 'untracked';
  /** The lines added and removed against the last commit; null for a file that is not text. */
  added?: number | null;
  deleted?: number | null;
}

export interface GitStatusFull {
  branch: string | null;
  head: string | null;
  upstream: string | null;
  ahead: number;
  behind: number;
  entries: StatusEntry[];
  hidden: number;
  truncated: boolean;
  operation: 'merge' | 'rebase' | 'cherry-pick' | 'revert' | null;
  mode: 'safe' | 'full';
  identity: { name: string; email: string } | null;
  filters: boolean;
  hooks: string[];
  partOf: string | null;
}

export interface GitBranch {
  name: string;
  hash: string;
  upstream: string | null;
  ahead: number;
  behind: number;
  gone: boolean;
  date: string;
  subject: string;
  current: boolean;
}

export interface GitBranches {
  current: string | null;
  head: string | null;
  local: GitBranch[];
  remote: GitBranch[];
}

export interface GitCommit {
  hash: string;
  parents: string[];
  author: string;
  date: string;
  subject: string;
  refs: string[];
}

export interface MergePreview {
  from: string;
  into: string;
  kind: 'up-to-date' | 'fast-forward' | 'merge' | 'conflict';
  commits: number;
  recent: Array<{ hash: string; author: string; subject: string }>;
  files: Array<{ path: string; status: string }>;
  moreFiles: boolean;
  conflicts: string[];
}

// ---------------------------------------------------------------------------
// The chip in the status bar

export type ChipState =
  | 'clean'
  | 'dirty'
  | 'ahead'
  | 'behind'
  | 'diverged'
  | 'unpublished'
  | 'empty'
  | 'detached'
  | 'merging'
  | 'conflict'
  | 'locked';

export interface ChipView {
  /** The name of the branch, or the short hash of a detached head. */
  label: string;
  state: ChipState;
  /** The look of the pill: nothing special, a warning, a problem, quiet, or an outline only. */
  tone: '' | 'warn' | 'bad' | 'mute' | 'ghost';
  /** The little picture before the name. */
  icon: 'branch' | 'detached' | 'merge' | 'warn' | 'lock';
  /** A few words after the name: "not published", "2 conflicts", "read only". */
  note: string | null;
  ahead: number;
  behind: number;
  /** The files that changed (not the ones with a conflict). */
  changes: number;
  conflicts: number;
  operation: GitStatusFull['operation'];
  /** The consent for changes is not given: the chip shows a lock. */
  locked: boolean;
  /** For the screen reader and the tooltip. */
  title: string;
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

const OPERATION_NOTES: Record<NonNullable<GitStatusFull['operation']>, string> = {
  merge: 'merging',
  rebase: 'rebasing',
  'cherry-pick': 'copying',
  revert: 'undoing',
};

/**
 * The chip of the status bar for a status, or null when the folder has no git repo. `remotes` is the number of
 * branches of remotes that the repo knows. A repo with no remote has nowhere to publish, so no note says "not
 * published". When it is not known yet, the chip assumes that there is one.
 */
export function chipOf(status: GitStatusFull | null, write: boolean, remotes = 1): ChipView | null {
  if (!status) return null;
  if (status.branch === null && status.head === null) return null;
  const conflicts = status.entries.filter((e) => e.kind === 'conflict').length;
  const changes = status.entries.length - conflicts;
  const detached = status.branch === null;
  const empty = !detached && status.head === null;
  const label = status.branch ?? (status.head ? status.head.slice(0, 7) : 'HEAD');
  let ahead = status.ahead;
  let behind = status.behind;
  let state: ChipState = 'clean';
  let tone: ChipView['tone'] = '';
  let icon: ChipView['icon'] = 'branch';
  let note: string | null = null;
  const bits: string[] = [];
  if (detached) {
    state = 'detached';
    tone = 'mute';
    icon = 'detached';
    note = 'detached';
    ahead = behind = 0;
    bits.push(`detached head at ${label}`);
  } else if (status.operation) {
    ahead = behind = 0;
    if (conflicts > 0) {
      state = 'conflict';
      tone = 'bad';
      icon = 'warn';
      note = plural(conflicts, 'conflict');
      bits.push(`${status.operation} stopped, ${plural(conflicts, 'file')} with a conflict`);
    } else {
      state = 'merging';
      tone = 'warn';
      icon = 'merge';
      note = OPERATION_NOTES[status.operation];
      bits.push(`${status.operation} in progress`);
    }
  } else if (!write) {
    state = 'locked';
    tone = 'mute';
    icon = 'lock';
    note = 'read only';
    bits.push('read only');
  } else if (empty) {
    state = 'empty';
    tone = 'ghost';
    note = 'no commits';
    bits.push('no commits yet');
  } else if (!status.upstream && remotes > 0) {
    state = 'unpublished';
    note = 'not published';
    bits.push('not published');
  } else if (ahead > 0 && behind > 0) state = 'diverged';
  else if (ahead > 0) state = 'ahead';
  else if (behind > 0) state = 'behind';
  else if (changes > 0) state = 'dirty';
  if (ahead > 0) bits.push(`${plural(ahead, 'commit')} to send`);
  if (behind > 0) bits.push(`${plural(behind, 'commit')} to bring in`);
  if (changes > 0) bits.push(plural(changes, 'changed file'));
  return {
    label,
    state,
    tone,
    icon,
    note,
    ahead,
    behind,
    changes,
    conflicts,
    operation: status.operation,
    locked: !write,
    title: `Branch ${label}${bits.length > 0 ? `, ${bits.join(', ')}` : ', up to date'}. Open Git.`,
  };
}

// ---------------------------------------------------------------------------
// The changes

export type Letter = 'M' | 'A' | 'D' | 'R' | '?' | '!';

export interface ChangeRow {
  path: string;
  orig: string | null;
  /** The folder of the path with a final "/", or "". */
  folder: string;
  name: string;
  letter: Letter;
  staged: boolean;
  /** The lines added and removed, or null when the file is not text, or undefined when they are not known. */
  added?: number | null;
  deleted?: number | null;
}

const LETTERS: Record<string, Letter> = {
  M: 'M',
  T: 'M',
  A: 'A',
  C: 'A',
  D: 'D',
  R: 'R',
  U: '!',
};

function rowOf(e: StatusEntry, staged: boolean, letter: Letter): ChangeRow {
  const at = e.path.lastIndexOf('/');
  return {
    path: e.path,
    orig: e.orig,
    folder: at >= 0 ? e.path.slice(0, at + 1) : '',
    name: at >= 0 ? e.path.slice(at + 1) : e.path,
    letter,
    staged,
    ...(e.added !== undefined ? { added: e.added } : {}),
    ...(e.deleted !== undefined ? { deleted: e.deleted } : {}),
  };
}

export interface Changes {
  staged: ChangeRow[];
  unstaged: ChangeRow[];
  conflicts: ChangeRow[];
}

/** The changes of a status: the files that are staged, the files that are not, and the files with a conflict. */
export function changesOf(entries: readonly StatusEntry[]): Changes {
  const out: Changes = { staged: [], unstaged: [], conflicts: [] };
  for (const e of entries) {
    if (e.kind === 'conflict') {
      out.conflicts.push(rowOf(e, false, '!'));
    } else if (e.kind === 'untracked') {
      out.unstaged.push(rowOf(e, false, '?'));
    } else {
      if (e.index !== '.') out.staged.push(rowOf(e, true, LETTERS[e.index] ?? 'M'));
      if (e.work !== '.') out.unstaged.push(rowOf(e, false, LETTERS[e.work] ?? 'M'));
    }
  }
  return out;
}

/** Lists of at most `size` items: one call of the kernel takes at most 1000 paths. */
export function chunks<T>(list: readonly T[], size = 1000): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size));
  return out;
}

export interface CommitCheck {
  ok: boolean;
  /** Why the commit button waits, in words, or null. */
  reason: string | null;
  /** The first line of the message. */
  subject: string;
  /** More than 72 letters in the first line: a soft limit that only warns. */
  long: boolean;
}

/**
 * Can the commit go? `staged` is the number of staged files and `changes` the number of changed files. A
 * commit that amends the last one needs no staged file.
 */
export function commitCheck(
  message: string,
  staged: number,
  options: { write: boolean; identity: boolean; amend: boolean; changes?: number },
): CommitCheck {
  const subject = message.split('\n')[0]?.trim() ?? '';
  const long = subject.length > 72;
  let reason: string | null = null;
  if (!options.write) reason = 'Allow changes first.';
  else if (!options.identity)
    reason = 'Git does not know your name yet. Set your name and email with git config.';
  else if (!options.amend && (options.changes ?? staged) === 0) reason = 'Nothing to commit.';
  else if (!options.amend && staged === 0) reason = 'Stage at least one file to commit.';
  else if (subject === '') reason = 'Write a message to commit.';
  return { ok: reason === null, reason, subject, long };
}

// ---------------------------------------------------------------------------
// Refs and names of the graph

export interface RefChip {
  /** The name to show: "main", "origin/main", "v1.4.0". */
  name: string;
  kind: 'branch' | 'remote' | 'tag';
  /** The branch that the head is on, or the head when it is detached. */
  head: boolean;
}

/**
 * The chips of the refs of a commit ("HEAD -> main", "origin/main", "tag: v1.0"). A name with a "/" is a
 * remote branch when its first part is a remote of the repo.
 */
export function refChips(refs: readonly string[], remotes: ReadonlySet<string>): RefChip[] {
  const out: RefChip[] = [];
  for (const raw of refs) {
    const ref = raw.trim();
    if (!ref || ref.endsWith('/HEAD')) continue;
    if (ref === 'HEAD') {
      out.push({ name: 'HEAD', kind: 'branch', head: true });
    } else if (ref.startsWith('HEAD -> ')) {
      out.push({ name: ref.slice(8), kind: 'branch', head: true });
    } else if (ref.startsWith('tag: ')) {
      out.push({ name: ref.slice(5), kind: 'tag', head: false });
    } else {
      const first = ref.split('/')[0] ?? '';
      out.push({
        name: ref,
        kind: ref.includes('/') && remotes.has(first) ? 'remote' : 'branch',
        head: false,
      });
    }
  }
  // The head first, then the branches, the remote branches and the tags.
  const order = { branch: 1, remote: 2, tag: 3 } as const;
  return out.sort((a, b) => Number(b.head) - Number(a.head) || order[a.kind] - order[b.kind]);
}

/** The color of a lane: one of eight hues, in turn. */
export function hueOf(lane: number): number {
  return ((lane % 8) + 8) % 8;
}

export function shortHash(hash: string): string {
  return hash.slice(0, 7);
}

/** The initials of a name: "Ada Lovelace" is "AL", "ada" is "A". */
export function initials(name: string): string {
  const words = name
    .replace(/[<>()]/g, ' ')
    .split(/[\s._-]+/)
    .filter(Boolean);
  if (words.length === 0) return '?';
  const first = words[0] as string;
  if (words.length === 1) return first.slice(0, 1).toUpperCase();
  return (first.slice(0, 1) + (words[words.length - 1] as string).slice(0, 1)).toUpperCase();
}

/** A time that is short for people: "now", "3 min ago", "2 h ago", "4 d ago", or the date. */
export function ago(iso: string, now = Date.now()): string {
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return '';
  const s = Math.max(0, Math.round((now - t) / 1000));
  if (s < 60) return 'now';
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86_400) return `${Math.floor(s / 3600)} h ago`;
  if (s < 86_400 * 30) return `${Math.floor(s / 86_400)} d ago`;
  return iso.slice(0, 10);
}

/** A very short time for a column: "now", "5m", "2h", "3d", "2w", or the date of an older commit. */
export function agoShort(iso: string, now = Date.now()): string {
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return '';
  const s = Math.max(0, Math.round((now - t) / 1000));
  if (s < 60) return 'now';
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  if (s < 86_400) return `${Math.floor(s / 3600)}h`;
  if (s < 86_400 * 7) return `${Math.floor(s / 86_400)}d`;
  if (s < 86_400 * 60) return `${Math.floor(s / (86_400 * 7))}w`;
  return iso.slice(0, 10);
}

/** A day for a label: "Oct 14". */
export function dayLabel(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return `${MONTHS[d.getMonth()]?.slice(0, 3)} ${d.getDate()}`;
}

/** A day and a time of day: "Oct 15, 03:30". */
export function whenLabel(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const two = (n: number) => (n < 10 ? `0${n}` : `${n}`);
  return `${dayLabel(iso)}, ${two(d.getHours())}:${two(d.getMinutes())}`;
}

// ---------------------------------------------------------------------------
// Tides: commits grouped by time

const DAY = 86_400_000;
const MONTHS = [
  'January',
  'February',
  'March',
  'April',
  'May',
  'June',
  'July',
  'August',
  'September',
  'October',
  'November',
  'December',
];
const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

function startOfDay(t: number): number {
  const d = new Date(t);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

/** The name of the tide of a time: "Today", "Yesterday", a weekday, "Last week", or the month. */
export function tideLabel(iso: string, now = Date.now()): { key: string; label: string } {
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return { key: 'unknown', label: 'Earlier' };
  const days = Math.round((startOfDay(now) - startOfDay(t)) / DAY);
  if (days <= 0) return { key: 'today', label: 'Today' };
  if (days === 1) return { key: 'yesterday', label: 'Yesterday' };
  const d = new Date(t);
  if (days < 7) return { key: `day-${days}`, label: WEEKDAYS[d.getDay()] as string };
  if (days < 14) return { key: 'last-week', label: 'Last week' };
  const sameYear = d.getFullYear() === new Date(now).getFullYear();
  const month = MONTHS[d.getMonth()] as string;
  return {
    key: `m-${d.getFullYear()}-${d.getMonth()}`,
    label: sameYear ? month : `${month} ${d.getFullYear()}`,
  };
}

// ---------------------------------------------------------------------------
// A merge

export interface MergeWords {
  title: string;
  /** Lines under the title. */
  lines: string[];
  tone: 'ok' | 'warn' | 'quiet';
  /** The merge button works (there is something to bring in). */
  canMerge: boolean;
  /** The main button: "Merge", "Fast-forward" or "Start the merge". */
  action: string;
}

const clip = (names: readonly string[], n = 3) =>
  names.length <= n
    ? names.join(', ')
    : `${names.slice(0, n).join(', ')} and ${names.length - n} more`;

export function mergeWords(p: MergePreview, current: string | null): MergeWords {
  const title = `Bring ${p.from} into ${p.into}`;
  const switches = current !== p.into ? [`Moss goes to ${p.into} first.`] : [];
  switch (p.kind) {
    case 'up-to-date':
      return {
        title,
        lines: [`${p.into} has everything from ${p.from} already.`],
        tone: 'quiet',
        canMerge: false,
        action: 'Merge',
      };
    case 'fast-forward':
      return {
        title,
        lines: [
          `${p.into} moves forward by ${plural(p.commits, 'commit')}. There is no merge commit.`,
          ...switches,
        ],
        tone: 'ok',
        canMerge: true,
        action: 'Move forward',
      };
    case 'merge':
      return {
        title,
        lines: [
          `${plural(p.commits, 'commit')} and ${plural(p.files.length, 'file')}${p.moreFiles ? ' or more' : ''} come in. No conflicts.`,
          ...switches,
        ],
        tone: 'ok',
        canMerge: true,
        action: 'Merge',
      };
    case 'conflict':
      return {
        title,
        lines: [
          `${plural(p.commits, 'commit')} come in. ${plural(p.conflicts.length, 'file')} will conflict${p.conflicts.length > 0 ? `: ${clip(p.conflicts)}` : ''}.`,
          'You choose what to keep, one block at a time.',
          ...switches,
        ],
        tone: 'warn',
        canMerge: true,
        action: 'Start the merge',
      };
  }
}

// ---------------------------------------------------------------------------
// The name of a new branch

export interface NameCheck {
  ok: boolean;
  /** Why the name does not work, in words, or null (also while the field is empty). */
  reason: string | null;
}

/** Check the name of a new branch against the rules of git, and against the names that exist. */
export function branchNameProblem(raw: string, existing: readonly string[]): NameCheck {
  const name = raw.trim();
  if (name === '') return { ok: false, reason: null };
  if (/\s/.test(name)) return { ok: false, reason: 'A branch name has no spaces. Use a dash.' };
  // biome-ignore lint/suspicious/noControlCharactersInRegex: git refuses control characters in a name
  if (/[\u0000-\u001f\u007f~^:?*[\\]/.test(name))
    return { ok: false, reason: 'A branch name cannot have these: ~ ^ : ? * [ \\' };
  if (name.includes('..') || name.includes('@{') || name.includes('//'))
    return { ok: false, reason: 'A branch name cannot have "..", "//" or "@{".' };
  if (/^[-./]/.test(name) || /[/.]$/.test(name) || name.endsWith('.lock') || /\/\./.test(name))
    return { ok: false, reason: 'A branch name cannot start or end with "-", "." or "/".' };
  if (name === '@' || name.toUpperCase() === 'HEAD')
    return { ok: false, reason: 'Choose another name. This one is reserved.' };
  if (existing.includes(name))
    return { ok: false, reason: 'A branch with this name exists already.' };
  return { ok: true, reason: null };
}

// ---------------------------------------------------------------------------
// The words of a pull and a push

export interface ShareView {
  /** The remotes exist (or the branch has an upstream). */
  remote: boolean;
  canFetch: boolean;
  canPull: boolean;
  canPush: boolean;
  /** "Push" for a branch with an upstream, "Publish" for a branch with none. */
  pushLabel: 'Push' | 'Publish';
  fetchTitle: string;
  pullTitle: string;
  pushTitle: string;
}

/** What Fetch, Pull and Push can do now, and the words for the title of each button. */
export function shareOf(
  status: GitStatusFull | null,
  remotes: number,
  access: { write: boolean; shell: boolean },
  busy: boolean,
): ShareView {
  const remote = remotes > 0 || !!status?.upstream;
  const detached = !!status && status.branch === null;
  const empty = !!status && status.head === null;
  const stopped = !!status?.operation;
  const publish = !!status && !status.upstream;
  const why = (...reasons: Array<string | false | null>): string | null =>
    reasons.find((r): r is string => typeof r === 'string') ?? null;
  // The actions of the Simple mode need the consent for changes, also to look at the remote.
  const common = why(
    !remote && 'This repo has no remote.',
    !access.write && 'Allow changes first.',
    !access.shell && 'Allow terminals first.',
    busy && 'Wait: Moss is busy.',
    stopped && 'Finish the merge first.',
  );
  const fetchWhy = common;
  const pullWhy = why(
    common,
    detached && 'You are not on a branch.',
    empty && 'There are no commits yet.',
    publish && 'This branch is not on the remote yet.',
  );
  const pushWhy = why(
    common,
    detached && 'You are not on a branch.',
    empty && 'There are no commits yet.',
    !publish && (status?.ahead ?? 0) === 0 && 'Nothing to send.',
  );
  return {
    remote,
    canFetch: fetchWhy === null,
    canPull: pullWhy === null,
    canPush: pushWhy === null,
    pushLabel: publish ? 'Publish' : 'Push',
    fetchTitle: fetchWhy ?? 'Look for new commits on the remote. Your files do not change.',
    pullTitle:
      pullWhy ??
      ((status?.behind ?? 0) > 0
        ? `Bring in ${plural(status?.behind ?? 0, 'commit')} from the remote.`
        : 'Get the latest from the remote.'),
    pushTitle:
      pushWhy ??
      (publish
        ? 'Put this branch on the remote.'
        : `Send ${plural(status?.ahead ?? 0, 'commit')} to the remote.`),
  };
}

// ---------------------------------------------------------------------------
// The rows of the branch menu

/** The few words at the end of a branch row: what it needs, or how old it is. */
export function branchMeta(b: GitBranch, now = Date.now()): string {
  if (b.gone) return 'gone on the remote';
  if (!b.upstream) return 'not published';
  const bits: string[] = [];
  if (b.ahead > 0) bits.push(`↑${b.ahead}`);
  if (b.behind > 0) bits.push(`↓${b.behind}`);
  if (bits.length > 0) return bits.join(' ');
  return b.current ? 'in sync' : agoShort(b.date, now);
}

export interface BranchRows {
  local: GitBranch[];
  /** The branches of the remotes that have no branch of the same name here. */
  remote: GitBranch[];
}

/** The rows of the menu for a search: the current branch first, then the newest work; remote branches last. */
export function branchRows(branches: GitBranches | null, query: string): BranchRows {
  if (!branches) return { local: [], remote: [] };
  const q = query.trim().toLowerCase();
  const fits = (name: string) => q === '' || name.toLowerCase().includes(q);
  const local = branches.local
    .filter((b) => fits(b.name))
    .sort(
      (a, b) =>
        Number(b.current) - Number(a.current) ||
        (Date.parse(b.date) || 0) - (Date.parse(a.date) || 0),
    );
  const names = new Set(branches.local.map((b) => b.name));
  const remote = branches.remote
    .filter((b) => !b.name.endsWith('/HEAD'))
    .filter((b) => !names.has(b.name.replace(/^[^/]+\//, '')))
    .filter((b) => fits(b.name));
  return { local, remote };
}

/** What the orb shows while an action of git runs: a remote is talked to, or the repo is written. */
export function gitActivity(label: string): Activity {
  return /^(fetch|pull|push|clon)/i.test(label) ? 'running' : 'writing';
}
