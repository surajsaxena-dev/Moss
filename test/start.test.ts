/**
 * The start screen of Moss (src/moss/start/): the checks of an address and a
 * name (the rules of the kernel), the words for folders and times, the order
 * of the recent projects, the weeks of the knots, the lines of git, the
 * words for each answer of Rumi, the starter files, and the two settings.
 */
import { describe, expect, it } from 'vitest';
import {
  AT_START_IDS,
  atStartOf,
  START_STYLE_IDS,
  setAtStart,
  setStartStyle,
  startStyleOf,
  useMoss,
} from '../src/moss/moss.ts';
import {
  addLine,
  addressHint,
  agoText,
  answerOf,
  cleanLine,
  cloneHint,
  cloneNameHint,
  countsOf,
  defaultParent,
  folderFromUrl,
  gitLineOf,
  hasHidden,
  homeOf,
  isCloneName,
  isFolderName,
  isHomeOrAbove,
  isPlainAddress,
  isRemoteUrl,
  looksLikeAddress,
  looksLikePath,
  newProgressId,
  OLD_RUMI,
  outputLines,
  type Project,
  parentOf,
  phaseName,
  SAID_NO,
  shortFolder,
  shortPlace,
  shownParent,
  sortProjects,
  stepOf,
  weeksOf,
} from '../src/moss/start/model.ts';
import { route } from '../src/moss/start/parts.tsx';
import {
  javaPackage,
  packageName,
  STARTS,
  type StartId,
  startDef,
  starterFiles,
  startWords,
} from '../src/moss/start/starts.ts';

/** The paths of starter files that the kernel takes (services/projects.ts StarterPath). */
const STARTER_PATH = /^[A-Za-z0-9._@+-]+(\/[A-Za-z0-9._@+-]+)*$/;
/** The characters that an address never has: C1 controls, zero-width, direction marks and isolates, the BOM. */
const HIDDEN_SAMPLES = [
  '\u0080',
  '\u0085',
  '\u009b',
  '\u009f',
  '\u200b',
  '\u200d',
  '\u200e',
  '\u200f',
  '\u202a',
  '\u202e',
  '\u2060',
  '\u2066',
  '\u2069',
  '\ufeff',
];
/** Names of other products that the text of the start screen never shows. */
const OTHER_PRODUCTS =
  /VS Code|Visual Studio|Jupyter|IntelliJ|PyCharm|JetBrains|Eclipse|Spyder|Xcode/i;

