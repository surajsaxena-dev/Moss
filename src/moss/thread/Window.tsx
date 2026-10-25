/**
 * The frame of Threadwork: the top bar, the body and the status line of
 * Moss Home and of each IDE in the look Threadwork.
 *
 * - The top bar: the Moss menu, the path (it opens Go to File, ⌘P), the rail
 *   of the rooms with a pill that slides to the room in front, and the chips
 *   at the end (the consents of the repo, and what the room adds).
 * - The frame gives the hue of the room in front to its parts (--hue…), from
 *   the theme of the room (themes.ts). Moss Home has a hue of its own.
 * - An empty part of the top bar moves the window (data-window-drag).
 */
import {
  type ReactNode,
  type RefObject,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';
import { allowAccess, type RepoAccess, revokeAccess, useAccess } from '../../kernel/access.ts';
import { Glyph } from '../../ui/icons.tsx';
import { IDES } from '../ides.ts';
import { useDropToFit } from '../layout/index.ts';
import { MossMenu } from '../MossMenu.tsx';
import { openRoom, pulseOnRailOf, type Room, useMoss } from '../moss.ts';
// Pulse: its room on the rail, and the hosts that you allowed next to the consents.
import { HostsChip } from '../pulse/Hosts.tsx';
// Settings: while it shows, its tab ends the rail.
import { SettingsTab } from '../settings/rail.tsx';
import { closeSettings, useSettings } from '../settings/state.ts';
import { useCode } from '../store.ts';
import { useRailBreath } from '../switcher/railBreath.ts';
import { Mark } from './art.tsx';

/** The rooms of the rail: Moss Home, then the four IDEs. */
const ROOMS: ReadonlyArray<{ id: string; name: string }> = [
  { id: 'home', name: 'Home' },
  ...IDES.map((d) => ({ id: d.id, name: d.name })),
];

/** Pulse: its room after Gusto, unless you hid it (it shows while it is in front). */
const PULSE_ROOM = { id: 'pulse', name: 'Pulse' };

/**
 * The rail of the rooms. The pill slides to the room in front. With the
 * switcher (⌃⌘M) in the style Rail breath, the rail is the switcher: it
 * grows and its pill goes to the target (switcher/railBreath.ts).
 */
export function Rail({ room }: { room: Room }) {
  const box = useRef<HTMLDivElement | null>(null);
  const pulse = useMoss(pulseOnRailOf) || room === 'pulse';
  const rooms = pulse ? [...ROOMS, PULSE_ROOM] : ROOMS;
  const [pill, setPill] = useState<{ x: number; w: number } | null>(null);
  const breath = useRailBreath();
  const at = breath?.pill ?? null;
  // Settings: its tab is the room in front while it shows; a tab of a room goes back to that room.
  const settings = useSettings((s) => s.open);

  // biome-ignore lint/correctness/useExhaustiveDependencies: the pill moves to the new room (aria-current)
  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    const place = () => {
      const on = el.querySelector<HTMLElement>(
        at ? `[data-testid="tw-rail-${at}"]` : 'button[aria-current="page"]',
      );
      setPill(on ? { x: on.offsetLeft, w: on.offsetWidth } : null);
    };
    place();
    const r = new ResizeObserver(place);
    r.observe(el);
    return () => r.disconnect();
  }, [room, at, pulse, settings]);

  return (
    <nav
      ref={box}
      className={`tw-rail ${breath?.className ?? ''}`}
      aria-label="Rooms of Moss"
      data-testid="tw-rail"
      style={breath?.style}
    >
      {pill ? (
        <span
          className="tw-rail-pill"
          aria-hidden
          style={{ transform: `translateX(${pill.x - 3}px)`, width: pill.w }}
        />
      ) : null}
      {rooms.map((r) => (
        <button
          key={r.id}
          type="button"
          aria-current={room === r.id && !settings ? 'page' : undefined}
          onClick={() => {
            closeSettings();
            openRoom(r.id as Room);
          }}
          title={r.name}
          data-testid={`tw-rail-${r.id}`}
          {...breath?.button(r.id)}
        >
          <Mark id={r.id} size={15} />
          <span className="tw-rail-name">{r.name}</span>
        </button>
      ))}
      {settings ? <SettingsTab /> : null}
    </nav>
  );
}

