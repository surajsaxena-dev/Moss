/**
 * The model of the Git sheet (src/moss/git/model.ts): the chip, the
 * changes, the check of a commit, the lanes of the graph, the pleats, the
 * tides and the words of a merge.
 */
import { describe, expect, it } from 'vitest';
import { parseDiff, peekLines } from '../src/moss/git/diff.ts';
import {
  ago,
  agoShort,
  changesOf,
  chipOf,
  chunks,
  commitCheck,
  dayLabel,
  type GitStatusFull,
  hueOf,
  initials,
  type MergePreview,
  mergeWords,
  refChips,
  type StatusEntry,
  shortHash,
  tideLabel,
  whenLabel,
} from '../src/moss/git/model.ts';

const status = (over: Partial<GitStatusFull> = {}): GitStatusFull => ({
  branch: 'main',
  head: 'a'.repeat(40),
  upstream: 'origin/main',
  ahead: 0,
  behind: 0,
  entries: [],
  hidden: 0,
  truncated: false,
  operation: null,
  mode: 'safe',
  identity: { name: 'Ada', email: 'ada@example.com' },
  filters: false,
  hooks: [],
  partOf: null,
  ...over,
});

const entry = (path: string, over: Partial<StatusEntry> = {}): StatusEntry => ({
  path,
  orig: null,
  index: '.',
  work: 'M',
  kind: 'changed',
  ...over,
});

describe('the chip of the status bar', () => {
  it('has no chip without a repo', () => {
    expect(chipOf(null, true)).toBeNull();
    expect(chipOf(status({ branch: null, head: null }), true)).toBeNull();
  });

  it('is clean on a branch that is shared and has no change', () => {
    expect(chipOf(status(), true)).toMatchObject({
      label: 'main',
      state: 'clean',
      tone: '',
      icon: 'branch',
      note: null,
      ahead: 0,
      behind: 0,
      changes: 0,
      locked: false,
    });
    expect(chipOf(status(), true)?.title).toBe('Branch main, up to date. Open Git.');
  });

  it('shows what is true: changes, commits to send, commits to get, both, and a branch that is not shared', () => {
    const e = [entry('a.ts'), entry('b.ts', { kind: 'untracked' })];
    expect(chipOf(status({ entries: e }), true)).toMatchObject({ state: 'dirty', changes: 2 });
    expect(chipOf(status({ ahead: 2 }), true)).toMatchObject({ state: 'ahead', ahead: 2 });
    expect(chipOf(status({ behind: 1 }), true)).toMatchObject({ state: 'behind', behind: 1 });
    expect(chipOf(status({ ahead: 2, behind: 1 }), true)?.state).toBe('diverged');
    expect(chipOf(status({ upstream: null }), true)).toMatchObject({
      state: 'unpublished',
      note: 'not published',
    });
    // A repo with no remote has nowhere to publish: no note says so.
    expect(chipOf(status({ upstream: null }), true, 0)).toMatchObject({
      state: 'clean',
      note: null,
    });
    expect(chipOf(status({ upstream: null, entries: e }), true, 0)).toMatchObject({
      state: 'dirty',
    });
    // The arrows and the dot say both: the state names the first thing that matters.
    const both = chipOf(status({ ahead: 1, entries: e }), true);
    expect(both).toMatchObject({ state: 'ahead', ahead: 1, changes: 2 });
  });

  it('knows a head that is not on a branch, a repo with no commit, a merge that waits, and conflicts', () => {
    const head = 'abcdef1234567890'.padEnd(40, '0');
    expect(chipOf(status({ branch: null, head, ahead: 3 }), true)).toMatchObject({
      state: 'detached',
      tone: 'mute',
      icon: 'detached',
      note: 'detached',
      label: 'abcdef1',
      ahead: 0,
    });
    expect(chipOf(status({ head: null, upstream: null }), true)).toMatchObject({
      state: 'empty',
      tone: 'ghost',
      note: 'no commits',
    });
    expect(chipOf(status({ operation: 'merge' }), true)).toMatchObject({
      state: 'merging',
      tone: 'warn',
      icon: 'merge',
      note: 'merging',
      operation: 'merge',
    });
    expect(chipOf(status({ operation: 'rebase' }), true)?.note).toBe('rebasing');
    const c = [entry('a.ts', { kind: 'conflict' }), entry('b.ts')];
    const conflicted = chipOf(status({ operation: 'rebase', entries: c }), true);
    expect(conflicted).toMatchObject({
      state: 'conflict',
      tone: 'bad',
      icon: 'warn',
      note: '1 conflict',
      conflicts: 1,
      changes: 1,
    });
    expect(conflicted?.title).toContain('1 file with a conflict');
  });

  it('shows a lock and "read only" when the repo does not allow changes, and says all of it in the title', () => {
    const v = chipOf(status({ ahead: 2, behind: 1, entries: [entry('a.ts')] }), false);
    expect(v).toMatchObject({
      state: 'locked',
      tone: 'mute',
      icon: 'lock',
      note: 'read only',
      locked: true,
    });
    expect(v?.title).toBe(
      'Branch main, read only, 2 commits to send, 1 commit to bring in, 1 changed file. Open Git.',
    );
  });
});

