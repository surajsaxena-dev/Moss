/**
 * Threadwork for the workbench engine: Soul, and Gusto (its Java flavor).
 *
 * - The frame (Window.tsx): the path of the file in front, the rail of the
 *   rooms, the chips (the run capsule of Gusto, the debug capsule while a
 *   run is in front, the consents of the repo) and the status line.
 * - The body, from left to right: the rail of the views and the tools; the
 *   side view in front ("1 FILES" with the orbit map under it, or Search,
 *   Changes, Problems, Run and Debug); the editor with its tabs, and the
 *   panel under it ("J" in Soul, "4 RUN" in Gusto); the panel of the tools:
 *   "7 REACH" with Blueprint under it in Soul, "7 BLUEPRINT" with Reach
 *   under it in Gusto.
 * - Threads link the lens of the function in the code to the head of Reach
 *   (Soul) or to its member in Blueprint (Gusto), and a test file of Reach
 *   to its first lane in the test lanes.
 * - The layout follows the store of the IDEs: ⌘B the side view, ⌘J the
 *   panel, ⌘\ the split; ⌘1, ⌘9, ⌘4, ⌘6 and ⌥F12 in Gusto, where ⌘7 shows or
 *   hides Blueprint. With no side view, the editor takes the room.
 * - The panels come in one after the other (40 ms apart) when the room
 *   opens. Nothing moves when nothing changes.
 */
import {
  type CSSProperties,
  type ReactNode,
  type RefObject,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { useWorld } from '../../kernel/world.ts';
import { useBlueprintModel } from '../Blueprint.tsx';
import { EditorArea, type LayoutProps, sideTitle, useLook } from '../chrome.tsx';
import { DebugCapsule } from '../DebugCapsule.tsx';
import { useDev } from '../devtools.ts';
import { SymbolButton } from '../Editor.tsx';
import { useEscapeCloses, useFocusBack } from '../focus.ts';
import { groupsOf, type IdeDef } from '../ides.ts';
import { fitsAlone, useWindowFit } from '../layout/fit.ts';
import {
  Edge,
  EdgeSlot,
  panelFold,
  sideFold,
  toolsFold,
  useFit,
  useLayoutProps,
} from '../layout/index.ts';
import { Orbit } from '../Orbit.tsx';
// Pulse: the place and Send of a request page in the tab bar, its history in the panel of the tools.
import { isRequestPath } from '../pulse/format.ts';
import { HistoryPanel, PulseTools } from '../pulse/index.ts';
import { useSyntaxVars } from '../pulse/Page.tsx';
import { RunCapsule } from '../RunCapsule.tsx';
import { useReachFocus } from '../reach.ts';
import { useScrub } from '../Scrubber.tsx';
import { SideBody, StatusItems, toggleSplit, useFrontTab, useIdeTerminal } from '../soul.tsx';
import { type CodeTab, type PanelTab, useCode } from '../store.ts';
import { ActivityRail } from './Activity.tsx';
import { BlueprintCard, BlueprintList } from './Blueprint.tsx';
import { crumbOf, sideCaption, sideKey } from './codemodel.ts';
import { InfoButton } from './Info.tsx';
import { BottomPanel } from './Panel.tsx';
import { Panel } from './parts.tsx';
import { LensAnchor, ReachBody, type ReachView, useReachView } from './Reach.tsx';
import { type Thread, Threads } from './Threads.tsx';
import { ConsentSwitch, TwFrame } from './Window.tsx';
import { setToolsPanel, toggleToolsPanel, useToolsOpen } from './workbench.ts';

/** The size of an element, as it changes. */
function useSize<T extends HTMLElement>(): [
  React.RefObject<T | null>,
  { width: number; height: number },
] {
  const ref = useRef<T | null>(null);
  const [size, setSize] = useState({ width: 0, height: 0 });
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const read = () =>
      setSize((s) => {
        const width = Math.round(el.clientWidth);
        const height = Math.round(el.clientHeight);
        return s.width === width && s.height === height ? s : { width, height };
      });
    read();
    const r = new ResizeObserver(read);
    r.observe(el);
    return () => r.disconnect();
  }, []);
  return [ref, size];
}

