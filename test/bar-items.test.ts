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
vi.mock('../src/moss/atman.tsx', async () => {
  const { create } = await import('zustand');
  return {
    useAtmanUi: create(() => ({ top: 'variables', bottom: 'console', help: null, dialog: null })),
  };
});
vi.mock('../src/moss/Gauge.tsx', async () => {
  const { useCode } = await import('../src/moss/store.ts');
  return {
    openGauge: (view: 'load' | 'now' | 'code' | 'data' | 'deploy' = 'load') =>
      useCode.setState({ gauge: view }),
  };
});
vi.mock('../src/moss/soul.tsx', async () => {
  const { useCode } = await import('../src/moss/store.ts');
  return {
    toggleSide: (id: string) => {
      const open = !(useCode.getState().sidebar && useCode.getState().side === id);
      useCode.setState(open ? { sidebar: true, side: id as never } : { sidebar: false });
    },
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
const { useMoss, openRoom } = await import('../src/moss/moss.ts');
const { useAtmanUi } = await import('../src/moss/atman.tsx');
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
  useAtmanUi.setState({ top: 'variables', bottom: 'console' });
  useGustoView.setState({ view: 'launch', cloud: false });
  useLanguagesUi.setState({ open: false, focus: null });
});

describe('an icon of a workbench IDE (Soul)', () => {
  it('opens its side view, and a second click closes it', () => {
    runItem('files');
    expect(useCode.getState()).toMatchObject({ sidebar: true, side: 'files' });
    expect(open('files')).toBe(true);
    runItem('search');
    expect(useCode.getState()).toMatchObject({ sidebar: true, side: 'search' });
    expect(open('files')).toBe(false);
    expect(open('search')).toBe(true);
    runItem('search');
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
    expect(useCode.getState()).toMatchObject({ sidebar: true, side: 'debug' });
  });

  it('shows Git as the Source Control view', () => {
    runItem('git');
    expect(useCode.getState()).toMatchObject({ sidebar: true, side: 'scm' });
    expect(open('git')).toBe(true);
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
  beforeEach(() => openRoom('atman'));

  it('brings a pane of its pools to the front, and keeps it there', () => {
    runItem('debug');
    expect(useAtmanUi.getState().top).toBe('debugger');
    runItem('problems');
    expect(useAtmanUi.getState().top).toBe('problems');
    runItem('tests');
    expect(useAtmanUi.getState().bottom).toBe('tests');
    runItem('plots');
    expect(useAtmanUi.getState().top).toBe('plots');
    expect(open('plots')).toBe(true);
    runItem('variables');
    expect(open('plots')).toBe(false);
    expect(open('variables')).toBe(true);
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
    expect(useAtmanUi.getState().top).toBe('files');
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
