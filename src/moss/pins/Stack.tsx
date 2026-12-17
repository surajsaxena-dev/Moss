/**
 * The side view: a stack of the views that you pinned, and the guest after them (model.ts).
 *
 * - A click on a title folds or opens its row. A folded row keeps one fact: the changed files, the
 *   open files.
 * - Drag a title to move its row. While you drag, the rows fold and gather under the pointer, so one
 *   step is always one line, also past a tall file tree. Option and an arrow move it from the keys.
 * - A short list (Changes, Open files) takes the height that it needs, and the other views the rest.
 *   Drag the border under an open row to size them yourself: it and the next open row share the
 *   height. A double-click brings back the first heights.
 * - "Views" lists every view by its name: a click opens it, its pin keeps it.
 */
import {
  Fragment,
  type KeyboardEvent,
  type ReactNode,
  type PointerEvent as ReactPointerEvent,
  useEffect,
  useId,
  useRef,
  useState,
} from 'react';
import { flushSync } from 'react-dom';
import { Glyph, type GlyphName } from '../../ui/icons.tsx';
import { keyOf } from '../bar/model.ts';
import { type ExtView, useHomes } from '../extensions/host.ts';
import { useMenuFocus } from '../focus.ts';
import { useRepoGit } from '../git/store.ts';
import type { IdeDef } from '../ides.ts';
import { lookOf, useMoss } from '../moss.ts';
import { SIDE_VIEWS, SideBody, useProblemCount } from '../soul.tsx';
import { type SoulSide, useCode } from '../store.ts';
import type { LinkMark } from '../Tree.tsx';
import { sideCaption } from '../thread/codemodel.ts';
import {
  isExtPin,
  type PinId,
  partnerOf,
  ROW_LINE,
  ROW_MIN,
  type Row,
  resized,
  rowsOf,
  tracksOf,
} from './model.ts';
import {
  dropGuest,
  evenHeights,
  fitsHere,
  moveRow,
  setHeights,
  setRowOpen,
  showSide,
  togglePin,
  usePins,
} from './store.ts';
import { useOpenFiles } from './views.tsx';

/** The view that an IDE brings itself: the contents of a notebook, its threads. */
export interface OwnView {
  title: string;
  glyph: GlyphName;
  node: ReactNode;
}

interface Lift {
  id: PinId;
  from: number;
  to: number;
  /** The space over the rows while they gather under the pointer. */
  top: number;
  by: number;
}

const NO_VIEWS: readonly ExtView[] = [];

const ARROWS: Record<string, 1 | -1> = { ArrowUp: -1, ArrowDown: 1 };