/**
 * Blueprint is a panel on the right in Threadwork, not a side view: a wish
 * for the side view "blueprint" (a command, another look) shows the panel.
 * In Gusto, ⌘7 shows or hides it.
 */
function useBlueprintPlace(def: IdeDef): void {
  const java = def.flavor === 'java';
  useEffect(() => {
    // Blueprint asked for before the room showed (for example from Moss Home): its panel opens.
    if (useCode.getState().side === 'blueprint') {
      setToolsPanel(def.id, true);
      useCode.setState({ side: 'files' });
    }
    const off = useCode.subscribe((s, b) => {
      if (s.side !== 'blueprint' || b.side === 'blueprint') return;
      setToolsPanel(def.id, true);
      useCode.setState({ side: b.side, sidebar: b.sidebar });
    });
    if (!java) return off;
    const onKey = (e: KeyboardEvent) => {
      if (!e.metaKey || e.ctrlKey || e.altKey || e.shiftKey || e.key !== '7') return;
      e.preventDefault();
      e.stopPropagation();
      toggleToolsPanel(def.id);
    };
    document.addEventListener('keydown', onKey, true);
    return () => {
      off();
      document.removeEventListener('keydown', onKey, true);
    };
  }, [def.id, java]);
}

/** The side view in front, in a panel: "1 FILES" with the orbit map under it in Soul. */
function SidePanel({
  def,
  repoId,
  islands,
  writable,
  tab,
  orbit,
}: {
  def: IdeDef;
  repoId: string;
  islands: LayoutProps['islands'];
  writable: boolean;
  tab: CodeTab | null;
  orbit: boolean;
}) {
  const side = useCode((s) => s.side);
  const java = def.flavor === 'java';
  return (
    <Panel
      k={sideKey(java, side)}
      title={sideCaption(java, side, sideTitle(side))}
      className="tw-side"
      label="Side view"
      actions={
        islands.length > 1 ? (
          <select
            className="tw-select"
            value={repoId}
            onChange={(e) => useCode.setState({ repoId: e.target.value, selected: null })}
            aria-label="Repo"
          >
            {islands.map((i) => (
              <option key={i.repoId} value={i.repoId}>
                {i.name}
              </option>
            ))}
          </select>
        ) : undefined
      }
    >
      <div className="tw-side-view">
        <SideBody repoId={repoId} writable={writable} />
      </div>
      {orbit && side === 'files' ? <OrbitSection repoId={repoId} path={tab?.path ?? null} /> : null}
    </Panel>
  );
}

/** The orbit map at the foot of the files: as wide as the panel, shorter in a short window. */
function OrbitSection({ repoId, path }: { repoId: string; path: string | null }) {
  const [box, size] = useSize<HTMLDivElement>();
  const [tall, setTall] = useState(() => window.innerHeight >= 700);
  useEffect(() => {
    const read = () => setTall(window.innerHeight >= 700);
    window.addEventListener('resize', read);
    return () => window.removeEventListener('resize', read);
  }, []);
  const name = path?.split('/').pop() ?? null;
  return (
    <div className="tw-orbit" ref={box}>
      <p className="tw-cap tw-cap-row">
        <span>
          <b>Orbit</b>
          {name ? <span className="tw-cap-meta"> · {name}</span> : null}
        </span>
        <InfoButton tool="orbit" />
      </p>
      {size.width > 0 ? (
        <Orbit
          repoId={repoId}
          path={path}
          compact
          width={size.width - 8}
          height={tall ? 150 : 112}
        />
      ) : null}
    </div>
  );
}

