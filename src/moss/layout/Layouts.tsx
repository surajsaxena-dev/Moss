/**
 * Layouts: the places, the sizes and the open panes of an IDE in a look, with
 * a name. Focus, Balanced and Wide come with Moss; Save keeps the layout of
 * now as your own, and Reset gives back the first layout of the look.
 *
 * - The Layouts button of the status bar opens the cards. Each card draws its
 *   layout: where each pane is, in the colour of the pane.
 * - The palette has "Layout: Focus" and the others; Settings has the cards too.
 *
 * A layout opens and closes panes through the docking of the look in front
 * (Dock.tsx), so it works from the palette and from Settings as well.
 */
import { type CSSProperties, type FormEvent, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { toast } from '../../ui/toast.ts';
import { type IdeId, ideDef } from '../ides.ts';
import { LOOKS, type LookId } from '../looks.ts';
import { lookOf, useMoss } from '../moss.ts';
import type { Command } from '../Palette.tsx';
import { type DockState, useDocking } from './Dock.tsx';
import { fitsAlone, opened, setSheet, useWindowFit } from './fit.ts';
import {
  BUILT_IN,
  DOCK_PANES,
  type DockPane,
  isPreset,
  type Open,
  type Place,
  PRESET_NAME_MAX,
  type Preset,
  placeOf,
} from './model.ts';
import {
  deleteLayout,
  presetsOf,
  resetLayout,
  saveLayoutAs,
  setLayout,
  useLayoutOf,
  usePresets,
} from './store.ts';

/** The docking of the look in front, for the palette (it is outside the look). */
let front: DockState | null = null;

/**
 * The panes to open or close of a layout that you chose where its IDE does not show (Settings):
 * they open or close when the look of the IDE shows again.
 */
const pending = new Map<IdeId, Open>();

/** Open and close the panes of a look as a layout says. */
function applyOpen(d: DockState, open: Open): void {
  for (const p of DOCK_PANES) {
    const def = d.panes[p];
    const want = open[p];
    if (!def || want === undefined || want === def.open) continue;
    if (want) def.reopen?.();
    else def.close?.();
  }
}

/** Keep the docking of the look in front, and open the panes of a layout chosen in Settings. */
export function useFrontDocking(): void {
  const d = useDocking();
  useEffect(() => {
    front = d;
    const want = d ? pending.get(d.ide) : undefined;
    if (d && want) {
      pending.delete(d.ide);
      applyOpen(d, want);
    }
  });
  useEffect(
    () => () => {
      front = null;
    },
    [],
  );
}

/** The panes of a look that are open now: only the panes that the look has. */
function openOf(d: DockState): Open {
  const open: Open = {};
  for (const p of DOCK_PANES) {
    const def = d.panes[p];
    if (def) open[p] = def.open;
  }
  return open;
}

/** Give an IDE a layout: its places and sizes, and open or close its panes (now, or when it shows). */
export function applyLayout(
  ide: IdeId,
  look: LookId,
  preset: Preset,
  d: DockState | null = front,
): void {
  setLayout(ide, look, preset);
  if (d && d.ide === ide) applyOpen(d, preset.open);
  else pending.set(ide, preset.open);
}

/** The commands of the palette: the layouts of the IDE in its look, and Reset. */
export function layoutCommands(ide: IdeId): Command[] {
  const look = lookOf(ide, useMoss.getState());
  const list = [...BUILT_IN, ...presetsOf(ide, look)];
  return [
    ...list.map((p) => ({
      id: `layout-${p.id}`,
      title: `Layout: ${p.name}`,
      run: () => applyLayout(ide, look, p),
    })),
    {
      id: 'layout-reset',
      title: 'Layout: Reset (First Places and Sizes)',
      run: () => resetLayout(ide, look),
    },
  ];
}

const FRAME: Record<Place, string> = { left: 'is-left', right: 'is-right', bottom: 'is-bottom' };

/** A small picture of a layout: the panes at their places, in their colours. */
export function LayoutPicture({
  preset,
  panes,
}: {
  preset: Preset;
  /** The panes that the look has. */
  panes: readonly DockPane[];
}) {
  const at: Record<Place, DockPane[]> = { left: [], right: [], bottom: [] };
  for (const p of panes) if (preset.open[p] !== false) at[placeOf(preset.dock, p)].push(p);
  const has = (place: Place) => at[place].length > 0;
  const cls = `moss-lay-pic ${has('left') ? 'has-left' : ''} ${has('right') ? 'has-right' : ''} ${has('bottom') ? 'has-bottom' : ''}`;
  return (
    <span className={cls} aria-hidden>
      {(['left', 'right', 'bottom'] as const).map((place) =>
        has(place) ? (
          <i key={place} className={FRAME[place]} data-pane={at[place][at[place].length - 1]} />
        ) : null,
      )}
      <i className="is-editor" />
    </span>
  );
}

/** The Layouts button of a status bar, and its cards. */
export function LayoutsButton({ ide }: { ide: IdeId }) {
  const d = useDocking();
  useFrontDocking();
  const look = useMoss((s) => lookOf(ide, s));
  const folded = useWindowFit((s) => s.folded);
  const sheet = useWindowFit((s) => s.sheet);
  const [at, setAt] = useState<CSSProperties | null>(null);
  const button = useRef<HTMLButtonElement | null>(null);
  const box = useRef<HTMLDivElement | null>(null);
  const open = at !== null;
  const close = () => setAt(null);
  useEffect(() => {
    if (!open) return;
    const down = (e: PointerEvent) => {
      const t = e.target as Node;
      if (!box.current?.contains(t) && !button.current?.contains(t)) setAt(null);
    };
    const key = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.preventDefault();
      setAt(null);
      button.current?.focus();
    };
    const resize = () => setAt(null);
    document.addEventListener('pointerdown', down, true);
    window.addEventListener('keydown', key);
    window.addEventListener('resize', resize);
    window.setTimeout(() =>
      box.current?.querySelector<HTMLElement>('[aria-current="true"], .moss-lay-card')?.focus(),
    );
    return () => {
      document.removeEventListener('pointerdown', down, true);
      window.removeEventListener('keydown', key);
      window.removeEventListener('resize', resize);
    };
  }, [open]);
  if (!d) return null;

  // The cards stand over the whole window, by the button: above it in a status bar, below it in a top bar.
  // They go to the root of Moss, so a bar that cuts what overflows it (or moves with a transform) cannot hide them.
  const toggle = () => {
    const r = button.current?.getBoundingClientRect();
    if (open || !r) return setAt(null);
    const right = Math.max(12, window.innerWidth - r.right);
    setAt(
      r.top > window.innerHeight / 2
        ? { right, bottom: window.innerHeight - r.top + 8 }
        : { right, top: r.bottom + 8 },
    );
  };
  const host = button.current?.closest<HTMLElement>('.rumi-moss') ?? null;
  // A pane that the window folds: its chip shows it, in the place of the other side or as a sheet.
  const chips = DOCK_PANES.filter((p) => folded[p] && d.panes[p]);
  const show = (pane: DockPane) => {
    if (fitsAlone(useWindowFit.getState().width, pane)) opened(pane);
    else setSheet(sheet === pane ? null : pane);
  };
  return (
    <span className="moss-lay">
      {chips.map((p) => (
        <button
          type="button"
          key={p}
          className="moss-fold-chip"
          data-pane={p}
          aria-pressed={sheet === p}
          onClick={() => show(p)}
          title={`Show ${d.panes[p]?.name}: the window is too narrow for it beside the editor`}
          data-testid={`fold-${p}`}
        >
          <i className="moss-grip-chip" aria-hidden />
          {d.panes[p]?.name}
        </button>
      ))}
      <button
        ref={button}
        type="button"
        className="moss-lay-button"
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label="Layouts"
        onClick={toggle}
        data-testid="layouts-button"
      >
        <span className="moss-lay-mini" aria-hidden />
        {/* In a status bar that drops items to fit (useDropToFit), the word goes last; the picture stays. */}
        <span data-drop="0.5" aria-hidden>
          Layouts
        </span>
      </button>
      {at && host
        ? createPortal(
            <div
              ref={box}
              className={`moss-lay-sheet ${at.top !== undefined ? 'is-down' : ''}`}
              role="dialog"
              aria-label="Layouts"
              style={at}
              data-testid="layouts-sheet"
            >
              <LayoutCards ide={ide} look={look} d={d} onDone={close} />
            </div>,
            host,
          )
        : null}
    </span>
  );
}

