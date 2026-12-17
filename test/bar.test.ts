/**
 * The model of the bottom bar (src/moss/bar/model.ts): the sixteen features in four groups, the extras
 * of each IDE, the keys (none shared, none taken from another command), the fold of a narrow window,
 * and the words of the tooltips. The note of the bar and the question of the sheet are checked too.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  ariaKeys,
  BOUND,
  EXTRAS,
  foldFor,
  ITEMS,
  itemsOf,
  keyOf,
  missingIn,
  tipOf,
} from '../src/moss/bar/model.ts';
import { IDES, type Keymap } from '../src/moss/ides.ts';

const KEYMAPS: Keymap[] = ['vscode', 'intellij', 'spyder', 'jupyter'];

/** The keys that other commands of Moss use, by keymap (Moss.tsx, debugkeys.ts, symbolkeys.ts, testcommands.ts, the palette, Pulse, Git, the assistant and the switcher). */
const EVERYWHERE = [
  '⌘P',
  '⇧⌘P',
  '⌘,',
  '⌘S',
  '⌃⌘M',
  '⌃⌘1',
  '⌃⌘2',
  '⌃⌘3',
  '⌃⌘4',
  '⌃⌘5',
  '⌃⌘G',
  '⌃⌘R',
  '⌃⌘A',
  '⌃⇥',
];
const TAKEN: Record<Keymap, string[]> = {
  vscode: [
    '⌘K ⌘T',
    '⌘B',
    '⌘J',
    '⌃`',
    '⌘\\',
    '⇧⌘F',
    '⇧⌘E',
    '⌃⇧G',
    '⌘1',
    '⌘2',
    '⇧⌘D',
    'F5',
    'F6',
    '⇧F5',
    '⇧⌘F5',
    'F10',
    'F11',
    '⇧F11',
    'F9',
    'F2',
    '⌘F12',
    '⇧⌥H',
    '⇧⌥F',
    '⇧⌘Space',
  ],
  intellij: [
    '⇧⇧',
    '⌘O',
    '⇧⌘O',
    '⌥⌘O',
    '⇧⌘A',
    '⌘B',
    '⌥↩',
    '⌘7',
    '⇧⌘F10',
    '⌘E',
    '⌘1',
    '⌘9',
    '⌘0',
    '⌘6',
    '⌥F12',
    '⌥⌘L',
    '⌃D',
    '⌃R',
    'F8',
    'F7',
    '⇧F8',
    '⌥⌘R',
    '⌘F2',
    '⌘F8',
    '⌘5',
    '⌃⇧R',
    '⌘4',
    '⇧F6',
    '⌥⌘B',
    '⌃⇧B',
    '⌃⌥H',
  ],
  spyder: [
    'F5',
    '⌘↩',
    '⇧↩',
    'F9',
    '⌘I',
    '⌘F',
    '⇧⌘F',
    '⌘A',
    '⌘Z',
    '⇧⌘Z',
    '⌘F5',
    '⌘F12',
    '⌘F10',
    '⌘F11',
    '⇧⌘F11',
    '⇧⌘F12',
    'F12',
  ],
  jupyter: ['⌃⇧↩', '⇧↩', '⌘↩', '⌥↩', '⌘A', '⌃M'],
};

/** The label of a bound key, from its code and modifiers ("⇧⌘E"). */
function labelOf(b: (typeof BOUND)[number]): string {
  const name: Record<string, string> = { Backquote: '`' };
  const key = name[b.code] ?? b.code.replace(/^Key|^Digit/, '');
  return `${b.ctrl ? '⌃' : ''}${b.alt ? '⌥' : ''}${b.shift ? '⇧' : ''}${b.meta ? '⌘' : ''}${key}`;
}