describe('the checks of the forms', () => {
  it('takes the addresses that the kernel takes', () => {
    for (const url of [
      'https://github.com/someone/weather-api.git',
      'http://git.corp.internal:8080/data/weather-api',
      'ssh://git@github.com/someone/repo.git',
      'git://example.com/repo.git',
      'git@github.com:someone/repo.git',
      'file:///Users/ada/Projects/shop',
      '/Users/ada/Projects/shop',
    ])
      expect(isRemoteUrl(url), url).toBe(true);
    for (const url of [
      '',
      'github.com/someone/repo',
      'https://exa mple.com/repo',
      '-uhttps://example.com',
      'ext::sh -c touch',
      'https://example.com/\u0000',
    ])
      expect(isRemoteUrl(url), url).toBe(false);
  });

  it('refuses an address with a hidden character or a character of direction, in a plain line', () => {
    const hidden =
      'The address has hidden characters that can make it look like another address. Type it again.';
    for (const ch of HIDDEN_SAMPLES) {
      const code = ch.codePointAt(0)?.toString(16);
      for (const url of [
        `https://github.com/someone/${ch}repo.git`,
        `git@github.com:some${ch}one/repo.git`,
        `ssh://git@host${ch}.example/repo.git`,
        `/Users/ada/Projects/shop${ch}x`,
      ]) {
        expect(isRemoteUrl(url), `${code} ${url}`).toBe(false);
        expect(hasHidden(url), code).toBe(true);
      }
      // A character in the middle: the trim of the form does not take it away.
      expect(addressHint(`https://example.com/a${ch}b.git`), code).toBe(hidden);
    }
    // The text that a person sees ("…/txt.exe") is not the address that git gets.
    expect(isRemoteUrl('https://example.com/\u202etxt.exe')).toBe(false);
    expect(hasHidden('https://github.com/someone/repo.git')).toBe(false);
    // Letters of other scripts are not hidden characters.
    expect(hasHidden('/Users/ada/Projekte/Bücher')).toBe(false);
  });

  it('says what the address needs; the full path of a folder works too', () => {
    expect(addressHint('')).toMatch(
      /https:\/\/, ssh:\/\/, git@host:path, or the full path of a folder/,
    );
    expect(addressHint('   ')).toBe(addressHint(''));
    expect(addressHint('github.com/someone/repo')).toBe(
      'Give an https://, ssh:// or git@host:path address, or the full path of a folder.',
    );
    expect(addressHint('~/Projects/shop')).toBe(
      'Write the full path of the folder. It starts with "/".',
    );
    expect(addressHint('/Users/ada/Projects/shop')).toBeNull();
    expect(addressHint('file:///Users/ada/Projects/shop')).toBeNull();
    expect(addressHint(' https://github.com/someone/repo.git ')).toBeNull();
  });

  it('tags the addresses that git uses with no encryption: http:// and git://', () => {
    for (const url of [
      'http://git.corp.internal:8080/data/weather-api',
      'HTTP://example.com/a.git',
      'git://example.com/repo.git',
      ' git://example.com/repo.git',
    ])
      expect(isPlainAddress(url), url).toBe(true);
    for (const url of [
      'https://github.com/someone/repo.git',
      'ssh://git@github.com/someone/repo.git',
      'git@github.com:someone/repo.git',
      'file:///Users/ada/Projects/shop',
      '/Users/ada/Projects/shop',
      'github.com/http://x',
    ])
      expect(isPlainAddress(url), url).toBe(false);
  });

  it('refuses a clone into a hidden folder or a folder that tools use, in a clear line', () => {
    for (const name of ['node_modules', 'bin', 'go', 'Go', 'BIN', 'Node_Modules']) {
      expect(isCloneName(name), name).toBe(false);
      expect(cloneNameHint(name)).toBe(
        `Tools use folders with the name "${name}". Give the folder another name.`,
      );
    }
    for (const name of ['.git', '.github', '.vscode', '.config', '.weather-api', ' .git ']) {
      expect(isCloneName(name), name).toBe(false);
      expect(cloneNameHint(name)).toBe(
        'A name that starts with "." makes a hidden folder. Give the folder another name.',
      );
    }
    for (const name of ['weather-api', 'go-tools', 'bins', 'My Project 2', 'node_modules-copy'])
      expect(isCloneName(name), name).toBe(true);
    expect(cloneNameHint('a/b')).toBe(
      'Give the folder a name with letters, digits, ".", "-" or "_".',
    );
    expect(cloneNameHint('')).toBe(cloneNameHint('a/b'));
    // A name from an address can be one of them: the form says so before Rumi asks.
    expect(cloneNameHint(folderFromUrl('https://github.com/someone/.github'))).toMatch(/hidden/);
  });

  it('says what the form of a clone still needs, in order: the address, the name, the folder', () => {
    const url = 'https://github.com/someone/weather-api.git';
    expect(cloneHint('', 'weather-api', null)).toBe(addressHint(''));
    expect(cloneHint(url, 'node_modules', null)).toMatch(/^Tools use folders/);
    expect(cloneHint(url, 'weather-api', null)).toBe('Choose the folder for the project.');
    expect(cloneHint(url, 'weather-api', '/Users/ada/Projects')).toBeNull();
  });

  it('takes the folder names that the kernel takes', () => {
    expect(isFolderName('weather-api')).toBe(true);
    expect(isFolderName('My Project 2')).toBe(true);
    expect(isFolderName('.')).toBe(false);
    expect(isFolderName('..')).toBe(false);
    expect(isFolderName('a/b')).toBe(false);
    expect(isFolderName('')).toBe(false);
    expect(isFolderName('-x')).toBe(false);
    expect(isFolderName('x'.repeat(101))).toBe(false);
  });

  it('names the new folder after the address', () => {
    expect(folderFromUrl('https://git.corp.internal/data/weather-api.git')).toBe('weather-api');
    expect(folderFromUrl('git@github.com:someone/field-notes.git/')).toBe('field-notes');
    expect(folderFromUrl('ssh://host/x/what?y')).toBe('what-y');
  });

  it('tells an address and a path from a name (the next line of the ledger)', () => {
    expect(looksLikeAddress('https://github.com/a/b')).toBe(true);
    expect(looksLikeAddress('git@github.com:a/b.git')).toBe(true);
    expect(looksLikeAddress('sift')).toBe(false);
    expect(looksLikePath('~/Projects/shop')).toBe(true);
    expect(looksLikePath('/Users/ada')).toBe(true);
    expect(looksLikePath('sift')).toBe(false);
  });
});

