/**
 * Settings ("Specimen"): every choice of Moss on one ruled sheet.
 *
 * - Each row names a choice and draws all its options small (figs.tsx). A
 *   click applies a choice at once: the ring moves to it (240 ms) and the old
 *   choice keeps a dashed ring until Settings closes. ⌘Z undoes the last
 *   change while Settings shows; a quiet line in the margin says what changed.
 * - The right margin is the preview: pointing at an option lifts it (120 ms),
 *   a thread draws to the margin (520 ms) and a larger drawing fades in there
 *   (180 ms). A click on an IDE opens its sheet in the margin: its looks drawn
 *   large, all its colors named, a sample of code in the colors, and the
 *   settings of its look.
 * - It opens from the Moss menu, ⌘, and the palette ("Moss: Settings"). While
 *   it shows, a "Settings" tab sits at the end of the rail; Esc, or the tab of
 *   a room, goes back. Motion only on a change; "reduce motion": fades only.
 *
 * The rows are data (model.ts); this file only shows them.
 */
import '../../styles/moss-settings.css';
import {
  type CSSProperties,
  Fragment,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { useAccess } from '../../kernel/access.ts';
import { useWorld } from '../../kernel/world.ts';
import { IDES, type IdeId, ideDef, isIde } from '../ides.ts';
import { lookDef } from '../looks.ts';
import {
  homeLayoutOf,
  lightColorsOf,
  lightStyleOf,
  type Room,
  startStyleOf,
  useMoss,
} from '../moss.ts';
import { IDE_THEMES, THREAD_HUES, type ThreadMode, threadTheme } from '../themes.ts';
import { Icon, Mark } from '../thread/art.tsx';
import { RepoCrumb } from '../thread/HomeParts.tsx';
import { sizeText } from '../thread/homeModel.ts';
import { hueVars } from '../thread/parts.tsx';
import { ConsentSwitch, TwFrame } from '../thread/Window.tsx';
import { Fig, type FigOptions, lookFig } from './figs.tsx';
import {
  allRows,
  countOf,
  defaultsText,
  GROUPS,
  type GroupId,
  lineOf,
  type MossState,
  nameOf,
  prefRowsOf,
  type Row,
  rowOf,
  rowsOf,
} from './model.ts';
import {
  Choices,
  LightSwatch,
  Sample,
  SetIcon,
  Switch,
  ThemeSwatch,
  themeDefOf,
  WithKeys,
  Words,
} from './parts.tsx';
import {
  backToDefaults,
  choose,
  closeSettings,
  showSheet,
  toggleSheet,
  undo,
  useSettings,
} from './store.ts';
import { SettingsThread } from './Thread.tsx';

/** What the pointer (or the focus) is on: a value of a row. */
interface Pointed {
  row: string;
  id: string;
}

/** The hues of the rooms for the drawings (--mset-<hue>, --mset-<hue>-soft), in a finish. */
function roomHues(mode: ThreadMode): CSSProperties {
  const out: Record<string, string> = {};
  for (const hue of THREAD_HUES) {
    const c = IDE_THEMES[threadTheme(hue, mode)].chrome;
    out[`--mset-${hue}`] = c.accent;
    out[`--mset-${hue}-soft`] = c.accentSoft;
  }
  return out as CSSProperties;
}

/** The name of a room, for "Back to …" (the room of the editor of this computer is named by what it is). */
function roomName(room: Room): string {
  if (room === 'home') return 'Home';
  if (room === 'vscode') return 'the room before';
  if (room === 'pulse') return 'Pulse';
  return isIde(room) ? ideDef(room).name : 'Home';
}

/** The drawing of a value of a row, and its options (the colors of the light, the room). */
function figOf(
  row: string,
  id: string,
  s: MossState,
  room: string,
): { id: string; options: FigOptions } | null {
  const lightRoom = isIde(room) ? room : 'soul';
  switch (row) {
    case 'at-start':
      return { id: id === 'last' ? homeLayoutOf(s) : startStyleOf(s), options: {} };
    case 'start-screen':
    case 'home-layout':
    case 'switcher':
    case 'finish':
      return { id, options: {} };
    case 'light':
      return { id, options: { lightSet: lightColorsOf(s), lightRoom } };
    case 'light-colors':
      return { id: lightStyleOf(s), options: { lightSet: id, lightRoom } };
    case 'pulse-rail':
      return { id: 'pulse-rail', options: { on: id === 'on' } };
    case 'fit':
      return { id: 'fit', options: { on: id === 'on' } };
    default:
      return null;
  }
}

export function SettingsPage({
  repoId,
  islands,
  room,
  start,
}: {
  repoId: string | null;
  islands: ReadonlyArray<{ repoId: string; name: string }>;
  /** The room before: Esc goes back to it. */
  room: Room;
  /** The start screen is behind Settings. */
  start: boolean;
}) {
  const mode = useMoss((s) => s.desktop);
  const sheet = useSettings((s) => s.sheet);
  const done = useSettings((s) => s.done);
  const stage = useRef<HTMLDivElement | null>(null);
  const page = useRef<HTMLElement | null>(null);
  const [pointed, setPointed] = useState<Pointed | null>(null);
  const clear = useRef(0);
  const back = start ? 'the start screen' : roomName(room);
  const island = useWorld((s) =>
    repoId ? (s.islands.find((i) => i.repoId === repoId) ?? null) : null,
  );
  const access = useAccess((s) => (repoId ? s.repos[repoId] : undefined));

  // The page takes the focus, so its keys work at once; after it, the root of Moss takes it again.
  useEffect(() => {
    page.current?.focus({ preventScroll: true });
    return () => {
      window.clearTimeout(clear.current);
      window.setTimeout(
        () => document.querySelector<HTMLElement>('[data-testid="moss-app"]')?.focus(),
        0,
      );
    };
  }, []);

  /** Point at a value of a row (null: the pointer left it; the margin waits a moment). */
  const point = useCallback((row: string, id: string | null) => {
    window.clearTimeout(clear.current);
    if (id === null) clear.current = window.setTimeout(() => setPointed(null), 200);
    else setPointed((p) => (p && p.row === row && p.id === id ? p : { row, id }));
  }, []);

  // The IDE of the margin: the IDE you point at, or the IDE whose sheet is open.
  const pointedRow = pointed ? rowOf(pointed.row) : null;
  const ideInMargin: IdeId | null = pointedRow?.ide ?? (pointedRow ? null : sheet);
  const threadId = ideInMargin
    ? `sheet:${ideInMargin}`
    : pointed
      ? `${pointed.row}:${pointed.id}`
      : null;
  const threadHue = ideInMargin ?? pointedRow?.hue ?? 'home';

  const hues = useMemo(() => roomHues(mode), [mode]);

  return (
    <TwFrame
      room={room}
      hue="home"
      crumb={['Settings']}
      crumbNode={
        repoId ? (
          <RepoCrumb repoId={repoId} islands={islands} />
        ) : (
          <span className="tw-crumb mset-crumb">
            <Icon name="folder" size={13} />
            <b>Moss</b>
          </span>
        )
      }
      chips={
        repoId ? (
          <>
            {island?.scannedAt ? (
              <span
                className="tw-chip tw-home-size"
                title="The size of the project, from the last scan"
              >
                <Icon name="gauge" size={13} />
                <span className="tw-mono">{sizeText(island.bytes)}</span>
              </span>
            ) : null}
            <ConsentSwitch repoId={repoId} access={access} scope="write" />
            <ConsentSwitch repoId={repoId} access={access} scope="shell" />
          </>
        ) : null
      }
      status={
        <>
          <span className="mset-status-title">
            <SetIcon name="sliders" size={12} />
            <b>Settings</b>
          </span>
          <span>Every choice applies at once</span>
        </>
      }
      statusEnd={
        <>
          <button
            type="button"
            className="mset-status-btn"
            onClick={() => undo()}
            disabled={done.length === 0}
            data-testid="moss-settings-undo-status"
          >
            <kbd className="tw-kbd">⌘Z</kbd>Undo
          </button>
          <button type="button" className="mset-status-btn" onClick={closeSettings}>
            <kbd className="tw-kbd">Esc</kbd>Back to {back}
          </button>
        </>
      }
      testId="moss-settings"
      className="tw-settings"
      bodyClassName="mset-body"
    >
      <div ref={stage} className="mset-stage" style={hues}>
        <SettingsThread
          root={stage}
          id={threadId}
          gap={ideInMargin ? 18 : 6}
          style={hueVars(threadHue, mode)}
        />
        <div className="mset-scroll" data-mset-scroll>
          <div className="mset-grid">
            <main
              ref={page}
              className="mset-sheet"
              aria-labelledby="mset-title"
              tabIndex={-1}
              data-testid="moss-settings-sheet"
            >
              <header className="mset-head">
                <div className="mset-title">
                  <h1 id="mset-title">Settings</h1>
                  <span>Every choice of Moss, on one sheet.</span>
                </div>
                <button
                  type="button"
                  className="mset-back"
                  onClick={closeSettings}
                  data-testid="moss-settings-back"
                >
                  <kbd className="tw-kbd">Esc</kbd>
                  Back to {back}
                </button>
              </header>
              {GROUPS.map((g) => (
                <Group
                  key={g.id}
                  group={g.id}
                  name={g.name}
                  mode={mode}
                  room={room}
                  pointed={pointed}
                  point={point}
                  sheet={ideInMargin}
                />
              ))}
            </main>
            {/* The pointer in the margin keeps what it shows: an IDE that you pointed at keeps its sheet. */}
            <aside
              className="mset-margin"
              aria-label="Preview"
              onPointerEnter={() => {
                window.clearTimeout(clear.current);
                if (ideInMargin && sheet !== ideInMargin) showSheet(ideInMargin);
              }}
              onPointerLeave={() => point('', null)}
            >
              <Margin pointed={pointed} point={point} ide={ideInMargin} mode={mode} room={room} />
            </aside>
          </div>
        </div>
      </div>
    </TwFrame>
  );
}

// ---- The sheet ----------------------------------------------------------------------------------------------

interface SheetProps {
  mode: ThreadMode;
  room: Room;
  pointed: Pointed | null;
  point: (row: string, id: string | null) => void;
}

function Group({
  group,
  name,
  sheet,
  ...p
}: SheetProps & { group: GroupId; name: string; sheet: IdeId | null }) {
  const rows = rowsOf(group);
  // Two switches in a row share it.
  const parts: Array<Row | [Row, Row]> = [];
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i] as Row;
    const next = rows[i + 1];
    if (r.kind === 'switch' && next?.kind === 'switch') {
      parts.push([r, next]);
      i++;
    } else parts.push(r);
  }
  const id = `mset-g-${group}`;
  return (
    <section className="mset-group" aria-labelledby={id}>
      <div className="mset-capline">
        <h2 id={id} className="tw-cap">
          <b>{name}</b>
        </h2>
        <span className="tw-key">{countOf(group)}</span>
      </div>
      {parts.map((part) =>
        Array.isArray(part) ? (
          <div key={part[0].id} className="mset-row is-pair">
            <SwitchRow row={part[0]} {...p} />
            <SwitchRow row={part[1]} {...p} />
          </div>
        ) : (
          <RowView key={part.id} row={part} {...p} />
        ),
      )}
      {group === 'looks' ? <IdeTable sheet={sheet} {...p} /> : null}
    </section>
  );
}

