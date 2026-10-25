/**
 * The start screen of Moss: open a folder, get a project from an address,
 * make a new project, or open a recent project. It shows when Moss starts
 * with no project in its launch context, from the project chooser ("Open
 * another project…"), from the Moss menu and from the palette.
 *
 * - Three styles, one setting (moss.ts startStyleOf): Sentence (the three
 *   ways in as one typeset sentence), Threads (each project a thread that
 *   leads into the window) and Ledger (a quiet ruled ledger with an empty
 *   line for the next project). The control is in the status line.
 * - The top bar keeps the frame of Threadwork: the chooser says "No project",
 *   the rooms sleep until a project opens, and the empty strip moves the window.
 * - Keys, only while it shows: ⌘O open a folder, ⌘L get a project from an
 *   address, ⌘N new project; ↑ ↓ choose, ↩ opens, Esc goes back or stops.
 * - Motion only on a change of state; with "reduce motion", fades only.
 */
import { useEffect, useRef } from 'react';
import { AppLogo } from '../../ui/AppLogo.tsx';
import { Glyph } from '../../ui/icons.tsx';
import { IDES } from '../ides.ts';
import { MossMenu } from '../MossMenu.tsx';
import {
  openRoom,
  type Room,
  START_STYLE_IDS,
  START_STYLE_NAMES,
  setStartStyle,
  startStyleOf,
  useMoss,
} from '../moss.ts';
import { Mark } from '../thread/art.tsx';
import {
  closeStart,
  getProject,
  makeProject,
  openFolder,
  openProject,
  setMode,
  stopClone,
} from './actions.ts';
import { Ledger } from './Ledger.tsx';
import { defaultParent, homeOf, type Project } from './model.ts';
import { StartIcon, useHue } from './parts.tsx';
import { useProjects } from './recent.ts';
import { Sentence } from './Sentence.tsx';
import { STARTS } from './starts.ts';
import { type StartMode, useStart } from './store.ts';
import { Threads } from './Threads.tsx';

/** What every style of the start screen gets. */
export interface StyleProps {
  /** The recent projects in their order, or null while Moss reads them. */
  projects: Project[] | null;
  /** The home folder, when the roots show it (for "~/…"). */
  home: string | null;
  /**
   * The folder of a new project or a clone: the chosen one, or the folder of the most recent
   * project (null when that is a home folder itself: you choose one).
   */
  parent: string | null;
  /** The frame of the start screen: the threads measure their parts in it. */
  frame: React.RefObject<HTMLDivElement | null>;
  /** The words of the list when Rumi did not give it. */
  failed: string | null;
}

/** "Rumi knows 4 projects". */
function knowsText(n: number): string {
  if (n === 0) return 'Moss knows no project yet';
  return `Moss knows ${n} ${n === 1 ? 'project' : 'projects'}`;
}

/** The keys of the status line, for the mode now. */
function keysText(mode: StartMode, running: boolean, behind: boolean): string {
  if (running) return 'esc stop';
  if (mode === 'clone') return '↩ get · esc back';
  if (mode === 'new') return '↑ ↓ start · ↩ make · esc back';
  return behind ? '↑ ↓ choose · ↩ open · esc back' : '↑ ↓ choose · ↩ open';
}

const isField = (t: EventTarget | null) =>
  t instanceof HTMLElement && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName));
const isControl = (t: EventTarget | null) =>
  isField(t) || (t instanceof HTMLElement && /^(BUTTON|A|SUMMARY)$/.test(t.tagName));

/** Focus a field of a form once it shows (the forms mark their fields). */
function focusField(name: string): void {
  requestAnimationFrame(() =>
    requestAnimationFrame(() =>
      document.querySelector<HTMLInputElement>(`[data-mst-field="${name}"]`)?.focus(),
    ),
  );
}

/** Light a row by the keys and move the focus with it when a row has the focus. */
function moveLit(step: number, count: number): void {
  if (count === 0) return;
  const s = useStart.getState();
  const lit = Math.max(0, Math.min(count - 1, s.lit + step));
  useStart.setState({ lit });
  const active = document.activeElement;
  if (active instanceof HTMLElement && active.dataset.mstRow !== undefined)
    document.querySelector<HTMLElement>(`[data-mst-row="${lit}"]`)?.focus();
}

/** The keys of the start screen. They work only while it shows. */
function useStartKeys(projects: Project[] | null, parent: string | null): void {
  const now = useRef({ projects, parent });
  now.current = { projects, parent };
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.isComposing) return;
      const s = useStart.getState();
      const { projects: list, parent: folder } = now.current;
      const k = e.key.toLowerCase();
      if (e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey && ['o', 'l', 'n'].includes(k)) {
        e.preventDefault();
        if (k === 'o') void openFolder();
        else {
          setMode(k === 'l' ? 'clone' : 'new');
          focusField(k === 'l' ? 'url' : 'name');
        }
        return;
      }
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      if (e.key === 'Escape') {
        e.preventDefault();
        if (s.clone && !s.clone.done) void stopClone();
        else if (s.say.kind === 'waiting') return;
        else if (s.mode !== 'first') setMode('first');
        else closeStart();
        return;
      }
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        const step = e.key === 'ArrowDown' ? 1 : -1;
        if (s.mode === 'new') {
          e.preventDefault();
          const at = STARTS.findIndex((x) => x.id === s.startId);
          const next = STARTS[(at + step + STARTS.length) % STARTS.length];
          if (next) useStart.setState({ startId: next.id });
        } else if (s.mode === 'first' && !isField(e.target)) {
          e.preventDefault();
          moveLit(step, list?.length ?? 0);
        }
        return;
      }
      if (e.key === 'Enter' && !isControl(e.target)) {
        e.preventDefault();
        if (s.mode === 'clone') void getProject(s.parent ?? folder);
        else if (s.mode === 'new') void makeProject(s.parent ?? folder);
        else {
          const p = list?.[s.lit];
          if (p && s.say.kind !== 'waiting') openProject(p.id);
        }
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);
}

