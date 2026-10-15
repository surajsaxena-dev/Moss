/**
 * The commands of the palette for the tests, the commit guard and the env
 * doctor. Their ids start with "tests-", so Atman shows them too. The test
 * lanes are a panel view of Soul and Gusto, and a bottom pane of Atman.
 *
 * Gusto has the keys of IntelliJ IDEA for them: ⌃⇧R runs all the tests of
 * the runner that the lanes show, and ⌘4 shows or hides the test lanes.
 */
import { useWorld } from '../kernel/world.ts';
import { toast } from '../ui/toast.ts';
import { useAtmanUi } from './atman.tsx';
import { inOtherTextField } from './debugkeys.ts';
import { clearLanes, loadImpact, runAll, runFailed, runTestFiles } from './devtools.ts';
import { checkStaged } from './Guard.tsx';
import type { IdeDef } from './ides.ts';
import type { Command } from './Palette.tsx';
import { useCode } from './store.ts';

/** Show the test lanes: the panel of Soul and Gusto, or the bottom pane of Atman. */
function showLanes(def: IdeDef): void {
  if (def.engine === 'workbench') useCode.setState({ panel: true, panelTab: 'tests' });
  else if (def.engine === 'science') useAtmanUi.setState({ bottom: 'tests' });
}

/** Run the tests that the change of the repo reaches. */
async function runReached(repoId: string): Promise<void> {
  const impact = await loadImpact(repoId);
  if (!impact) {
    toast('Moss could not find the tests that your change reaches.', { tone: 'error' });
    return;
  }
  if (impact.changed.length === 0) {
    toast('Nothing changed in the repo: no test to run.');
    return;
  }
  if (impact.tests.length === 0) {
    toast('Your change reaches no test.');
    return;
  }
  await runTestFiles(repoId, impact.tests);
}

export function testCommands(def: IdeDef, repoId: string | null): Command[] {
  if (!repoId) return [];
  const gusto = def.flavor === 'java';
  const list: Command[] = [
    {
      id: 'tests-run-all',
      title: 'Tests: Run All',
      ...(gusto ? { keys: '⌃⇧R' } : {}),
      run: () => {
        showLanes(def);
        void runAll(repoId);
      },
    },
    {
      id: 'tests-run-failed',
      title: 'Tests: Run the Failed Tests',
      run: () => {
        showLanes(def);
        void runFailed(repoId);
      },
    },
    {
      id: 'tests-run-impact',
      title: 'Tests: Run the Tests That Your Change Reaches',
      run: () => {
        showLanes(def);
        void runReached(repoId);
      },
    },
  ];
  if (def.engine !== 'notebook') {
    list.push({
      id: 'tests-show',
      title: 'Tests: Show the Test Lanes',
      ...(gusto ? { keys: '⌘4' } : {}),
      run: () => showLanes(def),
    });
  }
  list.push(
    {
      id: 'tests-clear',
      title: 'Tests: Clear the Lanes',
      run: () => {
        clearLanes(repoId);
        toast('The lanes of this repo are clear. The next run starts them again.');
      },
    },
    {
      id: 'tests-env',
      title: 'Moss: Env Doctor',
      run: () => useCode.setState({ sheet: 'env' }),
    },
    {
      id: 'tests-guard-check',
      title: 'Git: Check the Staged Change',
      run: () => void checkStaged(repoId),
    },
  );
  return list;
}

/**
 * The keys of the tests in Gusto (the keys of IntelliJ IDEA): ⌃⇧R runs all
 * the tests of the runner of the lanes, ⌘4 shows or hides the test lanes.
 * Returns true when the key was one of them.
 */
export function testKey(e: KeyboardEvent, def: IdeDef, picked: string | null): boolean {
  if (def.flavor !== 'java' || def.engine !== 'workbench') return false;
  // A key in a search field, the commit message or a terminal is for that field.
  if (inOtherTextField(e)) return false;
  // Moss shows the first repo until you pick one.
  const repoId = picked ?? useWorld.getState().islands[0]?.repoId ?? null;
  if (!repoId) return false;
  const k = e.key.toLowerCase();
  if (e.ctrlKey && e.shiftKey && !e.metaKey && !e.altKey && (k === 'r' || e.code === 'KeyR')) {
    showLanes(def);
    void runAll(repoId);
    return true;
  }
  if (e.metaKey && !e.ctrlKey && !e.shiftKey && !e.altKey && e.key === '4') {
    useCode.setState((s) =>
      s.panel && s.panelTab === 'tests' ? { panel: false } : { panel: true, panelTab: 'tests' },
    );
    return true;
  }
  return false;
}