function Label({ row }: { row: Row }) {
  return (
    <div className="mset-lab">
      <b>
        {row.name}
        {row.keys ? <kbd className="tw-kbd mset-kbd">{row.keys}</kbd> : null}
      </b>
      <span>
        <WithKeys text={row.note} />
      </span>
    </div>
  );
}

function RowView({ row, mode, room, pointed, point }: SheetProps & { row: Row }) {
  const now = useMoss((s) => row.now(s));
  const s = useMoss();
  const was = useSettings((st) => st.was[row.id]);
  const pt = pointed?.row === row.id ? pointed.id : null;
  const onPoint = (id: string | null) => point(row.id, id);
  const onChoose = (id: string) => choose(row.id, id);
  const style = hueVars(row.hue, mode);
  let body: React.ReactNode = null;
  if (row.kind === 'words') {
    body = (
      <div style={style}>
        <Words
          label={row.name}
          items={row.choices()}
          now={now}
          was={was}
          pointed={pt}
          onChoose={onChoose}
          onPoint={onPoint}
          testId={`moss-settings-${row.id}`}
        />
      </div>
    );
  } else {
    const items = row.choices().map((c) => {
      const fig = figOf(row.id, c.id, s, room);
      return {
        id: c.id,
        name: c.name,
        content:
          row.kind === 'light' ? (
            <LightSwatch set={c.id} />
          ) : fig ? (
            <Fig id={fig.id} w={56} h={35} options={fig.options} />
          ) : null,
      };
    });
    body = (
      <Choices
        label={row.name}
        items={items}
        now={now}
        was={was}
        pointed={pt}
        onPoint={onPoint}
        onChoose={onChoose}
        className={row.kind === 'light' ? 'is-light' : 'is-drawn'}
        style={style}
        testId={`moss-settings-${row.id}`}
      />
    );
  }
  return (
    <div className={`mset-row is-${row.kind}`} data-row={row.id}>
      <Label row={row} />
      {body}
    </div>
  );
}

