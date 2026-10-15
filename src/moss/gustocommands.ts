/**
 * The commands of the palette for Gusto: the run configurations (Run and
 * Debug of each main class), Blueprint, Search Everywhere, Go to Class and
 * quick fixes. The keys are the keys of IntelliJ IDEA.
 */
import type { IdeDef } from './ides.ts';
import { type Command, openEverywhere } from './Palette.tsx';
import { openQuickFix } from './quickfix.tsx';
import { configsOf, runChosen, runConfig, useRunCapsule } from './RunCapsule.tsx';
import { useCode } from './store.ts';

export function gustoCommands(def: IdeDef, repoId: string | null): Command[] {
  const list: Command[] = [];
  if (repoId) {
    const { configs, chosen } = configsOf(repoId);
    list.push(
      {
        id: 'gusto-run',
        title: chosen ? `Run: Run ${chosen.label}` : 'Run: Run the Chosen Configuration',
        keys: '⌃R',
        run: () => void runChosen(repoId, 'watch', def),
      },
      {
        id: 'gusto-debug',
        title: chosen ? `Run: Debug ${chosen.label}` : 'Run: Debug the Chosen Configuration',
        keys: '⌃D',
        run: () => void runChosen(repoId, 'debug', def),
      },
      {
        id: 'gusto-profile',
        title: chosen ? `Run: Profile ${chosen.label}` : 'Run: Profile the Chosen Configuration',
        run: () => void runChosen(repoId, 'profile', def),
      },
    );
    for (const c of configs) {
      if (c.id === chosen?.id) continue;
      list.push(
        {
          id: `gusto-run-${c.id}`,
          title: `Run: Run ${c.label}`,
          run: () => void runConfig(repoId, c, 'watch', def),
        },
        {
          id: `gusto-debug-${c.id}`,
          title: `Run: Debug ${c.label}`,
          run: () => void runConfig(repoId, c, 'debug', def),
        },
      );
    }
    list.push({
      id: 'gusto-choose-config',
      title: 'Run: Choose the Run Configuration…',
      // The palette gives the focus back to the editor first; then the menu takes it.
      run: () => window.setTimeout(() => useRunCapsule.setState({ menu: true }), 60),
    });
  }
  list.push(
    {
      id: 'gusto-blueprint',
      title: 'View: Show Blueprint',
      keys: '⌘7',
      run: () => useCode.setState({ sidebar: true, side: 'blueprint' }),
    },
    {
      id: 'gusto-everywhere',
      title: 'Navigate: Search Everywhere',
      keys: '⇧⇧',
      run: () => openEverywhere('all'),
    },
    {
      id: 'gusto-class',
      title: 'Navigate: Go to Class…',
      keys: '⌘O',
      run: () => openEverywhere('classes'),
    },
    {
      id: 'gusto-symbol',
      title: 'Navigate: Go to Symbol…',
      keys: '⌥⌘O',
      run: () => openEverywhere('symbols'),
    },
    {
      id: 'gusto-quickfix',
      title: 'Code: Quick Fix…',
      keys: '⌥↩',
      run: () => window.setTimeout(() => void openQuickFix(), 60),
    },
  );
  return list;
}