describe('the words of the start screen', () => {
  it('gives the folder of a project in a short form, with its own name at the end', () => {
    expect(parentOf('/Users/ada/Projects/shop')).toBe('/Users/ada/Projects');
    expect(parentOf('/shop')).toBe('/');
    const home = homeOf(['/Users/ada/Projects/shop', '/Users/ada/Work/ledger-core']);
    expect(home).toBe('/Users/ada');
    expect(shortFolder('/Users/ada/Projects', home)).toBe('~/Projects');
    expect(shortFolder('/Users/ada/Documents/Github', home)).toBe('~/…/Github');
    expect(shortFolder('/Users/ada', home)).toBe('~');
    expect(shortFolder('/private/var/tmp/Notes', null)).toBe('…/Notes');
    expect(shortFolder('/opt', null)).toBe('/opt');
    expect(shortPlace('/Users/ada/Projects', 'weather-api', home)).toBe('~/Projects/weather-api');
    // Two homes in the roots: Moss does not know which one is yours, so it writes no "~".
    expect(homeOf(['/Users/ada/a/x', '/Users/bob/b/y'])).toBeNull();
    expect(homeOf(['/private/tmp/x'])).toBeNull();
  });

  it('never takes a home folder itself as the folder of a new project: you choose one', () => {
    for (const p of ['/Users/ada', '/Users/ada/', '/home/ada', '/root', '/var/root', '/', '/Users'])
      expect(isHomeOrAbove(p), p).toBe(true);
    for (const p of ['/Users/ada/Projects', '/home/ada/src', '/opt/work', '/private/tmp'])
      expect(isHomeOrAbove(p), p).toBe(false);
    expect(defaultParent([{ root: '/Users/ada/Projects/shop' }, { root: '/Users/ada/x' }])).toBe(
      '/Users/ada/Projects',
    );
    // The most recent project is right in the home folder: no folder until you choose one.
    expect(
      defaultParent([{ root: '/Users/ada/shop' }, { root: '/Users/ada/Projects/x' }]),
    ).toBeNull();
    expect(defaultParent([{ root: '/home/ada/shop/' }])).toBeNull();
    expect(defaultParent([{ root: '/shop' }])).toBeNull();
    expect(defaultParent([])).toBeNull();
    expect(defaultParent(null)).toBeNull();
  });

  it('shows the folder of a running clone, and after it the folder that "Try again" uses', () => {
    const run = { parent: '/Users/ada/Projects', done: false };
    expect(shownParent(run, '/Users/ada/Work')).toBe('/Users/ada/Projects');
    // The clone failed, and you chose another folder: "Try again" uses it, so the form shows it.
    expect(shownParent({ ...run, done: true }, '/Users/ada/Work')).toBe('/Users/ada/Work');
    expect(shownParent({ ...run, done: true }, null)).toBeNull();
    expect(shownParent(null, '/Users/ada/Work')).toBe('/Users/ada/Work');
  });

  it('says the time since a change in calendar days', () => {
    const now = new Date(2026, 9, 17, 10, 0).getTime();
    const at = (days: number, hour = 9) => new Date(2026, 9, 17 - days, hour).toISOString();
    expect(agoText(at(0), now)).toBe('today');
    expect(agoText(new Date(2026, 9, 16, 23, 30).toISOString(), now)).toBe('yesterday');
    expect(agoText(at(2), now)).toBe('2 days ago');
    expect(agoText(at(8), now)).toBe('last week');
    expect(agoText(at(21), now)).toBe('3 weeks ago');
    expect(agoText(at(90), now)).toBe('3 months ago');
    expect(agoText(at(400), now)).toBe('last year');
    expect(agoText('not a date', now)).toBeNull();
  });

  it('names the phases of git, and reads the counts of a line', () => {
    expect(phaseName('receiving')).toBe('Receiving objects');
    expect(phaseName('message')).toBeNull();
    expect(countsOf('Receiving objects:  64% (822/1284), 3.10 MiB | 6.20 MiB/s')).toEqual([
      822, 1284,
    ]);
    expect(countsOf('Cloning into weather-api...')).toBeNull();
  });

  it('draws a thread through its points with round corners', () => {
    expect(
      route([
        [0, 0],
        [10, 0],
        [10, 10],
      ]),
    ).toBe('M0 0 L5 0 Q10 0 10 5 L10 10');
    expect(route([])).toBe('');
  });
});