/** The editor: its tabs and its groups, and the tools at the end of the tabs. */
function EditorPanel({ def, repoId }: { def: IdeDef; repoId: string }) {
  const tab = useFrontTab(repoId);
  const focus = useCode((s) => s.focus);
  const split = useCode((s) => s.split);
  const box = useRef<HTMLDivElement | null>(null);
  const tools = useRef<HTMLDivElement | null>(null);
  // The tabs leave room for the tools at their end.
  useLayoutEffect(() => {
    const el = tools.current;
    const panel = box.current;
    if (!el || !panel) return;
    const read = () =>
      panel.style.setProperty('--tw-editor-tools-w', `${Math.ceil(el.offsetWidth)}px`);
    read();
    const r = new ResizeObserver(read);
    r.observe(el);
    return () => r.disconnect();
  }, []);
  const ready = tab && !tab.loading && !tab.binary && !tab.error;
  return (
    <div ref={box} className="tw-panel tw-editor" data-moss-fill>
      <EditorArea def={def} repoId={repoId} tabs="bar" />
      <div ref={tools} className="tw-editor-tools">
        {ready && isRequestPath(tab.path) ? (
          <span className="pl-scope pl-tools-slot">
            <PulseTools repoId={tab.repoId} path={tab.path} />
          </span>
        ) : null}
        {ready ? <SymbolButton tab={tab} group={focus} /> : null}
        {groupsOf(def.id) === 2 ? (
          <button
            type="button"
            className="tw-icon-btn"
            aria-pressed={split}
            aria-label={split ? 'Join the editor groups' : 'Split the editor (Command-\\)'}
            title={split ? 'Join the editor groups' : 'Split (⌘\\)'}
            onClick={toggleSplit}
            data-testid="moss-split"
          >
            <SplitIcon />
          </button>
        ) : null}
      </div>
    </div>
  );
}

function SplitIcon() {
  return (
    <svg
      width="15"
      height="15"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.4"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
    >
      <rect x="2.5" y="3" width="11" height="10" rx="1.5" />
      <path d="M8 3v10" />
    </svg>
  );
}

/** The panel of the tools: Reach and Blueprint, in the order of the IDE. */
function ToolsPanel({
  def,
  repoId,
  model,
  view,
}: {
  def: IdeDef;
  repoId: string;
  model: ReturnType<typeof useBlueprintModel>;
  view: ReachView;
}) {
  const java = def.flavor === 'java';
  const focus = view.state === 'ready' ? view.key : null;
  const name = view.state === 'ready' ? view.member.name : null;
  if (java)
    return (
      <Panel
        k="7"
        title="Blueprint"
        className="tw-tools is-java"
        label="Blueprint and Reach"
        actions={<InfoButton tool="blueprint" />}
      >
        <BlueprintCard repoId={repoId} model={model} focus={focus} />
        <section className="tw-tools-reach" aria-label="Reach">
          <p className="tw-cap tw-cap-row">
            <span>
              <b>Reach</b>
              {name ? <span className="tw-cap-meta"> · {name}</span> : null}
            </span>
            <InfoButton tool="reach" />
          </p>
          <ReachBody repoId={repoId} view={view} head={false} />
        </section>
      </Panel>
    );
  return (
    <Panel
      k="7"
      title="Reach"
      meta={name ?? undefined}
      className="tw-tools"
      label="Reach and Blueprint"
      actions={<InfoButton tool="reach" />}
    >
      <div className="tw-tools-reach">
        <ReachBody repoId={repoId} view={view} />
      </div>
      <BlueprintList repoId={repoId} model={model} focus={focus} />
    </Panel>
  );
}

/** The facts of the Java project of the repo: its build tool and its folder, and its Java release. */
function useJavaFacts(repoId: string): { build: string | null; release: string | null } {
  const projects = useDev((s) => s.java[repoId]);
  const p = projects?.[0];
  if (!p) return { build: null, release: null };
  const tool = p.build === 'gradle' ? 'Gradle' : p.build === 'maven' ? 'Maven' : 'javac';
  return {
    build: p.dir && p.dir !== '.' ? `${tool} · ${p.dir}` : tool,
    release: p.javaRelease ? `Java ${p.javaRelease}` : null,
  };
}

/** The status line: the branch, the problems, the save and the language server; at its end the caret and the file. */
function useStatusLine(def: IdeDef, repoId: string, writable: boolean) {
  const tab = useFrontTab(repoId);
  const java = useJavaFacts(repoId);
  const gusto = def.flavor === 'java';
  return {
    status: (
      <>
        <span className="tw-code-status" data-testid="code-status">
          <StatusItems repoId={repoId} tab={tab} writable={writable} part="main" />
        </span>
        {gusto && java.build ? <span className="tw-status-fact">{java.build}</span> : null}
      </>
    ),
    end: (
      <>
        <StatusItems
          repoId={repoId}
          tab={tab}
          writable={writable}
          part="more"
          omit={['eol', 'language', 'lock']}
        />
        {gusto && java.release ? <span className="tw-status-fact">{java.release}</span> : null}
      </>
    ),
  };
}