describe('the icons of the bar', () => {
  it('are sixteen in four groups, in the order of board 39 and then the store', () => {
    expect(ITEMS.map((i) => i.id)).toEqual([
      'files',
      'search',
      'blueprint',
      'orbit',
      'run',
      'debug',
      'tests',
      'terminal',
      'problems',
      'git',
      'gauge',
      'security',
      'pulse',
      'cloud',
      'languages',
      'extensions',
    ]);
    expect(ITEMS.filter((i) => i.group === 'explore')).toHaveLength(4);
    expect(ITEMS.filter((i) => i.group === 'make')).toHaveLength(4);
    expect(ITEMS.filter((i) => i.group === 'check')).toHaveLength(4);
    expect(ITEMS.filter((i) => i.group === 'connect')).toHaveLength(4);
  });

  it('give an IDE at most two icons of its own, at the end of Make', () => {
    for (const list of Object.values(EXTRAS)) expect(list.length).toBeLessThanOrEqual(2);
    expect(itemsOf('atman', 'make').map((i) => i.id)).toEqual([
      'run',
      'debug',
      'tests',
      'terminal',
      'variables',
      'plots',
    ]);
    expect(
      itemsOf('zeal', 'make')
        .map((i) => i.id)
        .slice(-2),
    ).toEqual(['cells', 'loom']);
    expect(
      itemsOf('gusto', 'make')
        .map((i) => i.id)
        .slice(-2),
    ).toEqual(['launch', 'runsettings']);
    expect(itemsOf('soul', 'make')).toHaveLength(4);
    expect(itemsOf('soul', 'explore')).toHaveLength(4);
  });

  it('have extras only for IDEs that exist', () => {
    const ids = new Set(IDES.map((d) => d.id));
    for (const id of Object.keys(EXTRAS)) expect(ids.has(id)).toBe(true);
  });
});

describe('the keys of the bar', () => {
  it('use the keys of board 39 where the IDE has no key of its own', () => {
    expect(keyOf('files', 'vscode')).toBe('⇧⌘E');
    expect(keyOf('blueprint', 'vscode')).toBe('⌘7');
    expect(keyOf('problems', 'vscode')).toBe('⇧⌘M');
    expect(keyOf('gauge', 'vscode')).toBe('⌃⌘P');
    expect(keyOf('security', 'vscode')).toBe('⌃⌘S');
    expect(keyOf('pulse', 'vscode')).toBe('⌃⌘R');
    expect(keyOf('cloud', 'vscode')).toBe('⌃⌘L');
    expect(keyOf('languages', 'vscode')).toBe('⌃⌘J');
    for (const k of KEYMAPS) expect(keyOf('extensions', k)).toBe('⇧⌘X');
  });

  it('keep the key that an IDE has for the feature', () => {
    expect(keyOf('files', 'intellij')).toBe('⌘1');
    expect(keyOf('debug', 'vscode')).toBe('⇧⌘D');
    expect(keyOf('debug', 'intellij')).toBe('⌃D');
    expect(keyOf('run', 'intellij')).toBe('⌃R');
    expect(keyOf('run', 'spyder')).toBe('F5');
    expect(keyOf('tests', 'intellij')).toBe('⌘4');
    expect(keyOf('terminal', 'vscode')).toBe('⌃`');
    expect(keyOf('git', 'vscode')).toBe('⌃⇧G');
    expect(keyOf('git', 'intellij')).toBe('⌘9');
    expect(keyOf('git', 'spyder')).toBe('⌃⌘G');
  });

  it('give Orbit no key in Gusto, where ⇧⌘O is Find Anything for files', () => {
    expect(keyOf('orbit', 'vscode')).toBe('⇧⌘O');
    expect(keyOf('orbit', 'intellij')).toBeNull();
  });

  it('give the extras of the IDEs no key', () => {
    for (const id of ['variables', 'plots', 'cells', 'launch', 'runsettings'] as const)
      for (const k of KEYMAPS) expect(keyOf(id, k)).toBeNull();
  });

  it('are not shared by two icons in one IDE', () => {
    for (const keymap of KEYMAPS) {
      const keys = ITEMS.map((i) => keyOf(i.id, keymap)).filter((k): k is string => k !== null);
      expect(new Set(keys).size).toBe(keys.length);
    }
  });

  it('that the bar binds are not keys that another command uses', () => {
    for (const b of BOUND)
      for (const keymap of b.keymaps) {
        const label = labelOf(b);
        expect(TAKEN[keymap], `${label} in ${keymap}`).not.toContain(label);
        expect(EVERYWHERE, `${label} everywhere`).not.toContain(label);
        // The key that the bar binds is the key of the tooltip.
        expect(keyOf(b.id, keymap), `${b.id} in ${keymap}`).toBe(label);
      }
  });

  it('that the bar binds are written as the key of no other command in the sources of Moss', () => {
    const files: string[] = [];
    const walk = (dir: string) => {
      for (const name of readdirSync(dir)) {
        const path = join(dir, name);
        if (statSync(path).isDirectory()) {
          if (name !== 'bar') walk(path);
        } else if (/\.(ts|tsx)$/.test(name)) files.push(path);
      }
    };
    walk('src/moss');
    // These files name the key of the same feature (the views of Soul, the keys of Gusto, its docs;
    // the palette of Soul has the Terminal on ⌃`, as the bar has it in Atman, and Search on ⇧⌘F, as
    // the bar has it in Zeal; Atman has its Find there; the palette has the extensions on ⇧⌘X).
    const SAME = ['soul.tsx', 'gustocommands.ts', 'gustomodel.ts', 'ides.ts', 'toolInfo.ts'];
    const SAME_KEY = [
      ['Moss.tsx', '⌃`'],
      ['Moss.tsx', '⇧⌘F'],
      ['Moss.tsx', '⇧⌘X'],
      ['atman.tsx', '⇧⌘F'],
    ];
    for (const f of files) {
      const text = readFileSync(f, 'utf8');
      for (const b of BOUND) {
        const label = labelOf(b).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const found = new RegExp(`keys: '${label}'|\\['${label}',`).test(text);
        const same =
          SAME.some((n) => f.endsWith(n)) ||
          SAME_KEY.some(([n, k]) => f.endsWith(n as string) && k === labelOf(b));
        expect(found && !same, `${labelOf(b)} in ${f}`).toBe(false);
      }
    }
  });

  it('bind, in each keymap, the keys of the tooltips that no IDE binds itself', () => {
    // Every key of a tooltip is either bound by the bar, or one that exists already.
    const existing = new Set([
      '⇧⌘E',
      '⌘1',
      '⌘7',
      '⌃R',
      '⇧⌘F',
      '⇧⌘D',
      '⌃D',
      '⌘F5',
      'F5',
      '⌃⌘G',
      '⌃⇧G',
      '⌘9',
      '⌘4',
      '⌃`',
      '⌥F12',
      '⌘6',
      '⌃⌘R',
      '⌘P',
      '⌃⇧↩',
    ]);
    for (const keymap of KEYMAPS)
      for (const i of ITEMS) {
        const key = keyOf(i.id, keymap);
        if (!key) continue;
        const bound = BOUND.some((b) => b.id === i.id && b.keymaps.includes(keymap));
        expect(bound || existing.has(key), `${i.id} in ${keymap}: ${key}`).toBe(true);
      }
  });

  it('make a tooltip of a name and a key', () => {
    expect(tipOf('Files', '⇧⌘E')).toBe('Files · ⇧⌘E');
    expect(tipOf('Variables', null)).toBe('Variables');
  });

  it('give aria-keyshortcuts', () => {
    expect(ariaKeys('⇧⌘E')).toBe('Shift+Meta+E');
    expect(ariaKeys('⌃⌘L')).toBe('Control+Meta+L');
    expect(ariaKeys('⌃`')).toBe('Control+Backquote');
    expect(ariaKeys('F5')).toBe('F5');
    expect(ariaKeys('⇧⇧')).toBeNull();
    expect(ariaKeys(null)).toBeNull();
  });
});

