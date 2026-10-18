/**
 * The parts around the code that the looks of Moss share: the top bar, the
 * consent chip, the layout controls, the buttons of the views, the tray and
 * the trail of the open files, the capsule of Tide, the editor area, the side
 * view and the panel.
 *
 * Each look (Tide.tsx, Strata.tsx, Constellation.tsx) places these parts in
 * its own way. The parts keep the same keys and the same test ids in each
 * look, so a test or a habit works in all of them.
 */
import { type ReactNode, useEffect, useMemo, useRef } from 'react';
import type { RepoAccess } from '../kernel/access.ts';
import { ConsentBar } from '../ui/ConsentBar.tsx';
import { Glyph } from '../ui/icons.tsx';
import { closeTab, openFile } from './docs.ts';
import { ClosePrompt, EditorGroup, PathParts, SymbolButton } from './Editor.tsx';
import { openGauge } from './Gauge.tsx';
import { groupsOf, type IdeDef, type IdeId, ideDef } from './ides.ts';
import type { LookId, MossPrefs } from './looks.ts';
import { lookOf, togglePref, useMoss, usePrefs } from './moss.ts';
import { setPaletteCapsule } from './Palette.tsx';
import { Paper } from './Paper.tsx';
// Pulse: the hosts that you allowed, next to the consent of the repo.
import { HostsChip } from './pulse/index.ts';
import {
  KeysWatermark,
  ManageMenu,
  PanelBody,
  PanelTabs,
  SIDE_VIEWS,
  SideBody,
  SideHead,
  toggleSide,
  toggleSplit,
  useSoulActivity,
} from './soul.tsx';
import { type CodeTab, recentTabs, showTab, useCode } from './store.ts';
import type { LinkMark } from './Tree.tsx';

export type Islands = Array<{ repoId: string; name: string }>;

/** What each layout of an engine gets. */
export interface LayoutProps {
  def: IdeDef;
  repoId: string;
  access: RepoAccess | undefined;
  islands: Islands;
}

/** The look of an IDE and the settings of that look. */
export function useLook(ide: IdeId): { look: LookId; prefs: MossPrefs } {
  const look = useMoss((s) => lookOf(ide, s));
  const prefs = usePrefs(ide);
  return { look, prefs };
}

/**
 * The top bar of a look. The window has no title bar of its own: the dots
 * of the window float over the start of this bar, and an empty part of the
 * bar moves the window.
 */
export function TopBar({ className = '', children }: { className?: string; children: ReactNode }) {
  return (
    <header className={`rumi-top ${className}`} data-window-drag>
      {children}
    </header>
  );
}

/** "Read only · Allow": a small chip while the repo has no consent for changes. */
export function ConsentChip({
  repoId,
  access,
}: {
  repoId: string;
  access: RepoAccess | undefined;
}) {
  return (
    <>
      <HostsChip />
      {access && !access.write ? <ConsentBar repoId={repoId} scope="write" variant="chip" /> : null}
    </>
  );
}

