/**
 * The parts around the code that the looks of Moss share: the tray and the trail of the open files,
 * the editor area, the side view and the panel. The top bar and the bottom bar are not here: they
 * belong to Moss, the same in every look (bar/).
 *
 * Each look (Tide.tsx, Strata.tsx, Constellation.tsx) places these parts in its own way. The parts
 * keep the same keys and the same test ids in each look, so a test or a habit works in all of them.
 */
import { type ReactNode, useMemo } from 'react';
import type { RepoAccess } from '../kernel/access.ts';
import { Glyph } from '../ui/icons.tsx';
import { closeTab, openFile } from './docs.ts';
import { ClosePrompt, EditorGroup } from './Editor.tsx';
import type { IdeDef, IdeId } from './ides.ts';
import type { PaneDef } from './layout/Dock.tsx';
import { sideFold } from './layout/folds.ts';
import type { LookId, MossPrefs } from './looks.ts';
import { lookOf, useMoss, usePrefs } from './moss.ts';
import { Paper } from './Paper.tsx';
import { type OwnView, PinStack } from './pins/Stack.tsx';
import { KeysWatermark, PanelBody, PanelTabs } from './soul.tsx';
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

/** The side view: the stack of the pinned views (pins/Stack.tsx). */
export function SideView({
  def,
  repoId,
  islands,
  access,
  marks,
  own,
  extra,
}: {
  def: IdeDef;
  repoId: string;
  islands: Islands;
  access: RepoAccess | undefined;
  marks?: ReadonlyMap<string, LinkMark> | null;
  own?: OwnView | null;
  /** More controls at the foot (for example the pin of a slab). */
  extra?: ReactNode;
}) {
  return (
    <PinStack
      def={def}
      repoId={repoId}
      islands={islands}
      writable={access?.write === true}
      marks={marks}
      own={own}
      extra={extra}
    />
  );
}

/** The side view as a pane of a look: the same name, fold and place in every IDE. */
export function useSidePane(node: ReactNode): PaneDef {
  const open = useCode((s) => s.sidebar);
  return {
    name: 'Side view',
    open,
    close: sideFold.onFold,
    reopen: sideFold.onUnfold,
    node,
  };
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
  menu = true,
}: {
  def: IdeDef;
  repoId: string;
  tabs?: 'bar' | 'stack' | 'none';
  jump?: boolean;
  /** A line under the name of the IDE in an empty editor. */
  note?: string;
  /** The menu of the editor in the corner of each group. A look with a place for it of its own says false. */
  menu?: boolean;
}) {
  const split = useCode((s) => s.split);
  const empty = <KeysWatermark def={def} {...(note ? { note } : {})} />;
  return (
    <div className="rumi-groups">
      <ClosePrompt />
      <div className="rumi-groups-row">
        <EditorGroup
          group={0}
          repoId={repoId}
          empty={empty}
          tabs={tabs}
          jump={jump}
          chip
          menu={menu}
        />
        {split ? (
          <EditorGroup
            group={1}
            repoId={repoId}
            tabs={tabs}
            jump={jump}
            chip
            menu={menu}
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