describe('what an IDE has no view for', () => {
  const zeal = { engine: 'notebook' as const, name: 'Zeal' };
  const atman = { engine: 'science' as const, name: 'Atman' };
  const soul = { engine: 'workbench' as const, name: 'Soul' };
  const gusto = { engine: 'workbench' as const, name: 'Gusto', flavor: 'java' as const };

  it('is said in the tooltip: Zeal has no terminal, debugger, panel or Gauge', () => {
    for (const id of [
      'blueprint',
      'orbit',
      'debug',
      'tests',
      'terminal',
      'problems',
      'gauge',
    ] as const)
      expect(missingIn(id, zeal, 'threadwork')).toBe('not in Zeal');
    for (const id of [
      'files',
      'search',
      'run',
      'git',
      'security',
      'pulse',
      'cloud',
      'languages',
      'extensions',
    ] as const)
      expect(missingIn(id, zeal, 'threadwork')).toBeNull();
  });

  it('is the list of cells in Lens', () => {
    expect(missingIn('cells', zeal, 'lens')).toBe('not in this look');
    expect(missingIn('cells', zeal, 'folio')).toBeNull();
    // The loom stands beside the page in Threadwork only.
    expect(missingIn('loom', zeal, 'folio')).toBe('not in this look');
    expect(missingIn('loom', zeal, 'threadwork')).toBeNull();
  });

  it('is only the orbit map for Atman', () => {
    expect(missingIn('orbit', atman, 'threadwork')).toBe('not in Atman');
    expect(missingIn('terminal', atman, 'threadwork')).toBeNull();
  });

  it('is the orbit map in Strata, and in Gusto in Threadwork', () => {
    expect(missingIn('orbit', soul, 'strata')).toBe('not in this look');
    expect(missingIn('orbit', gusto, 'threadwork')).toBe('not in Gusto');
    expect(missingIn('orbit', gusto, 'tide')).toBeNull();
    expect(missingIn('orbit', soul, 'threadwork')).toBeNull();
  });
});

