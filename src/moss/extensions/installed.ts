/**
 * The extensions on this computer, and their parts in use: the color themes, the file icons, the
 * grammars and the snippets. Enigma keeps the files (the calls `ext.*`); this module reads them when the link goes
 * online and after each change, and gives them to the themes, the file icons and the editor.
 */
import { KernelCallError, kernel } from '@engine';
import { create } from 'zustand';
import { toast } from '../../ui/toast.ts';
import { IDES } from '../ides.ts';
import { forgetThemes, setTheme, themeChoiceOf, useMoss } from '../moss.ts';
import { setKinds } from '../notebook/kinds.ts';
import { type IdeThemeDef, setAddedThemes, type ThemeId } from '../themes.ts';
import { keepThemes } from './cache.ts';
import { loadIcons } from './fileicons.ts';
import { loadGrammars } from './grammars.ts';
import { type Installed, type Progress, sameId } from './model.ts';
import { loadSnippets } from './snippets.ts';
import { themeOfVsCode, type VsCodeTheme } from './vscodetheme.ts';

interface Extensions {
  list: readonly Installed[];
  /** The installs that go on, or that failed, by id in small letters. */
  installs: Readonly<Record<string, Progress>>;
  loaded: boolean;
}

export const useExtensions = create<Extensions>(() => ({ list: [], installs: {}, loaded: false }));

/** The most themes that Moss reads: a pack of themes has fewer than this. */
const MAX_THEMES = 120;

export const themeId = (ext: string, path: string): ThemeId => `ext:${ext.toLowerCase()}/${path}`;

async function readThemes(list: readonly Installed[]): Promise<IdeThemeDef[]> {
  const parts = list
    .filter((e) => e.enabled)
    .flatMap((e) => e.parts.themes.map((t) => ({ e, t })))
    .slice(0, MAX_THEMES);
  const themes = await Promise.all(
    parts.map(async ({ e, t }): Promise<IdeThemeDef | null> => {
      try {
        const raw = await kernel.call<VsCodeTheme>('ext.theme', { id: e.id, part: t.path });
        return themeOfVsCode(themeId(e.id, t.path), raw, e.name);
      } catch {
        return null;
      }
    }),
  );
  return themes.filter((t) => t !== null);
}

function putThemes(good: readonly IdeThemeDef[], list: readonly Installed[]): void {
  setAddedThemes(good);
  // An extension that is off keeps your choice of its theme. One that is removed does not.
  forgetThemes(
    (id) => id.startsWith('ext:') && !list.some((e) => id.startsWith(themeId(e.id, ''))),
  );
  const used = new Set<string>(IDES.map((d) => themeChoiceOf(d.id)));
  keepThemes(good.filter((t) => used.has(t.id)));
  // What draws with a theme reads it again.
  useMoss.setState((s) => ({ themes: { ...s.themes } }));
}

async function read(): Promise<void> {
  let list: Installed[];
  try {
    list = (await kernel.call<{ extensions: Installed[] }>('ext.list', {})).extensions;
  } catch {
    // The next event, or the next time online, reads it again.
    return;
  }
  const [themes] = await Promise.all([readThemes(list), loadIcons(list), loadSnippets(list)]);
  // In one step: the store never offers a theme that Moss does not know yet.
  putThemes(themes, list);
  loadGrammars(list);
  setKinds(list);
  useExtensions.setState({ list, loaded: true });
}

let running: Promise<void> | null = null;
let next: Promise<void> | null = null;

/**
 * Read the extensions and their parts. One read runs at a time, so an older and slower one never ends
 * last and puts back what was. A call during a read gets a new read after it.
 */
export function loadExtensions(): Promise<void> {
  if (running) {
    next ??= running.then(() => {
      next = null;
      return loadExtensions();
    });
    return next;
  }
  running = read().finally(() => {
    running = null;
  });
  return running;
}

/** Use a color theme of an extension in an IDE. */
export function chooseTheme(ide: string, id: ThemeId): void {
  setTheme(ide as Parameters<typeof setTheme>[0], id);
  void loadExtensions();
}

const wordsOf = (e: unknown): string => (e instanceof Error ? e.message : 'It did not work.');

function drop(id: string): void {
  useExtensions.setState((s) => {
    const installs = { ...s.installs };
    delete installs[id.toLowerCase()];
    return { installs };
  });
}

/** Forget a failed install, so its card is as before. */
export const forgetInstall = drop;

/** A "No" of yours, or a stop, is not an error to show. */
const quiet = (e: unknown): boolean =>
  e instanceof KernelCallError && (e.code === 'E_CONFIRM_DENIED' || e.code === 'E_CANCELLED');

async function install(
  call: string,
  args: Record<string, unknown>,
  id: string | null,
): Promise<Installed | null> {
  if (id)
    useExtensions.setState((s) => ({
      installs: {
        ...s.installs,
        [id.toLowerCase()]: { phase: 'download', bytes: 0, total: null, message: null },
      },
    }));
  try {
    const done = await kernel.call<Installed | null>(call, args, 20 * 60_000);
    if (id) drop(id);
    if (done) await loadExtensions();
    return done;
  } catch (e) {
    if (id && quiet(e)) drop(id);
    else if (id)
      useExtensions.setState((s) => ({
        installs: {
          ...s.installs,
          [id.toLowerCase()]: { phase: 'failed', bytes: 0, total: null, message: wordsOf(e) },
        },
      }));
    else if (!quiet(e)) toast(wordsOf(e), { tone: 'error' });
    return null;
  }
}

export const installExtension = (id: string) => install('ext.install', { id }, id);
export const installFile = () => install('ext.installFile', {}, null);
export const installLink = (url: string) => install('ext.installLink', { url }, null);

export function stopInstall(id: string): void {
  void kernel.call('ext.cancel', { id }).catch(() => {});
}

export async function removeExtension(id: string): Promise<void> {
  try {
    await kernel.call('ext.remove', { id });
  } catch (e) {
    toast(wordsOf(e), { tone: 'error' });
  }
  await loadExtensions();
}

export async function turnExtension(id: string, on: boolean): Promise<void> {
  try {
    await kernel.call('ext.enable', { id, on });
  } catch (e) {
    toast(wordsOf(e), { tone: 'error' });
  }
  await loadExtensions();
}

/** Let an extension that you have run its code. Enigma asks you in its own dialog. */
export async function allowCode(id: string): Promise<boolean> {
  try {
    await kernel.call('ext.allowCode', { id }, 10 * 60_000);
  } catch (e) {
    if (!quiet(e)) toast(wordsOf(e), { tone: 'error' });
    return false;
  }
  await loadExtensions();
  return true;
}

export const installedOf = (list: readonly Installed[], id: string): Installed | undefined =>
  list.find((e) => sameId(e.id, id));

let started = false;

/** Follow Enigma: the list at each "online", and its events. */
export function startExtensions(): void {
  if (started) return;
  started = true;
  kernel.onState((s) => {
    if (s === 'online') void loadExtensions();
  });
  if (kernel.state === 'online') void loadExtensions();
  kernel.onEvent((e) => {
    if (e.event === 'ext.changed') void loadExtensions();
    if (e.event !== 'ext.install') return;
    const { id, ...p } = e.data as unknown as Progress & { id: string };
    // "done" and "failed" come with the answer of the call; a page that did not ask ends here too.
    if (p.phase === 'done') drop(id);
    else if (p.phase !== 'failed')
      useExtensions.setState((s) => ({ installs: { ...s.installs, [id.toLowerCase()]: p } }));
  });
}