describe('the changes', () => {
  it('splits staged and not staged, and a file can be both', () => {
    const c = changesOf([
      entry('src/a.ts', { index: 'M', work: 'M' }),
      entry('src/b.ts', { index: 'A', work: '.' }),
      entry('README.md', { index: '.', work: 'D' }),
      entry('new.txt', { index: '.', work: '?', kind: 'untracked' }),
      entry('src/c.ts', { index: 'R', work: '.', kind: 'renamed', orig: 'src/old.ts' }),
      entry('x.ts', { index: 'U', work: 'U', kind: 'conflict' }),
    ]);
    expect(c.staged.map((r) => `${r.letter} ${r.path}`)).toEqual([
      'M src/a.ts',
      'A src/b.ts',
      'R src/c.ts',
    ]);
    expect(c.unstaged.map((r) => `${r.letter} ${r.path}`)).toEqual([
      'M src/a.ts',
      'D README.md',
      '? new.txt',
    ]);
    expect(c.conflicts.map((r) => r.path)).toEqual(['x.ts']);
    expect(c.staged[0]).toMatchObject({ folder: 'src/', name: 'a.ts', staged: true });
    expect(c.staged[2]?.orig).toBe('src/old.ts');
    expect(c.unstaged[2]).toMatchObject({ folder: '', name: 'new.txt', staged: false });
  });

  it('cuts a long list in parts of at most 1000', () => {
    const list = Array.from({ length: 2500 }, (_, i) => i);
    expect(chunks(list).map((p) => p.length)).toEqual([1000, 1000, 500]);
    expect(chunks([])).toEqual([]);
    expect(chunks([1, 2, 3], 2)).toEqual([[1, 2], [3]]);
  });
});

describe('the check of a commit', () => {
  const ok = { write: true, identity: true, amend: false };

  it('lets a message with a staged file go', () => {
    expect(commitCheck('Add pay\n\nMore words', 2, ok)).toMatchObject({
      ok: true,
      reason: null,
      subject: 'Add pay',
      long: false,
    });
  });

  it('waits, and says why, in the order of what to do first', () => {
    expect(commitCheck('x', 1, { ...ok, write: false }).reason).toBe('Allow changes first.');
    expect(commitCheck('x', 1, { ...ok, identity: false }).reason).toMatch(/name/);
    expect(commitCheck('x', 0, { ...ok, changes: 0 }).reason).toBe('Nothing to commit.');
    expect(commitCheck('x', 0, { ...ok, changes: 3 }).reason).toBe(
      'Stage at least one file to commit.',
    );
    expect(commitCheck('  \n', 1, ok).reason).toBe('Write a message to commit.');
  });

  it('lets an amend go with nothing staged, and warns about a long first line', () => {
    expect(commitCheck('Fix it', 0, { ...ok, amend: true }).ok).toBe(true);
    expect(commitCheck('', 0, { ...ok, amend: true }).reason).toBe('Write a message to commit.');
    expect(commitCheck('x'.repeat(73), 1, ok)).toMatchObject({ ok: true, long: true });
  });
});

