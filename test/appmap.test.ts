/**
 * What `openApp` means in Moss (src/moss/appmap.ts): the old apps of the
 * desktop around Moss are parts of Moss now. Git opens the Git sheet, Terminal
 * shows the terminal in the panel, Explorer and Docs show the Files view, and
 * Run opens the configurations of Run settings in the bottom bar or runs in the terminal.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const toasts: string[] = [];
vi.mock('../src/ui/toast.ts', () => ({ toast: (text: string) => toasts.push(text) }));

let capsule = false;
const focused: string[] = [];
(globalThis as { window?: unknown }).window ??= globalThis;
(globalThis as { addEventListener?: unknown }).addEventListener ??= () => {};
(globalThis as { document?: unknown }).document = {
  documentElement: { dataset: {} },
  querySelector: (selector: string) =>
    selector.includes('runsettings')
      ? capsule
        ? {}
        : null
      : { focus: () => focused.push(selector) },
};

const { openApp } = await import('../src/engine/index.ts');
const { openMossApp, registerMossApps } = await import('../src/moss/appmap.ts');
const { useCode } = await import('../src/moss/store.ts');
const { sideShows, usePins } = await import('../src/moss/pins/store.ts');
const { useGit } = await import('../src/moss/git/store.ts');
const { useParams } = await import('../src/nav.ts');

const filesShow = () =>
  sideShows('files', { ...useCode.getState(), pins: usePins.getState().pins });

const reset = () => {
  toasts.length = 0;
  focused.length = 0;
  capsule = false;
  useCode.setState({
    repoId: 'r_front',
    panel: false,
    panelTab: 'problems',
    sidebar: false,
    side: 'search',
    selected: null,
  });
  useGit.setState({ openFor: null, ask: null });
  useParams.setState({ params: {}, change: null });
};

describe('openApp in Moss', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    reset();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('git opens the Git sheet of the project', async () => {
    await openMossApp('git', { repoId: 'r_front' });
    expect(useGit.getState().openFor).toBe('r_front');
  });

  it('git with no project in the call uses the project in front, and with none it says so', async () => {
    await openMossApp('git', {});
    expect(useGit.getState().openFor).toBe('r_front');
    useGit.setState({ openFor: null });
    useCode.setState({ repoId: null });
    await openMossApp('git', {});
    expect(useGit.getState().openFor).toBeNull();
    expect(toasts).toEqual(['Open a project first, then open Git.']);
  });

  it('terminal shows the terminal in the panel and gives it the focus', async () => {
    await openMossApp('terminal', { repoId: 'r_front' });
    expect(useCode.getState()).toMatchObject({ panel: true, panelTab: 'terminal' });
    vi.advanceTimersByTime(100);
    expect(focused).toEqual(['.xterm-helper-textarea']);
  });

  it('explorer shows the Files view, with the path selected when it is given', async () => {
    await openMossApp('explorer', { repoId: 'r_front', path: 'src/a.bin' });
    expect(filesShow()).toBe(true);
    expect(useCode.getState().selected).toBe('src/a.bin');
    useCode.setState({ selected: null, side: 'search' });
    await openMossApp('explorer', { repoId: 'r_front' });
    expect(filesShow()).toBe(true);
    expect(useCode.getState().selected).toBeNull();
  });

  it('docs shows the Files view and says where the docs are', async () => {
    await openMossApp('docs', { repoId: 'r_front' });
    expect(filesShow()).toBe(true);
    expect(toasts).toEqual(['The docs of a project are its Markdown files: open one from Files.']);
  });

  it('run runs in the terminal, and says so, when the IDE has no Run settings', async () => {
    await openMossApp('run', { repoId: 'r_front' });
    expect(useCode.getState()).toMatchObject({ panel: true, panelTab: 'terminal' });
    expect(toasts).toEqual(['Tasks run in the terminal now.']);
  });

  it('goes to another project first', async () => {
    await openMossApp('terminal', { repoId: 'r_other' });
    expect(useParams.getState().params).toMatchObject({ repoId: 'r_other' });
  });

  it('says so for a name that Moss does not have', async () => {
    await openMossApp('galaxy', {});
    expect(toasts).toEqual(['Moss has no "galaxy" to open.']);
  });

  it('is what openApp of the engine does after the page registers it', async () => {
    openApp('terminal', {});
    await vi.advanceTimersByTimeAsync(0);
    expect(useCode.getState().panelTab).toBe('problems');
    registerMossApps();
    openApp('terminal', {});
    await vi.advanceTimersByTimeAsync(0);
    expect(useCode.getState()).toMatchObject({ panel: true, panelTab: 'terminal' });
  });
});