/** The controls of the layout: the side view, the panel, the split, and the orbit map. */
export function LayoutControls({ ide, orbit = false }: { ide: IdeId; orbit?: boolean }) {
  const sidebar = useCode((s) => s.sidebar);
  const panel = useCode((s) => s.panel);
  const split = useCode((s) => s.split);
  const prefs = usePrefs(ide);
  const two = groupsOf(ide) === 2;
  // The keys of the IDE: IntelliJ IDEA uses Command-1 and Option-F12, VS Code Command-B and Command-J.
  const intellij = ideDef(ide).keymap === 'intellij';
  return (
    <div className="rumi-layout" role="toolbar" aria-label="Layout">
      <button
        type="button"
        aria-pressed={sidebar}
        aria-label={`Show or hide the side view (${intellij ? 'Command-1' : 'Command-B'})`}
        title={`Side view (${intellij ? '⌘1' : '⌘B'})`}
        onClick={() => useCode.setState({ sidebar: !sidebar })}
      >
        <Glyph name="sidebar" size={15} />
      </button>
      <button
        type="button"
        aria-pressed={panel}
        aria-label={`Show or hide the panel (${intellij ? 'Option-F12' : 'Command-J'})`}
        title={`Panel (${intellij ? '⌥F12' : '⌘J'})`}
        onClick={() => useCode.setState({ panel: !panel })}
      >
        <Glyph name="panel" size={15} />
      </button>
      {two ? (
        <button
          type="button"
          aria-pressed={split}
          aria-label={split ? 'Join the editor groups' : 'Split the editor (Command-\\)'}
          title={split ? 'Join the editor groups' : 'Split (⌘\\)'}
          onClick={toggleSplit}
          data-testid="moss-split"
        >
          <Glyph name="split" size={15} />
        </button>
      ) : null}
      {orbit ? (
        <button
          type="button"
          aria-pressed={prefs.orbit}
          aria-label="Show or hide the orbit map"
          title="Orbit map"
          onClick={() => togglePref(ide, 'orbit')}
          data-testid="moss-orbit-toggle"
        >
          <Glyph name="orbit" size={15} />
        </button>
      ) : null}
    </div>
  );
}

/**
 * The buttons of the views (Files, Search, Changes, Problems), of Run and
 * Docs, and of the commands and Manage: a floating rail (Tide), an activity
 * bar (Constellation) or the lips on an edge (Strata).
 */
export function ViewButtons({
  repoId,
  ide,
  variant,
  extra,
}: {
  repoId: string;
  ide: IdeId;
  variant: 'rail' | 'activity' | 'lips';
  /** More buttons of the IDE (for example Blueprint and Tests in Gusto). */
  extra?: ReactNode;
}) {
  const act = useSoulActivity(repoId, ide);
  const size = variant === 'lips' ? 17 : 18;
  return (
    <nav className={`rumi-views is-${variant}`} aria-label="Views">
      {act.views.map((v) => (
        <button
          key={v.id}
          type="button"
          className="rumi-view-button"
          aria-pressed={v.on}
          aria-label={v.label}
          title={v.label}
          onClick={() => toggleSide(v.id)}
          data-testid={`code-side-${v.id}`}
        >
          <Glyph name={v.glyph} size={size} />
          {v.badge > 0 ? (
            <span className={`rumi-view-badge ${v.warn ? 'is-warn' : ''}`}>{v.badge}</span>
          ) : null}
        </button>
      ))}
      <span className="rumi-views-sep" aria-hidden />
      <button
        type="button"
        className="rumi-view-button"
        aria-label="Run: the tasks of the repo"
        title="Run"
        onClick={act.run}
      >
        <Glyph name="play" size={size - 1} />
      </button>
      <button
        type="button"
        className="rumi-view-button"
        aria-label="Docs"
        title="Docs"
        onClick={act.docs}
      >
        <Glyph name="book" size={size - 1} />
      </button>
      <button
        type="button"
        className="rumi-view-button"
        aria-label="Gauge: the resources of the repo, now and at scale"
        title="Gauge"
        onClick={() => openGauge('load')}
        data-testid="moss-gauge-open"
      >
        <Glyph name="gauge" size={size - 1} />
      </button>
      {extra}
      <span className="rumi-views-gap" aria-hidden />
      <button
        type="button"
        className="rumi-view-button"
        aria-label="Show the commands (Shift-Command-P)"
        title="Commands (⇧⌘P)"
        onClick={() => useCode.setState({ palette: 'commands' })}
        data-testid="code-commands"
      >
        <Glyph name="command" size={size - 1} />
      </button>
      <ManageMenu ide={ide} placement={variant === 'lips' ? 'right' : 'up'} size={size - 1} />
    </nav>
  );
}

/** The title of the side view in front. */
export function sideTitle(side: string): string {
  return SIDE_VIEWS.find((v) => v.id === side)?.title ?? 'Files';
}