/**
 * The panel of Reach and Blueprint, with the lens of its function and its
 * threads. It exists only while the panel shows: hidden, it asks the
 * language server for nothing and does no work on a move of the caret.
 */
/**
 * The place of the tools: a pane with a border that you drag, or a sheet over the editor in a
 * window where they do not fit. The sheet takes the focus, and Esc gives it back to the button.
 */
function ToolsBox({
  ide,
  sheet,
  style,
  children,
}: {
  ide: IdeDef['id'];
  sheet: boolean;
  style: CSSProperties;
  children: ReactNode;
}) {
  const box = useRef<HTMLDivElement | null>(null);
  useFocusBack(sheet);
  useEffect(() => {
    if (sheet) box.current?.focus({ preventScroll: true });
  }, [sheet]);
  if (!sheet)
    return (
      <div className="tw-code-tools" style={style}>
        <Edge ide={ide} pane="tools" at="start" {...toolsFold(ide)} />
        {children}
      </div>
    );
  return (
    <section
      ref={box}
      className="tw-code-tools is-sheet"
      aria-label="Reach and Blueprint"
      tabIndex={-1}
      data-testid="code-tools-sheet"
    >
      {children}
    </section>
  );
}

function ToolsLayer({
  def,
  repoId,
  tab,
  grid,
  panel,
  panelTab,
  sheet,
  style,
}: {
  def: IdeDef;
  repoId: string;
  tab: CodeTab | null;
  grid: RefObject<HTMLDivElement | null>;
  panel: boolean;
  panelTab: PanelTab;
  sheet: boolean;
  style: CSSProperties;
}) {
  const java = def.flavor === 'java';
  const model = useBlueprintModel(repoId);
  const view = useReachView(repoId, tab, model.note);

  // The function of Reach: its lens in the code is filled, while the panel shows.
  const shownTab = view.state === 'ready' ? view.tab.id : null;
  const lensKey = view.state === 'ready' ? view.key : null;
  useEffect(() => {
    const now = useReachFocus.getState().shown;
    if (now?.tabId === shownTab && now?.key === lensKey) return;
    useReachFocus.setState({
      shown: shownTab && lensKey ? { tabId: shownTab, key: lensKey } : null,
    });
  }, [shownTab, lensKey]);
  useEffect(() => () => useReachFocus.setState({ shown: null }), []);

  const laneFile = view.state === 'ready' ? view.laneFile : null;
  const threads = useMemo(() => {
    const out: Thread[] = [];
    if (lensKey)
      out.push(
        java
          ? // Along the line of the method, then into its member: the turn is next to Blueprint.
            { id: `lens:${lensKey}`, from: 'tw-lens', to: 'tw-member', shape: 'elbow', turn: 'end' }
          : { id: `lens:${lensKey}`, from: 'tw-lens', to: 'tw-reach-node' },
      );
    if (panel && panelTab === 'tests' && laneFile)
      out.push({
        id: `lane:${laneFile}`,
        from: `pick:${laneFile}`,
        to: `lane:${laneFile}`,
        fromSide: 'left',
        toSide: 'right',
        shape: 'elbow',
        soft: true,
      });
    return out;
  }, [lensKey, java, panel, panelTab, laneFile]);

  return (
    <>
      <ToolsBox ide={def.id} sheet={sheet} style={style}>
        <ToolsPanel def={def} repoId={repoId} model={model} view={view} />
      </ToolsBox>
      <LensAnchor root={grid} tab={tab} lensKey={lensKey} />
      <Threads root={grid} threads={threads} />
    </>
  );
}