function SwitchRow({ row, mode, pointed, point }: SheetProps & { row: Row }) {
  const now = useMoss((s) => row.now(s));
  const was = useSettings((st) => st.was[row.id]);
  const pt = pointed?.row === row.id;
  return (
    <div
      className={`mset-switchrow ${pt ? 'is-pt' : ''} ${was !== undefined && was !== now ? 'is-changed' : ''}`}
      style={hueVars(row.hue, mode)}
      onPointerEnter={() => point(row.id, now)}
      onPointerLeave={() => point(row.id, null)}
    >
      <Label row={row} />
      <span className="mset-switch-at" data-mset-from={pt ? '' : undefined}>
        <Switch
          label={row.name}
          on={now === 'on'}
          onChange={(on) => {
            choose(row.id, on ? 'on' : 'off');
            point(row.id, on ? 'on' : 'off');
          }}
          testId={`moss-settings-${row.id}`}
        />
      </span>
    </div>
  );
}

// ---- The four IDEs: the look and the colors of each ----------------------------------------------------------

function IdeTable({ sheet, ...p }: SheetProps & { sheet: IdeId | null }) {
  return (
    <>
      <div className="mset-idehead" aria-hidden>
        <span className="tw-cap">Each IDE</span>
        <span className="tw-cap">Look</span>
        <span className="tw-cap">Colors</span>
      </div>
      {IDES.map((d) => (
        <IdeRow key={d.id} ide={d.id} lit={sheet === d.id} {...p} />
      ))}
    </>
  );
}

