/**
 * The Languages sheet, as data: one row for each language of a repo, with its
 * state in plain words, the thread (how far an install is), and the buttons.
 * Every function here is pure. The sheet (Sheet.tsx) only draws the rows.
 *
 * A row is in one of these states:
 * - ready: a server runs, or Moss installed it, or it is built into Moss;
 * - found: a server is on this computer (in a folder of a package manager,
 *   or in an editor) and starts when a file opens;
 * - missing: no server here, and Rumi can get one ("Get it");
 * - hint: no server here, and Rumi cannot get one: the command to run;
 * - warn: the server is here but needs a Java that is not;
 * - busy: an install runs; failed: an install did not finish;
 * - none: the language has colors but no language server yet.
 */
import { languageLabel } from '../langtable.ts';
import type { InstallProgress, LanguageStatus } from '../lsp.ts';

export type RowState = 'ready' | 'found' | 'missing' | 'hint' | 'warn' | 'busy' | 'failed' | 'none';

export type Action =
  | { kind: 'get'; id: string; label: string }
  | { kind: 'copy'; text: string; label: string }
  | { kind: 'allow'; scope: 'write' | 'shell'; label: string };

export interface SheetRow {
  language: string;
  /** The mark on the tile: "J", "TS", "Py". */
  tile: string;
  name: string;
  files: number;
  state: RowState;
  /** The first line of the state: "Ready", "Downloading 38%". */
  status: string;
  detail: string;
  /** How far an install is, from 0 to 100, or null when no install runs. */
  pct: number | null;
  primary: Action | null;
  /** A quiet button: "Remove". */
  remove: { id: string } | null;
}

/** The short marks of the tiles. A language that is not here gets its first letter. */
const TILES: Record<string, string> = {
  typescript: 'TS',
  python: 'Py',
  swift: 'Sw',
  go: 'Go',
  rust: 'Rs',
  java: 'J',
  r: 'R',
  kotlin: 'Kt',
  cpp: 'C++',
  csharp: 'C#',
  ruby: 'Rb',
  php: 'Php',
  scala: 'Sc',
  dart: 'Da',
  elixir: 'Ex',
  zig: 'Zg',
  haskell: 'Hs',
  lua: 'Lu',
  yaml: 'Y',
  json: '{ }',
  html: '<>',
  css: 'CSS',
  shell: 'Sh',
  dockerfile: 'D',
  xml: 'Xml',
  toml: 'T',
  terraform: 'Tf',
  markdown: 'Md',
  vue: 'V',
  svelte: 'Sv',
};

export function tileOf(language: string): string {
  return TILES[language] ?? languageLabel(language).slice(0, 1).toUpperCase();
}

/** The name of a server for people. Moss names no other product: the Java server shows as its kind. */
export function serverWords(label: string | null | undefined): string {
  if (!label) return 'The language server';
  return /\bJDT\b/.test(label) ? 'Java language server' : label;
}

const mb = (n: number) => `${n} MB`;

const PHASE_WORDS: Record<string, (p: InstallProgress) => string> = {
  download: (p) => {
    const pct = pctOf(p);
    return pct === null ? 'Downloading' : `Downloading ${Math.round(pct)}%`;
  },
  check: () => 'Checking the SHA-256',
  unpack: () => 'Unpacking',
  install: () => 'Putting it in place',
};

/** How far an install is: the download counts, and each later step is complete. */
export function pctOf(p: InstallProgress): number | null {
  if (p.phase === 'download') {
    if (!p.total || p.total <= 0) return null;
    return Math.max(0, Math.min(100, (p.bytes / p.total) * 100));
  }
  return 100;
}

function busyRow(base: SheetRow, p: InstallProgress, prefix: string): SheetRow {
  const words = PHASE_WORDS[p.phase]?.(p) ?? 'Working';
  return {
    ...base,
    state: 'busy',
    // "Downloading 38%", or "Java 21: downloading 38%" for the Java of a server.
    status: prefix ? `${prefix}${words.charAt(0).toLowerCase()}${words.slice(1)}` : words,
    detail:
      p.phase === 'download'
        ? 'Moss checks the file against the SHA-256 that comes with it.'
        : 'Nothing is installed until the check passes.',
    pct: pctOf(p),
    primary: null,
    remove: null,
  };
}

/** A server that the engine carries itself. The old kernel said "built into Rumi"; Enigma says "built into Moss". */
function isBuiltIn(from: string): boolean {
  return from === 'built into Moss' || from === 'built into Rumi';
}

/** The words for where a server came from. */
function fromWords(from: string): string {
  if (isBuiltIn(from)) return 'built in';
  return from === 'Rumi' ? 'Moss' : from;
}

/**
 * The row of a language. `files` is how many files of the language the repo
 * has. `installs` are the installs that run or failed, by the id of the recipe.
 */
