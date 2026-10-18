/**
 * What the start screen does with the calls of Rumi (src/moss/start/actions.ts),
 * with a mock kernel: the progress of a clone and its stop, a dialog that
 * you answer with no, an older Rumi without the calls, a new project that
 * opens in the IDE of its start, a folder chooser that you close, and a
 * removal from the list.
 */
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type Handler = (args: Record<string, unknown>) => unknown;

/** The answer of each call: a value, or a function that gives one (a promise for a call that waits). */
const answers = new Map<string, Handler>();
const calls: Array<[string, Record<string, unknown>]> = [];
const listeners = new Set<(e: { event: string; seq: number; data: unknown }) => void>();

class KernelCallError extends Error {
  code: string;
  details: Record<string, unknown> | undefined;
  constructor(code: string, message: string, details?: Record<string, unknown>) {
    super(message);
    this.code = code;
    this.details = details;
  }
}

vi.mock('@rumi/app-sdk', () => ({
  KernelCallError,
  kernel: {
    state: 'online',
    call: async (name: string, args: Record<string, unknown> = {}) => {
      calls.push([name, args]);
      const answer = answers.get(name);
      if (!answer)
        throw new KernelCallError('E_UNKNOWN_CALL', `The kernel has no syscall "${name}".`);
      return answer(args);
    },
    onEvent: (fn: (e: { event: string; seq: number; data: unknown }) => void) => {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    onState: () => () => {},
  },
}));

// The module uses the timers of the page.
(globalThis as { window?: unknown }).window ??= globalThis;

const actions = await import('../src/moss/start/actions.ts');
const { useStart, REST } = await import('../src/moss/start/store.ts');
const { useCode } = await import('../src/moss/store.ts');
const { useMoss } = await import('../src/moss/moss.ts');
const { sayWords } = await import('../src/moss/start/parts.tsx');
const { OLD_RUMI, SAID_NO, CHOSE_NONE } = await import('../src/moss/start/model.ts');
const { starterFiles } = await import('../src/moss/start/starts.ts');
const { GitLines } = await import('../src/moss/start/Sentence.tsx');
const { PlainTag } = await import('../src/moss/start/parts.tsx');

const repo = (id: string, name: string) => ({
  id,
  name,
  root: `/Users/ada/Projects/${name}`,
  mountedAt: '2026-10-17T10:00:00.000Z',
  watch: false,
  state: 'ready',
});

/** A call that waits until the test answers it. */
function waiting<T>(): { promise: Promise<T>; resolve(v: T): void; reject(e: unknown): void } {
  let resolve: (v: T) => void = () => {};
  let reject: (e: unknown) => void = () => {};
  const promise = new Promise<T>((a, b) => {
    resolve = a;
    reject = b;
  });
  return { promise, resolve, reject };
}

const flush = async () => {
  for (let i = 0; i < 10; i++) await Promise.resolve();
};

function emit(data: Record<string, unknown>): void {
  for (const fn of listeners) fn({ event: 'clone.progress', seq: 1, data });
}

const said = () => {
  const s = useStart.getState().say;
  return s.kind === 'answer' ? s.answer : null;
};

beforeEach(() => {
  answers.clear();
  calls.length = 0;
  listeners.clear();
  useStart.setState({
    open: true,
    behind: false,
    mode: 'first',
    lit: 0,
    url: '',
    name: '',
    named: false,
    parent: null,
    newName: '',
    line: '',
    startId: 'web',
    say: REST,
    clone: null,
    removing: null,
    gone: [],
  });
  useCode.setState({ repoId: null });
  useMoss.setState({ room: 'soul' });
});

afterEach(() => {
  vi.useRealTimers();
});

describe('get a project from an address', () => {
  it('follows the steps of git, then opens the Home of the project', async () => {
    vi.useFakeTimers();
    const clone = waiting<{ repo: unknown; output: string }>();
    answers.set('bus.subscribe', () => ({ subscriptionId: 'sub_1', topics: ['clone.progress'] }));
    answers.set('bus.unsubscribe', () => ({ closed: true }));
    answers.set('gitx.clone', () => clone.promise);
    actions.setAddress('https://git.corp.internal/data/weather-api.git');
    expect(useStart.getState().name).toBe('weather-api');
    const run = actions.getProject('/Users/ada/Projects');
    await flush();

    // The dialog of Rumi is open: the call waits, and the line says so.
    const [, args] = calls.find(([n]) => n === 'gitx.clone') ?? ['', {}];
    expect(args).toMatchObject({
      url: 'https://git.corp.internal/data/weather-api.git',
      parent: '/Users/ada/Projects',
      name: 'weather-api',
    });
    const id = String(args.progressId);
    expect(id).toMatch(/^[a-z0-9-]{1,64}$/);
    expect(sayWords(useStart.getState().say, '').words).toBe(
      'Waiting for your answer in the Rumi dialog',
    );

    // Rumi said yes: the steps of git come on the bus. A step of another clone changes nothing.
    emit({ progressId: id, phase: 'start', percent: 0, line: "Cloning into 'weather-api'..." });
    emit({ progressId: 'moss-other', phase: 'receiving', percent: 99, line: 'x' });
    emit({
      progressId: id,
      phase: 'receiving',
      percent: 12,
      line: 'Receiving objects:  12% (154/1284)',
    });
    emit({
      progressId: id,
      phase: 'receiving',
      percent: 64,
      line: 'Receiving objects:  64% (822/1284), 3.10 MiB | 6.20 MiB/s',
    });
    let c = useStart.getState().clone;
    expect(c).toMatchObject({ said: true, phase: 'receiving', percent: 64, counts: [822, 1284] });
    expect(c?.lines).toEqual([
      "Cloning into 'weather-api'...",
      'Receiving objects:  64% (822/1284), 3.10 MiB | 6.20 MiB/s',
    ]);
    expect(useStart.getState().say).toEqual({ kind: 'working', action: 'clone' });
    // One action at a time: no second clone and no other dialog meanwhile.
    expect(actions.setMode('first')).toBeUndefined();
    expect(useStart.getState().mode).toBe('first');

    clone.resolve({ repo: repo('r_new0000001', 'weather-api'), output: '' });
    await flush();
    c = useStart.getState().clone;
    expect(c).toMatchObject({ done: true, phase: 'done', percent: 100 });
    await vi.advanceTimersByTimeAsync(400);
    await run;
    expect(useStart.getState().open).toBe(false);
    expect(useCode.getState().repoId).toBe('r_new0000001');
    expect(useMoss.getState().room).toBe('home');
    expect(calls.map(([n]) => n)).toContain('bus.unsubscribe');
    expect(listeners.size).toBe(0);
  });

  it('stops git with Esc: the call ends with E_CANCELLED and the words of Rumi', async () => {
    const clone = waiting<never>();
    answers.set('bus.subscribe', () => ({ subscriptionId: 'sub_2', topics: ['clone.progress'] }));
    answers.set('bus.unsubscribe', () => ({ closed: true }));
    answers.set('gitx.clone', () => clone.promise);
    answers.set('clone.stop', () => {
      clone.reject(
        new KernelCallError('E_CANCELLED', 'The clone stopped. Its unfinished folder is gone.'),
      );
      return { stopped: true };
    });
    actions.setAddress('git@github.com:someone/field-notes.git');
    const run = actions.getProject('/Users/ada/Notes');
    await flush();
    const id = String(calls.find(([n]) => n === 'gitx.clone')?.[1].progressId);

    // Before Rumi said yes, its dialog decides: a stop sends nothing.
    await actions.stopClone();
    expect(calls.some(([n]) => n === 'clone.stop')).toBe(false);

    emit({
      progressId: id,
      phase: 'counting',
      percent: 40,
      line: 'remote: Counting objects:  40% (4/10)',
    });
    await actions.stopClone();
    await run;
    expect(calls.find(([n]) => n === 'clone.stop')?.[1]).toEqual({ progressId: id });
    expect(useStart.getState().clone).toMatchObject({ done: true, phase: 'stopped' });
    expect(said()).toMatchObject({
      kind: 'stopped',
      words: 'The clone stopped. Its unfinished folder is gone.',
    });
    expect(useStart.getState().open).toBe(true);
    expect(useCode.getState().repoId).toBeNull();
  });

  it('shows the last lines of git when git fails', async () => {
    answers.set('bus.subscribe', () => ({ subscriptionId: 'sub_3', topics: ['clone.progress'] }));
    answers.set('bus.unsubscribe', () => ({ closed: true }));
    answers.set('gitx.clone', () => {
      throw new KernelCallError('E_UNAVAILABLE', 'git could not copy the project.', {
        output:
          "Cloning into 'x'...\nfatal: repository 'https://git.corp.internal/x.git/' not found",
      });
    });
    actions.setAddress('https://git.corp.internal/x.git');
    await actions.getProject('/Users/ada/Projects');
    expect(said()).toMatchObject({ kind: 'failed', words: 'Git could not get the project.' });
    expect(useStart.getState().clone?.lines.at(-1)).toMatch(/not found$/);
  });

  it('says that an older Rumi cannot get projects, and calls no clone', async () => {
    answers.set('bus.subscribe', () => {
      throw new KernelCallError(
        'E_DENIED',
        'This principal cannot receive the topic "clone.progress".',
      );
    });
    actions.setAddress('https://github.com/someone/weather-api.git');
    await actions.getProject('/Users/ada/Projects');
    expect(said()).toMatchObject({ kind: 'old', words: OLD_RUMI.clone });
    expect(calls.some(([n]) => n === 'gitx.clone')).toBe(false);
    expect(useStart.getState().clone).toBeNull();
  });

  it('asks nothing for an address or a name that Rumi would refuse', async () => {
    actions.setAddress('github.com/someone/repo');
    await actions.getProject('/Users/ada/Projects');
    actions.setAddress('https://github.com/someone/repo.git');
    actions.setCloneName('a/b');
    await actions.getProject('/Users/ada/Projects');
    expect(calls).toEqual([]);
  });

  it('asks nothing for an address with hidden characters, or a hidden folder or a folder that tools use', async () => {
    answers.set('bus.subscribe', () => ({ subscriptionId: 'sub_4', topics: ['clone.progress'] }));
    actions.setAddress('https://github.com/someone/\u202egnp.exe');
    await actions.getProject('/Users/ada/Projects');
    actions.setAddress('https://github.com/some\u200bone/repo.git');
    await actions.getProject('/Users/ada/Projects');
    actions.setAddress('https://github.com/someone/.github');
    expect(useStart.getState().name).toBe('.github');
    await actions.getProject('/Users/ada/Projects');
    actions.setAddress('https://github.com/someone/repo.git');
    for (const name of ['node_modules', 'bin', 'go', '.git', '.vscode', '.cache']) {
      actions.setCloneName(name);
      await actions.getProject('/Users/ada/Projects');
    }
    expect(calls).toEqual([]);
    expect(useStart.getState().clone).toBeNull();
  });

  it('keeps the lines of git as plain text: no character of direction from the server', async () => {
    const clone = waiting<never>();
    answers.set('bus.subscribe', () => ({ subscriptionId: 'sub_5', topics: ['clone.progress'] }));
    answers.set('bus.unsubscribe', () => ({ closed: true }));
    answers.set('gitx.clone', () => clone.promise);
    actions.setAddress('git://git.corp.internal/data/weather-api.git');
    const run = actions.getProject('/Users/ada/Projects');
    await flush();
    const id = String(calls.find(([n]) => n === 'gitx.clone')?.[1].progressId);
    emit({ progressId: id, phase: 'message', percent: null, line: 'remote: \u202eepyt\u202c ok' });
    expect(useStart.getState().clone?.lines).toEqual(['remote: epyt ok']);
    clone.reject(
      new KernelCallError('E_UNAVAILABLE', 'git could not copy the project.', {
        output: 'remote: \u001b[1mhello\u001b[0m\u2066\nfatal: the end\n',
      }),
    );
    await run;
    expect(useStart.getState().clone?.lines).toEqual(['remote: hello', 'fatal: the end']);
  });
});

describe('a new project', () => {
  it('waits for the dialog of Rumi, then opens the project in the IDE of its start', async () => {
    const create = waiting<{ repo: unknown }>();
    answers.set('repo.create', () => create.promise);
    useStart.setState({ newName: 'rain-study', startId: 'data', mode: 'new' });
    const run = actions.makeProject('/Users/ada/Projects');
    await flush();
    expect(useStart.getState().say).toEqual({ kind: 'waiting', action: 'new' });
    const [, args] = calls[0] ?? ['', {}];
    expect(args).toEqual({
      parent: '/Users/ada/Projects',
      name: 'rain-study',
      files: starterFiles('data', 'rain-study'),
    });
    create.resolve({ repo: repo('r_rain000001', 'rain-study') });
    await run;
    expect(useStart.getState().open).toBe(false);
    expect(useCode.getState().repoId).toBe('r_rain000001');
    expect(useMoss.getState().room).toBe('zeal');
  });

  it('says "You said no. Nothing changed." when you say no in the dialog', async () => {
    answers.set('repo.create', () => {
      throw new KernelCallError('E_CONFIRM_DENIED', 'You did not confirm the action.');
    });
    useStart.setState({ newName: 'sift', startId: 'cli', mode: 'new' });
    await actions.makeProject('/Users/ada/Projects');
    expect(said()).toMatchObject({ kind: 'no', words: SAID_NO });
    expect(useStart.getState().open).toBe(true);
    expect(useMoss.getState().room).toBe('soul');
  });

  it('says that an older Rumi cannot make projects', async () => {
    useStart.setState({ newName: 'sift', mode: 'new' });
    await actions.makeProject('/Users/ada/Projects');
    expect(said()).toMatchObject({ kind: 'old', words: OLD_RUMI.new });
  });
});

describe('open a folder and choose a folder', () => {
  it('opens the Home of the folder that you chose', async () => {
    answers.set('repo.open', () => ({ repo: repo('r_open000001', 'shop'), created: true }));
    await actions.openFolder();
    expect(useCode.getState().repoId).toBe('r_open000001');
    expect(useMoss.getState().room).toBe('home');
    expect(useStart.getState().open).toBe(false);
  });

  it('changes nothing when you close the folder chooser', async () => {
    answers.set('repo.open', () => ({ repo: null, created: false }));
    await actions.openFolder();
    expect(said()).toMatchObject({ kind: 'no', words: CHOSE_NONE });
    answers.set('dialog.folder', () => ({ path: null }));
    await actions.chooseFolder();
    expect(said()).toMatchObject({ kind: 'no', words: CHOSE_NONE });
    expect(useStart.getState().parent).toBeNull();
    answers.set('dialog.folder', () => ({ path: '/Users/ada/Work' }));
    await actions.chooseFolder();
    expect(useStart.getState().parent).toBe('/Users/ada/Work');
    expect(calls.find(([n]) => n === 'dialog.folder')?.[1]).toEqual({
      prompt: 'Choose the folder for the project.',
    });
  });

  it('says that an older Rumi cannot open folders, in the words of the owner', async () => {
    await actions.openFolder();
    expect(said()?.words).toBe(
      'This Rumi cannot open folders from Moss yet. Update Rumi, or use rumi connect in a terminal.',
    );
  });
});

describe('remove a project from the list', () => {
  it('asks Rumi first; then the row folds away, and the folder stays', async () => {
    const unmount = waiting<{ removed: boolean }>();
    answers.set('repo.unmount', () => unmount.promise);
    useCode.setState({ repoId: 'r_shop000001' });
    useStart.setState({ behind: true });
    const run = actions.removeProject('r_shop000001');
    await flush();
    expect(useStart.getState().removing).toEqual({
      repoId: 'r_shop000001',
      words: 'Waiting for your answer in the Rumi dialog',
    });
    unmount.resolve({ removed: true });
    await run;
    expect(useStart.getState().gone).toEqual(['r_shop000001']);
    expect(useStart.getState().removing).toBeNull();
    // It was the project behind the start screen: there is no project to go back to.
    expect(useCode.getState().repoId).toBeNull();
    expect(useStart.getState().behind).toBe(false);
  });

  it('changes nothing when you say no', async () => {
    answers.set('repo.unmount', () => {
      throw new KernelCallError('E_CONFIRM_DENIED', 'You did not confirm the action.');
    });
    await actions.removeProject('r_shop000001');
    expect(useStart.getState().removing).toEqual({ repoId: 'r_shop000001', words: SAID_NO });
    expect(useStart.getState().gone).toEqual([]);
  });
});

describe('the parts of the start screen', () => {
  it('marks the lines of the git server, and shows no hidden character', () => {
    const html = renderToStaticMarkup(
      createElement(GitLines, {
        lines: [
          "Cloning into 'weather-api'...",
          'remote: \u202eevil\u202c words',
          'Receiving objects:  64% (822/1284)',
        ],
        max: 5,
      }),
    );
    expect(html.match(/class="[^"]*is-server[^"]*"/g)).toHaveLength(1);
    expect(html).toContain(
      '<span class="mst-git-from" title="The git server wrote these words.">server</span>evil words',
    );
    expect(html).not.toMatch(/remote:/);
    expect(html).not.toMatch(/[\u202a-\u202e\u2066-\u2069]/);
  });

  it('tags an address with no encryption in plain words', () => {
    const html = renderToStaticMarkup(createElement(PlainTag));
    expect(html).toContain('not encrypted');
    expect(html).toContain('class="mst-plain"');
    expect(html).toMatch(/title="[^"]*https:\/\/ or ssh:\/\//);
  });
});

describe('the start screen itself', () => {
  it('goes back to the project behind it with Esc, and never away from a running action', () => {
    useStart.setState({ open: true, behind: false });
    actions.closeStart();
    expect(useStart.getState().open).toBe(true);
    useStart.setState({ behind: true, say: { kind: 'waiting', action: 'new' } });
    actions.closeStart();
    expect(useStart.getState().open).toBe(true);
    useStart.setState({ say: REST });
    actions.closeStart();
    expect(useStart.getState().open).toBe(false);
  });

  it('shows at the start of Moss only once, as the launch context says', () => {
    useStart.setState({ open: null });
    actions.startAtLaunch(true);
    expect(useStart.getState().open).toBe(true);
    actions.startAtLaunch(false);
    expect(useStart.getState().open).toBe(true);
  });

  it('gives the next line of the ledger the shape of what you write', () => {
    actions.typeLine('h');
    expect(useStart.getState().mode).toBe('first');
    actions.typeLine('https://github.com/someone/weather-api.git');
    expect(useStart.getState()).toMatchObject({ mode: 'clone', name: 'weather-api' });
    actions.setMode('first');
    actions.typeLine('~/Projects/shop');
    expect(useStart.getState().mode).toBe('first');
    actions.typeLine('sift');
    expect(useStart.getState()).toMatchObject({ mode: 'new', newName: 'sift' });
  });
});
