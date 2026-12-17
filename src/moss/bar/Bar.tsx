/**
 * The bottom bar of Moss: every feature as an icon, in four groups, in the same place in every IDE
 * and every look. At its right end: the kernel (Atman and Zeal), the status chip, Layouts, Settings
 * and the Assistant.
 *
 * - An icon has a name and a key (the tooltip comes after half a second), an `aria-label`, and
 *   `aria-pressed` while its pane is open. It has five states: rest, pointer over, open (the fill of
 *   the hue of the IDE, a pill that flows to the next open icon), working (an orb in place of the
 *   glyph, or a beam on the border of Run) and needs you (a count in a bead).
 * - A click opens or focuses the existing view of the feature at its dock place; a second click
 *   closes it.
 * - A narrow window folds the groups from the right into one More button, Connect first and then
 *   Check. Nothing wraps to a second line.
 * - The bar is one toolbar for the keyboard: one Tab stop, and the arrows move along the icons.
 */
import { type CSSProperties, useCallback, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Beam, Orb, useSlide } from '../../ui/fx/index.ts';
import { BarGlyph } from '../../ui/icons.tsx';
import { toast } from '../../ui/toast.ts';
import { runningTurn } from '../ai/model.ts';
import { threadOf, useAi } from '../ai/store.ts';
import { useWindowFit } from '../layout/fit.ts';
import { LayoutsButton } from '../layout/index.ts';
import { RunSettings } from '../RunCapsule.tsx';
import { closeSettings, openSettings, useSettings } from '../settings/state.ts';
import { hueOf, type ThreadHue } from '../themes.ts';
import { runAssistant } from './items.ts';
import {
  ariaKeys,
  foldFor,
  GROUPS,
  type GroupId,
  KEY_ASSISTANT,
  KEY_SETTINGS,
  tipOf,
} from './model.ts';
import { useBarNote } from './note.ts';
import { Pop } from './Pop.tsx';
import { KernelItem, StatusChip } from './StatusChip.tsx';
import { type Entry, inGroup, useBar } from './useBar.ts';

/** The tooltip: "Name · key", after half a second of the pointer or of the keyboard focus. */
function useTip() {
  const [tip, setTip] = useState<{ text: string; x: number; y: number } | null>(null);
  const timer = useRef(0);
  const show = useCallback((el: HTMLElement, text: string) => {
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => {
      const r = el.getBoundingClientRect();
      setTip({ text, x: r.left + r.width / 2, y: r.top });
    }, 500);
  }, []);
  const hide = useCallback(() => {
    window.clearTimeout(timer.current);
    setTip(null);
  }, []);
  return { tip, show, hide };
}

type TipApi = ReturnType<typeof useTip>;

/** The props that give a control the tooltip. */
function tipProps(api: TipApi, text: string) {
  return {
    onPointerEnter: (e: React.PointerEvent<HTMLElement>) => api.show(e.currentTarget, text),
    onPointerLeave: api.hide,
    onFocus: (e: React.FocusEvent<HTMLElement>) => {
      // Only the keyboard shows a tooltip on focus: a click focuses, and the pane says enough.
      if (e.currentTarget.matches(':focus-visible')) api.show(e.currentTarget, text);
    },
    onBlur: api.hide,
    onPointerDown: api.hide,
  };
}

/** One icon of the bar. */
function BarButton({
  e,
  api,
  stop,
  onCursor,
  hue,
}: {
  e: Entry;
  api: TipApi;
  stop: boolean;
  onCursor(id: string): void;
  hue: ThreadHue;
}) {
  const keys = ariaKeys(e.key);
  // Run shows a beam on its border while a run goes on; the other icons show an orb in place of the glyph.
  const orb = e.working && e.def.id !== 'run';
  return (
    <button
      type="button"
      className={`moss-bar-btn ${e.open ? 'is-open' : ''} ${e.working ? 'is-working' : ''} ${e.off ? 'is-off' : ''} ${e.extra ? 'is-extra' : ''}`}
      aria-label={e.label}
      aria-pressed={e.off ? undefined : e.open}
      aria-disabled={e.off ? true : undefined}
      {...(keys ? { 'aria-keyshortcuts': keys } : {})}
      tabIndex={stop ? 0 : -1}
      data-bar={e.def.id}
      data-testid={e.testId}
      data-state={e.working ? 'working' : e.open ? 'open' : 'rest'}
      onClick={() => {
        api.hide();
        if (e.off) toast(`${e.def.label} is ${e.off}.`);
        else e.run();
      }}
      onFocusCapture={() => onCursor(e.def.id)}
      {...tipProps(api, e.tip)}
    >
      {orb ? (
        <Orb activity="running" size={20} surface={e.open ? 'light' : undefined} />
      ) : (
        <BarGlyph name={e.def.glyph} size={16} />
      )}
      {e.count > 0 ? (
        <span className={`moss-bar-badge is-${e.tone}`} aria-hidden>
          {e.count > 99 ? '99+' : e.count}
        </span>
      ) : null}
      {e.def.id === 'run' ? <Beam active={e.working} hue={hue} size="sm" radius={7} /> : null}
    </button>
  );
}

