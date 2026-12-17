/**
 * What the icons of the bottom bar do (src/moss/bar/items.ts): a click opens the pane of its feature
 * at its dock place, a second click closes it, and the icon says it is open (aria-pressed). The
 * working thread follows the live tasks of the engine.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

// A page that Moss can read: its window has no size to measure and no event to hear.
vi.hoisted(() => {
  const g = globalThis as Record<string, unknown>;
  g.window ??= {
    matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
    addEventListener() {},
    removeEventListener() {},
    innerWidth: 1440,
    innerHeight: 900,
    setTimeout,
    clearTimeout,
  };
});

vi.mock('../src/ui/toast.ts', () => ({ toast: () => {} }));
// The parts that draw with CodeMirror need a page: the icons need only their stores.
vi.mock('../src/moss/Gauge.tsx', async () => {
  const { useCode } = await import('../src/moss/store.ts');
  return {
    openGauge: (view: 'load' | 'now' | 'code' | 'data' | 'deploy' = 'load') =>
      useCode.setState({ gauge: view }),
  };
});
vi.mock('../src/moss/ai/store.ts', async () => {
  const { create } = await import('zustand');
  const useAi = create(() => ({ open: false, view: 'chat', busy: false }));
  return {
    useAi,
    openAi: (view = 'chat') => useAi.setState({ open: true, view }),
    closeAi: () => useAi.setState({ open: false }),
  };
});
vi.mock('../src/moss/RunCapsule.tsx', async () => {
  const { create } = await import('zustand');
  return { useRunCapsule: create(() => ({ menu: false })) };
});
vi.mock('../src/moss/notebook/docs.ts', async () => {
  const { create } = await import('zustand');
  return { runAll: () => {}, useNotebooks: create(() => ({ docs: {}, active: {} })) };
});
const { ctxNow, isOpen, runItem, snapNow, workingOf } = await import('../src/moss/bar/items.ts');
const { useCode } = await import('../src/moss/store.ts');
const { usePins } = await import('../src/moss/pins/store.ts');
const { FIRST_PINS } = await import('../src/moss/pins/model.ts');
const { useMoss, openRoom, setLook } = await import('../src/moss/moss.ts');
const { showBottom, showTop, useAtmanUi } = await import('../src/moss/atmanui.ts');
const { setPane, useHidden } = await import('../src/moss/layout/hide.ts');
const { useAi } = await import('../src/moss/ai/store.ts');
const { useGustoView } = await import('../src/moss/launch/view.ts');
const { useLanguagesUi } = await import('../src/moss/languages/ui.ts');

const open = (id: Parameters<typeof isOpen>[0]) => {
  const c = ctxNow();
  return isOpen(id, c, snapNow(c.def));
};

beforeEach(() => {
  openRoom('soul');
  useCode.setState({
    repoId: 'r1',
    sidebar: false,
    side: 'files',
    panel: false,
    panelTab: 'terminal',
    gauge: null,
  });
  useAi.setState({ open: false, view: 'chat' });
  usePins.setState({ pins: FIRST_PINS, guest: null, last: null });
  useAtmanUi.setState({
    top: 'variables',
    bottom: 'console',
    parts: { view: true, plots: null },
  });
  useHidden.setState({ hidden: {} });
  useGustoView.setState({ view: 'launch', cloud: false });
  useLanguagesUi.setState({ open: false, focus: null });
});

describe('an icon of a workbench IDE (Soul)', () => {
  it('opens its side view, and a second click puts it away: the pinned files stay', () => {
    runItem('files');
    expect(open('files')).toBe(true);
    runItem('search');
    expect(open('files')).toBe(true);
    expect(open('search')).toBe(true);
    runItem('search');
    expect(open('search')).toBe(false);
    expect(open('files')).toBe(true);
    runItem('files');
    expect(useCode.getState().sidebar).toBe(false);
  });

  it('opens a view of the panel, and closes the panel with the same view', () => {
    runItem('tests');
    expect(useCode.getState()).toMatchObject({ panel: true, panelTab: 'tests' });
    expect(open('tests')).toBe(true);
    runItem('problems');
    expect(useCode.getState()).toMatchObject({ panel: true, panelTab: 'problems' });
    expect(open('tests')).toBe(false);
    runItem('problems');
    expect(useCode.getState().panel).toBe(false);
  });

  it('shows Run in the Debug panel and Debug in the side view', () => {
    runItem('run');
    expect(useCode.getState()).toMatchObject({ panel: true, panelTab: 'debug' });
    runItem('debug');
    expect(open('debug')).toBe(true);
  });

  it('shows Git as the changes of the side view, beside the files', () => {
    runItem('git');
    expect(open('git')).toBe(true);
    expect(open('files')).toBe(true);
    // Back to the files: both stay. A second click on the same icon puts its view away.
    runItem('files');
    expect(open('git')).toBe(true);
    expect(open('files')).toBe(true);
    runItem('files');
    expect(open('git')).toBe(true);
    expect(open('files')).toBe(false);
  });

  it('opens and closes Gauge', () => {
    runItem('gauge');
    expect(useCode.getState().gauge).toBe('load');
    expect(open('gauge')).toBe(true);
    runItem('gauge');
    expect(useCode.getState().gauge).toBeNull();
  });

  it('opens the assistant at its security view', () => {
    runItem('security');
    expect(useAi.getState()).toMatchObject({ open: true, view: 'security' });
    expect(open('security')).toBe(true);
    runItem('security');
    expect(useAi.getState().open).toBe(false);
  });

  it('opens and closes the Languages sheet', () => {
    runItem('languages');
    expect(useLanguagesUi.getState().open).toBe(true);
    runItem('languages');
    expect(useLanguagesUi.getState().open).toBe(false);
  });

  it('opens a pane with a key that only shows (only), never closing one that is open', () => {
    runItem('files', true);
    runItem('files', true);
    expect(useCode.getState()).toMatchObject({ sidebar: true, side: 'files' });
  });
});

describe('an icon of Atman', () => {
  beforeEach(() => {
    openRoom('atman');
    setLook('atman', 'threadwork');
  });

  it('starts with every pane hidden: the editor has the window', () => {
    for (const id of ['variables', 'plots', 'run', 'tests', 'debug', 'problems'] as const)
      expect(open(id), id).toBe(false);
  });

  it('shows the values and the plots each alone, or both', () => {
    runItem('variables');
    expect([open('variables'), open('plots')]).toEqual([true, false]);
    runItem('plots');
    expect([open('variables'), open('plots')]).toEqual([true, true]);
    runItem('variables');
    expect([open('variables'), open('plots')]).toEqual([false, true]);
    runItem('plots');
    expect([open('variables'), open('plots')]).toEqual([false, false]);
    // The pane comes back with the one that you ask for.
    runItem('plots');
    expect([open('variables'), open('plots')]).toEqual([false, true]);
  });

  it('brings another view to the front, and hides the pane with the view in front', () => {
    runItem('debug');
    expect(useAtmanUi.getState().top).toBe('debugger');
    runItem('problems');
    expect([open('debug'), open('problems')]).toEqual([false, true]);
    runItem('tests');
    expect([open('tests'), open('problems')]).toEqual([true, true]);
    runItem('run');
    expect([open('run'), open('tests')]).toEqual([true, false]);
    runItem('run');
    expect([open('run'), open('problems')]).toEqual([false, true]);
  });

  it('shows the console for a run and the plots for a new plot, not when you hid them', () => {
    showBottom('console', true);
    showTop('plots', true);
    expect([open('run'), open('plots'), open('variables')]).toEqual([true, true, false]);
    runItem('run');
    runItem('plots');
    showBottom('console', true);
    showTop('plots', true);
    expect([open('run'), open('plots')]).toEqual([false, false]);
  });

  it('keeps the values alone when you hid the plots, also with a new plot', () => {
    runItem('variables');
    showTop('plots', true);
    expect(open('plots')).toBe(true);
    runItem('plots');
    showTop('plots', true);
    expect([open('variables'), open('plots')]).toEqual([true, false]);
  });

  it('has one pane with two pools in the other looks', () => {
    setLook('atman', 'tide');
    runItem('plots');
    expect([open('plots'), open('run'), open('variables')]).toEqual([true, true, false]);
    runItem('variables');
    expect([open('plots'), open('variables')]).toEqual([false, true]);
    runItem('variables');
    expect([open('variables'), open('run')]).toEqual([false, false]);
  });
});

describe('the tools of the other IDEs', () => {
  it('shows and hides the tools of Soul with Blueprint', () => {
    expect(open('blueprint')).toBe(false);
    runItem('blueprint');
    expect(open('blueprint')).toBe(true);
    runItem('blueprint', true);
    expect(open('blueprint')).toBe(true);
    setPane('soul', 'tools', false);
    expect(open('blueprint')).toBe(false);
  });

  it('shows and hides the loom of Zeal', () => {
    openRoom('zeal');
    setLook('zeal', 'threadwork');
    expect(open('loom')).toBe(false);
    runItem('loom');
    expect(open('loom')).toBe(true);
    runItem('loom');
    expect(open('loom')).toBe(false);
  });
});

describe('an icon from another room', () => {
  it('brings back the IDE that you used last, and opens its pane there', async () => {
    openRoom('atman');
    openRoom('home');
    expect(useMoss.getState().room).toBe('home');
    runItem('files');
    expect(useMoss.getState().room).toBe('atman');
    await new Promise((r) => setTimeout(r, 120));
    expect(open('files')).toBe(true);
  });

  it('opens the sheets that need no IDE without leaving the room', () => {
    openRoom('home');
    runItem('languages');
    expect(useMoss.getState().room).toBe('home');
    expect(useLanguagesUi.getState().open).toBe(true);
  });
});

describe('the Gusto extras', () => {
  beforeEach(() => openRoom('gusto'));

  it('shows the launch path, and a second click goes to the code', () => {
    useGustoView.setState({ view: 'code', cloud: false });
    runItem('launch');
    expect(useGustoView.getState()).toMatchObject({ view: 'launch', cloud: false });
    expect(open('launch')).toBe(true);
    runItem('launch');
    expect(useGustoView.getState().view).toBe('code');
  });

  it('opens the local cloud through the view of Gusto, and a second click leaves it', () => {
    runItem('cloud');
    expect(useGustoView.getState()).toMatchObject({ view: 'launch', cloud: true });
    expect(open('cloud')).toBe(true);
    runItem('cloud');
    expect(useGustoView.getState().cloud).toBe(false);
  });

  it('switches to Gusto first for the local cloud from another IDE', () => {
    openRoom('soul');
    runItem('cloud');
    expect(useMoss.getState().room).toBe('gusto');
    expect(useGustoView.getState().cloud).toBe(true);
  });
});

describe('the working thread', () => {
  const task = (id: string, kind: string, state = 'running') =>
    ({ id, kind, title: '', detail: '', progress: null, state }) as never;
  const soul = { engine: 'workbench' } as never;

  it('runs under Run while a debug run lives, and under Tests while a test run goes on', () => {
    const tasks = [task('debug:a', 'run'), task('tests:b', 'run')];
    const c = { def: soul } as never;
    expect(workingOf('run', tasks, c)).toBe(true);
    expect(workingOf('tests', tasks, c)).toBe(true);
    expect(workingOf('terminal', tasks, c)).toBe(false);
    expect(workingOf('git', tasks, c)).toBe(false);
  });

  it('runs under Terminal while a command goes on, and stops when the task ends', () => {
    expect(workingOf('terminal', [task('term:1', 'command')], { def: soul } as never)).toBe(true);
    expect(workingOf('terminal', [task('term:1', 'command', 'done')], { def: soul } as never)).toBe(
      false,
    );
  });

  it('runs under Run in Atman while a cell runs in its kernel', () => {
    const atman = { def: { engine: 'science' } } as never;
    expect(workingOf('run', [task('cell:1', 'kernel')], atman)).toBe(true);
    expect(workingOf('run', [task('cell:1', 'kernel')], { def: soul } as never)).toBe(false);
  });
});
