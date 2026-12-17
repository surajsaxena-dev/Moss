/**
 * The keys of your extensions. An extension gets a key only when Moss and the editor did not use it, and
 * only with a modifier. The keys that every Mac app has (copy, save, close and more) are never theirs.
 */

/** The names of VS Code for the keys that have no letter. */
const NAMES: Readonly<Record<string, string>> = {
  ArrowLeft: 'left',
  ArrowRight: 'right',
  ArrowUp: 'up',
  ArrowDown: 'down',
  Enter: 'enter',
  Escape: 'escape',
  Space: 'space',
  Tab: 'tab',
  Backspace: 'backspace',
  Delete: 'delete',
  Home: 'home',
  End: 'end',
  PageUp: 'pageup',
  PageDown: 'pagedown',
  BracketLeft: '[',
  BracketRight: ']',
  Semicolon: ';',
  Quote: "'",
  Comma: ',',
  Period: '.',
  Slash: '/',
  Backslash: '\\',
  Backquote: '`',
  Minus: '-',
  Equal: '=',
};

const MAC = /^(shift\+)?cmd\+[acvxzqwshm]$/;

type Pressed = Pick<KeyboardEvent, 'code' | 'metaKey' | 'ctrlKey' | 'altKey' | 'shiftKey'>;

/** The name of a key that an extension may have ("shift+cmd+i"), or null. */
export function keyOf(e: Pressed): string | null {
  const key =
    /^Key([A-Z])$/.exec(e.code)?.[1]?.toLowerCase() ??
    /^Digit(\d)$/.exec(e.code)?.[1] ??
    (/^F\d+$/.test(e.code) ? e.code.toLowerCase() : NAMES[e.code]);
  if (!key) return null;
  const own = e.metaKey || e.ctrlKey || e.altKey;
  if (!own && !/^f\d+$/.test(key)) return null;
  const name = [
    e.ctrlKey && 'ctrl',
    e.altKey && 'alt',
    e.shiftKey && 'shift',
    e.metaKey && 'cmd',
    key,
  ]
    .filter(Boolean)
    .join('+');
  return MAC.test(name) ? null : name;
}

const SIGNS: Readonly<Record<string, string>> = {
  ctrl: '⌃',
  alt: '⌥',
  shift: '⇧',
  cmd: '⌘',
  left: '←',
  right: '→',
  up: '↑',
  down: '↓',
  enter: '↩',
  escape: 'esc',
  backspace: '⌫',
  tab: '⇥',
};

/** "shift+cmd+i" as a Mac shows it: "⇧⌘I". */
export function shownKey(name: string | undefined): string | undefined {
  return name
    ?.split(/\+(?=.)/)
    .map((p) => SIGNS[p] ?? p.toUpperCase())
    .join('');
}