/** The cards of the layouts of an IDE in a look, Save and Reset. Settings shows them too. */
export function LayoutCards({
  ide,
  look,
  d = front,
  onDone,
}: {
  ide: IdeId;
  look: LookId;
  d?: DockState | null;
  onDone?: () => void;
}) {
  const mine = usePresets(ide, look);
  const now = useLayoutOf(ide, look);
  const [name, setName] = useState('');
  const panes = d ? DOCK_PANES.filter((p) => d.panes[p]) : DOCK_PANES;
  const open = d ? openOf(d) : {};
  const lookName = LOOKS.find((l) => l.id === look)?.name ?? look;

  const apply = (p: Preset) => {
    applyLayout(ide, look, p, d);
    onDone?.();
  };
  const save = (e: FormEvent) => {
    e.preventDefault();
    const id = saveLayoutAs(ide, look, name, open);
    if (!id) return;
    toast(`Layout “${name.trim()}” saved.`);
    setName('');
  };
  const card = (p: Preset) => {
    const current = isPreset(p, now, open);
    return (
      <span className="moss-lay-item" key={p.id}>
        <button
          type="button"
          className="moss-lay-card"
          aria-current={current}
          onClick={() => apply(p)}
          data-testid={`layout-${p.id}`}
        >
          <LayoutPicture preset={p} panes={panes} />
          <span className="moss-lay-name">{p.name}</span>
        </button>
        {p.builtIn ? null : (
          <button
            type="button"
            className="moss-lay-forget"
            aria-label={`Delete the layout ${p.name}`}
            onClick={() => deleteLayout(ide, look, p.id)}
          >
            <svg viewBox="0 0 12 12" width="10" height="10" aria-hidden>
              <path d="M3 3l6 6M9 3l-6 6" />
            </svg>
          </button>
        )}
      </span>
    );
  };
  return (
    <div className="moss-lay-cards">
      <p className="moss-lay-head">
        <b>Layouts</b>
        <span>
          {ideDef(ide).name} · {lookName}
        </span>
      </p>
      <div className="moss-lay-grid">{[...BUILT_IN, ...mine].map(card)}</div>
      <form className="moss-lay-save" onSubmit={save}>
        <input
          aria-label="The name of the layout"
          placeholder="Name this layout"
          maxLength={PRESET_NAME_MAX}
          value={name}
          onChange={(e) => setName(e.target.value)}
          data-testid="layout-name"
        />
        <button type="submit" disabled={!name.trim()} data-testid="layout-save">
          Save
        </button>
      </form>
      <button
        type="button"
        className="moss-lay-reset"
        disabled={Object.keys(now.sizes).length === 0 && Object.keys(now.dock).length === 0}
        onClick={() => {
          resetLayout(ide, look);
          onDone?.();
        }}
        data-testid="layout-reset"
      >
        Reset to the first places and sizes
      </button>
    </div>
  );
}
