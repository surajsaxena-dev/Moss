/**
 * Docking: each pane of a look (the side view, the tools, the panel, the
 * assistant) shows at its place, the left, the right or the foot.
 *
 * - A look wraps its tree in `<Docking>` with its panes, and puts a `<Berth>`
 *   where each place is. A berth shows the panes docked there that are open:
 *   two or more share it as tabs. The border of a berth changes the size of
 *   the place (Edge.tsx).
 * - The bar of a berth has a grip for each pane: its chip and its name. Drag
 *   it and three berths rise over the look; drop it on one and the pane moves
 *   there. The ⋯ menu and ⌃⌥ with an arrow on a grip do the same with keys.
 *   The × hides the pane in front; its icon in the bottom bar shows it again.
 * - A narrow window folds a side (fit.ts); a pane that does not fit even
 *   alone shows as a sheet over the editor.
 *
 * The assistant is not a pane of a look: Moss gives it to every look
 * (`ExtraPanes`).
 */
import {
  type CSSProperties,
  createContext,
  type KeyboardEvent,
  type ReactNode,
  type PointerEvent as ReactPointerEvent,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';
import { createPortal, flushSync } from 'react-dom';
import { create } from 'zustand';
import { toast } from '../../ui/toast.ts';
import { useFocusBack, useMenuFocus } from '../focus.ts';
import type { IdeId } from '../ides.ts';
import { lookOf, useMoss } from '../moss.ts';
import { Edge } from './Edge.tsx';
import {
  type Fit,
  fitsAlone,
  opened,
  PANE_MIN,
  type Side,
  setSheet,
  sheetForm,
  useFit,
  useWindowFit,
} from './fit.ts';
import {
  DOCK_PANES,
  type DockPane,
  FIRST_PLACE,
  PLACE_NAMES,
  PLACES,
  type Place,
  placeOf,
} from './model.ts';
import { movePane, useDock } from './store.ts';

export interface PaneDef {
  /** What shows in the pane. */
  node: ReactNode;
  /** True when you left the pane open. */
  open: boolean;
  /** The name of the pane in this look: "Files", "Reach". */
  name: string;
  /** Close the pane: the menu, or a drag that makes it too small. None: the pane never closes. */
  close?: () => void;
  /** Open the pane: a layout, or the "Open" of the note after a drag closed it. */
  reopen?: () => void;
}

export type Panes = Partial<Record<DockPane, PaneDef>>;

/** The panes that Moss gives to every look (the assistant). */
export const ExtraPanes = createContext<Panes>({});

export interface DockState {
  ide: IdeId;
  panes: Panes;
  /** The open panes at each place. */
  shown: Record<Place, DockPane[]>;
  /** The pane in front at each place. */
  front: Record<Place, DockPane | null>;
  /**
   * The pane whose first size the place takes: its own pane (the side view on the left, the tools
   * on the right, the panel at the foot) when it is there, else the first pane there. It does not
   * follow the tab in front, so a place keeps its size when you switch tabs.
   */
  lead: Record<Place, DockPane | null>;
  setFront: (place: Place, pane: DockPane) => void;
  fit: Fit;
  dock: Record<DockPane, Place>;
  sheet: DockPane | null;
  width: number;
}

const DockContext = createContext<DockState | null>(null);

/** The docking of the look in front: its panes and where they are. Null outside a look. */
export function useDocking(): DockState | null {
  return useContext(DockContext);
}

/**
 * The docking of the look in front, for the parts outside the look: the Layouts button of the
 * bottom bar and the palette. Null while no IDE shows.
 */
export const useFrontDock = create<{ d: DockState | null }>(() => ({ d: null }));

/** The pane in front at a place: the one that you chose, or the last that opened. */
function frontOf(list: DockPane[], chosen: DockPane | undefined): DockPane | null {
  if (chosen && list.includes(chosen)) return chosen;
  return list[list.length - 1] ?? null;
}

export function Docking({
  ide,
  panes,
  children,
}: {
  ide: IdeId;
  panes: Panes;
  children: ReactNode;
}) {
  const look = useMoss((s) => lookOf(ide, s));
  const saved = useDock(ide, look);
  const extra = useContext(ExtraPanes);
  const all: Panes = { ...extra, ...panes };
  const [chosen, setChosen] = useState<Partial<Record<Place, DockPane>>>({});
  const width = useWindowFit((s) => s.width);
  const sheet = useWindowFit((s) => s.sheet);

  const dock = {} as Record<DockPane, Place>;
  for (const p of DOCK_PANES) dock[p] = placeOf(saved, p);
  const open = DOCK_PANES.filter((p) => all[p]?.open);
  const shown: Record<Place, DockPane[]> = { left: [], right: [], bottom: [] };
  for (const p of open) shown[dock[p]].push(p);
  const front = {
    left: frontOf(shown.left, chosen.left),
    right: frontOf(shown.right, chosen.right),
    bottom: frontOf(shown.bottom, chosen.bottom),
  };
  const leadOf = (place: Place): DockPane | null =>
    shown[place].find((p) => FIRST_PLACE[p] === place) ?? shown[place][0] ?? null;
  const lead = { left: leadOf('left'), right: leadOf('right'), bottom: leadOf('bottom') };
  const mins = {
    left: front.left ? PANE_MIN[front.left] : 0,
    right: front.right ? PANE_MIN[front.right] : 0,
  };
  const fit = useFit({ left: shown.left.length > 0, right: shown.right.length > 0 }, shown, mins);

  // The fit of the window knows where the panes of the IDE in front dock.
  useEffect(() => {
    useWindowFit.setState({ dock: saved });
  }, [saved]);

  // A pane that opens comes to the front of its place, and its side shows in a narrow window.
  // One that does not fit even alone shows as a sheet; when it closes, the sheet ends.
  const before = useRef<readonly DockPane[] | null>(null);
  const openKey = open.join(',');
  // biome-ignore lint/correctness/useExhaustiveDependencies: runs when the set of open panes changes
  useEffect(() => {
    const was = before.current;
    before.current = open;
    if (!was) return;
    for (const p of open)
      if (!was.includes(p)) {
        setChosen((c) => ({ ...c, [dock[p]]: p }));
        if (dock[p] === 'bottom') continue;
        opened(p);
        if (!fitsAlone(useWindowFit.getState().width, p)) setSheet(p, true);
      }
    const now = useWindowFit.getState().sheet;
    if (now && was.includes(now) && !open.includes(now)) setSheet(null);
  }, [openKey]);

  // The assistant stays in view in a narrow window: when its side has no room for it even alone,
  // it shows as a sheet (Esc closes it), not folded away like a side view.
  const aiOpen = all.ai?.open === true;
  useEffect(() => {
    if (!aiOpen || dock.ai === 'bottom' || fitsAlone(width, 'ai')) return;
    if (!useWindowFit.getState().sheet) setSheet('ai', true);
  }, [aiOpen, dock.ai, width]);

  const state: DockState = {
    ide,
    panes: all,
    shown,
    front,
    lead,
    setFront: (place, pane) => setChosen((c) => ({ ...c, [place]: pane })),
    fit,
    dock,
    sheet,
    width,
  };
  // The bottom bar reads the docking of the look in front.
  useEffect(() => {
    useFrontDock.setState({ d: state });
  });
  useEffect(
    () => () => {
      useFrontDock.setState({ d: null });
    },
    [],
  );
  return (
    <DockContext.Provider value={state}>
      {children}
      <DragBerths />
    </DockContext.Provider>
  );
}

function isSheetAt(d: DockState, place: Place): boolean {
  return (
    place !== 'bottom' &&
    d.sheet !== null &&
    d.panes[d.sheet] !== undefined &&
    d.dock[d.sheet] === place &&
    !fitsAlone(d.width, d.sheet)
  );
}

/** The places that show a pane now (in its place, not as a sheet): for the grid of a look. */
export function useBerths(): Record<Place, boolean> {
  const d = useDocking();
  if (!d) return { left: false, right: false, bottom: false };
  return {
    left: d.fit.left && d.shown.left.length > 0,
    right: d.fit.right && d.shown.right.length > 0,
    bottom: d.shown.bottom.length > 0,
  };
}

/** The form of the berth around a pane: in its place, or a sheet over the editor. */
const BerthForm = createContext<'pane' | 'sheet' | 'full'>('pane');

/** The form of the berth around this pane. */
export function useBerthForm(): 'pane' | 'sheet' | 'full' {
  return useContext(BerthForm);
}

export function Berth({
  place,
  className = '',
  style,
  edgeClassName,
}: {
  place: Place;
  className?: string;
  style?: CSSProperties;
  /** A class for the border: "is-inside", "is-straddle". */
  edgeClassName?: string;
}) {
  const d = useDocking();
  if (!d) return null;
  if (d.sheet && isSheetAt(d, place)) return <Sheet d={d} pane={d.sheet} place={place} />;
  const list = d.shown[place];
  const front = d.front[place];
  if (list.length === 0 || !front) return null;
  if (place !== 'bottom' && !d.fit[place as Side]) return null;
  const def = d.panes[front];
  return (
    <div
      className={`moss-berth is-${place} ${className}`}
      data-place={place}
      data-front={front}
      data-testid={`berth-${place}`}
      style={style}
    >
      <Edge
        ide={d.ide}
        pane={place}
        at={place === 'left' ? 'end' : 'start'}
        name={def?.name}
        className={edgeClassName}
        {...(def?.close ? { onFold: def.close } : {})}
        {...(def?.reopen ? { onUnfold: def.reopen } : {})}
      />
      <BerthBar d={d} place={place} list={list} front={front} />
      {list.map((p) => (
        <div
          key={p}
          className="moss-berth-body"
          id={`moss-berth-${place}-${p}`}
          {...(list.length > 1 ? { role: 'tabpanel', 'aria-label': d.panes[p]?.name } : {})}
          hidden={p !== front}
          data-pane={p}
        >
          {d.panes[p]?.node}
        </div>
      ))}
    </div>
  );
}

/** A pane over the editor, in a window where it does not fit. Esc ends it. */
function Sheet({ d, pane, place }: { d: DockState; pane: DockPane; place: Place }) {
  const def = d.panes[pane];
  const box = useRef<HTMLElement | null>(null);
  const form = sheetForm(pane, d.width);
  useFocusBack(true);
  useEffect(() => {
    box.current?.focus({ preventScroll: true });
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented) return;
      const t = e.target as HTMLElement | null;
      if (t?.closest('[role="menu"], [role="dialog"], .rumi-palette')) return;
      // A sheet that opened with its pane closes the pane; one that you asked for only ends.
      const auto = useWindowFit.getState().sheetAuto;
      setSheet(null);
      if (auto) def?.close?.();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [def]);
  if (!def) return null;
  return (
    <BerthForm.Provider value={form}>
      <section
        ref={box}
        className={`moss-berth is-sheet is-${form} at-${place}`}
        aria-label={def.name}
        tabIndex={-1}
        data-front={pane}
        data-testid={pane === 'tools' ? 'code-tools-sheet' : `berth-sheet-${pane}`}
      >
        <div className="moss-berth-body" data-pane={pane}>
          {def.node}
        </div>
      </section>
    </BerthForm.Provider>
  );
}

const ARROWS = { ArrowLeft: 'left', ArrowRight: 'right', ArrowDown: 'bottom' } as const;
const KEYS: Record<Place, string> = { left: '⌃⌥←', right: '⌃⌥→', bottom: '⌃⌥↓' };

/** The bar of a berth: a grip (a tab when the place is shared) for each pane, the ⋯ menu, and the × that hides it. */
function BerthBar({
  d,
  place,
  list,
  front,
}: {
  d: DockState;
  place: Place;
  list: DockPane[];
  front: DockPane;
}) {
  const look = useMoss((s) => lookOf(d.ide, s));
  const [menu, setMenu] = useState(false);
  const more = useRef<HTMLButtonElement | null>(null);
  const box = useRef<HTMLDivElement | null>(null);
  const bar = useRef<HTMLDivElement | null>(null);
  useMenuFocus(menu, box, more, () => setMenu(false));
  useEffect(() => {
    if (!menu) return;
    const down = (e: PointerEvent) => {
      const t = e.target as Node;
      if (!box.current?.contains(t) && !more.current?.contains(t)) setMenu(false);
    };
    document.addEventListener('pointerdown', down, true);
    return () => document.removeEventListener('pointerdown', down, true);
  }, [menu]);
  const tabs = list.length > 1;
  const def = d.panes[front];

  const move = (pane: DockPane, to: Place) => {
    setMenu(false);
    if (d.dock[pane] === to) return;
    movePane(d.ide, look, pane, to);
    d.setFront(to, pane);
    if (to !== 'bottom') opened(pane);
    toast(`${d.panes[pane]?.name ?? 'The pane'} moved to the ${PLACE_NAMES[to].toLowerCase()}.`);
  };

  const onKey = (pane: DockPane) => (e: KeyboardEvent<HTMLButtonElement>) => {
    const to = ARROWS[e.key as keyof typeof ARROWS];
    if (e.ctrlKey && e.altKey && !e.metaKey && to) {
      e.preventDefault();
      move(pane, to);
      return;
    }
    if (!tabs || (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight')) return;
    e.preventDefault();
    const at = list.indexOf(pane) + (e.key === 'ArrowRight' ? 1 : -1);
    const next = list[(at + list.length) % list.length];
    if (!next) return;
    // The new tab takes the focus at once, so the next key (⌃⌥ and an arrow) moves the pane in front.
    flushSync(() => d.setFront(place, next));
    bar.current?.querySelector<HTMLElement>(`[data-grip="${next}"]`)?.focus();
  };

  return (
    <div
      ref={bar}
      className="moss-berth-bar"
      {...(tabs
        ? { role: 'tablist', 'aria-label': `The ${PLACE_NAMES[place].toLowerCase()}` }
        : {})}
    >
      {list.map((p) => (
        <button
          type="button"
          key={p}
          className="moss-grip"
          data-grip={p}
          data-pane={p}
          {...(tabs
            ? {
                role: 'tab',
                'aria-selected': p === front,
                'aria-controls': `moss-berth-${place}-${p}`,
              }
            : {})}
          tabIndex={tabs && p !== front ? -1 : 0}
          title={`${d.panes[p]?.name}: drag to move it, or ⌃⌥ and an arrow`}
          onClick={() => d.setFront(place, p)}
          onPointerDown={(e) => startDrag(e, p, d.panes[p]?.name ?? '', move)}
          onKeyDown={onKey(p)}
          data-testid={`grip-${p}`}
        >
          <i className="moss-grip-chip" aria-hidden />
          <span>{d.panes[p]?.name}</span>
        </button>
      ))}
      <span className="moss-berth-gap" />
      <button
        ref={more}
        type="button"
        className="moss-berth-more"
        aria-haspopup="menu"
        aria-expanded={menu}
        aria-label={`Move ${def?.name ?? 'the pane'}`}
        onClick={() => setMenu(!menu)}
        data-testid={`berth-more-${place}`}
      >
        <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden>
          <circle cx="3.5" cy="8" r="1.3" />
          <circle cx="8" cy="8" r="1.3" />
          <circle cx="12.5" cy="8" r="1.3" />
        </svg>
      </button>
      {def?.close ? (
        <button
          type="button"
          className="moss-berth-more is-hide"
          aria-label={`Hide ${def.name}`}
          title={`Hide ${def.name}`}
          onClick={def.close}
          data-testid={`berth-hide-${place}`}
        >
          <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden>
            <path d="M4.5 4.5l7 7M11.5 4.5l-7 7" />
          </svg>
        </button>
      ) : null}
      {menu ? (
        <div ref={box} className="moss-berth-menu" role="menu" aria-label={`Move ${def?.name}`}>
          {PLACES.map((to) => (
            <button
              type="button"
              key={to}
              role="menuitemradio"
              aria-checked={d.dock[front] === to}
              onClick={() => move(front, to)}
              data-testid={`move-${to}`}
            >
              <span>Move to {PLACE_NAMES[to]}</span>
              <kbd>{KEYS[to]}</kbd>
            </button>
          ))}
          {def?.close ? (
            <>
              <hr />
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setMenu(false);
                  def.close?.();
                }}
              >
                Hide {def.name}
              </button>
            </>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

interface Drag {
  pane: DockPane;
  name: string;
  over: Place | null;
  x: number;
  y: number;
  /** The box of the look, where the berths rise. */
  box: { left: number; top: number; width: number; height: number };
  host: HTMLElement;
}

const useDrag = create<{ drag: Drag | null }>(() => ({ drag: null }));

/** The place under the pointer, as a share of the look: the outer parts are the sides, the lower middle the foot. */
export function placeAt(fx: number, fy: number): Place | null {
  if (fx < 0 || fx > 1 || fy < 0 || fy > 1) return null;
  if (fx < 0.3) return 'left';
  if (fx > 0.7) return 'right';
  return fy > 0.55 ? 'bottom' : null;
}

function startDrag(
  e: ReactPointerEvent<HTMLElement>,
  pane: DockPane,
  name: string,
  move: (pane: DockPane, to: Place) => void,
): void {
  if (e.button !== 0) return;
  const root = e.currentTarget.closest<HTMLElement>('[data-moss-layout]');
  if (!root) return;
  const x0 = e.clientX;
  const y0 = e.clientY;
  const pointer = e.pointerId;
  let started = false;
  const onMove = (ev: PointerEvent) => {
    if (ev.pointerId !== pointer) return;
    if (!started) {
      if (Math.hypot(ev.clientX - x0, ev.clientY - y0) < 6) return;
      started = true;
      const r = root.getBoundingClientRect();
      root.classList.add('is-docking');
      useDrag.setState({
        drag: {
          pane,
          name,
          over: null,
          x: ev.clientX,
          y: ev.clientY,
          box: { left: r.left, top: r.top, width: r.width, height: r.height },
          host: root.closest<HTMLElement>('.rumi-moss') ?? document.body,
        },
      });
    }
    const drag = useDrag.getState().drag;
    if (!drag) return;
    const { box } = drag;
    const over = placeAt((ev.clientX - box.left) / box.width, (ev.clientY - box.top) / box.height);
    useDrag.setState({ drag: { ...drag, over, x: ev.clientX, y: ev.clientY } });
  };
  const end = (ev: PointerEvent) => {
    if (ev.pointerId !== pointer) return;
    window.removeEventListener('pointermove', onMove);
    window.removeEventListener('pointerup', end);
    window.removeEventListener('pointercancel', end);
    root.classList.remove('is-docking');
    const drag = useDrag.getState().drag;
    useDrag.setState({ drag: null });
    if (drag?.over && ev.type === 'pointerup') move(pane, drag.over);
  };
  window.addEventListener('pointermove', onMove);
  window.addEventListener('pointerup', end);
  window.addEventListener('pointercancel', end);
}

/** The three berths that rise while you drag a pane, and the name of the pane by the pointer. */
function DragBerths() {
  const drag = useDrag((s) => s.drag);
  const d = useDocking();
  const [risen, setRisen] = useState(false);
  const on = drag !== null;
  useLayoutEffect(() => {
    if (!on) {
      setRisen(false);
      return;
    }
    const f = window.requestAnimationFrame(() => setRisen(true));
    return () => window.cancelAnimationFrame(f);
  }, [on]);
  if (!drag || !d) return null;
  const note = (place: Place) => {
    if (d.dock[drag.pane] === place) return 'Here now';
    return d.shown[place].some((p) => p !== drag.pane) ? 'Shares as a tab' : '';
  };
  return createPortal(
    <div
      className={`moss-docking ${risen ? 'is-on' : ''}`}
      style={{
        left: drag.box.left,
        top: drag.box.top,
        width: drag.box.width,
        height: drag.box.height,
      }}
      aria-hidden
      data-testid="dock-berths"
    >
      {PLACES.map((p) => (
        <div
          key={p}
          className={`moss-dock-zone is-${p} ${drag.over === p ? 'is-over' : ''}`}
          data-pane={drag.pane}
          data-zone={p}
        >
          <b>{PLACE_NAMES[p]}</b>
          <small>{note(p)}</small>
        </div>
      ))}
      <div
        className="moss-dock-ghost"
        data-pane={drag.pane}
        style={{ left: drag.x - drag.box.left, top: drag.y - drag.box.top }}
      >
        <i className="moss-grip-chip" />
        {drag.name}
      </div>
    </div>,
    drag.host,
  );
}