/** The rooms of the rail. They sleep until a project opens. */
function StartRail({ awake, room }: { awake: boolean; room: Room }) {
  const rooms = [{ id: 'home', name: 'Home' }, ...IDES.map((d) => ({ id: d.id, name: d.name }))];
  const on = awake ? room : 'home';
  return (
    <nav className={`tw-rail mst-rail ${awake ? '' : 'is-asleep'}`} aria-label="Rooms of Moss">
      {rooms.map((r) => (
        <button
          key={r.id}
          type="button"
          className={r.id === on ? 'is-on' : ''}
          aria-current={r.id === on ? 'page' : undefined}
          disabled={!awake}
          title={awake ? undefined : 'The rooms open with a project'}
          onClick={() => {
            useStart.setState({ open: false, mode: 'first' });
            openRoom(r.id as Room);
          }}
          data-testid={`tw-rail-${r.id}`}
        >
          <Mark id={r.id} size={15} />
          {r.name}
        </button>
      ))}
    </nav>
  );
}

/** The project chooser of the top bar: "No project", or the project behind the start screen. */
function Chooser({ name, lit }: { name: string | null; lit: string | null }) {
  const hue = useHue(lit);
  return (
    <span
      // The chooser where the thread of the lit project arrives: a ring of its hue.
      key={lit ?? 'none'}
      className={`tw-crumb tw-home-repo mst-chooser ${lit ? 'is-lit' : ''}`}
      style={lit ? hue : undefined}
      data-mst-anchor="chooser"
      title={name ? `The project: ${name}` : 'No project is open'}
    >
      <Glyph name="island" size={13} />
      <b className={name ? 'tw-home-repo-name' : 'mst-none'}>{name ?? 'No project'}</b>
      <Glyph name="chevron-down" size={10} />
    </span>
  );
}

/** The style of the start screen: one calm control in the status line. */
function StylePick() {
  const style = useMoss((s) => startStyleOf(s));
  return (
    <span className="mst-stylepick">
      <span className="mst-stylepick-cap" aria-hidden>
        start screen
      </span>
      {START_STYLE_IDS.map((id) => (
        <button
          key={id}
          type="button"
          aria-pressed={style === id}
          aria-label={`Start screen: ${START_STYLE_NAMES[id]}`}
          className={style === id ? 'is-on' : ''}
          onClick={() => setStartStyle(id)}
          data-testid={`moss-start-style-${id}`}
        >
          {START_STYLE_NAMES[id]}
        </button>
      ))}
    </span>
  );
}

export function StartScreen({
  repoId,
  islands,
}: {
  /** The project that is open behind the start screen, when there is one. */
  repoId: string | null;
  islands: ReadonlyArray<{ repoId: string; name: string }>;
}) {
  const style = useMoss((s) => startStyleOf(s));
  const room = useMoss((s) => s.room);
  const mode = useStart((s) => s.mode);
  const behind = useStart((s) => s.behind);
  const chosen = useStart((s) => s.parent);
  const lit = useStart((s) => s.lit);
  const running = useStart((s) => s.clone !== null && !s.clone.done);
  const { projects, failed } = useProjects();
  const frame = useRef<HTMLDivElement | null>(null);
  const home = homeOf(projects?.map((p) => p.root) ?? []);
  // The folder of the most recent project, but never a home folder itself: then you choose one.
  const parent = chosen ?? defaultParent(projects);
  const behindName = behind ? (islands.find((i) => i.repoId === repoId)?.name ?? null) : null;
  const litIde =
    style === 'sentence' && mode === 'first' ? (projects?.[lit]?.facts.ide ?? null) : null;
  useStartKeys(projects, parent);

  // The keys of the start screen work at once: it takes the focus when it shows.
  useEffect(() => {
    frame.current?.focus({ preventScroll: true });
  }, []);

  // The lit project, for a change of the room while the start screen shows (⌃⌘1 to ⌃⌘4).
  const litId = projects?.[lit]?.id ?? null;
  useEffect(() => {
    useStart.setState({ litId });
  }, [litId]);

  const props: StyleProps = { projects, home, parent, frame, failed };
  return (
    <div
      ref={frame}
      className={`tw is-home mst mst-style-${style} is-${mode}`}
      data-testid="moss-start"
      data-style={style}
      data-mode={mode}
      tabIndex={-1}
    >
      <header className="tw-top mst-top" data-window-drag>
        {behind ? (
          <MossMenu compact />
        ) : (
          <span className="mst-logo" aria-hidden>
            <AppLogo app="moss" size={20} />
          </span>
        )}
        <Chooser name={behindName} lit={litIde} />
        {/* An empty part of the top bar: it moves the window, as the rest of the bar does. */}
        <span className="tw-home-grip" aria-hidden />
        <StartRail awake={behind} room={room} />
      </header>
      <main className="tw-body mst-body" aria-label="Start screen">
        {style === 'threads' ? (
          <Threads {...props} />
        ) : style === 'ledger' ? (
          <Ledger {...props} />
        ) : (
          <Sentence {...props} />
        )}
      </main>
      <footer className="tw-status mst-status">
        <span className="mst-status-now">
          <StartIcon name="folder" size={12} />
          <b>{behindName ? `${behindName} is open` : 'No project open'}</b>
        </span>
        {projects ? <span>{knowsText(projects.length)}</span> : null}
        <span className="tw-status-end">
          <span className="mst-status-keys">{keysText(mode, running, behind)}</span>
          <StylePick />
        </span>
      </footer>
    </div>
  );
}