describe('the names of the graph', () => {
  it('turns the refs into chips: the head first, then branches, remotes and tags', () => {
    const chips = refChips(
      ['tag: v1.4.0', 'origin/main', 'origin/HEAD', 'feature/x', 'HEAD -> main'],
      new Set(['origin']),
    );
    expect(chips.map((c) => `${c.kind}:${c.name}${c.head ? '*' : ''}`)).toEqual([
      'branch:main*',
      'branch:feature/x',
      'remote:origin/main',
      'tag:v1.4.0',
    ]);
    expect(refChips(['HEAD'], new Set())).toEqual([{ name: 'HEAD', kind: 'branch', head: true }]);
  });

  it('has small helpers for hues, hashes, initials and times', () => {
    expect([0, 7, 8, 9].map(hueOf)).toEqual([0, 7, 0, 1]);
    expect(shortHash('0123456789abcdef')).toBe('0123456');
    expect(initials('Ada Lovelace')).toBe('AL');
    expect(initials('ada')).toBe('A');
    expect(initials('ada.lovelace')).toBe('AL');
    expect(initials('')).toBe('?');
    const now = Date.parse('2026-10-18T12:00:00Z');
    expect(ago('2026-10-18T11:59:30Z', now)).toBe('now');
    expect(ago('2026-10-18T11:30:00Z', now)).toBe('30 min ago');
    expect(ago('2026-10-18T07:00:00Z', now)).toBe('5 h ago');
    expect(ago('2026-10-14T12:00:00Z', now)).toBe('4 d ago');
    expect(ago('2026-08-01T12:00:00Z', now)).toBe('2026-08-01');
    expect(ago('nonsense', now)).toBe('');
  });

  it('has very short times for a column, and labels for a day', () => {
    const now = Date.parse('2026-10-18T12:00:00Z');
    expect(agoShort('2026-10-18T11:59:30Z', now)).toBe('now');
    expect(agoShort('2026-10-18T11:30:00Z', now)).toBe('30m');
    expect(agoShort('2026-10-18T07:00:00Z', now)).toBe('5h');
    expect(agoShort('2026-10-15T12:00:00Z', now)).toBe('3d');
    expect(agoShort('2026-10-01T12:00:00Z', now)).toBe('2w');
    expect(agoShort('2026-05-01T12:00:00Z', now)).toBe('2026-05-01');
    expect(agoShort('nonsense', now)).toBe('');
    expect(dayLabel('2026-10-14T09:00:00')).toBe('Oct 14');
    expect(whenLabel('2026-10-15T03:30:00')).toBe('Oct 15, 03:30');
    expect(dayLabel('nonsense')).toBe('');
  });
});

describe('tides', () => {
  const now = Date.parse('2026-10-18T15:00:00');

  it('names a tide by the day, then by the week, then by the month', () => {
    const at = (s: string) => tideLabel(s, now).label;
    expect(at('2026-10-18T09:00:00')).toBe('Today');
    expect(at('2026-10-17T23:00:00')).toBe('Yesterday');
    expect(at('2026-10-15T09:00:00')).toBe('Thursday');
    expect(at('2026-10-09T09:00:00')).toBe('Last week');
    expect(at('2026-09-01T09:00:00')).toBe('September');
    expect(at('2025-03-01T09:00:00')).toBe('March 2025');
    expect(at('nonsense')).toBe('Earlier');
  });
});

