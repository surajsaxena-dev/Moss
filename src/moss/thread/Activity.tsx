/**
 * The rail at the left edge of the workbench in Threadwork: the buttons of
 * the views and of the tools.
 *
 * - Soul: Files, Search, Source Control (its changes in the hue), Problems,
 *   Run and Debug and the test lanes; then the panel of Reach and Blueprint,
 *   the orbit map and Gauge; at the foot the commands and Manage.
 * - Gusto: its numbered tool windows (1 Project, 7 Blueprint, 9 Changes,
 *   4 Run, 6 Problems, 5 Debug), Search and Gauge; at the foot the commands
 *   and Manage.
 * - The view in front has the soft fill of the hue and a small bar at its
 *   left edge. The buttons keep the test ids of the other looks.
 */
import type { ReactNode } from 'react';
import { Glyph } from '../../ui/icons.tsx';
import { openGauge } from '../Gauge.tsx';
import type { IdeDef } from '../ides.ts';
import { useWindowFit } from '../layout/fit.ts';
import { togglePref, usePrefs } from '../moss.ts';
import { ManageMenu, toggleSide, useSoulActivity } from '../soul.tsx';
import { type SoulSide, useCode } from '../store.ts';
import { Icon } from './art.tsx';
import { togglePanelTab, toggleToolsPanel, useToolsOpen } from './workbench.ts';

interface RailItem {
  id: string;
  label: string;
  icon: ReactNode;
  on: boolean;
  testId: string;
  run: () => void;
  /** The number of a tool window of Gusto. */
  num?: string;
  badge?: number;
  /** The badge of the changes has the hue; the badge of the problems has the color of a warning. */
  tone?: 'hue' | 'warn';
}

const VIEW_ICONS: Record<SoulSide, string> = {
  files: 'files',
  search: 'search',
  scm: 'branch',
  problems: 'warn',
  debug: 'bug',
  blueprint: 'blueprint',
};

function RailButton({ item }: { item: RailItem }) {
  const label = item.badge ? `${item.label} (${item.badge})` : item.label;
  return (
    <button
      type="button"
      className={`tw-act ${item.on ? 'is-on' : ''}`}
      aria-pressed={item.on}
      aria-label={label}
      title={label}
      onClick={item.run}
      data-testid={item.testId}
    >
      {item.icon}
      {item.badge ? (
        <span className={`tw-act-badge is-${item.tone ?? 'hue'}`} aria-hidden>
          {item.badge > 99 ? '99+' : item.badge}
        </span>
      ) : null}
      {item.num ? (
        <b className="tw-act-num" aria-hidden>
          {item.num}
        </b>
      ) : null}
    </button>
  );
}

