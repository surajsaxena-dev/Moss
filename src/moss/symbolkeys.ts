/**
 * The keys of the actions on a symbol, and their commands: rename, go to
 * implementation, go to type definition, callers and callees, and signature
 * help. The keys follow the keymap of the IDE: the Java IDE keeps the keys
 * of its kind (⌥⌘B, ⌃⇧B, ⌃⌥H, ⌘P and ⇧F6), the others the keys of the code
 * editor (⌘F12, ⇧⌥H and ⇧⌘Space). F2 renames in all IDEs.
 */
import { type Extension, Prec } from '@codemirror/state';
import { keymap } from '@codemirror/view';
import { openCalls } from './calls.tsx';
import { ideDef, type Keymap } from './ides.ts';
import { goTo } from './navigate.tsx';
import { openRename } from './rename.tsx';
import { showSignature } from './signature.ts';
import { type CodeTab, useCode } from './store.ts';

function keymapIs(k: Keymap): boolean {
  return ideDef(useCode.getState().ide).keymap === k;
}

/** The keys of the actions on a symbol, for a file. */
export function symbolKeys(tab: CodeTab): Extension[] {
  const id = tab.id;
  const when = (k: Keymap, run: () => void) => () => {
    if (!keymapIs(k)) return false;
    run();
    return true;
  };
  const always = (run: () => void) => () => {
    run();
    return true;
  };
  const other = (k: Keymap, run: () => void) => () => {
    if (keymapIs(k)) return false;
    run();
    return true;
  };
  return [
    Prec.high(
      keymap.of([
        { key: 'F2', run: always(() => void openRename(id)) },
        { key: 'Shift-F6', run: when('intellij', () => void openRename(id)) },
        { key: 'Mod-F12', run: other('intellij', () => void goTo(id, 'implementation')) },
        { key: 'Mod-Alt-b', run: when('intellij', () => void goTo(id, 'implementation')) },
        { key: 'Ctrl-Shift-b', run: when('intellij', () => void goTo(id, 'typeDefinition')) },
        { key: 'Shift-Alt-h', run: other('intellij', () => void openCalls(id)) },
        { key: 'Ctrl-Alt-h', run: when('intellij', () => void openCalls(id)) },
        {
          key: 'Mod-Shift-Space',
          run: (view) => {
            showSignature(view);
            return true;
          },
        },
        {
          key: 'Mod-p',
          run: (view) => {
            if (!keymapIs('intellij')) return false;
            showSignature(view);
            return true;
          },
        },
      ]),
    ),
  ];
}
