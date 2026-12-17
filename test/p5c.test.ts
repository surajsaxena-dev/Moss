/**
 * P5c: the registry of the IDEs of Moss and their themes, the open files of
 * each IDE, and the outline of Atman. (The Git app parts of this test stay in
 * Rumi.)
 */
import { describe, expect, it } from 'vitest';
import { checkIdes, groupsOf, IDES, type IdeDef } from '../src/moss/ides.ts';
import { outlineOf } from '../src/moss/outline.ts';
import { type CodeTab, groupIn, ideTabs, setIde, showTab, useCode } from '../src/moss/store.ts';
import { chromeVars, IDE_THEMES, THEME_IDS, terminalColors } from '../src/moss/themes.ts';

describe('the IDEs of Moss', () => {
  it('has a good registry: Soul, Atman, Zeal and Gusto', () => {
    expect(checkIdes(IDES)).toEqual([]);
    expect(IDES.map((d) => [d.id, d.way, d.engine, d.keymap])).toEqual([
      ['soul', 'Code in any language', 'workbench', 'vscode'],
      ['atman', 'Run a line, see the result', 'science', 'spyder'],
      ['zeal', 'Code, notes and charts on one page', 'notebook', 'jupyter'],
      ['gusto', 'The shape of a large codebase', 'workbench', 'intellij'],
    ]);
    // Moss describes its IDEs by what they do, and names no other product.
    for (const d of IDES)
      expect(`${d.way} ${d.tagline} ${d.features.join(' ')}`).not.toMatch(
        /VS Code|Spyder|Jupyter|IntelliJ/,
      );
    expect(groupsOf('soul')).toBe(2);
    expect(groupsOf('atman')).toBe(1);
    expect(groupsOf('zeal')).toBe(1);
    expect(groupsOf('gusto')).toBe(2);
  });

  it('finds the problems of a new IDE before it shows', () => {
    const base = IDES[1] as IdeDef;
    const bad: IdeDef[] = [
      { ...base, id: 'home' },
      { ...base, id: 'r-studio', theme: 'no-such-theme' as never },
      { ...base, id: 'r-studio' },
      { ...base, id: 'X Y', engine: 'nope' as never },
      { ...base, id: 'notes', engine: 'notebook', look: 'tide' },
    ];
    const problems = checkIdes(bad);
    expect(problems.some((p) => p.includes('room of Moss'))).toBe(true);
    expect(problems.some((p) => p.includes('unknown theme'))).toBe(true);
    expect(problems.some((p) => p.includes('Two IDEs'))).toBe(true);
    expect(problems.some((p) => p.includes('not a valid id'))).toBe(true);
    expect(problems.some((p) => p.includes('unknown engine'))).toBe(true);
    expect(problems.some((p) => p.includes('not a look of its engine'))).toBe(true);
  });

  it('gives each theme the colors of the editor, of the chrome and of the terminal', () => {
    for (const id of THEME_IDS) {
      const th = IDE_THEMES[id];
      expect(th, id).toBeDefined();
      expect(th.editor.bg).toMatch(/^#[0-9A-Fa-f]{6}$/);
      const vars = chromeVars(th.chrome);
      expect(Object.keys(vars)).toContain('--moss-surface');
      expect(Object.keys(vars)).toContain('--moss-accent-fill-ink');
      expect(Object.keys(vars)).toContain('--moss-raised2');
      expect(terminalColors(id)).toBe(terminalColors(id));
    }
    // Each IDE starts with "auto": its own Dark or Pastel, as the desktop is.
    for (const d of IDES)
      expect(d.theme === 'auto' || (THEME_IDS as readonly string[]).includes(d.theme)).toBe(true);
    expect(IDE_THEMES.grove.chrome.surface).toBe('#0F1312');
    expect(IDE_THEMES.basalt.chrome.accent).toBe('#FF8A70');
  });
});

describe('the open files of each IDE', () => {
  const tab = (id: string, group: 0 | 1, ides: string[]): CodeTab => ({
    id,
    repoId: 'r',
    path: id,
    loading: false,
    error: null,
    binary: false,
    truncated: false,
    sha: null,
    isNew: false,
    dirty: false,
    saving: false,
    conflict: null,
    jump: null,
    group,
    ides,
  });

  it('keeps the files and the view of Soul while Atman is in front', () => {
    setIde('soul');
    useCode.setState({
      tabs: [tab('a.ts', 0, ['soul']), tab('b.ts', 1, ['soul'])],
      groupActive: ['a.ts', 'b.ts'],
      active: 'b.ts',
      focus: 1,
      split: true,
    });
    setIde('atman');
    expect(useCode.getState().active).toBeNull();
    expect(useCode.getState().split).toBe(false);
    expect(ideTabs(useCode.getState())).toEqual([]);
    // A file of Soul opens in Atman too, in its one group.
    showTab('b.ts');
    const b = useCode.getState().tabs.find((t) => t.id === 'b.ts') as CodeTab;
    expect(b.ides).toEqual(['soul', 'atman']);
    expect(groupIn(b, 'atman')).toBe(0);
    expect(useCode.getState().groupActive[0]).toBe('b.ts');
    setIde('soul');
    expect(useCode.getState().active).toBe('b.ts');
    expect(useCode.getState().groupActive).toEqual(['a.ts', 'b.ts']);
    expect(useCode.getState().split).toBe(true);
  });
});

describe('the outline of Atman', () => {
  it('finds cells, classes and functions', () => {
    const py =
      '# %% Load\nimport x\n\nclass Shop:\n    def total(self):\n        pass\n\nasync def main():\n    pass\n';
    expect(outlineOf(py, 'a.py')).toEqual([
      { kind: 'cell', name: 'Load', line: 1, depth: 0 },
      { kind: 'class', name: 'Shop', line: 4, depth: 0 },
      { kind: 'function', name: 'total', line: 5, depth: 1 },
      { kind: 'function', name: 'main', line: 8, depth: 0 },
    ]);
    expect(
      outlineOf('export class A {}\nexport async function b() {}\n', 'x.ts').map((i) => i.name),
    ).toEqual(['A', 'b']);
    expect(outlineOf('area <- function(r) r^2\n', 'm.R').map((i) => i.name)).toEqual(['area']);
    expect(
      outlineOf('struct P end\nfunction f!(x) end\n', 'm.jl').map((i) => [i.kind, i.name]),
    ).toEqual([
      ['class', 'P'],
      ['function', 'f!'],
    ]);
  });
});