/** The More button: the groups that the window folds, as a menu. */
function More({
  entries,
  folded,
  api,
  stop,
  onCursor,
}: {
  entries: readonly Entry[];
  folded: readonly GroupId[];
  api: TipApi;
  stop: boolean;
  onCursor(id: string): void;
}) {
  const [open, setOpen] = useState(false);
  const button = useRef<HTMLButtonElement | null>(null);
  const close = useCallback(() => setOpen(false), []);
  // The menu lists the folded groups in the order of the bar: Check, then Connect.
  const order = GROUPS.map((g) => g.id).filter((g) => folded.includes(g));
  const hidden = order.flatMap((g) => inGroup(entries, g));
  const needs = hidden.reduce((n, e) => n + e.count, 0);
  const working = hidden.some((e) => e.working);
  const open_ = hidden.some((e) => e.open);
  if (hidden.length === 0) return null;
  return (
    <>
      <button
        ref={button}
        type="button"
        className={`moss-bar-btn is-more ${working ? 'is-working' : ''} ${open_ ? 'is-has-open' : ''}`}
        aria-label={`More${needs > 0 ? `, ${needs} need you` : ''}`}
        aria-haspopup="menu"
        aria-expanded={open}
        tabIndex={stop ? 0 : -1}
        data-bar="more"
        data-testid="bar-more"
        onClick={() => {
          api.hide();
          setOpen((o) => !o);
        }}
        onFocusCapture={() => onCursor('more')}
        {...tipProps(api, 'More')}
      >
        {working ? <Orb activity="running" size={20} /> : <BarGlyph name="more" size={16} />}
        {needs > 0 ? (
          <span className="moss-bar-badge is-hue" aria-hidden>
            {needs > 99 ? '99+' : needs}
          </span>
        ) : null}
      </button>
      <Pop
        anchor={button}
        open={open}
        onClose={close}
        above
        align="end"
        role="menu"
        menu
        label="More of Moss"
        className="moss-more-pop"
        testId="moss-more-pop"
      >
        {order.map((g) => (
          // biome-ignore lint/a11y/useSemanticElements: a named group of menu items; a fieldset adds a border and a legend
          <div key={g} role="group" aria-label={GROUPS.find((x) => x.id === g)?.name}>
            <p className="moss-pop-cap">{GROUPS.find((x) => x.id === g)?.name}</p>
            {inGroup(entries, g).map((e) => (
              <button
                key={e.def.id}
                type="button"
                role="menuitem"
                className={`moss-pop-item ${e.open ? 'is-open' : ''}`}
                aria-disabled={e.off ? true : undefined}
                onClick={() => {
                  setOpen(false);
                  if (e.off) toast(`${e.def.label} is ${e.off}.`);
                  else e.run();
                }}
                data-testid={`more-${e.def.id}`}
              >
                <BarGlyph name={e.def.glyph} size={16} />
                <span>{e.def.label}</span>
                {e.count > 0 ? <b className={`moss-bar-count is-${e.tone}`}>{e.count}</b> : null}
                {e.key ? <kbd>{e.key}</kbd> : null}
              </button>
            ))}
          </div>
        ))}
      </Pop>
    </>
  );
}

/** The Assistant pill, at the right end: its name, its key, and a thread while a turn runs. */
function AssistantPill({
  repoId,
  api,
  name,
  stop,
  onCursor,
}: {
  repoId: string | null;
  api: TipApi;
  name: boolean;
  stop: boolean;
  onCursor(id: string): void;
}) {
  const open = useAi((s) => s.open);
  const working = useAi((s) => (repoId ? runningTurn(threadOf(s, repoId)) !== null : false));
  const provider = useAi((s) => s.providers?.find((p) => p.id === s.provider)?.name ?? null);
  return (
    <button
      type="button"
      className={`moss-assist ${open ? 'is-open' : ''} ${working ? 'is-working' : ''}`}
      aria-label={`Assistant${provider ? `, ${provider}` : ''}${working ? ', working' : ''}`}
      aria-pressed={open}
      aria-keyshortcuts="Control+Meta+A"
      tabIndex={stop ? 0 : -1}
      data-bar="assistant"
      data-testid="moss-assistant"
      onClick={() => {
        api.hide();
        runAssistant();
      }}
      onFocusCapture={() => onCursor('assistant')}
      {...tipProps(api, tipOf(provider ? `Assistant · ${provider}` : 'Assistant', KEY_ASSISTANT))}
    >
      {working ? (
        <Orb activity="thinking" size={20} surface={open ? 'light' : undefined} />
      ) : (
        <BarGlyph name="assistant" size={14} />
      )}
      {name ? <span>Assistant</span> : null}
    </button>
  );
}

