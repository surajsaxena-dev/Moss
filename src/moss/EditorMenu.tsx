/**
 * The menu of the editor: Save, Format, Blame, History and Split. They left the status bar. Each has
 * the command and the key of the palette ("File: Save", "Git: Blame On or Off", "Git: Drag Through the
 * History of the File").
 *
 * A look puts the button where it has room: at the end of the tools of the tabs (Threadwork), or in
 * the corner of the editor group (the other looks).
 */
import { useCallback, useRef, useState } from 'react';
import { useAccess } from '../kernel/access.ts';
import { Glyph } from '../ui/icons.tsx';
import { Pop } from './bar/Pop.tsx';
import { format, save } from './docs.ts';
import { groupsOf, type IdeDef } from './ides.ts';
import { toggleScrub, useScrub } from './Scrubber.tsx';
import { type CodeTab, moveTab, unsplit, useCode } from './store.ts';

export function EditorMenu({
  tab,
  def,
  floating = false,
}: {
  tab: CodeTab;
  def: IdeDef;
  /** In the corner of an editor group, over its first line. */
  floating?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const button = useRef<HTMLButtonElement | null>(null);
  const close = useCallback(() => setOpen(false), []);
  const writable = useAccess((s) => s.repos[tab.repoId]?.write === true);
  const blame = useCode((s) => s.blame);
  const split = useCode((s) => s.split);
  const scrub = useScrub((s) => s.tabId) === tab.id;
  const two = groupsOf(def.id) === 2;
  const run = (fn: () => void) => () => {
    setOpen(false);
    fn();
  };
  const formatKey = def.keymap === 'intellij' ? '⌥⌘L' : '⇧⌥F';
  return (
    <span className={`moss-editor-menu ${floating ? 'is-floating' : ''}`}>
      <button
        ref={button}
        type="button"
        className="moss-editor-menu-button"
        aria-label="Editor menu"
        aria-haspopup="menu"
        aria-expanded={open}
        title="Editor menu"
        onClick={() => setOpen((o) => !o)}
        data-testid="moss-editor-menu"
      >
        <Glyph name="more" size={15} />
      </button>
      <Pop
        anchor={button}
        open={open}
        onClose={close}
        role="menu"
        menu
        align="end"
        label="Editor"
        className="moss-editor-pop"
        testId="moss-editor-pop"
      >
        <button
          type="button"
          role="menuitem"
          className="moss-pop-item"
          disabled={!writable || tab.saving}
          onClick={run(() => void save(tab.id))}
          data-testid="code-save"
        >
          <Glyph name="save" size={13} />
          <span>Save</span>
          <kbd>⌘S</kbd>
        </button>
        <button
          type="button"
          role="menuitem"
          className="moss-pop-item"
          disabled={!writable}
          onClick={run(() => void format(tab.id))}
          data-testid="code-format"
        >
          <Glyph name="format" size={13} />
          <span>Format the document</span>
          <kbd>{formatKey}</kbd>
        </button>
        <hr className="moss-pop-sep" />
        <button
          type="button"
          role="menuitemcheckbox"
          aria-checked={blame}
          className="moss-pop-item"
          onClick={run(() => useCode.setState((s) => ({ blame: !s.blame })))}
          data-testid="code-blame"
        >
          <Glyph name="commit" size={13} />
          <span>Blame: the last commit of each line</span>
          {blame ? <Glyph name="check" size={12} /> : null}
        </button>
        <button
          type="button"
          role="menuitemcheckbox"
          aria-checked={scrub}
          className="moss-pop-item"
          onClick={run(() => toggleScrub(tab.id))}
          data-testid="moss-history"
        >
          <Glyph name="history" size={13} />
          <span>History: drag through the file</span>
          {scrub ? <Glyph name="check" size={12} /> : null}
        </button>
        {two ? (
          <>
            <hr className="moss-pop-sep" />
            <button
              type="button"
              role="menuitem"
              className="moss-pop-item"
              onClick={run(() => {
                if (split) unsplit();
                else moveTab(tab.id, 1);
              })}
              data-testid="moss-split-menu"
            >
              <Glyph name="split" size={13} />
              <span>{split ? 'Join the editor groups' : 'Split the editor'}</span>
              <kbd>⌘\</kbd>
            </button>
          </>
        ) : null}
      </Pop>
    </span>
  );
}