function IdeRow({ ide, lit, mode, pointed, point }: SheetProps & { ide: IdeId; lit: boolean }) {
  const look = useMoss((s) => rowOf(`look.${ide}`)?.now(s) ?? '');
  const colors = useMoss((s) => rowOf(`colors.${ide}`)?.now(s) ?? '');
  const lookRow = rowOf(`look.${ide}`) as Row;
  const colorsRow = rowOf(`colors.${ide}`) as Row;
  const wasLook = useSettings((st) => st.was[lookRow.id]);
  const wasColors = useSettings((st) => st.was[colorsRow.id]);
  const def = ideDef(ide);
  const notebook = def.engine === 'notebook';
  const style = hueVars(ide, mode);
  const onChoose = (row: string) => (id: string) => {
    choose(row, id);
    if (useSettings.getState().sheet !== ide) toggleSheet(ide);
  };
  return (
    <div
      className={`mset-row mset-iderow ${lit ? 'is-lit' : ''}`}
      style={style}
      data-mset-from={lit ? '' : undefined}
      data-row={`ide.${ide}`}
    >
      <button
        type="button"
        className="mset-idename"
        aria-expanded={lit}
        onClick={() => toggleSheet(ide)}
        data-testid={`moss-settings-ide-${ide}`}
      >
        <b>
          <span className="mset-mk">
            <Mark id={ide} size={15} />
          </span>
          {def.name}
        </b>
        <span>
          {nameOf(lookRow, look)} · {nameOf(colorsRow, colors)}
        </span>
      </button>
      <Choices
        label={`${def.name} look`}
        items={lookRow.choices().map((c) => ({
          id: c.id,
          name: c.name,
          content: <Fig id={lookFig(notebook, c.id)} w={44} h={27.5} big={false} />,
        }))}
        now={look}
        was={wasLook}
        pointed={pointed?.row === lookRow.id ? pointed.id : null}
        onPoint={(id) => point(lookRow.id, id)}
        onChoose={onChoose(lookRow.id)}
        names={false}
        pick="sm"
        anchor={false}
        className="is-looks"
        testId={`moss-settings-look-${ide}`}
      />
      <Choices
        label={`${def.name} colors`}
        items={colorsRow.choices().map((c) => ({
          id: c.id,
          name: c.name,
          content: <ThemeSwatch ide={ide} id={c.id} />,
        }))}
        now={colors}
        was={wasColors}
        pointed={pointed?.row === colorsRow.id ? pointed.id : null}
        onPoint={(id) => point(colorsRow.id, id)}
        onChoose={onChoose(colorsRow.id)}
        names={false}
        pick="none"
        anchor={false}
        className="is-colors"
        testId={`moss-settings-colors-${ide}`}
      />
    </div>
  );
}