const project = (id: string, over: Partial<Project> = {}): Project => ({
  id,
  name: id,
  root: `/p/${id}`,
  mountedAt: '2026-01-01T00:00:00.000Z',
  state: 'ready',
  used: null,
  facts: {},
  ...over,
});

describe('the recent projects', () => {
  it('sorts by the last use in Moss, then by the last change, then by the mount', () => {
    const list = [
      project('old', { facts: { lastChange: '2026-01-02T00:00:00Z' } }),
      project('used', {
        used: '2026-10-01T00:00:00Z',
        facts: { lastChange: '2025-01-01T00:00:00Z' },
      }),
      project('fresh', { facts: { lastChange: '2026-10-16T00:00:00Z' } }),
      project('unknown', { facts: { lastChange: null }, mountedAt: '2026-10-17T00:00:00Z' }),
      project('used-later', { used: '2026-10-02T00:00:00Z' }),
    ];
    expect(sortProjects(list).map((p) => p.id)).toEqual([
      'used-later',
      'used',
      'fresh',
      'old',
      'unknown',
    ]);
  });

  it('counts a commit with a date in the future as now', () => {
    const now = Date.parse('2026-10-17T12:00:00Z');
    const list = [
      // A wrong clock: the commit says 2099. It ties with a commit of now.
      project('future', {
        mountedAt: '2026-01-01T00:00:00Z',
        facts: { lastChange: '2099-01-01T00:00:00Z' },
      }),
      project('now', {
        mountedAt: '2026-06-01T00:00:00Z',
        facts: { lastChange: '2026-10-17T12:00:00Z' },
      }),
      project('hour-ago', { facts: { lastChange: '2026-10-17T11:00:00Z' } }),
      project('used', {
        used: '2026-10-01T00:00:00Z',
        facts: { lastChange: '2025-01-01T00:00:00Z' },
      }),
    ];
    // The tie goes to the later mount; the last use in Moss still comes first.
    expect(sortProjects(list, now).map((p) => p.id)).toEqual(['used', 'now', 'future', 'hour-ago']);
  });

  it('counts the commits of each week from the dates and the folders, never more than there were', () => {
    const end = Date.parse('2026-10-17T12:00:00Z');
    const day = 86_400_000;
    const iso = (daysBack: number) => new Date(end - daysBack * day).toISOString();
    // Three commits this week (one of files at the root only), one 3 weeks back, one too old.
    const dates = [iso(0.5), iso(1), iso(2), iso(22), iso(200)];
    // The folders: two folders changed in one commit 9 weeks back (older than the dates above).
    const folders = [
      { counts: [0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 0, 2] },
      { counts: [0, 0, 1, 0, 0, 0, 0, 0, 1, 0, 0, 1] },
    ];
    const weeks = weeksOf(dates, folders, end);
    expect(weeks).toHaveLength(12);
    expect(weeks[11]).toBe(3);
    expect(weeks[8]).toBe(1);
    // A commit of two folders counts once.
    expect(weeks[2]).toBe(1);
    expect(weeks.reduce((a, b) => a + b, 0)).toBe(5);
    expect(weeksOf(null, null, end)).toEqual(Array(12).fill(0));
  });
});