/** The side view: its head (title, repo) and its body (files, search, changes or problems). */
export function SideView({
  repoId,
  islands,
  access,
  marks,
  head,
}: {
  repoId: string;
  islands: Islands;
  access: RepoAccess | undefined;
  marks?: ReadonlyMap<string, LinkMark> | null;
  /** More controls in the head (for example the pin of a slab). */
  head?: ReactNode;
}) {
  const side = useCode((s) => s.side);
  return (
    <>
      <SideHead repoId={repoId} islands={islands} title={sideTitle(side)}>
        {head}
      </SideHead>
      <SideBody repoId={repoId} writable={access?.write === true} marks={marks} />
    </>
  );
}

/** The panel: Terminal, Problems and Output. */
export function PanelView({
  repoId,
  access,
  colors,
  onClose,
}: {
  repoId: string;
  access: RepoAccess | undefined;
  colors: Parameters<typeof PanelBody>[0]['colors'];
  onClose?: () => void;
}) {
  return (
    <>
      <PanelTabs {...(onClose ? { onClose } : {})} />
      <PanelBody repoId={repoId} access={access} colors={colors} />
    </>
  );
}

/** The editor groups of an IDE: one group, or two side by side. */
export function EditorArea({
  def,
  repoId,
  tabs = 'none',
  jump = false,
  note,
}: {
  def: IdeDef;
  repoId: string;
  tabs?: 'bar' | 'stack' | 'none';
  jump?: boolean;
  /** A line under the name of the IDE in an empty editor. */
  note?: string;
}) {
  const split = useCode((s) => s.split);
  const empty = <KeysWatermark def={def} {...(note ? { note } : {})} />;
  return (
    <div className="rumi-groups">
      <ClosePrompt />
      <div className="rumi-groups-row">
        <EditorGroup group={0} repoId={repoId} empty={empty} tabs={tabs} jump={jump} chip />
        {split ? (
          <EditorGroup
            group={1}
            repoId={repoId}
            tabs={tabs}
            jump={jump}
            chip
            empty={
              <p className="rumi-group-note">
                Open a file here: click this side, then choose a file (⌘P).
              </p>
            }
          />
        ) : null}
      </div>
    </div>
  );
}

/** The open files of the IDE, the newest first, as chips (the tray of Tide). */
export function Tray({ repoId, max = 6 }: { repoId: string; max?: number }) {
  const all = useCode((s) => s.tabs);
  const ide = useCode((s) => s.ide);
  const recent = useCode((s) => s.recent);
  const active = useCode((s) => s.active);
  const tabs = useMemo(
    () => recentTabs({ tabs: all, ide, recent, repoId }),
    [all, ide, recent, repoId],
  );
  if (tabs.length === 0) return null;
  const shown = tabs.slice(0, max);
  const more = tabs.length - shown.length;
  return (
    <div className="rumi-tray" role="tablist" aria-label="Open files, the newest first">
      {shown.map((t) => (
        <TrayChip key={t.id} tab={t} on={t.id === active} />
      ))}
      {more > 0 ? (
        <span className="rumi-tray-more" title={`${more} more open files: ⌘P finds them`}>
          +{more}
        </span>
      ) : null}
      <kbd className="rumi-moss-kbd" title="Go back to the file before (Control-Tab)">
        ⌃⇥
      </kbd>
    </div>
  );
}

function TrayChip({ tab, on }: { tab: CodeTab; on: boolean }) {
  const name = tab.path.split('/').pop() ?? tab.path;
  return (
    <div className={`rumi-tray-chip ${on ? 'is-on' : ''}`}>
      <button
        type="button"
        role="tab"
        aria-selected={on}
        onClick={() => showTab(tab.id)}
        onAuxClick={(e) => {
          if (e.button === 1) closeTab(tab.id);
        }}
        title={tab.path}
        data-testid="code-tab"
      >
        <Paper name={name} size={13} />
        <span className="truncate">{name}</span>
        {tab.dirty ? <span className="rumi-dirty-dot" role="img" aria-label="Not saved" /> : null}
      </button>
      <button
        type="button"
        className="rumi-tray-close"
        aria-label={`Close ${tab.path}`}
        onClick={() => closeTab(tab.id)}
      >
        <Glyph name="close" size={9} />
      </button>
    </div>
  );
}