export function rowOf(
  s: LanguageStatus,
  files: number,
  installs: Readonly<Record<string, InstallProgress>>,
): SheetRow {
  const base: SheetRow = {
    language: s.language,
    tile: tileOf(s.language),
    name: s.languageLabel || languageLabel(s.language),
    files,
    state: 'none',
    status: '',
    detail: '',
    pct: null,
    primary: null,
    remove: null,
  };

  // A server is here.
  if (s.server && s.found) {
    const name = serverWords(s.label);
    const from = fromWords(s.found.from);
    const version = s.found.version ? ` · ${s.found.version}` : '';
    // A server that Rumi installed can go away, also while it runs: the kernel stops it first.
    const remove = s.found.recipe ? { id: s.found.recipe } : null;
    if (s.state === 'ready')
      return {
        ...base,
        state: 'ready',
        status: 'Running',
        detail: `${name} · ${from}${version}`,
        remove,
      };
    if (s.state === 'starting')
      return {
        ...base,
        state: 'ready',
        status: 'Starting',
        detail: `${name} · the first start can take a minute`,
        remove,
      };
    if (s.state === 'failed')
      return {
        ...base,
        state: 'failed',
        status: 'Did not start',
        detail: s.message ?? `${name} stopped.`,
        remove,
      };
    const consent =
      s.needs === 'write'
        ? ' · starts when you allow changes'
        : s.needs === 'shell'
          ? ' · starts when you allow terminals'
          : '';
    if (s.found.source === 'installed' || isBuiltIn(s.found.from)) {
      return {
        ...base,
        state: 'ready',
        status: 'Ready',
        detail: isBuiltIn(s.found.from)
          ? `${name} · built in`
          : `Installed by Moss${version}${consent}`,
        remove,
        primary: allowOf(s),
      };
    }
    return {
      ...base,
      state: 'found',
      status: 'Found on this computer',
      detail: `${name} · ${from}${version}${consent}`,
      primary: allowOf(s),
    };
  }

  // The server is here, but it needs a Java that is not.
  if (s.runtime) {
    const p = s.runtime.offer ? installs[s.runtime.offer.id] : undefined;
    // The words name the Java that Rumi gets (21 for a server that needs 17 or later too).
    const got = s.runtime.offer ? Number.parseInt(s.runtime.offer.version, 10) : Number.NaN;
    const need = `Java ${Number.isFinite(got) && got >= s.runtime.min ? got : s.runtime.min}`;
    if (p && p.phase !== 'failed' && s.runtime.offer) return busyRow(base, p, `${need}: `);
    if (p?.phase === 'failed')
      return {
        ...base,
        state: 'failed',
        status: `${need} did not install`,
        detail: p.message ?? 'The install did not finish.',
        primary: s.runtime.offer
          ? { kind: 'get', id: s.runtime.offer.id, label: 'Try again' }
          : null,
      };
    return {
      ...base,
      state: 'warn',
      status: `Needs Java ${s.runtime.min} or later`,
      detail: s.runtime.have
        ? `This computer has Java ${s.runtime.have}.${s.runtime.offer ? ` ${need} is ${mb(s.runtime.offer.sizeMB)}.` : ''}`
        : `No Java is on this computer.${s.runtime.offer ? ` ${need} is ${mb(s.runtime.offer.sizeMB)}.` : ''}`,
      primary: s.runtime.offer
        ? { kind: 'get', id: s.runtime.offer.id, label: `Get ${need}` }
        : null,
    };
  }

  // Rumi can get a server.
  if (s.install) {
    const p = installs[s.install.id];
    if (p && p.phase !== 'failed') return busyRow(base, p, '');
    if (p?.phase === 'failed')
      return {
        ...base,
        state: 'failed',
        status: 'Did not install',
        detail: p.message ?? 'The install did not finish.',
        primary: { kind: 'get', id: s.install.id, label: 'Try again' },
      };
    return {
      ...base,
      state: 'missing',
      status: 'Not on this computer',
      detail: `${serverWords(s.install.label)} · ${mb(s.install.sizeMB)} · ${s.install.license}`,
      primary: { kind: 'get', id: s.install.id, label: 'Get it' },
    };
  }

  // Rumi cannot get a server, but the language has a command that does.
  if (s.hint) {
    return {
      ...base,
      state: 'hint',
      status: 'Not on this computer',
      detail: `Install it with: ${s.hint}`,
      primary: { kind: 'copy', text: s.hint, label: 'Copy the command' },
    };
  }

  return {
    ...base,
    state: 'none',
    status: 'Colors only',
    detail: `No language server for ${base.name} yet.`,
  };
}

/** The button that gives the consent that a server waits for, or null. */
function allowOf(s: LanguageStatus): Action | null {
  if (s.needs === 'write') return { kind: 'allow', scope: 'write', label: 'Allow changes' };
  if (s.needs === 'shell') return { kind: 'allow', scope: 'shell', label: 'Allow terminals' };
  return null;
}

