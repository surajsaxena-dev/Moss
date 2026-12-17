/**
 * What the Git sheet does with the calls of Rumi (src/moss/git/actions.ts),
 * with a mock kernel: stage all in parts of 1000, a commit that the guard can
 * stop, push and pull with a missing consent, a merge that goes to the other
 * branch first, and one action at a time.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type Handler = (args: Record<string, unknown>) => unknown;

const answers = new Map<string, Handler>();
const calls: Array<[string, Record<string, unknown>]> = [];
const toasts: Array<{ text: string; action: { label: string; run(): void } | null }> = [];
let guard = true;

class KernelCallError extends Error {
  code: string;
  details: Record<string, unknown> | undefined;
  constructor(code: string, message: string, details?: Record<string, unknown>) {
    super(message);
    this.code = code;
    this.details = details;
  }
}

vi.mock('@engine', () => ({
  KernelCallError,
  kernel: {
    state: 'online',
    call: async (name: string, args: Record<string, unknown> = {}) => {
      calls.push([name, args]);
      const answer = answers.get(name);
      if (!answer) throw new KernelCallError('E_UNKNOWN_CALL', `No syscall "${name}".`);
      return answer(args);
    },
    onEvent: () => () => {},
    onState: () => () => {},
  },
}));

vi.mock('../src/ui/toast.ts', () => ({
  toast: (text: string, o: { action?: { label: string; run(): void } } = {}) =>
    toasts.push({ text, action: o.action ?? null }),
}));

vi.mock('../src/moss/Guard.tsx', () => ({
  guardBeforeCommit: async () => guard,
}));

(globalThis as { window?: unknown }).window ??= globalThis;

const actions = await import('../src/moss/git/actions.ts');
const { useGit, refreshStatus } = await import('../src/moss/git/store.ts');
type Status = import('../src/moss/git/model.ts').GitStatusFull;
type StatusEntry = import('../src/moss/git/model.ts').StatusEntry;

const R = 'r_shop';

const status = (over: Partial<Status> = {}): Status => ({
  branch: 'main',
  head: 'a'.repeat(40),
  upstream: 'origin/main',
  ahead: 0,
  behind: 0,
  entries: [],
  hidden: 0,
  truncated: false,
  operation: null,
  mode: 'full',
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

const run = (over: Record<string, unknown> = {}) => ({
  ok: true,
  actionId: 'x',
  title: 'Done',
  summary: 'It worked.',
  output: '',
  commands: [],
  historyId: 'h1',
  undo: true,
  missing: [],
  ...over,
});

/** The names of the calls, in order, without the reads of the status. */
const names = () => calls.map(([n]) => n).filter((n) => n !== 'git.status');

function serve(s: Status) {
  answers.set('git.status', () => s);
}