describe('the lines of git while a clone runs', () => {
  it('reads only the steps of its own clone', () => {
    expect(
      stepOf({ progressId: 'moss-a', phase: 'receiving', percent: 140, line: 'x' }, 'moss-a'),
    ).toEqual({
      phase: 'receiving',
      percent: 100,
      line: 'x',
    });
    // An older name of the field.
    expect(
      stepOf({ id: 'moss-a', phase: 'start', percent: null, line: '' }, 'moss-a')?.percent,
    ).toBeNull();
    expect(stepOf({ progressId: 'moss-b', phase: 'start' }, 'moss-a')).toBeNull();
    expect(stepOf(null, 'moss-a')).toBeNull();
  });

  it('writes a new state of a line in its place, and a new phase on a new line', () => {
    let lines: string[] = [];
    const step = (line: string) => {
      lines = addLine(lines, { phase: 'x', percent: null, line });
    };
    step("Cloning into 'weather-api'...");
    step('remote: Counting objects:  10% (128/1284)');
    step('remote: Counting objects: 100% (1284/1284), done.');
    step('Receiving objects:  12% (154/1284)');
    step('Receiving objects:  64% (822/1284), 3.10 MiB | 6.20 MiB/s');
    expect(lines).toEqual([
      "Cloning into 'weather-api'...",
      'remote: Counting objects: 100% (1284/1284), done.',
      'Receiving objects:  64% (822/1284), 3.10 MiB | 6.20 MiB/s',
    ]);
    // An empty line changes nothing.
    expect(addLine(lines, { phase: 'done', percent: 100, line: '' })).toEqual(lines);
  });

  it('shows the lines of git as plain text, and marks the words of the git server', () => {
    // A server can send characters of direction: "remote: " + RLO + "gnp.exe" shows as "exe.png".
    expect(gitLineOf('remote: \u202egnp.exe\u202c is ready')).toEqual({
      server: true,
      text: 'gnp.exe is ready',
    });
    expect(gitLineOf('remote: Counting objects: 100% (1284/1284), done.')).toEqual({
      server: true,
      text: 'Counting objects: 100% (1284/1284), done.',
    });
    expect(gitLineOf('REMOTE:Enumerating objects: 5')).toEqual({
      server: true,
      text: 'Enumerating objects: 5',
    });
    expect(gitLineOf('Receiving objects:  64% (822/1284)')).toEqual({
      server: false,
      text: 'Receiving objects:  64% (822/1284)',
    });
    // A line of git that only names "remote:" later is not a line of the server.
    expect(gitLineOf("fatal: 'origin' does not appear to be a remote: x").server).toBe(false);
    // The escapes of a terminal, control characters, zero-width and C1 characters go; a tab is a space.
    expect(cleanLine('remote: \u001b[31mred\u001b[0m\tok\u0007\u200b\u0085\r')).toBe(
      'remote: red ok',
    );
    for (const ch of HIDDEN_SAMPLES) expect(cleanLine(`a${ch}b`)).toBe('ab');
    // The steps of the bus are plain too.
    expect(
      stepOf(
        { progressId: 'moss-a', phase: 'message', percent: null, line: 'remote: \u2067hi\u2069' },
        'moss-a',
      )?.line,
    ).toBe('remote: hi');
    // The output after a failed clone: plain lines, the last six, no empty line.
    const output = `${Array.from({ length: 8 }, (_, i) => `remote: line ${i}`).join('\n')}\r\nfatal: \u202enot found\n\n`;
    expect(outputLines(output)).toEqual([
      'remote: line 3',
      'remote: line 4',
      'remote: line 5',
      'remote: line 6',
      'remote: line 7',
      'fatal: not found',
    ]);
  });

  it('gives each clone an id that the kernel takes', () => {
    const id = newProgressId(1_700_000_000_000, () => 0.5);
    expect(id).toMatch(/^[a-z0-9-]{1,64}$/);
    expect(newProgressId()).not.toBe(newProgressId());
  });
});