/**
 * The trail of Constellation: the files in the order that you visited them,
 * the newest at the end. A full dot is open, a ring is closed; a click on a
 * ring opens the file again.
 */
export function Trail({ repoId }: { repoId: string }) {
  const visited = useCode((s) => s.visited);
  const tabs = useCode((s) => s.tabs);
  const ide = useCode((s) => s.ide);
  const active = useCode((s) => s.active);
  const items = visited
    .filter((id) => id.startsWith(`${repoId}:`))
    .slice(-7)
    .map((id) => {
      const tab = tabs.find((t) => t.id === id && t.ides.includes(ide));
      return { id, path: id.slice(repoId.length + 1), tab };
    });
  if (items.length === 0)
    return <span className="rumi-trail-empty">Your trail of files shows here.</span>;
  return (
    <ol className="rumi-trail" aria-label="The trail of your files">
      {items.map((it) => {
        const name = it.path.split('/').pop() ?? it.path;
        const on = it.id === active;
        return (
          <li key={it.id}>
            <button
              type="button"
              className={`rumi-trail-stop ${on ? 'is-on' : ''} ${it.tab ? 'is-open' : 'is-closed'}`}
              onClick={() => (it.tab ? showTab(it.id) : void openFile(repoId, it.path))}
              title={it.tab ? it.path : `${it.path} (closed: open it again)`}
              aria-current={on ? 'page' : undefined}
              data-testid={it.tab ? 'code-tab' : 'moss-trail-closed'}
            >
              <span className="rumi-trail-dot" aria-hidden>
                {it.tab?.dirty ? <span className="rumi-trail-dirty" /> : null}
              </span>
              <span className="rumi-trail-name">{name}</span>
            </button>
          </li>
        );
      })}
    </ol>
  );
}

/**
 * The capsule of Tide: the path of the file in front is also the search
 * field. A click on it opens Go to File out of the capsule; a click on a
 * folder finds a file in that folder; the symbol lists the symbols.
 */
export function Capsule({
  repoName,
  tab,
  group = 0,
  tail,
}: {
  repoName: string;
  tab: CodeTab | null;
  group?: 0 | 1;
  /** The end of the path, instead of the symbol (for example the cell of Atman). */
  tail?: ReactNode;
}) {
  const box = useRef<HTMLElement | null>(null);
  useEffect(() => {
    setPaletteCapsule(box.current);
    return () => setPaletteCapsule(null);
  }, []);
  const find = (scope: string | null) =>
    useCode.setState({ palette: 'files', paletteScope: scope, paletteFromCapsule: true });
  return (
    <search ref={box} className="rumi-capsule">
      <button
        type="button"
        className="rumi-capsule-find"
        onClick={() => find(null)}
        aria-label="Go to File (Command-P)"
        title="Go to File (⌘P)"
        data-testid="moss-command-center"
      >
        <Glyph name="seek" size={14} />
        <span className="rumi-capsule-repo">{repoName}</span>
      </button>
      {tab ? (
        <span className="rumi-capsule-path">
          <PathParts tab={tab} onFolder={(f) => find(f)} />
          {tail ??
            (!tab.loading && !tab.error && !tab.binary ? (
              <SymbolButton tab={tab} group={group} />
            ) : null)}
        </span>
      ) : (
        <button type="button" className="rumi-capsule-hint" onClick={() => find(null)}>
          Find a file, or type &gt; for commands
        </button>
      )}
      <button type="button" className="rumi-capsule-kbd" onClick={() => find(null)} tabIndex={-1}>
        <kbd className="rumi-moss-kbd">⌘P</kbd>
      </button>
    </search>
  );
}
