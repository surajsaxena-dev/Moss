/**
 * The Moss menu: the mark of Moss and the name of the IDE in front. It opens
 * Moss Home, another IDE, or the VS Code of this computer. Each IDE shows it
 * at the start of its top bar.
 */
import { useEffect, useRef, useState } from 'react';
import { AppLogo } from '../ui/AppLogo.tsx';
import { Glyph } from '../ui/icons.tsx';
import { IDES, ideDef, isIde } from './ides.ts';
import { openRoom, type Room, useMoss } from './moss.ts';
// Settings: every choice of Moss on one sheet (settings/).
import { closeSettings, openSettings } from './settings/state.ts';
import { openStart } from './start/actions.ts';

export function MossMenu({ compact = false }: { compact?: boolean }) {
  const room = useMoss((s) => s.room);
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement | null>(null);
  const button = useRef<HTMLButtonElement | null>(null);
  const name = isIde(room) ? ideDef(room).name : room === 'vscode' ? 'Your VS Code' : 'Moss';

  // A click outside the menu or Escape closes it.
  useEffect(() => {
    if (!open) return;
    const down = (e: PointerEvent) => {
      if (!box.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener('pointerdown', down, true);
    window.setTimeout(() => box.current?.querySelector<HTMLElement>('[role^="menuitem"]')?.focus());
    return () => document.removeEventListener('pointerdown', down, true);
  }, [open]);

  const go = (r: Room) => {
    setOpen(false);
    closeSettings();
    openRoom(r);
  };

  const onKey = (e: React.KeyboardEvent) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      setOpen(false);
      button.current?.focus();
      return;
    }
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
    e.preventDefault();
    const items = [...(box.current?.querySelectorAll<HTMLElement>('[role^="menuitem"]') ?? [])];
    const at = items.indexOf(document.activeElement as HTMLElement);
    const next = (at + (e.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length;
    items[next]?.focus();
  };

  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: the keys move between the items of the menu
    <div ref={box} className="rumi-moss-menu" onKeyDown={onKey}>
      <button
        ref={button}
        type="button"
        className={`rumi-moss-menu-button ${compact ? 'is-compact' : ''}`}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={`Moss: ${name}. Change the IDE`}
        title="Moss: change the IDE"
        onClick={() => setOpen((o) => !o)}
        data-testid="moss-menu"
      >
        <AppLogo app="moss" size={compact ? 20 : 16} />
        {compact ? null : <span className="rumi-moss-menu-name">{name}</span>}
        {compact ? null : <Glyph name="chevron-down" size={10} />}
      </button>
      {open ? (
        <div className="rumi-moss-menu-list" role="menu" aria-label="Moss">
          <p className="rumi-moss-menu-head">Moss</p>
          <button
            type="button"
            role="menuitemradio"
            aria-checked={room === 'home'}
            onClick={() => go('home')}
            data-testid="moss-menu-home"
          >
            <Glyph name="index" size={13} />
            <span className="flex-1">Moss Home</span>
          </button>
          <button
            type="button"
            role="menuitem"
            onClick={() => {
              setOpen(false);
              openStart();
            }}
            data-testid="moss-menu-start"
          >
            <Glyph name="folder" size={13} />
            <span className="flex-1">Open another project…</span>
          </button>
          {/* Settings: every choice of Moss on one sheet. */}
          <button
            type="button"
            role="menuitem"
            onClick={() => {
              setOpen(false);
              openSettings();
            }}
            data-testid="moss-menu-settings"
          >
            <Glyph name="settings" size={13} />
            <span className="flex-1">Settings…</span>
            <kbd className="rumi-moss-kbd">⌘,</kbd>
          </button>
          <hr className="rumi-moss-menu-sep" />
          {IDES.map((d) => (
            <button
              key={d.id}
              type="button"
              role="menuitemradio"
              aria-checked={room === d.id}
              onClick={() => go(d.id)}
              data-testid={`moss-menu-${d.id}`}
            >
              <span className="rumi-moss-dot" style={{ background: d.accent }} aria-hidden />
              <span className="flex-1">{d.name}</span>
              <span className="rumi-moss-menu-note">{d.way}</span>
            </button>
          ))}
          <hr className="rumi-moss-menu-sep" />
          <button
            type="button"
            role="menuitemradio"
            aria-checked={room === 'vscode'}
            onClick={() => go('vscode')}
            data-testid="moss-menu-vscode"
          >
            <Glyph name="code" size={13} />
            <span className="flex-1">Your VS Code</span>
            <span className="rumi-moss-menu-note">on this computer</span>
          </button>
        </div>
      ) : null}
    </div>
  );
}