/** The rail of the views and the tools of a workbench IDE. */
export function ActivityRail({ def, repoId }: { def: IdeDef; repoId: string }) {
  const act = useSoulActivity(repoId, def.id);
  const prefs = usePrefs(def.id);
  const panel = useCode((s) => s.panel);
  const panelTab = useCode((s) => s.panelTab);
  // A pane that the window folds is not on: its button shows it (in the place of the other pane).
  const folded = useWindowFit((s) => s.folded);
  const sheet = useWindowFit((s) => s.sheet === 'tools');
  const tools = (useToolsOpen(def.id) && !folded.tools) || sheet;
  const java = def.flavor === 'java';
  const view = (id: SoulSide) => act.views.find((v) => v.id === id);
  const viewItem = (id: SoulSide, num?: string, label?: string): RailItem | null => {
    const v = view(id);
    if (!v) return null;
    return {
      id,
      label: label ?? v.label,
      icon: <Icon name={VIEW_ICONS[id]} size={java ? 15 : 17} />,
      on: v.on && !folded.side,
      testId: `code-side-${id}`,
      run: () => toggleSide(id),
      ...(num ? { num } : {}),
      ...(v.badge > 0
        ? { badge: v.badge, tone: v.warn ? ('warn' as const) : ('hue' as const) }
        : {}),
    };
  };
  const gauge: RailItem = {
    id: 'gauge',
    label: 'Gauge: the resources of the repo, now and at scale',
    icon: <Icon name="gauge" size={java ? 15 : 17} />,
    on: false,
    testId: 'moss-gauge-open',
    run: () => openGauge('load'),
  };
  const drop = (list: Array<RailItem | null>): RailItem[] =>
    list.filter((x): x is RailItem => x !== null);

  let views: RailItem[];
  let toolsList: RailItem[];
  if (java) {
    views = drop([
      viewItem('files', '1', 'Project (Command-1)'),
      {
        id: 'blueprint',
        label: 'Blueprint: the class at the caret (Command-7)',
        icon: <Icon name="blueprint" size={15} />,
        on: tools,
        testId: 'code-side-blueprint',
        run: () => toggleToolsPanel(def.id),
        num: '7',
      },
      viewItem('scm', '9', 'Changes (Command-9)'),
      {
        id: 'run',
        label: 'Run: the output of the run configuration',
        icon: <Icon name="play" size={14} />,
        on: panel && panelTab === 'debug',
        testId: 'code-rail-run',
        run: () => togglePanelTab('debug'),
        num: '4',
      },
      {
        id: 'problems',
        label: 'Problems (Command-6)',
        icon: <Icon name="warn" size={15} />,
        on: panel && panelTab === 'problems',
        testId: 'code-rail-problems',
        run: () => togglePanelTab('problems'),
        num: '6',
        ...(view('problems')?.badge
          ? { badge: view('problems')?.badge ?? 0, tone: 'warn' as const }
          : {}),
      },
      viewItem('debug', '5', 'Run and Debug (Command-5)'),
    ]);
    toolsList = drop([viewItem('search', undefined, 'Search (Shift-Command-F)'), gauge]);
  } else {
    views = drop([
      viewItem('files'),
      viewItem('search'),
      viewItem('scm'),
      viewItem('problems'),
      viewItem('debug'),
      {
        id: 'tests',
        label: 'Test lanes',
        icon: <Icon name="lanes" size={17} />,
        on: panel && panelTab === 'tests',
        testId: 'code-rail-tests',
        run: () => togglePanelTab('tests'),
      },
    ]);
    toolsList = [
      {
        id: 'tools',
        label: 'Reach and Blueprint',
        icon: <Icon name="blueprint" size={17} />,
        on: tools,
        testId: 'code-rail-tools',
        run: () => toggleToolsPanel(def.id),
      },
      {
        id: 'orbit',
        label: 'Orbit map: the files that the file in front uses, and the files that use it',
        icon: <Icon name="orbit" size={17} />,
        on: prefs.orbit,
        testId: 'moss-orbit-toggle',
        run: () => togglePref(def.id, 'orbit'),
      },
      gauge,
    ];
  }

  return (
    <nav className={`tw-acts ${java ? 'is-narrow' : ''}`} aria-label="Views and tools">
      {views.map((item) => (
        <RailButton key={item.id} item={item} />
      ))}
      <span className="tw-acts-sep" aria-hidden />
      {toolsList.map((item) => (
        <RailButton key={item.id} item={item} />
      ))}
      <span className="tw-acts-gap" aria-hidden />
      <button
        type="button"
        className="tw-act"
        aria-label={java ? 'Show the commands' : 'Show the commands (Shift-Command-P)'}
        title={java ? 'Commands (⇧⌘A finds an action)' : 'Commands (⇧⌘P)'}
        onClick={() => useCode.setState({ palette: 'commands' })}
        data-testid="code-commands"
      >
        <Glyph name="command" size={java ? 14 : 16} />
      </button>
      <ManageMenu ide={def.id} placement="up" size={java ? 14 : 16} />
    </nav>
  );
}