/**
 * The path in the top bar: the repo, then the folders and the file in
 * front. A click opens Go to File (⌘P), as the key does.
 */
export function Crumb({ parts }: { parts: readonly string[] }) {
  const last = parts.length - 1;
  return (
    <button
      type="button"
      className="tw-crumb"
      onClick={() => useCode.setState({ palette: 'files', paletteScope: null })}
      aria-label={`${parts.join(' / ')}. Go to File (Command-P)`}
      title="Go to File (⌘P)"
      data-testid="moss-command-center"
    >
      <Glyph name="seek" size={13} />
      <span className="tw-crumb-path">
        {parts.map((p, i) =>
          // A folder can have the name of another part of the path: the place is the key.
          i === last ? (
            // biome-ignore lint/suspicious/noArrayIndexKey: the parts of a path keep their places
            <b key={`${i}:${p}`}>{p}</b>
          ) : (
            // biome-ignore lint/suspicious/noArrayIndexKey: the parts of a path keep their places
            <span key={`${i}:${p}`}>
              {p}
              {' / '}
            </span>
          ),
        )}
      </span>
      <kbd className="tw-kbd">⌘P</kbd>
    </button>
  );
}

/** What the end of a consent stops, for its question. */
const ENDS: Record<'write' | 'shell', { title: string; text: string }> = {
  write: {
    title: 'End the consent for changes?',
    text: 'The files of this repo become read-only in Moss. Your unsaved changes stay.',
  },
  shell: {
    title: 'End the consent for terminals?',
    text: 'The terminals, the kernels, the debug runs and the test runs of this repo stop now.',
  },
};

/**
 * A consent of the repo as a switch: "write" (a lock) or "terminals" (a
 * terminal). Off, the chip asks the kernel, which shows its own dialog. On,
 * the chip asks you first, in a small sheet under it: the end of a consent
 * stops work (a kernel loses its values), so one click never ends it.
 *
 * While the consent "write" is off, the chip is the consent bar of the room
 * (test ids consent-write and allow-write), as the chip of the other looks
 * is. The chip of "terminals" has test ids of its own: a panel can show the
 * consent bar of the terminals at the same time.
 */
