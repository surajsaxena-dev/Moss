/**
 * What `openApp` means in Moss.
 *
 * Moss was an app inside another desktop, and it asked that desktop to open
 * its Git, Terminal, Run, Docs and Explorer apps. They are parts of Moss now:
 *
 * - git: the Git sheet of the project.
 * - terminal: the Terminal in the panel, with the focus.
 * - run: the configurations of Run settings in the bottom bar (Java), else the terminal.
 * - docs: the Files view (the docs of a project are its Markdown files).
 * - explorer: the Files view, with the path selected when it is given.
 *
 * The modules load when a name opens, so this file adds nothing to the first load of the page.
 */
import { type AppParams, setAppOpener } from '@engine';
import { openMoss } from '../nav.ts';
import { toast } from '../ui/toast.ts';

function focusTerminal(): void {
  window.setTimeout(
    () => document.querySelector<HTMLElement>('.xterm-helper-textarea')?.focus(),
    60,
  );
}

/** Open the part of Moss that an old app name stands for. */
export async function openMossApp(app: string, params: AppParams = {}): Promise<void> {
  const { useCode } = await import('./store.ts');
  const given = typeof params.repoId === 'string' && params.repoId ? params.repoId : null;
  const repoId = given ?? useCode.getState().repoId;
  // Another project: Moss goes to it first (its room opens with the params).
  if (given && given !== useCode.getState().repoId) {
    openMoss({ repoId: given });
  }
  const terminal = () => {
    useCode.setState({ panel: true, panelTab: 'terminal' });
    focusTerminal();
  };
  switch (app) {
    case 'git': {
      if (!repoId) return toast('Open a project first, then open Git.');
      return (await import('./git/store.ts')).openGit(repoId);
    }
    case 'terminal':
      return terminal();
    case 'run': {
      // Gusto keeps its run configurations in its code view: show it first.
      if (useCode.getState().ide === 'gusto') {
        const { useGustoView } = await import('./launch/view.ts');
        useGustoView.getState().setView('code');
      }
      // Run settings of the Java IDE (in the bottom bar) lists the configurations. Elsewhere, a task runs in the terminal.
      if (document.querySelector('[data-bar="runsettings"]')) {
        const { useRunCapsule } = await import('./RunCapsule.tsx');
        return void window.setTimeout(() => useRunCapsule.setState({ menu: true }), 60);
      }
      terminal();
      return toast('Tasks run in the terminal now.');
    }
    case 'docs':
      useCode.setState({ sidebar: true, side: 'files' });
      return toast('The docs of a project are its Markdown files: open one from Files.');
    case 'explorer': {
      const path = typeof params.path === 'string' && params.path ? params.path : null;
      useCode.setState({ sidebar: true, side: 'files', ...(path ? { selected: path } : {}) });
      return;
    }
    default:
      return toast(`Moss has no "${app}" to open.`);
  }
}

/** Make `openApp` of the engine open these parts. The page calls it once, at its start. */
export function registerMossApps(): void {
  setAppOpener((app, params) => void openMossApp(app, params));
}