// ---- The margin -----------------------------------------------------------------------------------------------

function Margin({
  pointed,
  point,
  ide,
  mode,
  room,
}: {
  pointed: Pointed | null;
  point: (row: string, id: string | null) => void;
  ide: IdeId | null;
  mode: ThreadMode;
  room: Room;
}) {
  let body: React.ReactNode;
  if (ide) body = <IdeSheet ide={ide} pointed={pointed} point={point} mode={mode} />;
  else if (pointed)
    body = <Preview key={`${pointed.row}:${pointed.id}`} pointed={pointed} room={room} />;
  else body = <Rest />;
  return (
    <>
      {body}
      <UndoLine mode={mode} />
    </>
  );
}

/** The margin at rest: how Settings works, and "Back to the defaults". */
function Rest() {
  const allFirst = useMoss((s) => allRows(s).every((r) => r.now(s) === r.first(s)));
  return (
    <div className="mset-how" data-testid="moss-settings-rest">
      <div>
        <SetIcon name="eye" size={14} />
        <span>Point at a choice: it shows larger here.</span>
      </div>
      <div>
        <SetIcon name="check" size={14} />
        <span>
          Click it: it applies at once. <kbd className="tw-kbd mset-kbd">⌘Z</kbd> undoes it.
        </span>
      </div>
      <div>
        <SetIcon name="sliders" size={14} />
        <span>
          Opens from the Moss menu, <kbd className="tw-kbd mset-kbd">⌘,</kbd> or the palette.{' '}
          <kbd className="tw-kbd mset-kbd">Esc</kbd> closes it.
        </span>
      </div>
      <div className="mset-reset">
        <SetIcon name="undo" size={14} />
        <span>
          <button
            type="button"
            className="mset-reset-btn"
            onClick={backToDefaults}
            disabled={allFirst}
            data-testid="moss-settings-defaults"
          >
            {allFirst ? 'These are the defaults' : 'Back to the defaults'}
          </button>
          {defaultsText()}
        </span>
      </div>
    </div>
  );
}