export function PinStack({
  def,
  repoId,
  islands,
  writable,
  marks,
  own,
  extra,
}: {
  def: IdeDef;
  repoId: string;
  islands: ReadonlyArray<{ repoId: string; name: string }>;
  writable: boolean;
  marks?: ReadonlyMap<string, LinkMark> | null;
  own?: OwnView | null;
  /** More controls at the foot of the stack (the pin of a slab). */
  extra?: ReactNode;
}) {
  const pins = usePins((s) => s.pins);
  const guest = usePins((s) => s.guest);
  const side = useCode((s) => s.side);
  // The look decides where Blueprint shows, so a change of look reads the rows again.
  useMoss((s) => lookOf(def.id, s));
  // The views of your extensions come and go with their home.
  const added = useHomes((s) => s.homes[repoId]?.views) ?? NO_VIEWS;
  const hasOwn = Boolean(own);
  useEffect(() => {
    usePins.setState({ own: hasOwn });
    return () => usePins.setState({ own: false });
  }, [hasOwn]);
  const fits = (id: PinId) => (id === 'own' ? hasOwn : fitsHere(id, def.id));
  const rows = rowsOf(pins, side, fits, guest?.id === side ? guest.size : undefined);

  const box = useRef<HTMLDivElement | null>(null);
  // Many open rows scroll: the view that you opened last comes in sight.
  const last = usePins((s) => s.last);
  useEffect(() => {
    if (last)
      box.current
        ?.querySelector(`:scope > [data-pin="${last}"]`)
        ?.scrollIntoView({ block: 'nearest' });
  }, [last]);
  const [lift, setLift] = useState<Lift | null>(null);
  const [live, setLive] = useState<number[] | null>(null);
  const [said, setSaid] = useState('');
  /** A drag ends with a click on the title under the pointer: that click folds nothing. */
  const dragged = useRef(false);

  const nameOf = (id: PinId) =>
    id === 'own'
      ? (own?.title ?? '')
      : isExtPin(id)
        ? (added.find((v) => `ext:${v.id}` === id)?.name ?? 'View')
        : sideCaption(
            def.flavor === 'java',
            id,
            SIDE_VIEWS.find((v) => v.id === id)?.title ?? 'Files',
          );
  const glyphOf = (id: PinId): GlyphName =>
    (id === 'own'
      ? own?.glyph
      : isExtPin(id)
        ? 'layers'
        : SIDE_VIEWS.find((v) => v.id === id)?.glyph) ?? 'files';
  const pinned = rows.filter((r) => r.pinned);

  const pickUp = (e: ReactPointerEvent<HTMLElement>, row: Row, from: number) => {
    dragged.current = false;
    if (e.button !== 0 || !row.pinned || pinned.length < 2 || !box.current) return;
    if ((e.target as HTMLElement).closest('[data-still]')) return;
    const y0 = e.clientY;
    const head = e.currentTarget.getBoundingClientRect().top;
    const top = Math.max(0, head - box.current.getBoundingClientRect().top - from * ROW_LINE);
    let now: Lift | null = null;
    const move = (m: PointerEvent) => {
      const by = m.clientY - y0;
      if (!now && Math.abs(by) < 5) return;
      dragged.current = true;
      const last = pinned.length - 1;
      const hold = (n: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, n));
      now = {
        id: row.id,
        from,
        top,
        to: hold(from + Math.round(by / ROW_LINE), 0, last),
        by: hold(by, -from * ROW_LINE, (last - from) * ROW_LINE),
      };
      setLift(now);
    };
    const end = (ok: boolean) => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      window.removeEventListener('pointercancel', stop);
      window.removeEventListener('keydown', esc, true);
      if (now && ok) moveRow(row.id, now.to);
      setLift(null);
    };
    const up = () => end(true);
    const stop = () => end(false);
    const esc = (k: globalThis.KeyboardEvent) => {
      if (k.key !== 'Escape' || !now) return;
      k.preventDefault();
      k.stopPropagation();
      end(false);
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
    window.addEventListener('pointercancel', stop);
    window.addEventListener('keydown', esc, true);
  };

  const moveByKey = (e: KeyboardEvent<HTMLElement>, row: Row, i: number) => {
    const step = e.altKey && !e.metaKey && !e.ctrlKey ? ARROWS[e.key] : undefined;
    if (!step || !row.pinned) return;
    e.preventDefault();
    e.stopPropagation();
    const to = i + step;
    if (to < 0 || to >= pinned.length) return;
    const title = e.currentTarget;
    flushSync(() => moveRow(row.id, to));
    title.focus();
    setSaid(`${nameOf(row.id)} is at place ${to + 1} of ${pinned.length}.`);
  };

  const heights = () =>
    [...(box.current?.querySelectorAll<HTMLElement>(':scope > [data-pin]') ?? [])].map(
      (el) => el.getBoundingClientRect().height,
    );

  const size = (e: ReactPointerEvent<HTMLElement>, i: number) => {
    if (e.button !== 0) return;
    e.preventDefault();
    const y0 = e.clientY;
    const start = heights();
    let now = start;
    const move = (m: PointerEvent) => {
      now = resized(rows, start, i, m.clientY - y0);
      setLive(now);
    };
    const end = (ok: boolean) => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      window.removeEventListener('pointercancel', stop);
      if (ok && now !== start) setHeights(rows, now);
      setLive(null);
    };
    const up = () => end(true);
    const stop = () => end(false);
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
    window.addEventListener('pointercancel', stop);
  };

  // While a row is up, the pins stand in their new order.
  const shown = lift
    ? (() => {
        const a = [...pinned];
        const up = a.splice(lift.from, 1);
        a.splice(lift.to, 0, ...up);
        return a;
      })()
    : rows;

  return (
    <div className={`moss-pins ${lift ? 'is-lifting' : ''}`} data-testid="moss-pins">
      <div
        ref={box}
        className="moss-pins-rows"
        style={{
          gridTemplateRows: lift ? `repeat(${shown.length}, ${ROW_LINE}px)` : tracksOf(rows, live),
          ...(lift ? { paddingTop: lift.top } : {}),
        }}
      >
        {shown.map((row, i) => {
          const at = rows.indexOf(row);
          const up = lift?.id === row.id;
          const open = row.open && !lift;
          return (
            <PinRow
              key={row.id}
              row={row}
              open={open}
              up={up}
              shift={up && lift ? lift.by - (lift.to - lift.from) * ROW_LINE : 0}
              size={live?.[at] ?? row.size}
              glyph={glyphOf(row.id)}
              name={nameOf(row.id)}
              repoId={repoId}
              onFold={() => {
                if (dragged.current) dragged.current = false;
                else if (row.pinned) setRowOpen(row.id, !row.open);
                else dropGuest();
              }}
              onLift={(e) => pickUp(e, row, at)}
              onKey={(e) => moveByKey(e, row, at)}
              {...(open && partnerOf(rows, at) >= 0
                ? {
                    onSize: (e: ReactPointerEvent<HTMLElement>) => size(e, at),
                    onSizeKey: (by: number) => setHeights(rows, resized(rows, heights(), at, by)),
                  }
                : {})}
              last={i === shown.length - 1}
            >
              {row.id === 'own' ? (
                own?.node
              ) : (
                <SideBody id={row.id} repoId={repoId} writable={writable} marks={marks} def={def} />
              )}
            </PinRow>
          );
        })}
      </div>
      <div className="moss-pins-foot">
        <ViewsMenu def={def} rows={rows} nameOf={nameOf} fits={fits} added={added} />
        <span className="flex-1" />
        {extra}
        {islands.length > 1 ? (
          <select
            className="rumi-moss-select"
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
        ) : null}
      </div>
      <span className="sr-only" role="status">
        {said}
      </span>
    </div>
  );
}