describe('the answers of Rumi, in plain words', () => {
  it('says no, an older Rumi, a stop, a time out and the errors of git', () => {
    expect(
      answerOf('new', { code: 'E_CONFIRM_DENIED', message: 'You did not confirm the action.' }),
    ).toEqual({
      kind: 'no',
      words: SAID_NO,
      output: null,
    });
    expect(
      answerOf('open', {
        code: 'E_UNKNOWN_CALL',
        message: 'The kernel has no syscall "repo.open".',
      }).words,
    ).toBe(
      'This Rumi cannot open folders from Moss yet. Update Rumi, or use rumi connect in a terminal.',
    );
    expect(answerOf('clone', { code: 'E_DENIED', message: 'no' })).toMatchObject({
      kind: 'old',
      words: OLD_RUMI.clone,
    });
    // An older gitx.clone does not know the argument progressId.
    expect(
      answerOf('clone', {
        code: 'E_INVALID',
        message: 'The arguments are not valid.',
        details: { issues: [{ path: '', message: 'Unrecognized key: "progressId"' }] },
      }).kind,
    ).toBe('old');
    expect(
      answerOf('clone', {
        code: 'E_INVALID',
        message: 'This address is not a git address that Rumi allows.',
      }),
    ).toMatchObject({
      kind: 'failed',
      words: 'This address is not a git address that Rumi allows.',
    });
    expect(
      answerOf('clone', {
        code: 'E_CANCELLED',
        message: 'The clone stopped. Its unfinished folder is gone.',
      }),
    ).toMatchObject({
      kind: 'stopped',
      words: 'The clone stopped. Its unfinished folder is gone.',
    });
    expect(answerOf('new', { code: 'E_TIMEOUT', message: 'x' }).words).toBe(
      'Rumi did not answer in time.',
    );
    expect(
      answerOf('clone', {
        code: 'E_UNAVAILABLE',
        message: 'git could not copy the project.',
        details: { output: 'fatal: repository not found' },
      }),
    ).toEqual({
      kind: 'failed',
      words: 'Git could not get the project.',
      output: 'fatal: repository not found',
    });
    expect(
      answerOf('new', { code: 'E_CONFLICT', message: 'A file or folder has this name there now.' })
        .words,
    ).toBe('A file or folder has this name there now.');
  });

  it('never says that Moss may write in a project that it got', () => {
    const words = [...Object.values(OLD_RUMI), SAID_NO].join(' ');
    expect(words).not.toMatch(/may write/i);
  });
});

