/**
 * The pure parts of the Git sheet that came with its views: the check of the
 * name of a branch, what Fetch, Pull and Push can do, the rows of the branch
 * menu, where a card goes, and the conflicts view.
 */
import { describe, expect, it } from 'vitest';
import type { ConflictBlock, ConflictFile } from '../src/moss/git/actions.ts';
import {
  bannerWords,
  type Choices,
  gitSide,
  progressOf,
  resultLines,
  sideLines,
  sidesOf,
  toChoice,
  totals,
  toWhole,
} from '../src/moss/git/conflicts.ts';
import {
  branchMeta,
  branchNameProblem,
  branchRows,
  type GitBranch,
  type GitBranches,
  type GitStatusFull,
  shareOf,
} from '../src/moss/git/model.ts';
import { placeCard } from '../src/moss/git/place.ts';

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

const branch = (name: string, over: Partial<GitBranch> = {}): GitBranch => ({
  name,
  hash: 'b'.repeat(40),
  upstream: null,
  ahead: 0,
  behind: 0,
  gone: false,
  date: '2026-10-10T10:00:00Z',
  subject: 'work',
  current: false,
  ...over,
});

describe('the name of a new branch', () => {
  const have = ['main', 'feature/cart'];
  it('waits, with no words, while the field is empty', () => {
    expect(branchNameProblem('', have)).toEqual({ ok: false, reason: null });
    expect(branchNameProblem('   ', have)).toEqual({ ok: false, reason: null });
  });
  it('lets a good name go', () => {
    for (const name of ['fix/rounding', 'v2', 'a-b_c.d', 'feature/Deep/Name', ' padded '])
      expect(branchNameProblem(name, have).ok).toBe(true);
  });
  it('says why a name does not work', () => {
    expect(branchNameProblem('two words', have).reason).toMatch(/no spaces/);
    expect(branchNameProblem('a~b', have).reason).toMatch(/cannot have these/);
    expect(branchNameProblem('a:b', have).reason).toMatch(/cannot have these/);
    expect(branchNameProblem('a..b', have).reason).toMatch(/\.\./);
    expect(branchNameProblem('a//b', have).reason).toMatch(/\/\//);
    expect(branchNameProblem('-x', have).reason).toMatch(/start or end/);
    expect(branchNameProblem('x/', have).reason).toMatch(/start or end/);
    expect(branchNameProblem('x.', have).reason).toMatch(/start or end/);
    expect(branchNameProblem('x.lock', have).reason).toMatch(/start or end/);
    expect(branchNameProblem('x/.y', have).reason).toMatch(/start or end/);
    expect(branchNameProblem('HEAD', have).reason).toMatch(/reserved/);
    expect(branchNameProblem('@', have).reason).toMatch(/reserved/);
    expect(branchNameProblem('main', have).reason).toMatch(/exists already/);
  });
});

describe('Fetch, Pull and Push', () => {
  const on = { write: true, shell: true };
  it('can do all three on a branch that is shared and has something to send', () => {
    const v = shareOf(status({ ahead: 2, behind: 1 }), 1, on, false);
    expect(v).toMatchObject({ remote: true, canFetch: true, canPull: true, canPush: true });
    expect(v.pushLabel).toBe('Push');
    expect(v.pushTitle).toBe('Send 2 commits to the remote.');
    expect(v.pullTitle).toBe('Bring in 1 commit from the remote.');
  });
  it('says "Publish" for a branch that is not on the remote yet, and cannot pull it', () => {
    const v = shareOf(status({ upstream: null }), 1, on, false);
    expect(v.pushLabel).toBe('Publish');
    expect(v.canPush).toBe(true);
    expect(v.canPull).toBe(false);
    expect(v.pullTitle).toMatch(/not on the remote/);
  });
  it('has nothing to send when the branch is level with the remote', () => {
    const v = shareOf(status(), 1, on, false);
    expect(v.canPush).toBe(false);
    expect(v.pushTitle).toBe('Nothing to send.');
    expect(v.canFetch).toBe(true);
  });
  it('waits for the consent of terminals, and says so', () => {
    const v = shareOf(status({ ahead: 1 }), 1, { write: true, shell: false }, false);
    expect([v.canFetch, v.canPull, v.canPush]).toEqual([false, false, false]);
    expect(v.fetchTitle).toBe('Allow terminals first.');
  });
  it('waits for the consent for changes first, because each action of the Simple mode needs it', () => {
    const v = shareOf(status({ ahead: 1, behind: 1 }), 1, { write: false, shell: true }, false);
    expect([v.canFetch, v.canPull, v.canPush]).toEqual([false, false, false]);
    expect(v.pullTitle).toBe('Allow changes first.');
    // With neither consent, the first one to give is the one for changes.
    expect(shareOf(status(), 1, { write: false, shell: false }, false).fetchTitle).toBe(
      'Allow changes first.',
    );
  });
  it('has no remote, a head that is not on a branch, an empty repo, a merge that waits, and a busy sheet', () => {
    expect(shareOf(status({ upstream: null }), 0, on, false).fetchTitle).toBe(
      'This repo has no remote.',
    );
    expect(shareOf(status({ branch: null }), 1, on, false).pullTitle).toBe(
      'You are not on a branch.',
    );
    expect(shareOf(status({ head: null, upstream: null }), 1, on, false).pushTitle).toBe(
      'There are no commits yet.',
    );
    expect(shareOf(status({ operation: 'merge' }), 1, on, false).fetchTitle).toBe(
      'Finish the merge first.',
    );
    expect(shareOf(status({ ahead: 1 }), 1, on, true).pushTitle).toBe('Wait: Rumi is busy.');
  });
  it('does nothing before the status is known', () => {
    const v = shareOf(null, 0, on, false);
    expect(v.canPush).toBe(false);
    expect(v.remote).toBe(false);
  });
});

describe('the rows of the branch menu', () => {
  const branches: GitBranches = {
    current: 'feature/cart',
    head: 'b'.repeat(40),
    local: [
      branch('main', { upstream: 'origin/main', date: '2026-10-12T10:00:00Z' }),
      branch('feature/cart', { current: true, upstream: 'origin/feature/cart', ahead: 2 }),
      branch('fix/rounding', { date: '2026-10-16T10:00:00Z' }),
    ],
    remote: [
      branch('origin/main'),
      branch('origin/HEAD'),
      branch('origin/release/1.0'),
      branch('origin/fix/rounding'),
    ],
  };
  it('puts the current branch first, then the newest work', () => {
    expect(branchRows(branches, '').local.map((b) => b.name)).toEqual([
      'feature/cart',
      'fix/rounding',
      'main',
    ]);
  });
  it('shows a remote branch only when no branch here has its name, and never HEAD', () => {
    expect(branchRows(branches, '').remote.map((b) => b.name)).toEqual(['origin/release/1.0']);
  });
  it('finds branches by a part of the name, in any case', () => {
    const r = branchRows(branches, ' FIX ');
    expect(r.local.map((b) => b.name)).toEqual(['fix/rounding']);
    expect(r.remote).toEqual([]);
    expect(branchRows(branches, 'release').remote).toHaveLength(1);
    expect(branchRows(null, 'x')).toEqual({ local: [], remote: [] });
  });
  it('says a few words at the end of a row', () => {
    const now = Date.parse('2026-10-18T10:00:00Z');
    expect(branchMeta(branch('a', { gone: true }), now)).toBe('gone on the remote');
    expect(branchMeta(branch('a'), now)).toBe('not published');
    expect(branchMeta(branch('a', { upstream: 'o/a', ahead: 2, behind: 1 }), now)).toBe('↑2 ↓1');
    expect(branchMeta(branch('a', { upstream: 'o/a', current: true }), now)).toBe('in sync');
    expect(branchMeta(branch('a', { upstream: 'o/a' }), now)).toBe('1w');
  });
});

describe('where a card goes', () => {
  const bounds = { w: 1000, h: 700 };
  const card = { w: 356, h: 220 };
  it('goes under the thing it points at, with the arrow on it', () => {
    const p = placeCard({ x: 400, y: 100, w: 80, h: 22 }, card, bounds);
    expect(p.over).toBe(false);
    expect(p.y).toBe(134);
    expect(p.x).toBe(440 - 178);
    // The arrow is 7 px left of the middle of the thing, from the left edge of the card.
    expect(p.ax).toBe(440 - p.x - 7);
  });
  it('goes above when there is no room below', () => {
    const p = placeCard({ x: 400, y: 600, w: 80, h: 22 }, card, bounds);
    expect(p.over).toBe(true);
    expect(p.y).toBe(600 - 12 - 220);
  });
  it('stays inside the edges, and the arrow stays on the card', () => {
    const left = placeCard({ x: 0, y: 100, w: 20, h: 20 }, card, bounds);
    expect(left.x).toBe(12);
    expect(left.ax).toBeGreaterThanOrEqual(18);
    const right = placeCard({ x: 990, y: 100, w: 10, h: 20 }, card, bounds);
    expect(right.x).toBe(1000 - 356 - 12);
    expect(right.ax).toBeLessThanOrEqual(356 - 32);
  });
  it('is squeezed into a window that is too small without leaving it', () => {
    const p = placeCard({ x: 10, y: 10, w: 20, h: 20 }, { w: 356, h: 900 }, { w: 300, h: 500 });
    expect(p.x).toBe(12);
    expect(p.y).toBe(12);
  });
});

describe('the conflicts view', () => {
  const block = (over: Partial<ConflictBlock> = {}): ConflictBlock => ({
    line: 10,
    oursLabel: 'HEAD',
    theirsLabel: 'fix/rounding',
    ours: 'a\nb',
    base: null,
    theirs: 'c',
    ...over,
  });
  const file = (
    path: string,
    blocks: ConflictBlock[],
    note: string | null = null,
  ): ConflictFile => ({
    path,
    sha: 'x',
    blocks,
    note,
  });

  it('turns "mine" into the side of git, and swaps the sides in a rebase', () => {
    expect(toChoice('mine', 'merge')).toBe('ours');
    expect(toChoice('theirs', 'merge')).toBe('theirs');
    expect(toChoice('both', 'merge')).toBe('both');
    expect(toChoice('mine', 'rebase')).toBe('theirs');
    expect(toChoice('theirs', 'rebase')).toBe('ours');
    expect(toChoice('both', 'rebase')).toBe('both-theirs-first');
    expect(toChoice('mine', 'cherry-pick')).toBe('ours');
    expect(toChoice('theirs', 'revert')).toBe('theirs');
    expect(toWhole('mine', 'merge')).toBe('ours');
    expect(toWhole('mine', 'rebase')).toBe('theirs');
    expect(gitSide('theirs', 'rebase')).toBe('ours');
  });

  it('names the two sides in the words of the view', () => {
    const b = block();
    expect(sidesOf(b, 'merge')).toEqual({
      mine: { label: 'HEAD', text: 'a\nb' },
      theirs: { label: 'fix/rounding', text: 'c' },
    });
    expect(sidesOf(b, 'rebase')).toEqual({
      mine: { label: 'fix/rounding', text: 'c' },
      theirs: { label: 'HEAD', text: 'a\nb' },
    });
  });

  it('numbers the lines as they are in the file with the markers', () => {
    const b = block({ line: 10, ours: 'a\nb', theirs: 'c\nd' });
    expect(sideLines(b, 'ours')).toEqual([
      { n: 11, text: 'a' },
      { n: 12, text: 'b' },
    ]);
    // "<<<<<<<" 10, ours 11-12, "=======" 13, theirs 14-15.
    expect(sideLines(b, 'theirs')).toEqual([
      { n: 14, text: 'c' },
      { n: 15, text: 'd' },
    ]);
    // With a base: "|||||||" 13, base 14-15, "=======" 16, theirs 17.
    const three = block({ line: 10, ours: 'a\nb', base: 'x\ny', theirs: 'c' });
    expect(sideLines(three, 'theirs')).toEqual([{ n: 17, text: 'c' }]);
    expect(sideLines(block({ ours: '' }), 'ours')).toEqual([]);
  });

  it('shows the result of a pick: mine, theirs, or both with mine first', () => {
    const b = block({ ours: 'a\nb', theirs: 'c' });
    expect(resultLines(b, 'mine', 'merge').map((l) => l.text)).toEqual(['a', 'b']);
    expect(resultLines(b, 'theirs', 'merge').map((l) => l.text)).toEqual(['c']);
    expect(resultLines(b, 'both', 'merge').map((l) => l.text)).toEqual(['a', 'b', 'c']);
    // In a rebase, "mine" is the commit that moves, which git calls "theirs".
    expect(resultLines(b, 'mine', 'rebase').map((l) => l.text)).toEqual(['c']);
    expect(resultLines(b, 'both', 'rebase').map((l) => l.text)).toEqual(['c', 'a', 'b']);
    expect(resultLines(b, 'both', 'merge').map((l) => l.n)).toEqual([1, 2, 3]);
  });

  it('counts the blocks that are solved in each file, and the files that are done', () => {
    const files = [
      file('src/a.ts', [block(), block({ line: 30 })]),
      file('src/b.ts', [block()]),
      file('logo.png', [], 'This file is not text. Choose a whole version.'),
    ];
    const choices: Choices = {
      blocks: { 'src/a.ts': ['mine', null], 'src/b.ts': ['both'] },
      whole: {},
    };
    const p = progressOf(files, choices);
    expect(p).toEqual([
      { path: 'src/a.ts', total: 2, solved: 1, done: false },
      { path: 'src/b.ts', total: 1, solved: 1, done: true },
      { path: 'logo.png', total: 1, solved: 0, done: false },
    ]);
    expect(totals(p)).toEqual({ total: 4, solved: 2, files: 3, filesDone: 1 });
    const done = progressOf(files, {
      blocks: { 'src/a.ts': ['mine', 'theirs'], 'src/b.ts': ['both'] },
      whole: { 'logo.png': 'theirs' },
    });
    expect(totals(done)).toEqual({ total: 4, solved: 4, files: 3, filesDone: 3 });
  });

  it('writes the banner for what is left, and for a merge that is ready', () => {
    expect(bannerWords('merge', 3, 2)).toEqual({
      title: 'The merge stopped.',
      sub: '2 files need your choice. 3 blocks are left.',
    });
    expect(bannerWords('rebase', 1, 1).sub).toBe('1 file needs your choice. 1 block is left.');
    expect(bannerWords('rebase', 0, 0)).toEqual({
      title: 'The move is ready.',
      sub: 'You solved every block. Press Finish to save it.',
    });
    expect(bannerWords('cherry-pick', 2, 1).title).toBe('The copy stopped.');
    expect(bannerWords('revert', 2, 1).title).toBe('The undo stopped.');
  });
});
