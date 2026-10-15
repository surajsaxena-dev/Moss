/**
 * The commands of the palette for the debugger. Start a run with the
 * debugger, the watch or a profile. Stop or restart it. Change the
 * breakpoints. Show Run and Debug and the flame view. Their ids start with
 * "debug-", so Atman shows them too.
 */
import { toast } from '../ui/toast.ts';
import { clearBreakpoints, frontRun, restartRun, stopRun, useDebug } from './debug.ts';
import {
  keyLabel,
  runAction,
  showDebugPanel,
  showDebugSide,
  showFlame,
  startProgram,
} from './debugkeys.ts';
import { editBreakpoint } from './devmarks.ts';
import { viewOf } from './docs.ts';
import type { IdeDef } from './ides.ts';
import type { Command } from './Palette.tsx';
import { useCode } from './store.ts';

export function debugCommands(def: IdeDef, repoId: string | null): Command[] {
  if (!repoId || def.engine === 'notebook') return [];
  const keys = (action: Parameters<typeof keyLabel>[1]) => {
    const k = keyLabel(def.keymap, action);
    return k ? { keys: k } : {};
  };
  const live = () => {
    const run = frontRun(repoId);
    return run && run.state !== 'ended' ? run : null;
  };
  return [
    {
      id: 'debug-start',
      title: 'Debug: Start Debugging',
      ...(keyLabel(def.keymap, 'start') ? keys('start') : keys('debug')),
      run: () => void startProgram(repoId, 'debug', def),
    },
    {
      id: 'debug-watch',
      title: 'Debug: Run with the Watch',
      ...keys('run-watch'),
      run: () => void startProgram(repoId, 'watch', def),
    },
    {
      id: 'debug-profile',
      title: 'Debug: Run with a Profile',
      run: () => void startProgram(repoId, 'profile', def),
    },
    {
      id: 'debug-stop',
      title: 'Debug: Stop',
      ...keys('stop'),
      run: () => {
        const run = live();
        if (run) void stopRun(run.id);
        else toast('No run of this repo runs now.');
      },
    },
    {
      id: 'debug-restart',
      title: 'Debug: Restart',
      ...keys('restart'),
      run: () => {
        const run = frontRun(repoId);
        if (run) void restartRun(run.id);
        else toast('No run to restart. Start one first.');
      },
    },
    {
      id: 'debug-toggle-breakpoint',
      title: 'Debug: Toggle Breakpoint',
      ...keys('toggle-breakpoint'),
      run: () => {
        if (!runAction('toggle-breakpoint', def, repoId))
          toast('Open a file of Node, Python, Go or Java first.');
      },
    },
    {
      id: 'debug-edit-breakpoint',
      title: 'Debug: Edit the Breakpoint at the Caret…',
      run: () => {
        const id = useCode.getState().active;
        const view = id ? viewOf(id) : null;
        if (!view) {
          toast('Open a file first.');
          return;
        }
        // The palette closes first; then the popover takes the focus.
        window.setTimeout(() => {
          editBreakpoint(view, view.state.doc.lineAt(view.state.selection.main.head).number);
        }, 60);
      },
    },
    {
      id: 'debug-remove-breakpoints',
      title: 'Debug: Remove All Breakpoints',
      run: () => {
        const n = Object.values(useDebug.getState().breakpoints[repoId] ?? {}).reduce(
          (sum, list) => sum + list.length,
          0,
        );
        clearBreakpoints(repoId);
        toast(n === 1 ? 'Removed 1 breakpoint.' : `Removed ${n} breakpoints.`);
      },
    },
    {
      id: 'debug-show',
      title: 'Debug: Show Run and Debug',
      ...keys('show-side'),
      run: () => showDebugSide(def),
    },
    {
      id: 'debug-show-panel',
      title: 'Debug: Show the Pauses and the Output',
      run: () => showDebugPanel(def),
    },
    {
      id: 'debug-flame',
      title: 'Debug: Show the Flame View',
      run: () => showFlame(def),
    },
  ];
}
