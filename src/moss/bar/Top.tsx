/**
 * The top bar of Moss, the same in every IDE and every look. It keeps only:
 *
 * - room for the window buttons of the Mac (Moss.app overlays them at the start of the bar);
 * - the Moss mark, which opens Moss Home;
 * - the repo: its name, and a quiet chip for its branch and the number of changes (the chip opens the
 *   Git sheet). The name opens a popover with the other repos, "Open another project…", the consents
 *   of the repo (changes and terminals) and the hosts that you allowed;
 * - one IDE pill with a chevron, which opens the switcher of the IDEs and the other rooms;
 * - the Search button: Go to File, and the commands of the palette.
 *
 * An empty part of the bar moves the window (data-window-drag).
 */
import { useCallback, useRef, useState } from 'react';
import { useAccess } from '../../kernel/access.ts';
import { useWorld } from '../../kernel/world.ts';
import { AppLogo } from '../../ui/AppLogo.tsx';
import { BarGlyph, Glyph } from '../../ui/icons.tsx';
import { DebugCapsule } from '../DebugCapsule.tsx';
import { BranchChip } from '../git/BranchChip.tsx';
import { chipOf } from '../git/model.ts';
import { openGit, useRepoGit } from '../git/store.ts';
import { IDES, type IdeDef } from '../ides.ts';
import { openRoom, type Room } from '../moss.ts';
import { openEverywhere } from '../Palette.tsx';
import { HostsChip } from '../pulse/Hosts.tsx';
import { openSwitcher } from '../Switcher.tsx';
import { closeSettings } from '../settings/state.ts';
import { openStart } from '../start/actions.ts';
import { useCode } from '../store.ts';
import { AccessSwitches } from './Access.tsx';
import { searchKey } from './model.ts';
import { Pop } from './Pop.tsx';

/** The name of a room for the pill. */
function roomName(room: Room): string {
  const ide = IDES.find((d) => d.id === room);
  if (ide) return ide.name;
  if (room === 'vscode') return 'Your VS Code';
  if (room === 'pulse') return 'Pulse';
  return 'Home';
}

/** The repo chip: the repo, its branch and its changes. A click opens its popover. */
function RepoChip({ repoId }: { repoId: string }) {
  const islands = useWorld((s) => s.islands);
  const name = islands.find((i) => i.repoId === repoId)?.name ?? 'repo';
  const git = useRepoGit(repoId);
  const write = useAccess((s) => s.repos[repoId]?.write === true);
  const view = chipOf(git.status, write, git.branches ? git.branches.remote.length : 1);
  const [open, setOpen] = useState(false);
  const button = useRef<HTMLButtonElement | null>(null);
  const close = useCallback(() => setOpen(false), []);
  return (
    <>
      <button
        ref={button}
        type="button"
        className="moss-repo"
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={`${name}. The repo: its repos, its consents and its hosts`}
        onClick={() => setOpen((o) => !o)}
        data-testid="moss-repo"
      >
        <b className="moss-repo-name">{name}</b>
        <Glyph name="chevron-down" size={10} />
      </button>
      {/* The quiet chip of the branch and its changes: a click opens the Git sheet, as it always did. */}
      <BranchChip repoId={repoId} />
      <Pop
        anchor={button}
        open={open}
        onClose={close}
        label={`The repo ${name}`}
        className="moss-repo-pop"
        testId="moss-repo-pop"
      >
        <header className="moss-pop-head">
          <b>{name}</b>
          {view ? (
            <span>
              {view.label}
              {view.ahead > 0 ? ` · ↑${view.ahead}` : ''}
              {view.behind > 0 ? ` · ↓${view.behind}` : ''}
              {view.changes > 0 ? ` · ${view.changes} changed` : ''}
            </span>
          ) : null}
        </header>
        <button
          type="button"
          className="moss-pop-item"
          onClick={() => {
            setOpen(false);
            openGit(repoId);
          }}
          data-testid="git-open"
        >
          <BarGlyph name="git" size={16} />
          <span>Open Git</span>
          <kbd>⌃⌘G</kbd>
        </button>
        {islands.length > 1 ? (
          // biome-ignore lint/a11y/useSemanticElements: a named group of buttons; a fieldset adds a border and a legend
          <div className="moss-pop-group" role="group" aria-label="Repos">
            {islands.map((i) => (
              <button
                key={i.repoId}
                type="button"
                className="moss-pop-item"
                aria-pressed={i.repoId === repoId}
                onClick={() => {
                  setOpen(false);
                  useCode.setState({ repoId: i.repoId, selected: null });
                }}
              >
                <Glyph name={i.repoId === repoId ? 'check' : 'folder'} size={13} />
                <span>{i.name}</span>
              </button>
            ))}
          </div>
        ) : null}
        <button
          type="button"
          className="moss-pop-item"
          onClick={() => {
            setOpen(false);
            openStart();
          }}
          data-testid="moss-menu-start"
        >
          <Glyph name="folder" size={13} />
          <span>Open another project…</span>
        </button>
        <hr className="moss-pop-sep" />
        <AccessSwitches repoId={repoId} />
        <div className="moss-pop-hosts">
          <HostsChip />
        </div>
      </Pop>
    </>
  );
}