describe('a narrow window', () => {
  it('shows all four groups from 1200 px', () => {
    expect(foldFor(1440).groups).toEqual([]);
    expect(foldFor(1200).groups).toEqual([]);
  });

  it('folds Connect first, below 1200 px', () => {
    expect(foldFor(1199).groups).toEqual(['connect']);
    expect(foldFor(900).groups).toEqual(['connect']);
  });

  it('folds Check next, below 900 px', () => {
    expect(foldFor(899).groups).toEqual(['connect', 'check']);
    expect(foldFor(640).groups).toEqual(['connect', 'check']);
  });

  it('never folds Explore or Make', () => {
    for (const w of [2000, 1200, 900, 760, 640, 500])
      expect(foldFor(w).groups).not.toContain('explore');
    for (const w of [2000, 1200, 900, 760, 640, 500])
      expect(foldFor(w).groups).not.toContain('make');
  });

  it('shortens the status chip below 1000 px, and the Assistant below 760 px', () => {
    expect(foldFor(1000)).toMatchObject({ chip: 'full', pillName: true });
    expect(foldFor(999)).toMatchObject({ chip: 'caret', pillName: true });
    expect(foldFor(759)).toMatchObject({ chip: 'caret', pillName: false });
  });
});

describe('the note of the bar', () => {
  it('shows a short line, then goes away by itself', async () => {
    vi.useFakeTimers();
    const { show, clear, useBarNote } = await import('../src/moss/bar/note.ts');
    clear();
    show('Reconnected');
    expect(useBarNote.getState().text).toBe('Reconnected');
    vi.advanceTimersByTime(1900);
    expect(useBarNote.getState().text).toBe('Reconnected');
    vi.advanceTimersByTime(200);
    expect(useBarNote.getState().text).toBeNull();
    vi.useRealTimers();
  });

  it('takes the place of the note before, and a longer time when asked', async () => {
    vi.useFakeTimers();
    const { show, clear, useBarNote } = await import('../src/moss/bar/note.ts');
    clear();
    show('One', 1000);
    vi.advanceTimersByTime(900);
    show('Two', 3000);
    vi.advanceTimersByTime(2000);
    expect(useBarNote.getState().text).toBe('Two');
    vi.advanceTimersByTime(1100);
    expect(useBarNote.getState().text).toBeNull();
    vi.useRealTimers();
  });
});

describe('the link of the engine', () => {
  it('says "Reconnected" when it comes back after a drop, and nothing at the first connection', async () => {
    const { noteReconnects } = await import('../src/moss/bar/note.ts');
    const said: string[] = [];
    let push: (s: string) => void = () => {};
    noteReconnects(
      (fn) => {
        push = fn;
      },
      'connecting',
      (t) => said.push(t),
    );
    push('offline');
    push('online');
    expect(said).toEqual([]);
    push('offline');
    push('online');
    expect(said).toEqual(['Reconnected']);
    push('connecting');
    push('online');
    expect(said).toEqual(['Reconnected']);
  });
});

describe('the view of Gusto', () => {
  it('opens its launch path first, and the local cloud closes with a view', async () => {
    const { useGustoView } = await import('../src/moss/launch/view.ts');
    expect(useGustoView.getState()).toMatchObject({ view: 'launch', cloud: false });
    useGustoView.getState().openCloud();
    expect(useGustoView.getState()).toMatchObject({ view: 'launch', cloud: true });
    useGustoView.getState().setView('code');
    expect(useGustoView.getState()).toMatchObject({ view: 'code', cloud: false });
    useGustoView.getState().setView('launch');
  });
});
