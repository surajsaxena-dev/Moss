/**
 * The configurations of `.vscode/launch.json`, and the debuggers of your extensions.
 *
 * - Enigma reads the file and says which configurations can start, and why another one cannot (the
 *   call `ext.debug.list`). Moss reads it again when the file or your extensions change.
 * - Such a run is a run like the others (debug.ts). Before the first one, Enigma shows you in a native
 *   dialog what it starts: the files of a project can name any program.
 */
import { kernel } from '@engine';
import { create } from 'zustand';
import { toast } from '../ui/toast.ts';
import { type DebugTarget, debugLanguageOf } from './debug.ts';
import { openFile } from './docs.ts';
import { hostAsk } from './extensions/host.ts';
import { useExtensions } from './extensions/installed.ts';
import { languageInfoOf } from './langtable.ts';

export const LAUNCH_FILE = '.vscode/launch.json';

export interface LaunchConfig {
  name: string;
  type: string;
  request: string | null;
  /** The extension whose debugger runs it. */
  by: string | null;
  /** True for a language that Moss debugs itself. */
  own: boolean;
  /** Why it cannot start, or null. */
  why: string | null;
}

export interface ExtDebugger {
  type: string;
  label: string;
  languages: string[];
  ext: string;
}

export interface Launch {
  file: boolean;
  /** What is wrong in the file. */
  error: string | null;
  configs: LaunchConfig[];
  debuggers: ExtDebugger[];
}

export const useLaunch = create<{ repos: Readonly<Record<string, Launch>> }>(() => ({ repos: {} }));

export async function loadLaunch(repoId: string): Promise<Launch | null> {
  try {
    const launch = await kernel.call<Launch>('ext.debug.list', { repoId });
    useLaunch.setState((s) => ({ repos: { ...s.repos, [repoId]: launch } }));
    return launch;
  } catch {
    // The file in front can still start.
    return null;
  }
}

const again = (repoIds: readonly string[]) => {
  for (const id of repoIds) void loadLaunch(id);
};
const known = () => Object.keys(useLaunch.getState().repos);

kernel.onEvent((e) => {
  if (e.event !== 'fs.changed') return;
  const d = e.data as { repoId: string; paths: string[] };
  if (d.paths.some((p) => p.startsWith('.vscode'))) again(known().filter((id) => id === d.repoId));
});
useExtensions.subscribe((s, before) => {
  if (s.list !== before.list) again(known());
});

/** A configuration as a program to start. */
export const launchTarget = (c: Pick<LaunchConfig, 'name' | 'type'>): DebugTarget => ({
  language: 'extension',
  program: c.name,
  label: c.type,
});

/** True when a debugger works with a file: one of Moss, or one of your extensions. */
export function hasDebugger(path: string): boolean {
  if (debugLanguageOf(path)) return true;
  const language = languageInfoOf(path)?.languageId;
  return (
    !!language &&
    useExtensions
      .getState()
      .list.some(
        (e) =>
          e.enabled &&
          e.codeAllowed &&
          e.parts.debuggers.some((d) => d.languages.includes(language)),
      )
  );
}

/**
 * The configuration for a file that Moss does not run itself: the first one whose debugger works with
 * its language.
 */
export function configFor(path: string, launch: Launch | undefined): LaunchConfig | null {
  if (!launch || debugLanguageOf(path)) return null;
  const language = languageInfoOf(path)?.languageId;
  if (!language) return null;
  const types = launch.debuggers.filter((d) => d.languages.includes(language)).map((d) => d.type);
  return launch.configs.find((c) => !c.why && types.includes(c.type)) ?? null;
}

/** Make the first launch.json of a project, with what the debugger of an extension proposes. */
export async function makeLaunch(repoId: string, d: ExtDebugger): Promise<void> {
  try {
    const found = await hostAsk<Array<Record<string, unknown>>>(
      repoId,
      'moss/debugFirst',
      { type: d.type },
      10 * 60_000,
    );
    if (!found) throw new Error('Your extensions do not run in this project now.');
    const first = { name: d.label, type: d.type, request: 'launch' };
    const configurations = found.length
      ? // What it is comes first, as people write it.
        found.map(({ name, type, request, ...more }) => ({ name, type, request, ...more }))
      : // biome-ignore lint/suspicious/noTemplateCurlyInString: a variable of launch.json
        [{ ...first, program: '${workspaceFolder}/' }];
    const content = `${JSON.stringify({ version: '0.2.0', configurations }, null, 2)}\n`;
    await kernel.call('fs.write', { repoId, path: LAUNCH_FILE, content, create: true });
    await loadLaunch(repoId);
    await openFile(repoId, LAUNCH_FILE);
  } catch (error) {
    toast((error as Error).message, { tone: 'error' });
  }
}