function PinRow({
  row,
  open,
  up,
  shift,
  size,
  glyph,
  name,
  repoId,
  onFold,
  onLift,
  onKey,
  onSize,
  onSizeKey,
  last,
  children,
}: {
  row: Row;
  open: boolean;
  up: boolean;
  shift: number;
  size: number;
  glyph: GlyphName;
  name: string;
  repoId: string;
  onFold(): void;
  onLift(e: ReactPointerEvent<HTMLElement>): void;
  onKey(e: KeyboardEvent<HTMLElement>): void;
  onSize?(e: ReactPointerEvent<HTMLElement>): void;
  onSizeKey?(by: number): void;
  last: boolean;
  children: ReactNode;
}) {
  const body = useId();
  return (
    <section
      className={`moss-pin ${open ? 'is-open' : ''} ${up ? 'is-up' : ''} ${row.pinned ? '' : 'is-guest'} ${last ? 'is-last' : ''}`}
      data-pin={row.id}
      data-testid={`pin-${row.id}`}
      aria-label={name}
      style={up ? { transform: `translateY(${shift}px)` } : undefined}
    >
      <header className="moss-pin-head" onPointerDown={onLift}>
        <button
          type="button"
          className="moss-pin-title"
          aria-expanded={open}
          aria-controls={open ? body : undefined}
          title={row.pinned ? `${name}: click to fold, drag to move (⌥↑ ⌥↓)` : name}
          onClick={onFold}
          onKeyDown={onKey}
        >
          <Glyph name="chevron-right" size={11} />
          <Glyph name={glyph} size={13} />
          <span className="moss-pin-name">{name}</span>
          {open || row.id === 'own' ? null : <RowFact id={row.id} repoId={repoId} />}
        </button>
        {row.id === 'own' ? null : (
          <button
            type="button"
            className="moss-pin-icon"
            data-still
            aria-pressed={row.pinned}
            aria-label={`Pin ${name}`}
            title={
              row.pinned
                ? 'Pinned: it stays in every IDE. Click to take it off.'
                : 'Pin: it stays here'
            }
            onClick={() => togglePin(row.id as SoulSide)}
            data-testid={`pin-toggle-${row.id}`}
          >
            <Glyph name="pin" size={12} />
          </button>
        )}
      </header>
      {open ? (
        <div className="moss-pin-body" id={body}>
          {children}
        </div>
      ) : null}
      {onSize && onSizeKey ? (
        // biome-ignore lint/a11y/useSemanticElements: an hr cannot take the focus and the arrow keys.
        <div
          role="separator"
          tabIndex={0}
          aria-orientation="horizontal"
          aria-label={`Resize ${name.toLowerCase()}`}
          aria-valuemin={ROW_MIN}
          aria-valuenow={Math.round(size)}
          className="rumi-edge is-y at-end is-straddle"
          data-testid={`pin-edge-${row.id}`}
          onPointerDown={onSize}
          onDoubleClick={evenHeights}
          onKeyDown={(e) => {
            const step = ARROWS[e.key];
            if (!step) return;
            e.preventDefault();
            onSizeKey(step * (e.shiftKey ? 48 : 16));
          }}
        />
      ) : null}
    </section>
  );
}

/** The one fact of a folded row. */
function RowFact({ id, repoId }: { id: SoulSide; repoId: string }) {
  if (id === 'scm') return <ChangesFact repoId={repoId} />;
  if (id === 'open') return <OpenFact repoId={repoId} />;
  if (id === 'problems') return <ProblemsFact />;
  if (id === 'files' || id === 'timeline') return <FrontFact repoId={repoId} />;
  return null;
}

