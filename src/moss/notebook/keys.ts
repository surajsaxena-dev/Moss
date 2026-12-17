/**
 * The keys of Zeal (the notebook IDE of Moss), as Jupyter has them on a Mac.
 * A notebook has two modes. In edit mode the keys go to the editor of a
 * cell. In command mode a key acts on the cells.
 *
 * - Some commands need two presses of one key: D,D deletes, I,I interrupts
 *   and 0,0 restarts. The answer gives the pending key. The caller keeps it,
 *   gives it back with the next key, and clears it after one second.
 * - Jupyter has no standard key to move cells. Zeal uses ⌥↑ and ⌥↓.
 * - ⌘ and ⌃ do the same thing, so the keys also work on other systems.
 *
 * The functions are pure, so the tests can check them with no browser.
 */

export type NbCommand =
  | 'run'
  | 'runNext'
  | 'runInsert'
  | 'insertAbove'
  | 'insertBelow'
  | 'delete'
  | 'undoDelete'
  | 'toCode'
  | 'toMarkdown'
  | 'toRaw'
  | 'merge'
  | 'mergeAbove'
  | 'split'
  | 'copy'
  | 'cut'
  | 'paste'
  | 'pasteAbove'
  | 'moveUp'
  | 'moveDown'
  | 'focusUp'
  | 'focusDown'
  | 'extendUp'
  | 'extendDown'
  | 'selectAll'
  | 'edit'
  | 'command'
  | 'toggleOutput'
  | 'toggleLineNumbers'
  | 'interrupt'
  | 'restart'
  | 'save'
  | 'find'
  | 'help';

/** A key press. `key` is the value of KeyboardEvent.key. */
export interface KeyInput {
  key: string;
  shift: boolean;
  alt: boolean;
  meta: boolean;
  ctrl: boolean;
}

export type NbMode = 'command' | 'edit';

/** A modifier key alone does not count as a key: it keeps a pending key. */
const MODIFIERS = new Set(['Shift', 'Meta', 'Alt', 'AltGraph', 'Control', 'CapsLock', 'Fn', 'OS']);

/** The commands of a key that you press two times. */
const PAIRS: Record<string, NbCommand> = { d: 'delete', i: 'interrupt', '0': 'restart' };

/** The commands of plain keys in command mode. */
const PLAIN: Record<string, NbCommand> = {
  Enter: 'edit',
  a: 'insertAbove',
  b: 'insertBelow',
  z: 'undoDelete',
  y: 'toCode',
  m: 'toMarkdown',
  r: 'toRaw',
  c: 'copy',
  x: 'cut',
  v: 'paste',
  ArrowUp: 'focusUp',
  k: 'focusUp',
  ArrowDown: 'focusDown',
  j: 'focusDown',
  o: 'toggleOutput',
  l: 'toggleLineNumbers',
  f: 'find',
  h: 'help',
};

/** The commands of keys with Shift in command mode. */
const SHIFTED: Record<string, NbCommand> = {
  m: 'merge',
  v: 'pasteAbove',
  ArrowUp: 'extendUp',
  k: 'extendUp',
  ArrowDown: 'extendDown',
  j: 'extendDown',
};

/** The commands of keys with ⌘ (or ⌃) in command mode. */
const ACCEL: Record<string, NbCommand> = { a: 'selectAll', c: 'copy', x: 'cut', v: 'paste' };

/** The commands of keys with ⌥ in command mode (Jupyter has no standard key to move cells). */
const ALT: Record<string, NbCommand> = { ArrowUp: 'moveUp', ArrowDown: 'moveDown' };

const own = (table: Record<string, NbCommand>, key: string): NbCommand | null =>
  Object.hasOwn(table, key) ? (table[key] as NbCommand) : null;

/** The keys of both modes: run and save. */
function bothModes(input: KeyInput, key: string): NbCommand | null {
  const { shift, alt, meta, ctrl } = input;
  const accel = meta || ctrl;
  if (key === 'Enter') {
    if (shift && !alt && !accel) return 'runNext';
    if (accel && !shift && !alt) return 'run';
    if (alt && !shift && !accel) return 'runInsert';
    return null;
  }
  if (key === 's' && accel && !shift && !alt) return 'save';
  return null;
}

function editMode(input: KeyInput, key: string): NbCommand | null {
  const { shift, alt, meta, ctrl } = input;
  if (key === 'Escape' && !shift && !alt && !meta && !ctrl) return 'command';
  if (key === 'm' && ctrl && !shift && !alt && !meta) return 'command';
  // With Shift, the minus key gives "_" on most keyboards.
  if ((key === '-' || key === '_') && ctrl && shift && !alt && !meta) return 'split';
  return null;
}