/** The larger drawing of the value that you point at, with its name and what it does. */
function Preview({ pointed, room }: { pointed: Pointed; room: Room }) {
  const row = rowOf(pointed.row);
  const s = useMoss();
  const now = row ? row.now(s) : '';
  if (!row) return null;
  const choice = row.choices().find((c) => c.id === pointed.id);
  if (!choice) return null;
  const isNow = now === choice.id;
  const twin = row.kind === 'switch';
  const hue = hueVars(row.hue, s.desktop);
  return (
    <div className="mset-pv" style={hue} data-testid="moss-settings-preview">
      {twin ? (
        <div className="mset-pvf is-twin" data-mset-to>
          {row.choices().map((c) => {
            const fig = figOf(row.id, c.id, s, room);
            return (
              <div key={c.id} className={`mset-pv-half ${c.id === now ? 'is-on' : ''}`}>
                {fig ? <Fig id={fig.id} big options={fig.options} /> : null}
                <span className="mset-pv-half-name">
                  {c.id === now ? <SetIcon name="check" size={11} weight={2} /> : null}
                  {c.name}
                </span>
              </div>
            );
          })}
          <span className="mset-pv-tag">
            <SetIcon name="eye" size={11} />
            Preview
          </span>
        </div>
      ) : (
        <div className="mset-pvf" data-mset-to>
          {row.kind === 'words' || row.kind === 'drawn' || row.kind === 'light' ? (
            <PreviewFig row={row.id} id={choice.id} room={room} />
          ) : null}
          <span className="mset-pv-tag">
            <SetIcon name="eye" size={11} />
            Preview
          </span>
        </div>
      )}
      <div className="mset-pvcap">
        <b>{twin ? row.name : choice.name}</b>
        <span className="tw-cap">{twin ? (now === 'on' ? 'On now' : 'Off now') : row.name}</span>
      </div>
      {twin ? (
        row.choices().map((c) => (
          <p key={c.id} className="mset-pv-text">
            <b>{c.name}:</b> <WithKeys text={c.idea} />
          </p>
        ))
      ) : (
        <p>{choice.idea}</p>
      )}
      <p className="mset-pv-act">
        {twin ? (
          <>
            The switch applies at once; <kbd className="tw-kbd mset-kbd">⌘Z</kbd> undoes it.
          </>
        ) : isNow ? (
          'In use now.'
        ) : (
          <>
            Click to use it. It applies at once; <kbd className="tw-kbd mset-kbd">⌘Z</kbd> undoes
            it.
          </>
        )}
      </p>
    </div>
  );
}

function PreviewFig({ row, id, room }: { row: string; id: string; room: Room }) {
  const s = useMoss();
  const fig = figOf(row, id, s, room);
  return fig ? <Fig id={fig.id} big options={fig.options} /> : null;
}

