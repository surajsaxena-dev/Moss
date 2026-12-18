/**
 * The list of commands (Command-Shift-P), Go to File (Command-P), the list
 * of color themes of Moss, and Find Anything of Gusto. As in VS Code, a typed
 * ">" in Go to File changes to the commands, "#" to the symbols of the repo
 * (Command-T) and "@" to the symbols of the file in front (Shift-Command-O).
 *
 * The palette opens in one of three places:
 * - in the middle of Moss, as Spotlight does;
 * - from the capsule of Tide: the capsule grows down into the palette;
 * - at the caret (Strata, or the setting "Palette at the caret"): it opens
 *   under the line that you work on, with a pointer to the caret.
 *
 * A click on a folder in the capsule of Tide searches only in that folder.
 * Backspace in an empty field searches in the whole repo again.
 *
 * Find Anything (Shift Shift in Gusto) finds classes, files, symbols and
 * actions in one field, with a tab for each (Command-O, Shift-Command-O,
 * Option-Command-O, Shift-Command-A). The classes and the symbols come from
 * the index of the engine (`fs.symbols`, symbols.ts): no language server is
 * needed, and an answer takes a few milliseconds. Tab goes to the next tab.
 */

import { kernel } from '@engine';
import {
  Fragment,
  type RefObject,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { create } from 'zustand';
import { Wait } from '../ui/fx/index.ts';
import { Glyph } from '../ui/icons.tsx';
import { openFile, viewOf } from './docs.ts';
import { fuzzyFilter } from './fuzzy.ts';
import {
  CLASS_KINDS,
  EVERYWHERE_TABS,
  type EverywhereItem,
  type EverywhereTab,
  everywhereSections,
  type WorkspaceSymbolItem,
} from './gustomodel.ts';
import { restoreTheme, setTheme, themeChoiceOf, useMoss } from './moss.ts';
import { Paper } from './Paper.tsx';
import { useCode } from './store.ts';
import { findSymbols, mergeSymbols, warmSymbols } from './symbols.ts';
import { type ThemeId, themeDef, themesFor, threadTheme } from './themes.ts';

export interface Command {
  id: string;
  title: string;
  keys?: string;
  run(): void;
}

const files = new Map<string, { at: number; paths: string[] }>();
/** The lists on their way: two parts that ask at the same time share one call. */
const coming = new Map<string, Promise<string[]>>();

/** Forget the list of a repo: a part of Moss that made or removed a file reads it again. */
export function forgetFiles(repoId: string): void {
  files.delete(repoId);
}

/** The files of a repo, with a short cache. */
export function filesOf(repoId: string): Promise<string[]> {
  const cached = files.get(repoId);
  if (cached && Date.now() - cached.at < 30_000) return Promise.resolve(cached.paths);
  const now = coming.get(repoId);
  if (now) return now;
  const call = kernel
    .call<{ paths: string[] }>('fs.files', { repoId }, 40_000)
    .then((r) => {
      files.set(repoId, { at: Date.now(), paths: r.paths });
      return r.paths;
    })
    .finally(() => coming.delete(repoId));
  coming.set(repoId, call);
  return call;
}

/** The capsule of Tide: the palette grows out of it. */
let capsule: HTMLElement | null = null;
export function setPaletteCapsule(el: HTMLElement | null): void {
  capsule = el;
}

type Place =
  | { kind: 'center' }
  | { kind: 'capsule'; x: number; y: number; w: number }
  | { kind: 'caret'; x: number; y: number };

/** Where the palette opens, in the coordinates of the root of Moss. */
function placeOf(root: HTMLElement | null, atCaret: boolean): Place {
  const rr = root?.getBoundingClientRect();
  if (!rr) return { kind: 'center' };
  const s = useCode.getState();
  if (s.paletteFromCapsule && capsule?.isConnected) {
    const c = capsule.getBoundingClientRect();
    return { kind: 'capsule', x: c.left - rr.left, y: c.top - rr.top, w: c.width };
  }
  if (atCaret && s.active) {
    const v = viewOf(s.active);
    const head = v?.state.selection.main.head;
    const at = v && head !== undefined ? v.coordsAtPos(head) : null;
    if (at && at.bottom > rr.top && at.bottom < rr.bottom - 120) {
      return {
        kind: 'caret',
        x: Math.max(12, Math.min(at.left - rr.left - 28, rr.width - 492)),
        y: at.bottom - rr.top + 8,
      };
    }
  }
  return { kind: 'center' };
}

interface PaletteProps {
  repoId: string;
  /** The IDE in front: the theme list changes its theme. */
  ide: string;
  commands: Command[];
  /** Give the focus back to the app, so its keys work again. */
  onClosed(): void;
  /** The root of Moss: the palette places itself in it. */
  root: RefObject<HTMLElement | null>;
  /** The palette opens at the caret. */
  atCaret: boolean;
}

export function Palette(props: PaletteProps) {
  const mode = useCode((s) => s.palette);
  return mode === 'everywhere' ? <Everywhere {...props} /> : <ClassicPalette {...props} />;
}

/** The text that a mode of the palette starts with, as in VS Code. */
function startOf(mode: string | null): string {
  return mode === 'commands' ? '>' : mode === 'symbols' ? '#' : mode === 'outline' ? '@' : '';
}

/** The list of commands, Go to File, the symbols ("#" and "@") and the color themes. */
function ClassicPalette({ repoId, ide, commands, onClosed, root, atCaret }: PaletteProps) {
  const mode = useCode((s) => s.palette);
  const scope = useCode((s) => s.paletteScope);
  const [query, setQuery] = useState(startOf(mode));
  const [paths, setPaths] = useState<string[] | null>(null);
  const [index, setIndex] = useState(0);
  const [place, setPlace] = useState<Place>({ kind: 'center' });
  const input = useRef<HTMLInputElement | null>(null);
  const waiting = useRef(false);
  const isThemes = mode === 'themes';
  const isCommands = !isThemes && query.startsWith('>');
  const isSymbols = !isThemes && !isCommands && query.startsWith('#');
  const isOutline = !isThemes && !isCommands && query.startsWith('@');
  const isFiles = !isThemes && !isCommands && !isSymbols && !isOutline;
  const [symbols, setSymbols] = useState<WorkspaceSymbolItem[] | null>(null);
  const [symbolNote, setSymbolNote] = useState<string | null>(null);
  const seq = useRef(0);
  /** The file of "@": the file in front, when it is in this repo. */
  const outlinePath = useCode((s) => {
    const t = s.tabs.find((x) => x.id === s.active);
    return t && t.repoId === repoId ? t.path : null;
  });
  const desktop = useMoss((s) => s.desktop);
  /** The theme list of the IDE: Auto, its Dark and Pastel, then the named themes. */
  const themes = useMemo(
    () => [
      {
        id: 'auto',
        label: 'Auto',
        mode: desktop === 'dark' ? 'dark' : 'light',
        idea: 'Dark or Pastel.',
        swatch: threadTheme(ide, desktop),
      },
      ...themesFor(ide).map((id) => {
        const t = themeDef(id);
        return { id, label: t.label, mode: t.dark ? 'dark' : 'light', idea: t.idea, swatch: id };
      }),
    ],
    [ide, desktop],
  );

  useLayoutEffect(() => {
    if (mode) setPlace(placeOf(root.current, atCaret));
  }, [mode, root, atCaret]);

  useEffect(() => {
    setQuery(startOf(mode));
    // The list of themes starts at the theme of now, as in VS Code.
    setIndex(
      mode === 'themes' ? Math.max(0, ['auto', ...themesFor(ide)].indexOf(themeChoiceOf(ide))) : 0,
    );
    window.setTimeout(() => input.current?.focus(), 0);
  }, [mode, ide]);

  useEffect(() => {
    if (!mode || !isFiles || paths) return;
    filesOf(repoId).then(setPaths, () => setPaths([]));
  }, [mode, isFiles, paths, repoId]);

  // The index of the symbols builds while you type the first letters.
  useEffect(() => {
    if (mode && !isThemes) warmSymbols(repoId);
  }, [mode, isThemes, repoId]);

  // "#" and "@": one question to the engine a moment after the last key.
  const symbolQuery = isSymbols || isOutline ? query.slice(1) : null;
  useEffect(() => {
    const id = ++seq.current;
    if (symbolQuery === null) {
      setSymbols(null);
      setSymbolNote(null);
      return;
    }
    if (isOutline && !outlinePath) {
      setSymbols([]);
      setSymbolNote('Open a file first: "@" lists the symbols of the file in front.');
      return;
    }
    if (isSymbols && !symbolQuery.trim()) {
      setSymbols([]);
      setSymbolNote(
        'Type a name: a class, a function or a method. "Order.save" finds save in Order.',
      );
      return;
    }
    const timer = window.setTimeout(() => {
      findSymbols(
        repoId,
        symbolQuery,
        isOutline && outlinePath ? { path: outlinePath, max: 1000 } : { max: 80 },
      ).then(
        (r) => {
          if (id !== seq.current) return;
          setSymbols(r.symbols);
          setSymbolNote(null);
        },
        (e: unknown) => {
          if (id !== seq.current) return;
          setSymbols([]);
          setSymbolNote(`Moss could not read the symbols: ${(e as Error).message}`);
        },
      );
    }, 25);
    return () => window.clearTimeout(timer);
  }, [symbolQuery, isSymbols, isOutline, outlinePath, repoId]);

  const items = useMemo(() => {
    if (isThemes) {
      return fuzzyFilter(query, themes, (t) => t.label, 40).map((t) => ({
        key: t.id,
        command: null as Command | null,
        path: null as string | null,
        theme: t.id as string | null,
        swatch: t.swatch as ThemeId | null,
        symbol: null as WorkspaceSymbolItem | null,
        label: `${t.label} · ${t.mode}`,
        note: t.idea,
      }));
    }
    if (isCommands) {
      return fuzzyFilter(query.slice(1), commands, (c) => c.title, 40).map((c) => ({
        key: c.id,
        command: c,
        path: null as string | null,
        theme: null as string | null,
        swatch: null as ThemeId | null,
        symbol: null as WorkspaceSymbolItem | null,
        label: c.title,
        note: '',
      }));
    }
    if (isSymbols || isOutline) {
      // A folder of the capsule of Tide keeps the symbols of the repo in that folder.
      const list = (symbols ?? []).filter(
        (s) => isOutline || !scope || s.path.startsWith(`${scope}/`),
      );
      return list.map((s) => ({
        key: `${s.path}:${s.line}:${s.column}:${s.name}`,
        command: null as Command | null,
        path: null as string | null,
        theme: null as string | null,
        swatch: null as ThemeId | null,
        symbol: s as WorkspaceSymbolItem | null,
        label: s.name,
        note: '',
      }));
    }
    const all = paths ?? [];
    const inScope = scope ? all.filter((p) => p.startsWith(`${scope}/`)) : all;
    return fuzzyFilter(query, inScope, (p) => p, 50).map((p) => ({
      key: p,
      command: null as Command | null,
      path: p,
      theme: null as string | null,
      swatch: null as ThemeId | null,
      symbol: null as WorkspaceSymbolItem | null,
      label: p,
      note: '',
    }));
  }, [isThemes, themes, isCommands, isSymbols, isOutline, symbols, query, commands, paths, scope]);

  // The theme under the cursor shows at once; Escape takes it back.
  useEffect(() => {
    const id = isThemes ? items[index]?.theme : null;
    if (id) setTheme(ide, id, false);
  }, [isThemes, items, index, ide]);

  // A list of themes that goes with no choice (for example to the list of
  // commands, or with a change of the IDE) takes back its preview too.
  const chose = useRef(false);
  useEffect(() => {
    if (!isThemes) return;
    chose.current = false;
    return () => {
      if (!chose.current) restoreTheme(ide);
    };
  }, [isThemes, ide]);

  const shut = () =>
    useCode.setState({ palette: null, paletteScope: null, paletteFromCapsule: false });
  const close = () => {
    if (isThemes) restoreTheme(ide);
    shut();
    onClosed();
  };
  const choose = (i: number) => {
    const item = items[i];
    if (!item) return;
    shut();
    onClosed();
    if (item.theme) {
      chose.current = true;
      setTheme(ide, item.theme, true);
    } else if (item.command) item.command.run();
    else if (item.symbol)
      void openFile(repoId, item.symbol.path, item.symbol.line, item.symbol.column).then(onClosed);
    else if (item.path) void openFile(repoId, item.path).then(onClosed);
  };

  // biome-ignore lint/correctness/useExhaustiveDependencies: choose reads the newest items when the files come
  useEffect(() => {
    if (waiting.current && paths !== null) {
      waiting.current = false;
      choose(0);
    }
  }, [paths]);

  if (!mode) return null;

  const box =
    place.kind === 'capsule'
      ? { left: place.x - 6, top: place.y - 4, width: Math.max(460, place.w + 12) }
      : place.kind === 'caret'
        ? { left: place.x, top: place.y, width: 480 }
        : undefined;

  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: a click outside the palette closes it
    // biome-ignore lint/a11y/useKeyWithClickEvents: Escape closes it too
    <div
      className={`rumi-palette-back is-${place.kind}`}
      onClick={close}
      data-testid="code-palette"
    >
      {/* biome-ignore lint/a11y/noStaticElementInteractions: the palette keeps its own clicks */}
      {/* biome-ignore lint/a11y/useKeyWithClickEvents: the input has the keys */}
      <div
        className={`rumi-palette is-${place.kind}`}
        style={box}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="rumi-palette-field">
          <span className="rumi-palette-icon" aria-hidden>
            <Glyph
              name={isThemes ? 'sun' : isCommands ? 'command' : isFiles ? 'seek' : 'code'}
              size={16}
            />
          </span>
          {scope && (isFiles || isSymbols) ? (
            <span className="rumi-palette-scope" title="Backspace searches the whole repo">
              <Glyph name="folder" size={12} /> {scope.split('/').pop()}
            </span>
          ) : null}
          <input
            ref={input}
            className="rumi-palette-input"
            value={query}
            placeholder={
              isThemes
                ? 'A theme (Up and Down show it)'
                : isCommands
                  ? 'Type a command'
                  : isSymbols
                    ? 'A class, a function or a method'
                    : isOutline
                      ? 'A symbol of this file'
                      : commands.length > 0
                        ? 'Type a file name (">" commands, "#" symbols, "@" this file)'
                        : 'Type a file name ("#" symbols, "@" this file)'
            }
            onChange={(e) => {
              setQuery(e.target.value);
              setIndex(0);
            }}
            onKeyDown={(e) => {
              if (e.key === 'Escape') close();
              else if (e.key === 'Backspace' && query === '' && scope)
                useCode.setState({ paletteScope: null });
              else if (e.key === 'ArrowDown') {
                e.preventDefault();
                setIndex((i) => Math.min(items.length - 1, i + 1));
              } else if (e.key === 'ArrowUp') {
                e.preventDefault();
                setIndex((i) => Math.max(0, i - 1));
              } else if (e.key === 'Enter') {
                e.preventDefault();
                // Enter before the files came: open the best match when they come.
                if (isFiles && paths === null) waiting.current = true;
                else choose(index);
              }
            }}
            aria-label={
              isThemes
                ? 'Color theme'
                : isCommands
                  ? 'Command'
                  : isSymbols
                    ? 'Go to symbol'
                    : isOutline
                      ? 'Go to symbol in the file'
                      : 'Go to file'
            }
            data-testid="code-palette-input"
          />
          <kbd className="rumi-moss-kbd">esc</kbd>
        </div>
        <ul
          className="rumi-palette-list"
          aria-label={
            isThemes ? 'Color themes' : isCommands ? 'Commands' : isFiles ? 'Files' : 'Symbols'
          }
        >
          {isFiles && paths === null ? (
            <li className="rumi-palette-note">
              <Wait activity="reading">Reading the files of the repo…</Wait>
            </li>
          ) : null}
          {!isFiles && !isThemes && !isCommands && symbols === null ? (
            <li className="rumi-palette-note">
              <Wait activity="reading">Reading the symbols of the repo…</Wait>
            </li>
          ) : null}
          {symbolNote && !isFiles ? <li className="rumi-palette-note">{symbolNote}</li> : null}
          {items.length === 0 &&
          (isThemes ||
            isCommands ||
            (isFiles && paths !== null) ||
            (!isFiles && symbols !== null && !symbolNote)) ? (
            <li className="rumi-palette-note">No match.</li>
          ) : null}
          {items.map((item, i) => (
            <li key={item.key}>
              <button
                type="button"
                aria-current={i === index ? 'true' : undefined}
                className={`rumi-palette-item ${i === index ? 'is-active' : ''}`}
                onMouseEnter={() => setIndex(i)}
                onClick={() => choose(i)}
              >
                {item.theme ? (
                  <>
                    <span
                      className="rumi-palette-swatch"
                      style={{
                        background: item.swatch ? themeDef(item.swatch).editor.bg : undefined,
                      }}
                      aria-hidden
                    >
                      <i
                        style={{
                          background: item.swatch ? themeDef(item.swatch).chrome.accent : undefined,
                        }}
                      />
                    </span>
                    <span className="truncate" data-testid={`moss-theme-${item.theme}`}>
                      {item.label}
                    </span>
                    <span className="rumi-palette-path truncate">{item.note}</span>
                  </>
                ) : item.command ? (
                  <>
                    <span className="flex-1 truncate">{item.command.title}</span>
                    {item.command.keys ? (
                      <kbd className="rumi-moss-kbd">{item.command.keys}</kbd>
                    ) : null}
                  </>
                ) : item.symbol ? (
                  <SymbolRow symbol={item.symbol} withFile={isSymbols} />
                ) : (
                  <>
                    <Paper name={item.path ?? ''} />
                    <span className="truncate">{item.path?.split('/').pop()}</span>
                    <span className="rumi-palette-path truncate">{item.path}</span>
                  </>
                )}
              </button>
            </li>
          ))}
        </ul>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Find Anything (Gusto)

// Shift, Shift: two Shift keys in 400 ms with no other key between them (a
// Shift for a capital letter does not count). A listener of the window sees
// each key first, also the keys that the editor keeps.
let lastShift = 0;
let lastOther = 0;
if (typeof window !== 'undefined')
  window.addEventListener(
    'keydown',
    (e) => {
      if (e.key !== 'Shift') lastOther = Date.now();
    },
    true,
  );

/** True for the second of two Shift keys alone (Find Anything of Gusto). */
export function doubleShift(e: KeyboardEvent): boolean {
  if (e.key !== 'Shift' || e.repeat || e.metaKey || e.altKey || e.ctrlKey) return false;
  const now = Date.now();
  const twice = now - lastShift < 400 && lastOther < lastShift;
  lastShift = twice ? 0 : now;
  return twice;
}

/** The tab of Find Anything. */
const useEverywhere = create<{ tab: EverywhereTab }>(() => ({ tab: 'all' }));

/** Open Find Anything on a tab: Shift Shift, Command-O and the other keys of Gusto. */
export function openEverywhere(tab: EverywhereTab = 'all'): void {
  useEverywhere.setState({ tab });
  useCode.setState({ palette: 'everywhere', paletteScope: null, paletteFromCapsule: false });
}

const PLACEHOLDER: Record<EverywhereTab, string> = {
  all: 'Search classes, files, symbols and actions',
  classes: 'A class name (capitals find it too: OS for OrderService)',
  files: 'A file name (a slash searches the path)',
  symbols: 'A method, a field or a class',
  actions: 'An action',
};

/** The marks of the kinds of symbols (the numbers of the Language Server Protocol). */
const KIND_MARK: Record<number, string> = {
  2: 'M',
  3: 'N',
  5: 'C',
  10: 'E',
  11: 'I',
  23: 'R',
  6: 'm',
  9: 'c',
  12: 'ƒ',
  8: 'f',
  7: 'p',
  13: 'v',
  14: 'k',
  22: 'e',
};

const SECTION_EMPTY: Record<Exclude<EverywhereTab, 'all'>, string> = {
  classes: 'No class matches.',
  files: 'No file matches.',
  symbols: 'No symbol matches.',
  actions: 'No action matches.',
};

function Everywhere({ repoId, commands, onClosed }: PaletteProps) {
  const tab = useEverywhere((s) => s.tab);
  const recent = useCode((s) => s.recent);
  const [query, setQuery] = useState('');
  const [index, setIndex] = useState(0);
  const [files, setFiles] = useState<string[] | null>(null);
  const [symbols, setSymbols] = useState<WorkspaceSymbolItem[]>([]);
  const [symbolNote, setSymbolNote] = useState<string | null>(null);
  /** A question to the engine is on its way. */
  const [pending, setPending] = useState(false);
  /** ...and takes long enough to show that it searches. */
  const [asking, setAsking] = useState(false);
  const input = useRef<HTMLInputElement | null>(null);
  const list = useRef<HTMLDivElement | null>(null);
  const seq = useRef(0);

  useEffect(() => {
    window.setTimeout(() => input.current?.focus({ preventScroll: true }), 0);
  }, []);

  useEffect(() => {
    filesOf(repoId).then(setFiles, () => setFiles([]));
    warmSymbols(repoId);
  }, [repoId]);

  // The classes and the symbols: one question to the index of the engine a
  // moment after the last key, the classes apart so many methods never hide
  // them. An empty field asks nothing.
  const wantSymbols = tab !== 'files' && tab !== 'actions';
  useEffect(() => {
    const q = query.trim();
    const id = ++seq.current;
    setAsking(false);
    if (!q || !wantSymbols) {
      setSymbols([]);
      setSymbolNote(null);
      setPending(false);
      return;
    }
    setPending(true);
    let slow = 0;
    const timer = window.setTimeout(async () => {
      slow = window.setTimeout(() => id === seq.current && setAsking(true), 150);
      try {
        const [classes, all] = await Promise.all([
          tab === 'symbols' ? null : findSymbols(repoId, q, { kinds: [...CLASS_KINDS], max: 60 }),
          tab === 'classes' ? null : findSymbols(repoId, q, { max: 120 }),
        ]);
        if (id !== seq.current) return;
        setSymbols(mergeSymbols(classes?.symbols ?? [], all?.symbols ?? []));
        setSymbolNote(null);
      } catch (e) {
        if (id !== seq.current) return;
        setSymbols([]);
        setSymbolNote(`Moss could not read the symbols: ${(e as Error).message}`);
      } finally {
        window.clearTimeout(slow);
        if (id === seq.current) {
          setPending(false);
          setAsking(false);
        }
      }
    }, 30);
    return () => {
      window.clearTimeout(timer);
      window.clearTimeout(slow);
    };
  }, [query, wantSymbols, tab, repoId]);

  // The open files of the repo come first.
  const ordered = useMemo(() => {
    const open = recent
      .filter((id) => id.startsWith(`${repoId}:`))
      .map((id) => id.slice(repoId.length + 1));
    return [...new Set([...open, ...(files ?? [])])];
  }, [recent, files, repoId]);

  const sections = useMemo(
    () =>
      everywhereSections(tab, query, {
        symbols,
        files: ordered,
        actions: commands.map((c) => ({
          id: c.id,
          title: c.title,
          ...(c.keys ? { keys: c.keys } : {}),
        })),
      }),
    [tab, query, symbols, ordered, commands],
  );
  const flat = useMemo(() => sections.flatMap((s) => s.items), [sections]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: a new query or tab starts at the top
  useEffect(() => setIndex(0), [query, tab]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: the active row comes into view when it changes
  useEffect(() => {
    list.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest' });
  }, [index, flat]);

  const shut = () =>
    useCode.setState({ palette: null, paletteScope: null, paletteFromCapsule: false });
  const close = () => {
    shut();
    onClosed();
  };
  const choose = (item: EverywhereItem | undefined) => {
    if (!item) return;
    shut();
    if (item.kind === 'action') {
      commands.find((c) => c.id === item.id)?.run();
      // An action can open the palette again (for example the color themes): it keeps the focus.
      if (!useCode.getState().palette) onClosed();
      return;
    }
    onClosed();
    if (item.kind === 'file') void openFile(repoId, item.path).then(onClosed);
    else
      void openFile(repoId, item.symbol.path, item.symbol.line, item.symbol.column).then(onClosed);
  };
  const step = (d: number) => {
    const at = EVERYWHERE_TABS.findIndex((t) => t.id === tab);
    const next = EVERYWHERE_TABS[(at + d + EVERYWHERE_TABS.length) % EVERYWHERE_TABS.length];
    if (next) useEverywhere.setState({ tab: next.id });
  };

  let n = -1;
  const hint =
    !query.trim() && tab === 'all'
      ? 'Type a name: Gusto finds the classes, the files, the symbols and the actions.'
      : null;
  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: a click outside the palette closes it
    // biome-ignore lint/a11y/useKeyWithClickEvents: Escape closes it too
    <div className="rumi-palette-back is-center" onClick={close} data-testid="code-palette">
      {/* biome-ignore lint/a11y/noStaticElementInteractions: the palette keeps its own clicks */}
      {/* biome-ignore lint/a11y/useKeyWithClickEvents: the input has the keys */}
      <div
        className="rumi-palette is-center gusto-ew"
        onClick={(e) => e.stopPropagation()}
        data-testid="everywhere"
      >
        <div className="rumi-palette-field">
          <span className="rumi-palette-icon" aria-hidden>
            <Glyph name="seek" size={16} />
          </span>
          <input
            ref={input}
            className="rumi-palette-input"
            value={query}
            placeholder={PLACEHOLDER[tab]}
            role="combobox"
            aria-expanded="true"
            aria-controls="gusto-ew-list"
            aria-activedescendant={flat[index] ? `gusto-ew-${index}` : undefined}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Escape') close();
              else if (e.key === 'ArrowDown') {
                e.preventDefault();
                setIndex((i) => Math.min(flat.length - 1, i + 1));
              } else if (e.key === 'ArrowUp') {
                e.preventDefault();
                setIndex((i) => Math.max(0, i - 1));
              } else if (e.key === 'Enter') {
                e.preventDefault();
                choose(flat[index]);
              } else if (e.key === 'Tab') {
                e.preventDefault();
                step(e.shiftKey ? -1 : 1);
              }
            }}
            aria-label="Find Anything"
            data-testid="code-palette-input"
          />
          {asking ? (
            <span className="gusto-ew-asking">
              <Wait activity="reading">Searching…</Wait>
            </span>
          ) : null}
          <kbd className="rumi-moss-kbd">esc</kbd>
        </div>
        <div className="rumi-seg gusto-ew-tabs" role="tablist" aria-label="Where to search">
          {EVERYWHERE_TABS.map((t) => (
            <button
              key={t.id}
              type="button"
              role="tab"
              aria-selected={t.id === tab}
              tabIndex={-1}
              onClick={() => {
                useEverywhere.setState({ tab: t.id });
                input.current?.focus({ preventScroll: true });
              }}
              title={`${t.title} (${t.keys})`}
              data-testid={`everywhere-tab-${t.id}`}
            >
              {t.title}
              <span className="gusto-ew-key" aria-hidden>
                {t.keys}
              </span>
            </button>
          ))}
        </div>
        <div
          ref={list}
          id="gusto-ew-list"
          className="rumi-palette-list gusto-ew-list"
          role="listbox"
          aria-label="Results"
        >
          {hint ? <p className="rumi-palette-note">{hint}</p> : null}
          {sections.map((sec) => (
            <Fragment key={sec.id}>
              {tab === 'all' ? (
                <div className="gusto-ew-head" role="presentation">
                  <span>{sec.title}</span>
                  {sec.more ? (
                    <button
                      type="button"
                      tabIndex={-1}
                      onClick={() => {
                        useEverywhere.setState({ tab: sec.id });
                        input.current?.focus({ preventScroll: true });
                      }}
                    >
                      More {sec.title.toLowerCase()}
                    </button>
                  ) : null}
                </div>
              ) : null}
              {tab !== 'all' && sec.items.length === 0 ? (
                <p className="rumi-palette-note">
                  {(sec.id === 'classes' || sec.id === 'symbols') && symbolNote ? (
                    symbolNote
                  ) : (sec.id === 'classes' || sec.id === 'symbols') && !query.trim() ? (
                    'Type a name: a class, a function or a method. "Order.save" finds save in Order.'
                  ) : sec.id === 'files' && files === null ? (
                    <Wait activity="reading">Reading the files of the repo…</Wait>
                  ) : asking && sec.id !== 'files' && sec.id !== 'actions' ? (
                    <Wait activity="reading">Searching…</Wait>
                  ) : pending && sec.id !== 'files' && sec.id !== 'actions' ? (
                    '\u00a0'
                  ) : (
                    SECTION_EMPTY[sec.id]
                  )}
                </p>
              ) : null}
              {sec.items.map((item) => {
                n++;
                const i = n;
                return (
                  <div key={item.key} role="presentation">
                    <button
                      type="button"
                      id={`gusto-ew-${i}`}
                      role="option"
                      tabIndex={-1}
                      aria-selected={i === index}
                      className={`rumi-palette-item gusto-ew-item ${i === index ? 'is-active' : ''}`}
                      onMouseMove={() => i !== index && setIndex(i)}
                      onClick={() => choose(item)}
                      data-testid={`everywhere-item-${i}`}
                    >
                      <EverywhereRow item={item} />
                    </button>
                  </div>
                );
              })}
            </Fragment>
          ))}
          {tab === 'all' && query.trim() && flat.length === 0 && !pending ? (
            <p className="rumi-palette-note">{symbolNote ?? 'No match.'}</p>
          ) : null}
        </div>
        <footer className="gusto-ew-foot">
          <span>
            <kbd className="rumi-moss-kbd">↑↓</kbd> choose
          </span>
          <span>
            <kbd className="rumi-moss-kbd">↩</kbd> open
          </span>
          <span>
            <kbd className="rumi-moss-kbd">⇥</kbd> next tab
          </span>
        </footer>
      </div>
    </div>
  );
}

function EverywhereRow({ item }: { item: EverywhereItem }) {
  if (item.kind === 'file') {
    const name = item.path.slice(item.path.lastIndexOf('/') + 1);
    return (
      <>
        <Paper name={name} />
        <span className="truncate">{name}</span>
        <span className="rumi-palette-path truncate">{item.path}</span>
      </>
    );
  }
  if (item.kind === 'action')
    return (
      <>
        <span className="gusto-ew-mark is-action" aria-hidden>
          <Glyph name="command" size={11} />
        </span>
        <span className="flex-1 truncate">{item.title}</span>
        {item.keys ? <kbd className="rumi-moss-kbd">{item.keys}</kbd> : null}
      </>
    );
  return <SymbolRow symbol={item.symbol} withFile />;
}

/** A symbol in a list: its kind, its name, its container and its file and line. */
function SymbolRow({ symbol: s, withFile }: { symbol: WorkspaceSymbolItem; withFile: boolean }) {
  return (
    <>
      <span className={`gusto-ew-mark is-k${s.kind}`} aria-hidden>
        {KIND_MARK[s.kind] ?? '·'}
      </span>
      <span className="truncate">{s.name}</span>
      <span className="rumi-palette-path truncate" title={`${s.path}:${s.line}`}>
        {s.container ? `${s.container} · ` : ''}
        {withFile ? `${s.path.slice(s.path.lastIndexOf('/') + 1)}:${s.line}` : `line ${s.line}`}
      </span>
    </>
  );
}