/** The IDE pill: the room in front, and a menu of the IDEs and the other rooms. */
function IdePill({ room }: { room: Room }) {
  const [open, setOpen] = useState(false);
  const button = useRef<HTMLButtonElement | null>(null);
  const close = useCallback(() => setOpen(false), []);
  const ide = IDES.find((d) => d.id === room);
  const go = (to: Room) => {
    setOpen(false);
    closeSettings();
    openRoom(to);
  };
  const name = roomName(room);
  return (
    <>
      <button
        ref={button}
        type="button"
        className="moss-pill"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={`Switch IDE, now ${name}`}
        onClick={() => setOpen((o) => !o)}
        data-testid="moss-menu"
      >
        <i
          className="moss-pill-dot"
          aria-hidden
          style={ide ? { background: ide.accent } : undefined}
        />
        {name}
        <BarGlyph name="chevron" size={14} />
      </button>
      <Pop
        anchor={button}
        open={open}
        onClose={close}
        role="menu"
        menu
        label="Moss"
        className="moss-ide-pop"
        testId="moss-ide-pop"
      >
        {IDES.map((d: IdeDef, i) => (
          <button
            key={d.id}
            type="button"
            role="menuitemradio"
            aria-checked={room === d.id}
            className="moss-pop-item"
            onClick={() => go(d.id)}
            data-testid={`moss-menu-${d.id}`}
          >
            <i className="moss-pill-dot" aria-hidden style={{ background: d.accent }} />
            <span>{d.name}</span>
            <small>{d.way}</small>
            <kbd>⌃⌘{i + 1}</kbd>
          </button>
        ))}
        <hr className="moss-pop-sep" />
        <button
          type="button"
          role="menuitemradio"
          aria-checked={room === 'home'}
          className="moss-pop-item"
          onClick={() => go('home')}
          data-testid="moss-menu-home"
        >
          <Glyph name="index" size={13} />
          <span>Moss Home</span>
        </button>
        <button
          type="button"
          role="menuitemradio"
          aria-checked={room === 'pulse'}
          className="moss-pop-item"
          onClick={() => go('pulse')}
          data-testid="moss-menu-pulse"
        >
          <BarGlyph name="pulse" size={14} />
          <span>Pulse</span>
          <small>web requests</small>
          <kbd>⌃⌘5</kbd>
        </button>
        <button
          type="button"
          role="menuitemradio"
          aria-checked={room === 'vscode'}
          className="moss-pop-item"
          onClick={() => go('vscode')}
          data-testid="moss-menu-vscode"
        >
          <Glyph name="code" size={13} />
          <span>Your VS Code</span>
          <small>on this computer</small>
        </button>
        <hr className="moss-pop-sep" />
        <button
          type="button"
          role="menuitem"
          className="moss-pop-item"
          onClick={() => {
            setOpen(false);
            openSwitcher();
          }}
          data-testid="moss-menu-switcher"
        >
          <Glyph name="switch" size={13} />
          <span>Switcher</span>
          <kbd>⌃⌘M</kbd>
        </button>
      </Pop>
    </>
  );
}

export function MossTop({
  repoId,
  def,
  here,
  room,
}: {
  repoId: string | null;
  def: IdeDef;
  here: boolean;
  room: Room;
}) {
  const keymap = def.keymap;
  const search = () =>
    keymap === 'intellij' && here
      ? openEverywhere('all')
      : useCode.setState({ palette: 'files', paletteScope: null });
  return (
    <header className="moss-top" data-window-drag data-testid="moss-top">
      <button
        type="button"
        className="moss-mark"
        aria-label="Moss Home"
        title="Moss Home"
        onClick={() => {
          closeSettings();
          openRoom('home');
        }}
        data-testid="moss-mark"
      >
        <AppLogo app="moss" size={20} />
      </button>
      {repoId ? <RepoChip repoId={repoId} /> : null}
      <span className="moss-top-grow" />
      <IdePill room={room} />
      {here && def.engine !== 'notebook' && repoId ? (
        <DebugCapsule repoId={repoId} def={def} />
      ) : null}
      <span className="moss-top-grow" />
      <button
        type="button"
        className="moss-search"
        aria-label="Search files and commands"
        onClick={search}
        data-testid="moss-command-center"
      >
        <Glyph name="seek" size={14} />
        <span>Search</span>
        <kbd>{searchKey(keymap)}</kbd>
      </button>
    </header>
  );
}
