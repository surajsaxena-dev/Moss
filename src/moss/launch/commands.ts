/**
 * The commands of the palette for Gusto's launch path, and the way the old
 * commands of its code view keep working: a command that needs the workbench
 * (the debugger, the test lanes, the run configurations, the panel, the side
 * views) shows the code view first, then runs.
 */
import type { Command } from '../Palette.tsx';
import { firstOpen } from './model.ts';
import { usePlan } from './plan.ts';
import { runFrom, viewsOf } from './runs.ts';
import { useGustoView } from './view.ts';

/** Commands of the code view that need the workbench to be on the screen. */
const NEEDS_CODE = [
  /^debug-/,
  /^tests-(run|show|clear)/,
  /^gusto-(run|debug|profile|choose-config|blueprint|quickfix)/,
  /^(save|close|reload|format|format-on-save|blame|history)$/,
  /^(sidebar|panel|terminal|problems|output|split|unsplit|search|scm)$/,
  /^(rename|go-implementation|go-type-definition|calls)$/,
];

/** How long the code view takes to be on the screen before the command runs. */
const CODE_MS = 90;

/** The commands of Gusto's code view, each one showing the code view first when it needs it. */
export function forGusto(list: Command[]): Command[] {
  return list.map((c) => {
    if (!NEEDS_CODE.some((re) => re.test(c.id))) return c;
    return {
      ...c,
      run: () => {
        if (useGustoView.getState().view === 'code') return c.run();
        useGustoView.getState().setView('code');
        window.setTimeout(() => c.run(), CODE_MS);
      },
    };
  });
}

export function launchCommands(repoId: string | null): Command[] {
  const list: Command[] = [
    {
      id: 'launch-show',
      title: 'Gusto: Show the Launch Path',
      run: () => useGustoView.getState().setView('launch'),
    },
    {
      id: 'launch-code',
      title: 'Gusto: Show the Code',
      run: () => useGustoView.getState().setView('code'),
    },
    {
      id: 'launch-cloud',
      title: 'Gusto: Open the Local Cloud',
      run: () => useGustoView.getState().openCloud(),
    },
  ];
  if (repoId)
    list.push({
      id: 'launch-run',
      title: 'Gusto: Run the Steps of the Launch Path',
      run: () => {
        useGustoView.getState().setView('launch');
        const have = usePlan.getState().byRepo[repoId]?.plan;
        if (!have) return;
        const open = firstOpen(viewsOf(repoId));
        void runFrom(repoId, open?.n ?? 1);
      },
    });
  return list;
}
