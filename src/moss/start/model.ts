/**
 * The model of the start screen of Moss (start/Start.tsx): plain functions,
 * with no React and no kernel, so the tests can check them.
 *
 * - The checks of an address and of a folder name: the same rules as the
 *   kernel of Rumi (gitx.clone, repo.create), so the form says "no" before
 *   Rumi does. Moss also refuses an address with hidden characters, and a
 *   clone into a hidden folder or a folder that tools use.
 * - The words for a folder, a time and a phase of git.
 * - The order of the recent projects: last use, then last change.
 * - The lines of git while a clone runs, as plain text; the words of the
 *   git server are marked.
 * - The words for each answer of Rumi: yes, no, an error, an older Rumi.
 */
import type { IdeId } from '../ides.ts';

/** A repo that Rumi knows (repo.list). */
export interface RumiRepo {
  id: string;
  name: string;
  root: string;
  mountedAt: string;
  state: 'ready' | 'missing';
}

/**
 * The facts of a project. `undefined`: Moss reads it now (the hatch shows).
 * `null`: Moss could not read it (the place stays empty).
 */
export interface ProjectFacts {
  branch?: string | null;
  /** The time of the last commit (ISO). */
  lastChange?: string | null;
  /** The main language of the code files, for example "TypeScript" or "Notebooks". */
  lang?: string | null;
  /** The IDE that fits the files best. */
  ide?: IdeId | null;
  /** The weeks that changed, oldest first (12): at least this many commits in each week. */
  weeks?: readonly number[] | null;
}

export interface Project extends RumiRepo {
  /** The last time that Moss opened it (ISO), or null. */
  used: string | null;
  facts: ProjectFacts;
}

// ---- Checks (the rules of the kernel) -----------------------------------------------------------

// biome-ignore lint/suspicious/noControlCharactersInRegex: the check refuses control characters
const CONTROL = /[\u0000-\u001f\u007f]/;

/**
 * The characters that you cannot see, or that change the direction of the
 * text: the C1 controls, the zero-width characters and the marks of
 * direction, the embeddings and isolates of direction, the word joiner and
 * the byte order mark. With one of them, an address can look like another
 * address.
 */