export function ConsentSwitch({
  repoId,
  access,
  scope,
}: {
  repoId: string;
  access: RepoAccess | undefined;
  scope: 'write' | 'shell';
}) {
  const asking = useAccess((s) => s.asking[repoId] ?? null);
  const on = access ? (scope === 'write' ? access.write : access.shell) : false;
  const [confirm, setConfirm] = useState(false);
  const box = useRef<HTMLSpanElement | null>(null);
  const what = scope === 'write' ? 'changes' : 'terminals';
  const ids =
    scope === 'write'
      ? { off: 'consent-write', allow: 'allow-write' }
      : { off: 'consent-chip-shell', allow: 'allow-chip-shell' };

  // The sheet closes with Escape, with a click out of it, and when the consent ends anyway.
  useEffect(() => {
    if (!confirm) return;
    const down = (e: PointerEvent) => {
      if (!box.current?.contains(e.target as Node)) setConfirm(false);
    };
    const key = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.preventDefault();
      e.stopPropagation();
      setConfirm(false);
    };
    document.addEventListener('pointerdown', down, true);
    document.addEventListener('keydown', key, true);
    return () => {
      document.removeEventListener('pointerdown', down, true);
      document.removeEventListener('keydown', key, true);
    };
  }, [confirm]);
  useEffect(() => {
    if (!on) setConfirm(false);
  }, [on]);

  return (
    <span ref={box} className="tw-consent" data-testid={on ? undefined : ids.off}>
      <button
        type="button"
        className="tw-chip"
        aria-pressed={on}
        aria-haspopup={on ? 'dialog' : undefined}
        aria-expanded={on ? confirm : undefined}
        disabled={asking !== null}
        onClick={() => (on ? setConfirm((c) => !c) : void allowAccess(repoId, scope))}
        title={
          on
            ? `Moss can make ${what} in this repo. Select to end it.`
            : scope === 'write'
              ? 'Read only. Allow changes to edit files, use the language servers and make commits.'
              : 'Terminals are off. Allow terminals to open one, and to run kernels, tests and the debugger.'
        }
        aria-label={scope === 'write' ? 'Changes in this repo' : 'Terminals in this repo'}
        data-testid={on ? `access-${scope}` : ids.allow}
      >
        <Glyph name={scope === 'write' ? 'lock' : 'terminal'} size={13} />
        <span className={`tw-switch ${on ? 'is-on' : ''}`} aria-hidden />
      </button>
      {confirm ? (
        <div
          className="tw-consent-sheet"
          role="alertdialog"
          aria-labelledby={`tw-end-${scope}-title`}
          aria-describedby={`tw-end-${scope}-text`}
          data-testid={`end-${scope}-sheet`}
        >
          <p id={`tw-end-${scope}-title`} className="tw-consent-title">
            {ENDS[scope].title}
          </p>
          <p id={`tw-end-${scope}-text`} className="tw-consent-text">
            {ENDS[scope].text}
          </p>
          <div className="tw-consent-actions">
            <button
              type="button"
              className="tw-btn"
              // The safe choice has the focus: Return keeps the consent.
              // biome-ignore lint/a11y/noAutofocus: the focus goes to the safe button of the question
              autoFocus
              onClick={() => setConfirm(false)}
            >
              Keep
            </button>
            <button
              type="button"
              className="tw-btn is-danger"
              onClick={() => {
                setConfirm(false);
                void revokeAccess(repoId, scope);
              }}
              data-testid={`end-${scope}`}
            >
              End
            </button>
          </div>
        </div>
      ) : null}
    </span>
  );
}

/** The frame of a room of Threadwork. */
export function TwFrame({
  room,
  hue,
  crumb,
  crumbNode,
  chips,
  status,
  statusEnd,
  children,
  testId,
  className = '',
  bodyClassName = '',
  rootRef,
}: {
  room: Room;
  /** The hue of the room: an IDE id, or "home". */
  hue: string;
  crumb: readonly string[];
  /** Another control in the place of the path, for a room with no Go to File (Moss Home). */
  crumbNode?: ReactNode;
  chips?: ReactNode;
  status?: ReactNode;
  statusEnd?: ReactNode;
  children: ReactNode;
  testId?: string;
  className?: string;
  bodyClassName?: string;
  /** The root of the frame, for the keys of a room that also work in the top bar (Zeal). */
  rootRef?: RefObject<HTMLDivElement | null>;
}) {
  return (
    <div ref={rootRef} className={`tw is-${hue} ${className}`} data-testid={testId} data-tw-root>
      <header className="tw-top" data-window-drag>
        <MossMenu compact />
        {crumbNode ?? <Crumb parts={crumb} />}
        <Rail room={room} />
        <div className="tw-chips">
          <HostsChip />
          {chips}
        </div>
      </header>
      <div className={`tw-body ${bodyClassName}`}>{children}</div>
      <footer className="tw-status">
        {status}
        {statusEnd ? <span className="tw-status-end">{statusEnd}</span> : null}
      </footer>
    </div>
  );
}

/**
 * The status line of a narrow window keeps its most needed items: the others drop out whole
 * (useDropToFit), the highest `data-drop` first. The row is the footer of the frame, around `inside`.
 * Its items keep their width (moss-threadwork-science.css, moss-threadwork-code.css), so a row that is too narrow overflows
 * and the drop sees it.
 */
export function useStatusDrop(inside: RefObject<HTMLElement | null>): void {
  const row = useRef<HTMLElement | null>(null);
  // A layout effect: the row is known before the drop starts to watch it.
  useLayoutEffect(() => {
    row.current = inside.current?.closest<HTMLElement>('.tw-status') ?? null;
  }, [inside]);
  useDropToFit(row);
}