export interface Sheet {
  rows: SheetRow[];
  /** The rows that the sheet shows first, and the rest behind "Show more". */
  headline: string;
  subline: string;
  ready: number;
  total: number;
  /** One mark for each row with a server: for the beads. */
  beads: Array<'on' | 'ring' | 'off'>;
}

/** How many rows show before "Show more". */
export const FIRST_ROWS = 7;

/**
 * The sheet of a repo: the languages that it has (most files first), each with its row. A language
 * that the repo does not use is not here.
 */
export function sheetOf(
  statuses: readonly LanguageStatus[],
  counts: ReadonlyMap<string, number>,
  installs: Readonly<Record<string, InstallProgress>>,
): Sheet {
  const rows = statuses
    .filter((s) => (counts.get(s.language) ?? 0) > 0)
    .map((s) => rowOf(s, counts.get(s.language) ?? 0, installs))
    .sort((a, b) => b.files - a.files || a.name.localeCompare(b.name));
  const withServer = rows.filter((r) => r.state !== 'none');
  const ready = withServer.filter((r) => r.state === 'ready' || r.state === 'found').length;
  const beads = withServer.map<'on' | 'ring' | 'off'>((r) =>
    r.state === 'ready' ? 'on' : r.state === 'found' || r.state === 'busy' ? 'ring' : 'off',
  );
  const lead = withServer[0];
  let headline: string;
  let subline: string;
  if (withServer.length === 0) {
    headline = 'No language server for this repo yet.';
    subline = 'The files of this repo have colors, and no server gives them errors and hints.';
  } else if (ready === withServer.length) {
    headline = 'All the languages of this repo are ready.';
    subline = 'Open a file: its server runs, or it starts at once.';
  } else if (lead && lead.state !== 'ready' && lead.state !== 'found') {
    headline = `${lead.name} needs a language server.`;
    subline =
      'A server gives you errors, hints and Go to Definition as you type. Get it once, for all repos.';
  } else {
    headline = `${ready} of ${withServer.length} languages are ready.`;
    subline = 'A server gives you errors, hints and Go to Definition as you type.';
  }
  return { rows, headline, subline, ready, total: withServer.length, beads };
}

/** The other languages (the repo has none of their files), each with the state that the status gives. */
export function othersOf(
  statuses: readonly LanguageStatus[],
  counts: ReadonlyMap<string, number>,
): Array<{ name: string; state: string }> {
  return statuses
    .filter((s) => (counts.get(s.language) ?? 0) === 0)
    .map((s) => ({
      name: s.languageLabel || languageLabel(s.language),
      state: s.found
        ? s.found.source === 'installed'
          ? 'Moss'
          : 'found'
        : s.install
          ? 'can get'
          : '',
    }));
}

/** The names of the chip for the languages whose name in the table is long: the status bar has little room. */
const CHIP_NAMES: Readonly<Record<string, string>> = {
  typescript: 'TypeScript',
  cpp: 'C++',
};

/** The name of a language in the chip of the status bar. */
export function chipName(s: Pick<LanguageStatus, 'language' | 'languageLabel'>): string {
  return CHIP_NAMES[s.language] ?? s.languageLabel;
}

/** The text of the chip in the status bar for the language of the file in front, and its tone. */
export function chipOf(
  s: LanguageStatus | undefined,
  open: boolean,
  installs: Readonly<Record<string, InstallProgress>>,
): { text: string; tone: 'ok' | 'busy' | 'warn' | 'error' | 'muted'; opens: boolean } {
  if (!s) return { text: 'No language server', tone: 'muted', opens: false };
  const name = chipName(s);
  const p = s.install ? installs[s.install.id] : undefined;
  if (p && p.phase !== 'failed')
    return { text: `${name} · getting the server`, tone: 'busy', opens: true };
  if (s.server && s.found) {
    if (open || s.state === 'ready')
      return {
        text: `${name} · ${s.state === 'failed' ? 'failed' : s.state === 'ready' ? 'ready' : 'starting'}`,
        tone: s.state === 'failed' ? 'error' : s.state === 'ready' ? 'ok' : 'busy',
        opens: s.state === 'failed',
      };
    if (s.needs === 'write')
      return { text: `${name} · needs changes allowed`, tone: 'muted', opens: false };
    if (s.needs === 'shell')
      return { text: `${name} · needs terminals allowed`, tone: 'warn', opens: false };
    return { text: `${name} · off`, tone: 'muted', opens: false };
  }
  if (s.runtime)
    return { text: `${name} · needs Java ${s.runtime.min}`, tone: 'warn', opens: true };
  if (s.install) return { text: `${name} · needs a server`, tone: 'warn', opens: true };
  if (s.hint) return { text: `${name} · no server here`, tone: 'muted', opens: true };
  return { text: `${name} · colors only`, tone: 'muted', opens: false };
}