beforeEach(() => {
  answers.clear();
  calls.length = 0;
  toasts.length = 0;
  guard = true;
  useGit.setState({ repos: {}, openFor: null, working: null, notice: null });
  serve(status());
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('stage and unstage', () => {
  it('stages each changed file that has no conflict, and says how many', async () => {
    serve(
      status({
        entries: [
          entry('a.ts'),
          entry('b.ts', { index: 'A', work: '.' }),
          entry('c.ts', { kind: 'untracked', work: '?' }),
          entry('x.ts', { kind: 'conflict', index: 'U', work: 'U' }),
        ],
      }),
    );
    answers.set('git.stage', () => ({ staged: 2 }));
    const r = await actions.stageAll(R);
    expect(r.ok).toBe(true);
    const staged = calls.filter(([n]) => n === 'git.stage');
    expect(staged).toHaveLength(1);
    expect(staged[0]?.[1].paths).toEqual(['a.ts', 'c.ts']);
    expect(useGit.getState().notice?.text).toBe('Staged 2 files.');
  });

  it('stages 2500 files in three calls of at most 1000', async () => {
    serve(status({ entries: Array.from({ length: 2500 }, (_, i) => entry(`f${i}.ts`)) }));
    answers.set('git.stage', () => ({ staged: 1 }));
    await actions.stageAll(R);
    const sizes = calls
      .filter(([n]) => n === 'git.stage')
      .map(([, a]) => (a.paths as string[]).length);
    expect(sizes).toEqual([1000, 1000, 500]);
  });

  it('does nothing and says so when there is nothing to stage', async () => {
    serve(status({ entries: [entry('a.ts', { index: 'M', work: '.' })] }));
    const r = await actions.stageAll(R);
    expect(r.ok).toBe(true);
    expect(names()).toEqual([]);
    expect(useGit.getState().notice?.text).toBe('Nothing to stage.');
  });

  it('unstages the staged files', async () => {
    serve(status({ entries: [entry('a.ts', { index: 'M', work: '.' }), entry('b.ts')] }));
    answers.set('git.unstage', () => ({ unstaged: 1 }));
    await actions.unstageAll(R);
    expect(calls.find(([n]) => n === 'git.unstage')?.[1].paths).toEqual(['a.ts']);
    expect(useGit.getState().notice?.text).toBe('Unstaged 1 file.');
  });

  it('says which consent is missing when the kernel refuses', async () => {
    serve(status({ entries: [entry('a.ts')] }));
    answers.set('git.stage', () => {
      throw new KernelCallError('E_DENIED', 'Allow changes first.', {
        consent: 'needed',
        scope: 'write',
      });
    });
    const r = await actions.stageAll(R);
    expect(r).toMatchObject({ ok: false, need: 'write' });
    expect(useGit.getState().notice).toMatchObject({ tone: 'error', need: 'write' });
    expect(useGit.getState().working).toBeNull();
  });
});

describe('commit', () => {
  const committed = {
    hash: 'abcdef1234567890'.padEnd(40, '0'),
    branch: 'main',
    files: 3,
    insertions: 12,
    deletions: 4,
    hooks: 'none',
    output: '',
  };

  it('asks the guard, then makes the commit and offers Undo', async () => {
    answers.set('git.commit', () => committed);
    answers.set('gitx.run', () => run());
    const r = await actions.commit(R, 'Add pay');
    expect(r.ok).toBe(true);
    expect(names()).toEqual(['git.commit']);
    expect(calls.find(([n]) => n === 'git.commit')?.[1]).toEqual({ repoId: R, message: 'Add pay' });
    expect(useGit.getState().notice?.text).toBe('Committed abcdef1 on main: 3 files, +12 −4.');
    // With the sheet closed, a toast tells it, with an Undo that takes the last commit back and keeps its changes.
    const undo = toasts.find((t) => t.action?.label === 'Undo');
    expect(undo?.text).toBe('Committed abcdef1 on main: 3 files, +12 −4.');
    undo?.action?.run();
    await vi.waitFor(() => expect(names()).toContain('gitx.run'));
    expect(calls.find(([n]) => n === 'gitx.run')?.[1]).toMatchObject({ action: 'undo.last-save' });
  });

  it('puts the Undo in the note of the sheet, and makes no toast, while the sheet is open', async () => {
    useGit.setState({ openFor: R });
    answers.set('git.commit', () => committed);
    answers.set('gitx.run', () => run());
    await actions.commit(R, 'Add pay');
    expect(toasts).toEqual([]);
    const note = useGit.getState().notice;
    expect(note?.text).toBe('Committed abcdef1 on main: 3 files, +12 −4.');
    expect(note?.undo?.label).toBe('Undo');
    note?.undo?.run();
    await vi.waitFor(() => expect(names()).toContain('gitx.run'));
    expect(calls.find(([n]) => n === 'gitx.run')?.[1]).toMatchObject({ action: 'undo.last-save' });
  });

  it('offers no Undo after an amend, and none after a commit that goes to the remote', async () => {
    useGit.setState({ openFor: R });
    answers.set('git.commit', () => committed);
    answers.set('gitx.run', () => run());
    await actions.commit(R, 'Add pay', { amend: true });
    expect(useGit.getState().notice?.undo ?? null).toBeNull();
    await actions.commit(R, 'Add pay', { push: true });
    // The push has its own note after the commit, and no way back.
    expect(useGit.getState().notice?.undo ?? null).toBeNull();
  });

  it('stops when the guard says no, and makes no commit', async () => {
    guard = false;
    answers.set('git.commit', () => committed);
    const r = await actions.commit(R, 'Add pay');
    expect(r).toMatchObject({ ok: false, message: null });
    expect(names()).toEqual([]);
  });

  it('can amend, and sends the amend flag', async () => {
    answers.set('git.commit', () => committed);
    await actions.commit(R, 'Add pay', { amend: true });
    expect(calls.find(([n]) => n === 'git.commit')?.[1]).toEqual({
      repoId: R,
      message: 'Add pay',
      amend: true,
    });
    // An amend has no Undo: the old commit is in the log of git.
    expect(toasts.some((t) => t.action)).toBe(false);
  });

  it('with "push", sends the branch to its remote after the commit', async () => {
    serve(status({ upstream: null, ahead: 0 }));
    await refreshStatus(R);
    answers.set('git.commit', () => committed);
    answers.set('gitx.run', () => run({ undo: false }));
    await actions.commit(R, 'Add pay', { push: true });
    expect(names()).toEqual(['git.commit', 'gitx.run']);
    expect(calls.find(([n]) => n === 'gitx.run')?.[1]).toEqual({
      repoId: R,
      action: 'share.send',
      values: { remote: 'origin' },
    });
    expect(useGit.getState().notice?.text).toBe('Published the branch on origin.');
  });

  it('does not push when the commit failed', async () => {
    answers.set('git.commit', () => {
      throw new KernelCallError('E_INVALID', 'A hook said no.');
    });
    const r = await actions.commit(R, 'Add pay', { push: true });
    expect(r.ok).toBe(false);
    expect(names()).toEqual(['git.commit']);
    expect(useGit.getState().notice?.text).toBe('A hook said no.');
  });
});

describe('share', () => {
  it('sends to the remote of the upstream, and counts the commits', async () => {
    serve(status({ upstream: 'upstream/main', ahead: 3 }));
    await refreshStatus(R);
    answers.set('gitx.run', () => run({ undo: false }));
    await actions.push(R);
    expect(calls.find(([n]) => n === 'gitx.run')?.[1]).toMatchObject({
      action: 'share.send',
      values: { remote: 'upstream' },
    });
    expect(useGit.getState().notice?.text).toBe('Sent 3 commits to upstream.');
  });

  it('says that the terminals must be allowed when push needs the consent "shell"', async () => {
    answers.set('gitx.run', () => {
      throw new KernelCallError('E_DENIED', 'Allow terminals first.', {
        consent: 'needed',
        scope: 'shell',
      });
    });
    const r = await actions.push(R);
    expect(r).toMatchObject({ ok: false, need: 'shell' });
    expect(useGit.getState().notice).toMatchObject({
      tone: 'error',
      need: 'shell',
      text: 'Allow terminals for this repo first. Pushing and pulling talk to a remote.',
    });
  });

  it('shows what git said when an action ran and stopped', async () => {
    answers.set('gitx.run', () => run({ ok: false, summary: 'git: the remote has new commits.' }));
    const r = await actions.push(R);
    expect(r).toMatchObject({ ok: false, message: 'git: the remote has new commits.' });
    expect(useGit.getState().notice).toMatchObject({
      tone: 'error',
      text: 'git: the remote has new commits.',
    });
  });

  it('shows the reason and the whole output when git stops, not "Read its output"', async () => {
    const output = [
      'From github.com:shop/shop',
      '   1a2b3c4..5d6e7f8  main -> origin/main',
      'error: Your local changes to the following files would be overwritten by merge:',
      '\tREADME.md',
      'Please commit your changes or stash them before you merge.',
      'Aborting',
    ].join('\n');
    const reason = 'Your local changes to the following files would be overwritten by merge.';
    answers.set('gitx.run', () =>
      run({ ok: false, summary: 'Git stopped. Read its output.', output: `${output}\n` }),
    );
    expect(await actions.pull(R)).toMatchObject({ ok: false, message: reason });
    expect(useGit.getState().notice).toMatchObject({ tone: 'error', text: reason, output });
    // With the sheet closed, the toast says why, and "Show" opens the sheet with the output.
    expect(toasts.at(-1)).toMatchObject({ text: reason, action: { label: 'Show' } });
    toasts.at(-1)?.action?.run();
    expect(useGit.getState()).toMatchObject({ openFor: R, notice: { output } });
  });

  it('shows what a hook wrote when it stops a commit, and an error of several lines', async () => {
    const hook = 'lint: 2 problems\nsrc/cart.ts:4 unused name\nerror: fix the problems first';
    answers.set('git.commit', () => {
      throw new KernelCallError('E_INVALID', 'git did not make the commit.', { output: hook });
    });
    expect(await actions.commit(R, 'Add it')).toMatchObject({ ok: false });
    expect(useGit.getState().notice).toMatchObject({
      text: 'Fix the problems first',
      output: hook,
    });
    const why = 'error: README.md would be overwritten by checkout.\nAborting';
    answers.set('git.switch', () => {
      throw new KernelCallError('E_CONFLICT', why);
    });
    await actions.switchBranch(R, 'feature');
    expect(useGit.getState().notice).toMatchObject({
      text: 'README.md would be overwritten by checkout.',
      output: why,
    });
  });

  it('gets the latest with a merge, fetches, and offers Undo for a pull', async () => {
    answers.set('gitx.run', () => run());
    await actions.pull(R);
    expect(calls.find(([n]) => n === 'gitx.run')?.[1]).toEqual({
      repoId: R,
      action: 'share.get',
      values: { way: 'merge' },
    });
    expect(toasts.some((t) => t.action?.label === 'Undo')).toBe(true);
    calls.length = 0;
    await actions.fetchAll(R);
    expect(calls.find(([n]) => n === 'gitx.run')?.[1]).toMatchObject({ action: 'share.check' });
  });

  it('tells about the pause of the dialogs in plain words', async () => {
    answers.set('gitx.run', () => {
      throw new KernelCallError('E_RATE', 'Too many requests. Wait a moment.');
    });
    const r = await actions.pull(R);
    expect(r.message).toContain('at most three dialogs');
  });
});

describe('merge', () => {
  it('goes to the other branch first, then brings the branch in, and offers Undo', async () => {
    serve(status({ branch: 'feature/checkout' }));
    answers.set('git.switch', () => ({ name: 'main' }));
    answers.set('gitx.run', () => run());
    const r = await actions.merge(R, 'feature/checkout', 'main');
    expect(r.ok).toBe(true);
    expect(names().filter((n) => n !== 'git.branches' && n !== 'git.graph')).toEqual([
      'git.switch',
      'gitx.run',
    ]);
    expect(calls.find(([n]) => n === 'git.switch')?.[1]).toEqual({ repoId: R, name: 'main' });
    expect(calls.find(([n]) => n === 'gitx.run')?.[1]).toEqual({
      repoId: R,
      action: 'ideas.bring-in',
      values: { branch: 'feature/checkout' },
    });
    expect(toasts.find((t) => t.action?.label === 'Undo')?.text).toBe(
      'Merged feature/checkout into main.',
    );
  });

  it('keeps the Undo in the note of the sheet while it is open', async () => {
    useGit.setState({ openFor: R });
    serve(status({ branch: 'main' }));
    answers.set('gitx.run', () => run());
    await actions.merge(R, 'fix/rounding', 'main');
    expect(toasts).toEqual([]);
    expect(useGit.getState().notice).toMatchObject({
      tone: 'info',
      text: 'Merged fix/rounding into main.',
      undo: { label: 'Undo' },
    });
  });

  it('has no Undo when the kernel kept no snapshot', async () => {
    useGit.setState({ openFor: R });
    serve(status({ branch: 'main' }));
    answers.set('gitx.run', () => run({ undo: false }));
    await actions.merge(R, 'fix/rounding', 'main');
    expect(useGit.getState().notice?.undo ?? null).toBeNull();
  });

  it('does not switch when it is on the branch already', async () => {
    serve(status({ branch: 'main' }));
    answers.set('gitx.run', () => run());
    await actions.merge(R, 'fix/rounding', 'main');
    expect(names()).not.toContain('git.switch');
  });

  it('stops when the switch fails, and does not merge', async () => {
    serve(status({ branch: 'feature/checkout' }));
    answers.set('git.switch', () => {
      throw new KernelCallError('E_CONFLICT', 'Your changes to a.ts would be overwritten.');
    });
    const r = await actions.merge(R, 'feature/checkout', 'main');
    expect(r.ok).toBe(false);
    expect(names()).not.toContain('gitx.run');
    expect(r.message).toContain('would be overwritten');
  });

  it('shows the conflict that git found, and the sheet reads the files again', async () => {
    serve(status({ branch: 'main' }));
    answers.set('gitx.run', () =>
      run({ ok: false, summary: 'Merge stopped: money.ts has a conflict.', undo: true }),
    );
    const r = await actions.merge(R, 'fix/rounding', 'main');
    expect(r.ok).toBe(false);
    expect(useGit.getState().notice?.text).toBe('Merge stopped: money.ts has a conflict.');
  });

  it('moves a branch on top of another one with the action "move onto"', async () => {
    serve(status({ branch: 'main' }));
    answers.set('git.switch', () => ({ name: 'feature/x' }));
    answers.set('gitx.run', () => run());
    await actions.rebase(R, 'feature/x', 'main');
    expect(calls.find(([n]) => n === 'git.switch')?.[1]).toEqual({ repoId: R, name: 'feature/x' });
    expect(calls.find(([n]) => n === 'gitx.run')?.[1]).toEqual({
      repoId: R,
      action: 'ideas.move-onto',
      values: { onto: 'main' },
    });
  });

  it('asks for a preview that changes nothing', async () => {
    answers.set('git.merge.preview', () => ({ kind: 'merge', commits: 1 }));
    const p = await actions.previewMerge(R, 'a', 'b');
    expect(p).toMatchObject({ kind: 'merge' });
    expect(calls[0]).toEqual(['git.merge.preview', { repoId: R, from: 'a', into: 'b' }]);
  });

  it('finishes, stops and skips a merge that waits', async () => {
    answers.set('gitx.run', () => run({ undo: false }));
    for (const [how, action] of [
      ['finish', 'fix.finish'],
      ['stop', 'fix.stop'],
      ['skip', 'fix.skip'],
    ] as const) {
      calls.length = 0;
      await actions.finishOperation(R, how);
      expect(calls.find(([n]) => n === 'gitx.run')?.[1]).toMatchObject({ action });
    }
  });
});

describe('branches', () => {
  it('makes a branch and goes to it, and goes to another branch', async () => {
    answers.set('git.branch.create', () => ({ name: 'fix/x', switched: true }));
    answers.set('git.switch', () => ({ name: 'main' }));
    await actions.newBranch(R, 'fix/x');
    expect(calls.find(([n]) => n === 'git.branch.create')?.[1]).toEqual({
      repoId: R,
      name: 'fix/x',
      switch: true,
    });
    expect(useGit.getState().notice?.text).toBe('Made the branch fix/x, and went to it.');
    await actions.switchBranch(R, 'main');
    expect(useGit.getState().notice?.text).toBe('Now on main.');
  });
});

describe('one action at a time', () => {
  it('says "wait" for a second action while the first one runs', async () => {
    let finish: (v: unknown) => void = () => {};
    answers.set(
      'git.commit',
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const first = actions.commit(R, 'One');
    await vi.waitFor(() => expect(useGit.getState().working).toBe('Committing'));
    const second = await actions.switchBranch(R, 'main');
    expect(second).toMatchObject({ ok: false, message: 'Wait: Moss is still committing.' });
    finish({
      hash: 'a'.repeat(40),
      branch: 'main',
      files: 1,
      insertions: 1,
      deletions: 0,
      hooks: 'none',
      output: '',
    });
    await first;
    expect(useGit.getState().working).toBeNull();
  });
});