export function ThreadworkWorkbench({ def, repoId, access, islands }: LayoutProps) {
  const java = def.flavor === 'java';
  const grid = useRef<HTMLDivElement | null>(null);
  const { prefs } = useLook(def.id);
  const sidebar = useCode((s) => s.sidebar);
  const side = useCode((s) => s.side);
  const panel = useCode((s) => s.panel);
  const panelTab = useCode((s) => s.panelTab);
  const tab = useFrontTab(repoId);
  const colors = useIdeTerminal(def.id);
  const repoName = useWorld((s) => s.islands.find((i) => i.repoId === repoId)?.name ?? 'repo');
  const toolsOpen = useToolsOpen(def.id);
  // Pulse: the history of a request page takes the place of the panel of the tools.
  const scrubbed = useScrub((s) => s.tabId);
  const pulseHistory = tab !== null && scrubbed === tab.id && isRequestPath(tab.path);
  const pulseVars = useSyntaxVars();
  const tools = toolsOpen || pulseHistory;
  const writable = access?.write === true;
  const status = useStatusLine(def, repoId, writable);
  const layout = useLayoutProps(def.id);
  useBlueprintPlace(def);

  // A window too narrow for the tools even alone shows them as a sheet over the editor (their button).
  const sheetOn = useWindowFit((s) => s.sheet === 'tools');
  const width = useWindowFit((s) => s.width);
  const sheet = sheetOn && !fitsAlone(width, 'tools');
  useEscapeCloses(sheet, () => toggleToolsPanel(def.id));
  // A narrow window folds a pane: the tools first, or the one that you did not open last.
  const fit = useFit({ side: sidebar && side !== 'blueprint', tools: tools && !sheet });
  const showTools = fit.tools || sheet;
  let i = 0;
  const step = () => ({ '--i': i++ }) as CSSProperties;
  return (
    <TwFrame
      room={def.id}
      hue={def.id}
      crumb={crumbOf(repoName, tab?.path ?? null)}
      testId={`moss-${def.id}`}
      className={`tw-code ${java ? 'is-java' : 'is-soul-way'}`}
      bodyClassName="tw-code-body"
      chips={
        <>
          {java ? <RunCapsule repoId={repoId} def={def} /> : null}
          <DebugCapsule repoId={repoId} def={def} />
          <ConsentSwitch repoId={repoId} access={access} scope="write" />
          <ConsentSwitch repoId={repoId} access={access} scope="shell" />
        </>
      }
      status={status.status}
      statusEnd={status.end}
    >
      <div
        ref={grid}
        className={`tw-code-grid tw-cascade ${fit.side ? 'has-side' : ''} ${fit.tools ? 'has-tools' : ''}`}
        data-tw-root
        {...layout}
      >
        <div className="tw-code-rail" style={step()}>
          <ActivityRail def={def} repoId={repoId} />
        </div>
        {fit.side ? (
          <div className="tw-code-side" style={step()}>
            <Edge ide={def.id} pane="side" at="end" {...sideFold} />
            <SidePanel
              def={def}
              repoId={repoId}
              islands={islands}
              writable={writable}
              tab={tab}
              orbit={!java && prefs.orbit}
            />
          </div>
        ) : null}
        <div className="tw-code-center" style={step()}>
          <EditorPanel def={def} repoId={repoId} />
          {panel ? (
            <>
              <EdgeSlot axis="y">
                <Edge
                  ide={def.id}
                  pane="panel"
                  at="start"
                  measure={(edge) => edge.parentElement?.nextElementSibling as HTMLElement | null}
                  {...panelFold}
                />
              </EdgeSlot>
              <BottomPanel def={def} repoId={repoId} access={access} colors={colors} />
            </>
          ) : null}
        </div>
        {showTools && pulseHistory && tab ? (
          <ToolsBox ide={def.id} sheet={sheet} style={step()}>
            <section className="tw-panel pl-scope" style={pulseVars}>
              <HistoryPanel tab={tab} panel />
            </section>
          </ToolsBox>
        ) : showTools ? (
          <ToolsLayer
            def={def}
            repoId={repoId}
            tab={tab}
            grid={grid}
            panel={panel}
            panelTab={panelTab}
            sheet={sheet}
            style={step()}
          />
        ) : null}
      </div>
    </TwFrame>
  );
}