const HIDDEN = /[\u0080-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/;
const HIDDEN_ALL = new RegExp(HIDDEN.source, 'g');

/** A text with a character that you cannot see or that changes the direction of the text. */
export function hasHidden(text: string): boolean {
  return HIDDEN.test(text);
}

/**
 * The address of a project: https, http, ssh, git, an scp-like address
 * (user@host:path), file:// or a full folder path. Never a transport helper
 * ("ext::"), a space, a leading "-" or a hidden character. The rule of
 * gitx.clone, and the hidden characters too.
 */
export function isRemoteUrl(url: string): boolean {
  if (url.length > 2000 || CONTROL.test(url) || /\s/.test(url) || url.startsWith('-')) return false;
  if (HIDDEN.test(url)) return false;
  if (url.includes('::')) return false;
  const host = '[A-Za-z0-9][A-Za-z0-9.-]*';
  const user = '[A-Za-z0-9][A-Za-z0-9._~-]*';
  const tests = [
    new RegExp(`^https?://${host}(:\\d{1,5})?(/\\S*)?$`, 'i'),
    new RegExp(`^ssh://(${user}@)?${host}(:\\d{1,5})?/\\S+$`, 'i'),
    new RegExp(`^git://${host}(:\\d{1,5})?/\\S+$`, 'i'),
    new RegExp(`^${user}@${host}:[A-Za-z0-9._~/]\\S*$`),
    /^file:\/\/\/\S+$/,
    /^\/[^\0]+$/,
  ];
  return tests.some((t) => t.test(url));
}

/** The name of a new folder: letters, digits, ".", "-", "_" and spaces. The same rule as the kernel. */
export function isFolderName(name: string): boolean {
  return /^[A-Za-z0-9._][A-Za-z0-9._ -]{0,99}$/.test(name) && name !== '.' && name !== '..';
}

/** An address that git uses with no encryption: http:// and git://. */
export function isPlainAddress(url: string): boolean {
  return /^(http|git):\/\//i.test(url.trim());
}

/** What the form of a clone says about its address, or null when the address is good. */
export function addressHint(url: string): string | null {
  const u = url.trim();
  if (!u)
    return 'Paste the address of a project: https://, ssh://, git@host:path, or the full path of a folder on this computer.';
  if (HIDDEN.test(u))
    return 'The address has hidden characters that can make it look like another address. Type it again.';
  if (isRemoteUrl(u)) return null;
  if (u.startsWith('~')) return 'Write the full path of the folder. It starts with "/".';
  return 'Give an https://, ssh:// or git@host:path address, or the full path of a folder.';
}

/** The folders that tools use: a clone never takes their name. */
const TOOL_FOLDERS = new Set(['node_modules', 'bin', 'go', '.git', '.github', '.vscode']);

/** What the form of a clone says about the name of the new folder, or null when the name is good. */
export function cloneNameHint(name: string): string | null {
  const n = name.trim();
  if (!isFolderName(n)) return 'Give the folder a name with letters, digits, ".", "-" or "_".';
  if (n.startsWith('.'))
    return 'A name that starts with "." makes a hidden folder. Give the folder another name.';
  // The disks of a Mac do not tell "Bin" from "bin".
  if (TOOL_FOLDERS.has(n.toLowerCase()))
    return `Tools use folders with the name "${n}". Give the folder another name.`;
  return null;
}

/** The name of the folder of a clone: a folder name that is not hidden and that tools do not use. */
export function isCloneName(name: string): boolean {
  return cloneNameHint(name) === null;
}

/** What the form of a clone says before you get the project, or null when it is ready. */
export function cloneHint(url: string, name: string, parent: string | null): string | null {
  return (
    addressHint(url) ??
    cloneNameHint(name) ??
    (parent ? null : 'Choose the folder for the project.')
  );
}

/** The last part of an address, without ".git": the name of the new folder. */
export function folderFromUrl(url: string): string {
  const last =
    url
      .trim()
      .replace(/[/:]+$/, '')
      .split(/[/:]/)
      .pop() ?? '';
  return last
    .replace(/\.git$/, '')
    .replace(/[^A-Za-z0-9._ -]/g, '-')
    .slice(0, 100);
}

/** An address that the person seems to paste or type (for the next line of the ledger). */
export function looksLikeAddress(text: string): boolean {
  const t = text.trim();
  return /^(https?|ssh|git|file):\/\//i.test(t) || /^[A-Za-z0-9][A-Za-z0-9._~-]*@[^:\s]+:/.test(t);
}

/** A path that the person types (for the next line of the ledger): Moss cannot mount it itself. */
export function looksLikePath(text: string): boolean {
  return /^(~|\/|\.{1,2}\/)/.test(text.trim());
}

// ---- Folders --------------------------------------------------------------------------------------

/** The folder that holds a project: the parent of its root. */
export function parentOf(root: string): string {
  const i = root.replace(/\/+$/, '').lastIndexOf('/');
  return i > 0 ? root.slice(0, i) : '/';
}

/** A home folder itself (/Users/<name>, /home/<name>, /root), or a folder above the homes. */
export function isHomeOrAbove(path: string): boolean {
  const p = path.replace(/\/+$/, '') || '/';
  return p === '/' || p === '/root' || p === '/var/root' || /^\/(Users|home)(\/[^/]+)?$/.test(p);
}

/**
 * The folder of a clone or a new project before you choose one: the folder
 * of the most recent project. Never a home folder itself: then you choose a
 * folder.
 */
export function defaultParent(projects: ReadonlyArray<{ root: string }> | null): string | null {
  const first = projects?.[0];
  if (!first) return null;
  const parent = parentOf(first.root);
  return isHomeOrAbove(parent) ? null : parent;
}

/**
 * The folder that the form of a clone shows: the folder of the clone while
 * it runs; after it, the folder that "Try again" uses.
 */
export function shownParent(
  clone: { parent: string; done: boolean } | null,
  parent: string | null,
): string | null {
  return clone && !clone.done ? clone.parent : parent;
}

/**
 * The home folder of this computer, when the roots of the repos show it:
 * all roots under /Users/<name> or /home/<name> have one <name>. Else null,
 * and the folders show in full.
 */
export function homeOf(roots: readonly string[]): string | null {
  let home: string | null = null;
  for (const root of roots) {
    const m = /^(\/Users\/[^/]+|\/home\/[^/]+)\//.exec(root);
    if (!m?.[1]) continue;
    if (home !== null && home !== m[1]) return null;
    home = m[1];
  }
  return home;
}

/**
 * A short form of a folder for a narrow place, with its own name at the end:
 * "~/Projects" in the home folder, "~/…/Github" deeper in it, "…/Projects"
 * elsewhere. The full path goes in the title of the place.
 */
export function shortFolder(path: string, home: string | null): string {
  let lead = '';
  let rest = path;
  if (home && (path === home || path.startsWith(`${home}/`))) {
    lead = '~';
    rest = path.slice(home.length);
  }
  const parts = rest.split('/').filter(Boolean);
  const last = parts.at(-1);
  if (lead) return parts.length === 0 ? '~' : parts.length === 1 ? `~/${last}` : `~/…/${last}`;
  return parts.length <= 1 ? `/${parts.join('/')}` : `…/${last}`;
}

/** A new folder in a short form: "~/Projects/weather-api", "…/Work/ledger-core". */
export function shortPlace(parent: string, name: string, home: string | null): string {
  return `${shortFolder(parent, home)}/${name}`;
}

// ---- Time -----------------------------------------------------------------------------------------

const DAY = 86_400_000;

function dayStart(t: number): number {
  const d = new Date(t);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

/** The time since a moment, in calendar days: "today", "2 days ago", "last week", "3 weeks ago". */
export function agoText(iso: string, now: number = Date.now()): string | null {
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return null;
  const days = Math.round((dayStart(now) - dayStart(t)) / DAY);
  if (days <= 0) return 'today';
  if (days === 1) return 'yesterday';
  if (days < 7) return `${days} days ago`;
  if (days < 14) return 'last week';
  if (days < 56) return `${Math.floor(days / 7)} weeks ago`;
  if (days < 365) return `${Math.max(2, Math.round(days / 30))} months ago`;
  if (days < 730) return 'last year';
  return `${Math.floor(days / 365)} years ago`;
}

// ---- Order --------------------------------------------------------------------------------------

const timeOf = (iso: string | null | undefined) => {
  const t = iso ? Date.parse(iso) : Number.NaN;
  return Number.isNaN(t) ? null : t;
};

/** Newest first; a known time comes before an unknown one. */
function newer(a: number | null, b: number | null): number {
  if (a === b) return 0;
  if (a === null) return 1;
  if (b === null) return -1;
  return b - a;
}

/**
 * The order of the recent projects: the last use in Moss first, then the
 * last change (the last commit), then the time of the mount, then the name.
 * A commit with a date in the future counts as now: a wrong clock never
 * keeps a project at the top.
 */
export function sortProjects<P extends Project>(list: readonly P[], now: number = Date.now()): P[] {
  const changed = (p: P) => {
    const t = timeOf(p.facts.lastChange);
    return t === null ? null : Math.min(t, now);
  };
  return [...list].sort(
    (a, b) =>
      newer(timeOf(a.used), timeOf(b.used)) ||
      newer(changed(a), changed(b)) ||
      newer(timeOf(a.mountedAt), timeOf(b.mountedAt)) ||
      a.name.localeCompare(b.name),
  );
}

const WEEK = 7 * DAY;

/**
 * The commits of a project in each of the last weeks, oldest first, from two
 * reads that each give at least the true number:
 *
 * - the dates of the last commits (git.log, at most 50): exact for the weeks
 *   that they cover;
 * - the commits of each top folder (git.activity): the largest count of one
 *   folder in a week (a commit of files at the root counts in no folder).
 *
 * Each week takes the larger of the two, so a knot never shows more commits
 * than there were.
 */
export function weeksOf(
  dates: readonly string[] | null,
  folders: ReadonlyArray<{ counts: readonly number[] }> | null,
  end: number,
  weeks = 12,
): number[] {
  const out = Array<number>(weeks).fill(0);
  for (const iso of dates ?? []) {
    const t = Date.parse(iso);
    if (Number.isNaN(t)) continue;
    const back = Math.floor((end - t) / WEEK);
    if (back < 0 || back >= weeks) continue;
    const i = weeks - 1 - back;
    out[i] = (out[i] ?? 0) + 1;
  }
  for (const f of folders ?? []) {
    const counts = f.counts.slice(-weeks);
    const pad = weeks - counts.length;
    counts.forEach((n, i) => {
      out[pad + i] = Math.max(out[pad + i] ?? 0, n);
    });
  }
  return out;
}

// ---- A clone in progress ------------------------------------------------------------------------

/** One step of a clone (the bus topic clone.progress). */
export interface CloneStep {
  phase: string;
  percent: number | null;
  line: string;
}

/** The step of an event of the bus, or null when the event is for another clone. */
export function stepOf(data: unknown, progressId: string): CloneStep | null {
  if (!data || typeof data !== 'object') return null;
  const d = data as Record<string, unknown>;
  const id = typeof d.progressId === 'string' ? d.progressId : d.id;
  if (id !== progressId) return null;
  const percent =
    typeof d.percent === 'number' && Number.isFinite(d.percent)
      ? Math.max(0, Math.min(100, d.percent))
      : null;
  return {
    phase: typeof d.phase === 'string' ? d.phase : 'message',
    percent,
    line: typeof d.line === 'string' ? cleanLine(d.line).slice(0, 300) : '',
  };
}

// biome-ignore lint/suspicious/noControlCharactersInRegex: it removes the escapes of a terminal
const ESCAPES = /\u001b\[[0-?]*[ -/]*[@-~]/g;
// biome-ignore lint/suspicious/noControlCharactersInRegex: it removes control characters
const CONTROLS = /[\u0000-\u0008\u000a-\u001f\u007f]/g;

/**
 * A line of git as plain text: no escapes of a terminal, no control
 * characters, and no hidden characters or characters that change the
 * direction of the text (a git server writes the lines "remote: …").
 */
export function cleanLine(line: string): string {
  return line
    .replace(ESCAPES, '')
    .replace(/\t/g, ' ')
    .replace(CONTROLS, '')
    .replace(HIDDEN_ALL, '');
}

/** The last lines of the output of git, as plain text (after a failed clone). */
export function outputLines(output: string, max = 6): string[] {
  return output
    .split(/\r\n|\r|\n/)
    .map(cleanLine)
    .filter((l) => l.trim() !== '')
    .slice(-max);
}

/** A line of git on the screen: `server` when the words come from the git server ("remote: …"). */
export interface GitLine {
  server: boolean;
  text: string;
}

export function gitLineOf(line: string): GitLine {
  const clean = cleanLine(line);
  const m = /^\s*remote: ?/i.exec(clean);
  return m ? { server: true, text: clean.slice(m[0].length) } : { server: false, text: clean };
}

/** The phase of a line of git, as git says it. */
const PHASES: ReadonlyArray<[RegExp, string]> = [
  [/^Cloning into/i, 'start'],
  [/^Enumerating objects/i, 'enumerating'],
  [/^Counting objects/i, 'counting'],
  [/^Compressing objects/i, 'compressing'],
  [/^Receiving objects/i, 'receiving'],
  [/^Resolving deltas/i, 'resolving'],
  [/^Updating files/i, 'checkout'],
  [/^Filtering content/i, 'filtering'],
];

function phaseOfLine(line: string): string {
  const text = line.replace(/^remote:\s*/i, '').trim();
  return PHASES.find(([re]) => re.test(text))?.[1] ?? 'message';
}

/**
 * The lines of git after one more step. A new state of the same line (git
 * writes it again with "\r") takes the place of the last line; a new phase
 * or a line that ended ("done.") comes as a new line. At most 40 lines.
 */
export function addLine(lines: readonly string[], step: CloneStep): string[] {
  const line = step.line.trim();
  if (!line) return [...lines];
  const last = lines.at(-1);
  if (last !== undefined) {
    const same = phaseOfLine(last) === phaseOfLine(line) && phaseOfLine(line) !== 'message';
    if (same && !/\bdone\.?$/i.test(last)) return [...lines.slice(0, -1), line];
    if (last === line) return [...lines];
  }
  return [...lines, line].slice(-40);
}

/** The counts of a line of git, for example "(822/1284)": [822, 1284]. */
export function countsOf(line: string): [number, number] | null {
  const m = /\((\d+)\/(\d+)\)/.exec(line);
  return m ? [Number(m[1]), Number(m[2])] : null;
}

/** The name of a phase of git, for the caption of the progress. */
export function phaseName(phase: string): string | null {
  const names: Record<string, string> = {
    start: 'Starting',
    enumerating: 'Enumerating objects',
    counting: 'Counting objects',
    compressing: 'Compressing objects',
    receiving: 'Receiving objects',
    resolving: 'Resolving deltas',
    checkout: 'Updating files',
    filtering: 'Filtering content',
    done: 'Done',
    stopped: 'Stopped',
    failed: 'Git stopped',
  };
  return names[phase] ?? null;
}

/** A new id for the progress of a clone: small letters, digits and "-". */
export function newProgressId(
  now: number = Date.now(),
  random: () => number = Math.random,
): string {
  const tail = Math.floor(random() * 36 ** 6)
    .toString(36)
    .padStart(6, '0');
  return `moss-${now.toString(36)}-${tail}`;
}

// ---- The answers of Rumi -----------------------------------------------------------------------

/** The actions of the start screen that call Rumi. */
export type StartAction = 'open' | 'clone' | 'new' | 'remove' | 'choose';

/** The words for a Rumi that does not have the calls of the start screen yet. */
export const OLD_RUMI: Record<StartAction, string> = {
  open: 'This Rumi cannot open folders from Moss yet. Update Rumi, or use rumi connect in a terminal.',
  clone:
    'This Rumi cannot get projects for Moss yet. Update Rumi, or clone the project in a terminal and use rumi connect.',
  new: 'This Rumi cannot make projects for Moss yet. Update Rumi, or make the folder in a terminal and use rumi connect.',
  remove: 'This Rumi cannot remove projects for Moss yet. Update Rumi.',
  choose: 'This Rumi cannot show a folder chooser to Moss yet. Update Rumi.',
};

export const SAID_NO = 'You said no. Nothing changed.';
export const CHOSE_NONE = 'You chose no folder. Nothing changed.';

/** What the start screen says after a failed call. */
export interface Answer {
  /** "no": you said no; "old": this Rumi cannot; "stopped": you stopped a clone; "failed": an error. */
  kind: 'no' | 'old' | 'stopped' | 'failed';
  words: string;
  /** The last lines of git, when git failed. */
  output: string | null;
}

/** A call with an argument that this Rumi does not know (an older gitx.clone has no progressId). */
function unknownArgument(details: Record<string, unknown> | undefined): boolean {
  const issues = details?.issues;
  if (!Array.isArray(issues)) return false;
  return issues.some((i) =>
    /unrecognized|unknown/i.test(String((i as { message?: unknown }).message)),
  );
}

/** The words for an error of a call, in plain and true words. */
export function answerOf(action: StartAction, error: unknown): Answer {
  const e = (error ?? {}) as { code?: unknown; message?: unknown; details?: unknown };
  const code = typeof e.code === 'string' ? e.code : '';
  const message = typeof e.message === 'string' && e.message ? e.message : '';
  const details =
    e.details && typeof e.details === 'object' ? (e.details as Record<string, unknown>) : undefined;
  const output = typeof details?.output === 'string' && details.output ? details.output : null;
  if (code === 'E_CONFIRM_DENIED') return { kind: 'no', words: SAID_NO, output: null };
  if (
    code === 'E_UNKNOWN_CALL' ||
    code === 'E_DENIED' ||
    (code === 'E_INVALID' && unknownArgument(details))
  )
    return { kind: 'old', words: OLD_RUMI[action], output: null };
  if (code === 'E_CANCELLED' && action === 'clone')
    return { kind: 'stopped', words: message || 'The clone stopped.', output: null };
  if (code === 'E_TIMEOUT')
    return { kind: 'failed', words: 'Rumi did not answer in time.', output };
  if (output && action === 'clone')
    return { kind: 'failed', words: 'Git could not get the project.', output };
  return {
    kind: 'failed',
    words: message || `Rumi gave the error ${code || 'with no code'}.`,
    output,
  };
}