describe('the words of a merge', () => {
  const base: MergePreview = {
    from: 'feature/checkout',
    into: 'main',
    kind: 'merge',
    commits: 3,
    recent: [],
    files: [
      { path: 'a.ts', status: 'A' },
      { path: 'b.ts', status: 'M' },
    ],
    moreFiles: false,
    conflicts: [],
  };

  it('says what comes in, with the number of commits and files', () => {
    const w = mergeWords(base, 'main');
    expect(w).toMatchObject({
      title: 'Bring feature/checkout into main',
      tone: 'ok',
      canMerge: true,
      action: 'Merge',
    });
    expect(w.lines[0]).toBe('3 commits and 2 files come in. No conflicts.');
  });

  it('says when Rumi goes to the other branch first', () => {
    expect(mergeWords(base, 'main').lines).toHaveLength(1);
    expect(mergeWords(base, 'dev').lines[1]).toBe('Moss goes to main first.');
  });

  it('names the files that conflict, and a long list is cut', () => {
    const w = mergeWords(
      {
        ...base,
        kind: 'conflict',
        commits: 1,
        conflicts: ['a.ts', 'b.ts', 'c.ts', 'd.ts', 'e.ts'],
      },
      'main',
    );
    expect(w).toMatchObject({ tone: 'warn', canMerge: true, action: 'Start the merge' });
    expect(w.lines[0]).toBe(
      '1 commit come in. 5 files will conflict: a.ts, b.ts, c.ts and 2 more.',
    );
  });

  it('knows a merge that only moves forward, and one that has nothing to bring', () => {
    expect(mergeWords({ ...base, kind: 'fast-forward' }, 'main')).toMatchObject({
      action: 'Move forward',
      canMerge: true,
    });
    expect(mergeWords({ ...base, kind: 'up-to-date', commits: 0 }, 'main')).toMatchObject({
      canMerge: false,
      tone: 'quiet',
    });
  });
});

describe('the diff of a file', () => {
  const text = [
    'diff --git a/a.ts b/a.ts',
    'index 1..2 100644',
    '--- a/a.ts',
    '+++ b/a.ts',
    '@@ -1,3 +1,4 @@ function a()',
    ' one',
    '-two',
    '+TWO',
    '+three',
    ' four',
    '\\ No newline at end of file',
    '@@ -10,2 +11,2 @@',
    ' ten',
    '-eleven',
    '+ELEVEN',
  ].join('\n');

  it('reads the hunks with the numbers of the lines in both files', () => {
    const d = parseDiff(text);
    expect(d).toMatchObject({ added: 3, removed: 2, binary: false });
    expect(d.hunks).toHaveLength(2);
    expect(
      d.hunks[0]?.lines.map((l) => `${l.kind}:${l.old ?? '-'}:${l.new ?? '-'}:${l.text}`),
    ).toEqual([
      'ctx:1:1:one',
      'del:2:-:two',
      'add:-:2:TWO',
      'add:-:3:three',
      'ctx:3:4:four',
      'note:-:-:No newline at end of file',
    ]);
    expect(d.hunks[1]?.lines[0]).toMatchObject({ kind: 'ctx', old: 10, new: 11 });
  });

  it('knows a binary file, and an empty diff', () => {
    expect(parseDiff('Binary files a/x.png and b/x.png differ').binary).toBe(true);
    expect(parseDiff('')).toMatchObject({ hunks: [], added: 0, removed: 0 });
  });

  it('shows the first lines only when the diff is long', () => {
    const d = parseDiff(text);
    expect(peekLines(d, 100)).toMatchObject({ more: false });
    expect(peekLines(d, 100).hunks).toHaveLength(2);
    const cut = peekLines(d, 7);
    expect(cut.more).toBe(true);
    expect(cut.hunks.map((h) => h.lines.length)).toEqual([6, 1]);
  });
});