export function MossBar({ repoId }: { repoId: string | null }) {
  const { entries, def, here } = useBar(repoId);
  const width = useWindowFit((s) => s.width);
  const fold = foldFor(width);
  const settings = useSettings((s) => s.open);
  const note = useBarNote((s) => s.text);
  const api = useTip();
  const [cursor, setCursor] = useState<string | null>(null);
  const root = useRef<HTMLElement | null>(null);
  // The fill of the open icons is a pill that flows from one icon to the next.
  const slide = useSlide<HTMLDivElement>({
    selector: '.moss-bar-btn.is-open',
    fill: 'var(--bar-open)',
  });
  const hue = hueOf(def.id);

  const shown = GROUPS.filter((g) => !fold.groups.includes(g.id));
  // The roving stop: the icon with the cursor, or else the first one that shows.
  const firstId = inGroup(entries, shown[0]?.id ?? 'explore')[0]?.def.id ?? 'more';
  const present = new Set<string>([
    ...entries.filter((e) => !fold.groups.includes(e.group)).map((e) => e.def.id),
    'more',
    'assistant',
    'settings',
  ]);
  const stopId = cursor && present.has(cursor) ? cursor : firstId;

  const onKeyDown = (ev: React.KeyboardEvent<HTMLElement>) => {
    const keys = ['ArrowLeft', 'ArrowRight', 'Home', 'End'];
    if (!keys.includes(ev.key) || ev.altKey || ev.metaKey || ev.ctrlKey) return;
    const list = [
      ...(root.current?.querySelectorAll<HTMLElement>('button[data-bar]:not(:disabled)') ?? []),
    ].filter((el) => el.offsetParent !== null);
    if (list.length === 0) return;
    const at = list.indexOf(document.activeElement as HTMLElement);
    if (at < 0) return;
    ev.preventDefault();
    const next =
      ev.key === 'Home'
        ? 0
        : ev.key === 'End'
          ? list.length - 1
          : Math.max(0, Math.min(list.length - 1, at + (ev.key === 'ArrowRight' ? 1 : -1)));
    list[next]?.focus();
  };

  const host = root.current?.closest<HTMLElement>('.rumi-moss') ?? null;
  const style = { '--moss-bar-w': `${width}px` } as CSSProperties;
  return (
    <footer
      ref={root}
      className="moss-bar"
      data-testid="moss-bar"
      data-width={fold.groups.length === 0 ? 'full' : fold.groups.length === 1 ? 'mid' : 'narrow'}
      style={style}
    >
      <div
        ref={slide.ref}
        {...slide.props}
        className="moss-bar-row"
        role="toolbar"
        aria-label="Moss features"
        tabIndex={-1}
        onKeyDown={onKeyDown}
      >
        {slide.layer}
        {shown.map((g) => (
          // biome-ignore lint/a11y/useSemanticElements: a named group of icons in a toolbar; a fieldset adds a border and a legend
          <div
            key={g.id}
            role="group"
            aria-label={g.name}
            className="moss-bar-group"
            data-group={g.id}
          >
            {inGroup(entries, g.id).map((e) => (
              <BarButton
                key={e.def.id}
                e={e}
                api={api}
                stop={stopId === e.def.id}
                onCursor={setCursor}
                hue={hue}
              />
            ))}
          </div>
        ))}
        {fold.groups.length > 0 ? (
          // biome-ignore lint/a11y/useSemanticElements: a named group of icons in a toolbar; a fieldset adds a border and a legend
          <div role="group" aria-label="More" className="moss-bar-group is-more">
            <More
              entries={entries}
              folded={fold.groups}
              api={api}
              stop={stopId === 'more'}
              onCursor={setCursor}
            />
          </div>
        ) : null}
        {def.id === 'gusto' && here ? <RunSettings repoId={repoId} /> : null}
        <span className="moss-bar-grow" />
        {note ? (
          <span
            className="moss-bar-note"
            role="status"
            aria-live="polite"
            data-testid="moss-bar-note"
          >
            {note}
          </span>
        ) : (
          <span className="moss-bar-note" role="status" aria-live="polite" />
        )}
        {here && repoId && def.engine !== 'workbench' ? (
          <KernelItem def={def} repoId={repoId} />
        ) : null}
        {here && repoId ? (
          <StatusChip def={def} repoId={repoId} compact={fold.chip === 'caret'} />
        ) : null}
        {here ? <LayoutsButton ide={def.id} /> : null}
        <button
          type="button"
          className={`moss-bar-btn is-tool ${settings ? 'is-open' : ''}`}
          aria-label="Settings"
          aria-pressed={settings}
          aria-keyshortcuts="Meta+Comma"
          tabIndex={stopId === 'settings' ? 0 : -1}
          data-bar="settings"
          data-testid="bar-settings"
          onClick={() => {
            api.hide();
            if (settings) closeSettings();
            else openSettings();
          }}
          onFocusCapture={() => setCursor('settings')}
          {...tipProps(api, tipOf('Settings', KEY_SETTINGS))}
        >
          <BarGlyph name="settings" size={16} />
        </button>
        <AssistantPill
          repoId={repoId}
          api={api}
          name={fold.pillName}
          stop={stopId === 'assistant'}
          onCursor={setCursor}
        />
      </div>
      {api.tip && host
        ? createPortal(
            <div
              className="moss-tip"
              role="tooltip"
              style={{ left: api.tip.x, top: api.tip.y }}
              data-testid="moss-tip"
            >
              {api.tip.text}
            </div>,
            host,
          )
        : null}
    </footer>
  );
}