/** The sheet of an IDE in the margin: its looks large, its colors named, a sample, the settings of its look. */
function IdeSheet({
  ide,
  pointed,
  point,
  mode,
}: {
  ide: IdeId;
  pointed: Pointed | null;
  point: (row: string, id: string | null) => void;
  mode: ThreadMode;
}) {
  const def = ideDef(ide);
  const lookRow = rowOf(`look.${ide}`) as Row;
  const colorsRow = rowOf(`colors.${ide}`) as Row;
  const look = useMoss((s) => lookRow.now(s));
  const colors = useMoss((s) => colorsRow.now(s));
  const wasLook = useSettings((st) => st.was[lookRow.id]);
  const wasColors = useSettings((st) => st.was[colorsRow.id]);
  const s = useMoss();
  const prefs = prefRowsOf(ide, s);
  const ptColors = pointed?.row === colorsRow.id ? pointed.id : null;
  const ptLook = pointed?.row === lookRow.id ? pointed.id : null;
  const notebook = def.engine === 'notebook';
  const shown = themeDefOf(ide, ptColors ?? colors, mode);
  const lookName = lookDef(look as Parameters<typeof lookDef>[0]).name;
  const onChoose = (row: string) => (id: string) => choose(row, id);
  return (
    <div className="mset-ide" style={hueVars(ide, mode)} data-testid="moss-settings-ide-sheet">
      <div className="mset-ide-head">
        <span className="mset-mk" data-mset-to>
          <Mark id={ide} size={18} />
        </span>
        <b>{def.name}</b>
        <span>{def.way}</span>
        <button
          type="button"
          className="mset-ide-close"
          onClick={() => toggleSheet(null)}
          aria-label={`Close the sheet of ${def.name}`}
          title="Close"
        >
          <SetIcon name="x" size={13} />
        </button>
      </div>
      <h3 className="tw-cap">
        <b>Look</b>
      </h3>
      <Choices
        label={`${def.name} look`}
        items={lookRow.choices().map((c) => ({
          id: c.id,
          name: c.name,
          content: <Fig id={lookFig(notebook, c.id)} big />,
        }))}
        now={look}
        was={wasLook}
        pointed={ptLook}
        onPoint={(id) => point(lookRow.id, id)}
        onChoose={onChoose(lookRow.id)}
        anchor={false}
        className="is-sheet-looks"
        testId={`moss-settings-sheet-look-${ide}`}
      />
      <h3 className="tw-cap">
        <b>Colors</b>
      </h3>
      <Choices
        label={`${def.name} colors`}
        items={colorsRow.choices().map((c) => ({
          id: c.id,
          name: c.name,
          content: <ThemeSwatch ide={ide} id={c.id} w={34} h={22} />,
        }))}
        now={colors}
        was={wasColors}
        pointed={ptColors}
        onPoint={(id) => point(colorsRow.id, id)}
        onChoose={onChoose(colorsRow.id)}
        pick="none"
        anchor={false}
        className="is-sheet-colors"
        testId={`moss-settings-sheet-colors-${ide}`}
      />
      <Sample ide={ide} theme={shown} />
      {prefs.length > 0 ? (
        <>
          <h3 className="tw-cap">
            <b>In {lookName}</b> · {def.name}
          </h3>
          <div className="mset-prefs">
            {prefs.map((r) => (
              <Fragment key={r.id}>
                <span>{r.name}</span>
                <PrefControl row={r} />
              </Fragment>
            ))}
          </div>
        </>
      ) : null}
    </div>
  );
}

function PrefControl({ row }: { row: Row }) {
  const now = useMoss((s) => row.now(s));
  const was = useSettings((st) => st.was[row.id]);
  const choices = row.choices();
  if (choices.length === 2 && choices[0]?.id === 'on')
    return (
      <Switch
        label={row.name}
        on={now === 'on'}
        onChange={(on) => choose(row.id, on ? 'on' : 'off')}
        testId={`moss-settings-${row.id}`}
      />
    );
  return (
    <Words
      label={row.name}
      items={choices}
      now={now}
      was={was}
      onChoose={(id) => choose(row.id, id)}
      testId={`moss-settings-${row.id}`}
    />
  );
}

/** The quiet line of the last change, with its Undo. */
function UndoLine({ mode }: { mode: ThreadMode }) {
  const done = useSettings((s) => s.done);
  const n = useSettings((s) => s.n);
  const last = done[done.length - 1];
  if (!last) return null;
  const line = lineOf(last);
  const hue = last.reset ? 'home' : (rowOf(last.steps[0]?.row ?? '')?.hue ?? 'home');
  return (
    <div
      key={n}
      className="mset-undo"
      style={hueVars(hue, mode)}
      role="status"
      data-testid="moss-settings-undo"
    >
      <SetIcon name="undo" size={15} />
      <span>
        {line.what}: <b>{line.now}</b>
        {line.tail}
      </span>
      <button
        type="button"
        className="mset-undo-btn"
        onClick={() => undo()}
        data-testid="moss-settings-undo-button"
      >
        Undo <kbd className="tw-kbd mset-kbd">⌘Z</kbd>
      </button>
    </div>
  );
}