const Fact = ({ children }: { children: ReactNode }) => (
  <span className="moss-pin-fact">{children}</span>
);

function ChangesFact({ repoId }: { repoId: string }) {
  const n = useRepoGit(repoId).status?.entries.length ?? 0;
  return n > 0 ? <Fact>{n === 1 ? '1 file' : `${n} files`}</Fact> : null;
}

function OpenFact({ repoId }: { repoId: string }) {
  const n = useOpenFiles(repoId).length;
  return n > 0 ? <Fact>{n}</Fact> : null;
}

function ProblemsFact() {
  const n = useProblemCount();
  return n > 0 ? <Fact>{n}</Fact> : null;
}

function FrontFact({ repoId }: { repoId: string }) {
  const front = useOpenFiles(repoId).find((f) => f.front);
  return front ? <Fact>{front.name}</Fact> : null;
}

/**
 * True when the key of a view opens its row here. In Atman and Zeal most keys open a pane of the IDE
 * (the debugger of Atman) or a sheet (Git), so their rows show no key.
 */
const opensRow = (def: IdeDef, id: SoulSide) =>
  def.engine === 'workbench' || id === 'files' || (def.engine === 'notebook' && id === 'search');

/** Every view of the side by its name: a click opens it, its pin keeps it on the left. */
function ViewsMenu({
  def,
  rows,
  nameOf,
  fits,
  added,
}: {
  def: IdeDef;
  rows: readonly Row[];
  nameOf(id: PinId): string;
  fits(id: PinId): boolean;
  added: readonly ExtView[];
}) {
  const [open, setOpen] = useState(false);
  const menu = useRef<HTMLDivElement | null>(null);
  const button = useRef<HTMLButtonElement | null>(null);
  useMenuFocus(open, menu, button, () => setOpen(false));
  useEffect(() => {
    if (!open) return;
    const down = (e: PointerEvent) => {
      const t = e.target as Node;
      if (!menu.current?.contains(t) && !button.current?.contains(t)) setOpen(false);
    };
    document.addEventListener('pointerdown', down, true);
    return () => document.removeEventListener('pointerdown', down, true);
  }, [open]);
  return (
    <>
      <button
        ref={button}
        type="button"
        className="moss-pins-views"
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
        data-testid="pins-views"
      >
        <Glyph name="plus" size={12} />
        Views
      </button>
      {open ? (
        <div ref={menu} className="moss-pins-menu" role="menu" aria-label="Views">
          {SIDE_VIEWS.filter((v) => fits(v.id)).map((v) => (
            <Choice
              key={v.id}
              id={v.id}
              glyph={v.glyph}
              name={nameOf(v.id)}
              keys={v.item && opensRow(def, v.id) ? keyOf(v.item, def.keymap) : null}
              row={rows.find((r) => r.id === v.id)}
              done={() => setOpen(false)}
            />
          ))}
          {added.map((v, i) => (
            <Fragment key={v.id}>
              {added[i - 1]?.group === v.group ? null : (
                <div className="moss-pins-group" role="presentation">
                  {v.group}
                </div>
              )}
              <Choice
                id={`ext:${v.id}`}
                glyph="layers"
                name={v.name}
                keys={null}
                row={rows.find((r) => r.id === `ext:${v.id}`)}
                done={() => setOpen(false)}
              />
            </Fragment>
          ))}
        </div>
      ) : null}
    </>
  );
}

function Choice({
  id,
  glyph,
  name,
  keys,
  row,
  done,
}: {
  id: SoulSide;
  glyph: GlyphName;
  name: string;
  keys: string | null;
  row: Row | undefined;
  done(): void;
}) {
  return (
    <div className={`moss-pins-choice ${row?.open ? 'is-on' : ''}`}>
      <button
        type="button"
        role="menuitem"
        onClick={() => {
          done();
          showSide(id);
        }}
        data-testid={`view-${id}`}
      >
        <Glyph name={glyph} size={14} />
        <span>{name}</span>
        {keys ? <kbd>{keys}</kbd> : null}
      </button>
      <button
        type="button"
        role="menuitemcheckbox"
        aria-checked={row?.pinned === true}
        aria-label={`Pin ${name}`}
        title={row?.pinned ? 'Take it off the left' : 'Pin it on the left'}
        className="moss-pin-icon"
        onClick={() => togglePin(id)}
        data-testid={`view-pin-${id}`}
      >
        <Glyph name="pin" size={12} />
      </button>
    </div>
  );
}