function commandMode(input: KeyInput, key: string): NbCommand | null {
  const { shift, alt, meta, ctrl } = input;
  if (meta || ctrl) return shift || alt ? null : own(ACCEL, key);
  if (alt) return shift ? null : own(ALT, key);
  if (shift) return own(SHIFTED, key);
  return own(PLAIN, key);
}

/**
 * The command of a key press, and the new pending key. A second key that
 * does not complete a pair clears the pending key and acts as a single key.
 */
export function commandKey(
  input: KeyInput,
  mode: NbMode,
  pending: string | null,
): { command: NbCommand | null; pending: string | null } {
  if (MODIFIERS.has(input.key))
    return { command: null, pending: mode === 'command' ? pending : null };
  // A letter key can come in uppercase (Shift or Caps Lock): the flags tell the difference.
  const key = input.key.length === 1 ? input.key.toLowerCase() : input.key;
  const both = bothModes(input, key);
  if (both) return { command: both, pending: null };
  if (mode === 'edit') return { command: editMode(input, key), pending: null };
  const plain = !input.shift && !input.alt && !input.meta && !input.ctrl;
  if (plain && Object.hasOwn(PAIRS, key)) {
    if (pending === key) return { command: PAIRS[key] as NbCommand, pending: null };
    return { command: null, pending: key };
  }
  return { command: commandMode(input, key), pending: null };
}

/** The keys for the help sheet. */
export const KEY_HELP: Array<{ keys: string; text: string; mode: 'command' | 'edit' | 'both' }> = [
  { keys: '⇧↩', text: 'Run the cell and select the cell below', mode: 'both' },
  { keys: '⌘↩', text: 'Run the selected cells', mode: 'both' },
  { keys: '⌥↩', text: 'Run the cell and insert a cell below', mode: 'both' },
  { keys: '⌘S', text: 'Save the notebook', mode: 'both' },
  { keys: '⇧⌘P', text: 'Find a command', mode: 'both' },
  { keys: '⎋', text: 'Go to command mode (also ⌃M)', mode: 'edit' },
  { keys: '⌃⇧-', text: 'Split the cell at the cursor', mode: 'edit' },
  { keys: '↩', text: 'Edit the cell', mode: 'command' },
  { keys: 'A', text: 'Insert a cell above', mode: 'command' },
  { keys: 'B', text: 'Insert a cell below', mode: 'command' },
  { keys: 'D, D', text: 'Delete the selected cells', mode: 'command' },
  { keys: 'Z', text: 'Undo the last delete', mode: 'command' },
  { keys: 'Y', text: 'Change to code', mode: 'command' },
  { keys: 'M', text: 'Change to Markdown', mode: 'command' },
  { keys: 'R', text: 'Change to raw', mode: 'command' },
  {
    keys: '⇧M',
    text: 'Merge the selected cells, or the cell with the cell below',
    mode: 'command',
  },
  { keys: 'C', text: 'Copy the selected cells (also ⌘C)', mode: 'command' },
  { keys: 'X', text: 'Cut the selected cells (also ⌘X)', mode: 'command' },
  { keys: 'V', text: 'Paste below (also ⌘V)', mode: 'command' },
  { keys: '⇧V', text: 'Paste above', mode: 'command' },
  { keys: '↑ or K', text: 'Select the cell above', mode: 'command' },
  { keys: '↓ or J', text: 'Select the cell below', mode: 'command' },
  { keys: '⇧↑ or ⇧K', text: 'Add the cell above to the selection', mode: 'command' },
  { keys: '⇧↓ or ⇧J', text: 'Add the cell below to the selection', mode: 'command' },
  { keys: '⌥↑', text: 'Move the selected cells up', mode: 'command' },
  { keys: '⌥↓', text: 'Move the selected cells down', mode: 'command' },
  { keys: '⌘A', text: 'Select all cells', mode: 'command' },
  { keys: 'O', text: 'Show or hide the output', mode: 'command' },
  { keys: 'L', text: 'Show or hide the line numbers', mode: 'command' },
  { keys: 'I, I', text: 'Interrupt the kernel', mode: 'command' },
  { keys: '0, 0', text: 'Restart the kernel', mode: 'command' },
  { keys: 'F', text: 'Find and replace', mode: 'command' },
  { keys: 'H', text: 'Show the keys', mode: 'command' },
];