describe('the starts of a new project', () => {
  it('has six starts, each with the IDE that it opens in, in plain words with no other product', () => {
    expect(STARTS.map((s) => s.id)).toEqual(['empty', 'web', 'data', 'model', 'cli', 'backend']);
    expect(STARTS.map((s) => s.ide)).toEqual(['soul', 'soul', 'zeal', 'atman', 'soul', 'gusto']);
    for (const s of STARTS) {
      expect(`${s.name} ${s.lang} ${s.what} ${startWords(s)}`).not.toMatch(OTHER_PRODUCTS);
    }
    expect(startWords(startDef('web'))).toBe('a web service in TypeScript');
    expect(startWords(startDef('empty'))).toBe('nothing: an empty folder');
  });

  it('gives small, safe starter files that Rumi takes', () => {
    for (const s of STARTS) {
      const files = starterFiles(s.id as StartId, 'Orders API');
      if (s.id === 'empty') {
        expect(files).toEqual([]);
        continue;
      }
      expect(files.length, s.id).toBeGreaterThan(0);
      expect(files.length, s.id).toBeLessThanOrEqual(12);
      const paths = files.map((f) => f.path);
      expect(new Set(paths.map((p) => p.toLowerCase())).size).toBe(paths.length);
      for (const p of paths) {
        expect(p, p).toMatch(STARTER_PATH);
        expect(p.split('/').some((part) => part === '.' || part === '..' || part === '.git')).toBe(
          false,
        );
        // No file that Rumi keeps secret.
        expect(p).not.toMatch(/(^|\/)\.env|\.pem$|id_rsa/);
      }
      expect(paths).toContain('README.md');
      const bytes = files.reduce((n, f) => n + new TextEncoder().encode(f.text).length, 0);
      expect(bytes).toBeLessThan(64 * 1024);
    }
  });

  it('writes a valid notebook (nbformat 4.5) with a data folder and a first chart', () => {
    const files = starterFiles('data', 'rain-study');
    const nb = JSON.parse(files.find((f) => f.path.endsWith('.ipynb'))?.text ?? '{}');
    expect(nb.nbformat).toBe(4);
    expect(nb.nbformat_minor).toBe(5);
    expect(nb.metadata.kernelspec.language).toBe('python');
    for (const cell of nb.cells) {
      expect(cell.id).toMatch(/^[a-zA-Z0-9-_]{1,64}$/);
      expect(Array.isArray(cell.source)).toBe(true);
      if (cell.cell_type === 'code') expect(cell.outputs).toEqual([]);
    }
    expect(nb.cells.some((c: { source: string[] }) => c.source.join('').includes('plot('))).toBe(
      true,
    );
    expect(files.some((f) => f.path.startsWith('data/'))).toBe(true);
  });

  it('puts the name of the project into the files', () => {
    expect(packageName('Orders API')).toBe('orders-api');
    expect(javaPackage('2 Ledger-Core')).toBe('app2ledgercore');
    const web = starterFiles('web', 'Orders API');
    expect(JSON.parse(web.find((f) => f.path === 'package.json')?.text ?? '{}').name).toBe(
      'orders-api',
    );
    expect(starterFiles('cli', 'sift').find((f) => f.path === 'go.mod')?.text).toMatch(
      /^module sift\n/,
    );
    const backend = starterFiles('backend', 'ledger-core');
    expect(backend.map((f) => f.path)).toContain('core/src/main/java/ledgercore/core/Ledger.java');
    expect(backend.map((f) => f.path)).toContain('api/src/test/java/ledgercore/api/MainTest.java');
    // The model to train: cells that you run one by one.
    expect(starterFiles('model', 'm').find((f) => f.path === 'train.py')?.text).toMatch(/# %%/);
  });
});

describe('the settings of the start screen', () => {
  it('shows Sentence first, and keeps the style that you choose', () => {
    expect(START_STYLE_IDS).toEqual(['sentence', 'threads', 'ledger']);
    useMoss.setState({ startStyle: null });
    expect(startStyleOf()).toBe('sentence');
    setStartStyle('ledger');
    expect(startStyleOf()).toBe('ledger');
    setStartStyle('cards');
    expect(startStyleOf()).toBe('ledger');
    useMoss.setState({ startStyle: null });
  });

  it('shows the start screen at start first; "last" opens the last project', () => {
    expect(AT_START_IDS).toEqual(['start', 'last']);
    useMoss.setState({ atStart: null });
    expect(atStartOf()).toBe('start');
    setAtStart('last');
    expect(atStartOf()).toBe('last');
    setAtStart('nothing');
    expect(atStartOf()).toBe('last');
    useMoss.setState({ atStart: null });
  });
});
