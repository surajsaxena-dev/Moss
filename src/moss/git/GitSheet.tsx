/**
 * The Git sheet. The branch chip in the status bar opens it. It is a sheet of
 * glass over the IDE:
 *
 * - The header has the branch (a menu to switch or make a branch), Fetch,
 *   Pull and Push with their counts, and a line that tells what happens.
 * - The left column has the changes and the commit box (Changes.tsx).
 * - The right column has the history as a graph (Graph.tsx).
 * - A merge or a move that stops for a conflict shows the conflicts view in
 *   place of the two columns (Conflicts.tsx).
 *
 * A branch chip dropped on another branch opens the merge card. Esc closes
 * the card, then the menu, then the sheet. Motion: the chip grows into the
 * header (and back); a thread at the top runs while Rumi works. With Reduce
 * motion, the sheet fades.
 */

import {
  type CSSProperties,
  type KeyboardEvent,
  type RefObject,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';
import { allowAccess, useAccess } from '../../kernel/access.ts';
import { useWorld } from '../../kernel/world.ts';
import { reducedMotion } from '../../motion/spring.ts';
import { Orb, Wait } from '../../ui/fx/index.ts';
import { toast } from '../../ui/toast.ts';
import { useCode } from '../store.ts';
import { fetchAll, merge, pull, push, rebase, switchBranch } from './actions.ts';
import { BranchMenu, type MenuAt, MiniMenu } from './BranchMenu.tsx';
import { Changes } from './Changes.tsx';
import { Conflicts } from './Conflicts.tsx';
import { type DragFrom, useRefDrag } from './drag.ts';
import { History } from './Graph.tsx';
import { GitIcon } from './icons.tsx';
import { prefOf } from './layout.ts';
import { type CardState, MergeCard } from './MergeCard.tsx';
import { gitActivity, type RefChip, shareOf, shortHash } from './model.ts';
import { laneVar } from './parts.tsx';
import type { Box } from './place.ts';
import { clearAsk, closeGit, repoGit, setNotice, useGit, watchGit } from './store.ts';

type Menu =
  | { kind: 'branches'; at: MenuAt; intent: 'switch' | 'merge'; from: string | null; form: boolean }
  | { kind: 'mini'; at: MenuAt; name: string; ref: 'branch' | 'tag'; anchor: Box };

const FOCUSABLE =
  'button:not(:disabled), input:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"])';

/** The place of an element inside the layer, without the moves of an animation. */
function layoutBox(el: HTMLElement, layer: HTMLElement): Box {
  let x = 0;
  let y = 0;
  let node: HTMLElement | null = el;
  while (node && node !== layer) {
    x += node.offsetLeft;
    y += node.offsetTop;
    node = node.offsetParent as HTMLElement | null;
  }
  return { x, y, w: el.offsetWidth, h: el.offsetHeight };
}

/** The chip in the status bar that is on the screen now. */
function visibleChip(): HTMLElement | null {
  for (const el of document.querySelectorAll<HTMLElement>('[data-git-chip]'))
    if (el.getClientRects().length > 0) return el;
  return null;
}

/** The chip grows into the pill of the header, and the pill shrinks back into the chip. */
function useMorph(
  layer: RefObject<HTMLDivElement | null>,
  pill: RefObject<HTMLButtonElement | null>,
  morph: RefObject<HTMLDivElement | null>,
  closing: boolean,
): void {
  const run = useCallback(
    (direction: 'open' | 'close') => {
      const L = layer.current;
      const P = pill.current;
      const M = morph.current;
      const chip = visibleChip();
      if (!L || !P || !M || !chip || reducedMotion() || typeof M.animate !== 'function') return;
      const lr = L.getBoundingClientRect();
      const cr = chip.getBoundingClientRect();
      const from = { x: cr.left - lr.left, y: cr.top - lr.top, w: cr.width, h: cr.height };
      const to = layoutBox(P, L);
      Object.assign(M.style, {
        left: `${to.x}px`,
        top: `${to.y}px`,
        width: `${to.w}px`,
        height: `${to.h}px`,
        display: 'block',
      });
      const small = `translate(${from.x - to.x}px, ${from.y - to.y}px) scale(${from.w / to.w}, ${from.h / to.h})`;
      const opening = direction === 'open';
      document.documentElement.setAttribute('data-git-morphing', '');
      const a = M.animate(
        opening
          ? [
              { transform: small, opacity: 1 },
              { transform: 'none', opacity: 1, offset: 0.72 },
              { transform: 'none', opacity: 0 },
            ]
          : [
              { transform: 'none', opacity: 0 },
              { transform: 'none', opacity: 1, offset: 0.2 },
              { transform: small, opacity: 1 },
            ],
        { duration: opening ? 460 : 300, easing: 'cubic-bezier(0.16, 1, 0.3, 1)', fill: 'both' },
      );
      if (opening)
        P.animate([{ opacity: 0 }, { opacity: 0, offset: 0.6 }, { opacity: 1 }], {
          duration: 460,
        });
      else
        P.animate([{ opacity: 1 }, { opacity: 0, offset: 0.25 }, { opacity: 0 }], {
          duration: 300,
          fill: 'both',
        });
      const done = () => {
        if (opening || !M.isConnected) M.style.display = 'none';
        if (opening) document.documentElement.removeAttribute('data-git-morphing');
      };
      a.finished.then(done, done);
      // A screen that draws slowly can be late with the end of the motion: the chip must not stay hidden.
      window.setTimeout(done, (opening ? 460 : 300) + 140);
    },
    [layer, pill, morph],
  );
  useLayoutEffect(() => {
    run('open');
    return () => document.documentElement.removeAttribute('data-git-morphing');
  }, [run]);
  useEffect(() => {
    if (closing) run('close');
  }, [closing, run]);
}

/** The dotted thread, the chip and the hint that follow the pointer while a branch is dragged. */
function DragOverlay({
  repoId,
  layer,
}: {
  repoId: string;
  layer: RefObject<HTMLDivElement | null>;
}) {
  const drag = useRefDrag();
  const [origin, setOrigin] = useState<{ x: number; y: number } | null>(null);
  const name = drag.from?.name ?? null;
  useLayoutEffect(() => {
    if (!name) return setOrigin(null);
    const L = layer.current?.getBoundingClientRect();
    const esc = CSS.escape(name);
    const src = document.querySelector<HTMLElement>(
      `[data-git-ref="${esc}"], .rgit-bm-row[data-git-drop="${esc}"]`,
    );
    if (!L || !src) return setOrigin(null);
    const r = src.getBoundingClientRect();
    setOrigin({ x: r.left + r.width / 2 - L.left, y: r.top + r.height / 2 - L.top });
  }, [name, layer]);
  if (!drag.from || !origin) return null;
  const L = layer.current?.getBoundingClientRect();
  const x1 = drag.x - (L?.left ?? 0);
  const y1 = drag.y - (L?.top ?? 0);
  const dist = Math.hypot(x1 - origin.x, y1 - origin.y);
  const sag = Math.min(60, dist * 0.18);
  const dx = x1 - origin.x;
  const d = `M${origin.x.toFixed(1)} ${origin.y.toFixed(1)} C${(origin.x + dx * 0.15).toFixed(1)} ${(origin.y + sag).toFixed(1)} ${(x1 - dx * 0.15).toFixed(1)} ${(y1 + sag * 0.6).toFixed(1)} ${x1.toFixed(1)} ${y1.toFixed(1)}`;
  const color =
    drag.from.kind === 'tag' ? 'var(--moss-ink2)' : laneVar(prefOf(repoId)[drag.from.name] ?? 4);
  return (
    <>
      <svg className="rgit-dragsvg" aria-hidden="true">
        <path className="rgit-gp-halo" d={d} />
        <path className="rgit-gp" d={d} />
        <circle className="rgit-gp-end" cx={origin.x} cy={origin.y} r="5" />
      </svg>
      <div
        className="rgit-dchip"
        aria-hidden="true"
        style={
          {
            left: 0,
            top: 0,
            transform: `translate(${x1 + 10}px, ${y1 - 36}px)`,
            '--c': color,
          } as CSSProperties
        }
      >
        <i className="rgit-dot" />
        {drag.from.name}
      </div>
      <div
        className="rgit-dhint"
        aria-hidden="true"
        style={{ left: 0, top: 0, transform: `translate(${x1 + 14}px, ${y1 + 14}px)` }}
      >
        {drag.over ? `Merge into ${drag.over}` : 'Drop on a branch to merge'}
      </div>
    </>
  );
}

function Layer({ repoId, closing }: { repoId: string; closing: boolean }) {
  const g = useGit((s) => repoGit(repoId, s));
  const working = useGit((s) => s.working);
  const notice = useGit((s) => s.notice);
  const ask = useGit((s) => s.ask);
  const access = useAccess((s) => s.repos[repoId]);
  const ide = useCode((s) => s.ide);
  const repoName = useWorld((s) => s.islands.find((i) => i.repoId === repoId)?.name ?? 'this repo');
  const dragOver = useRefDrag((s) => s.over);
  const layer = useRef<HTMLDivElement | null>(null);
  const sheet = useRef<HTMLDivElement | null>(null);
  const pill = useRef<HTMLButtonElement | null>(null);
  const morph = useRef<HTMLDivElement | null>(null);
  const [narrow, setNarrow] = useState(false);
  const [bounds, setBounds] = useState({ w: 1000, h: 700 });
  const [menu, setMenu] = useState<Menu | null>(null);
  const [card, setCard] = useState<CardState | null>(null);
  const body = useRef<HTMLDivElement | null>(null);
  const status = g.status;
  const write = access?.write === true;
  const shell = access?.shell === true;
  const busy = working !== null;
  const current = status?.branch ?? null;
  const detached = !!status && status.branch === null;
  const share = shareOf(status, g.branches?.remote.length ?? 0, { write, shell }, busy);
  const label = current ?? (status?.head ? shortHash(status.head) : 'HEAD');

  useMorph(layer, pill, morph, closing);

  // The sheet reads again after each change of git and of the files, also where no chip is on the screen.
  useEffect(() => watchGit(repoId), [repoId]);

  // The size of the window decides the layout: under 760 px the two columns stack.
  useEffect(() => {
    const el = layer.current;
    if (!el) return;
    const measure = () => {
      setNarrow(el.clientWidth < 760);
      setBounds({ w: el.clientWidth, h: el.clientHeight });
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // The sheet takes the focus when it opens, and gives it back when it closes.
  useEffect(() => {
    const before = document.activeElement as HTMLElement | null;
    sheet.current?.focus({ preventScroll: true });
    // A command of the palette gives the focus back to the editor a moment later: the sheet takes it again.
    const again = window.setTimeout(() => {
      const open = document.querySelector('.rumi-palette-back, .rumi-dialog-back');
      if (!open && !layer.current?.contains(document.activeElement))
        sheet.current?.focus({ preventScroll: true });
    }, 90);
    return () => {
      window.clearTimeout(again);
      if (before?.isConnected) before.focus({ preventScroll: true });
    };
  }, []);

  // The palette sits under the sheet: when it opens, the sheet goes.
  const palette = useCode((s) => s.palette);
  useEffect(() => {
    if (palette) closeGit();
  }, [palette]);

  // A quiet note goes away by itself.
  useEffect(() => {
    if (notice?.tone !== 'info') return;
    // A note with a way back stays a little longer, as a toast does.
    const t = window.setTimeout(() => setNotice(null), notice.undo ? 10_000 : 7000);
    return () => window.clearTimeout(t);
  }, [notice]);

  const layerPoint = useCallback((el: Element): Box => {
    const r = el.getBoundingClientRect();
    const L = layer.current?.getBoundingClientRect();
    return { x: r.left - (L?.left ?? 0), y: r.top - (L?.top ?? 0), w: r.width, h: r.height };
  }, []);

  const menuAt = useCallback(
    (anchor: Box, width = 348, height = 456): MenuAt => ({
      x: Math.max(12, Math.min(anchor.x, bounds.w - width - 12)),
      y: Math.max(12, Math.min(anchor.y + anchor.h + 8, bounds.h - height - 12)),
    }),
    [bounds],
  );

  const openBranches = useCallback(
    (intent: 'switch' | 'merge' = 'switch', from: string | null = null, form = false) => {
      const p = pill.current;
      if (!p) return;
      setCard(null);
      setMenu({ kind: 'branches', at: menuAt(layerPoint(p)), intent, from, form });
    },
    [layerPoint, menuAt],
  );

  // A command of the palette asked for something: do it once the sheet is there.
  useEffect(() => {
    if (!ask || closing) return;
    const t = window.setTimeout(() => {
      if (ask === 'message') document.getElementById('rgit-msg')?.focus();
      else if (ask === 'branches') openBranches('switch');
      else if (ask === 'new-branch') openBranches('switch', null, true);
      else if (ask === 'merge') openBranches('merge');
      clearAsk();
    }, 60);
    return () => window.clearTimeout(t);
  }, [ask, closing, openBranches]);

  // A press outside a menu or a card puts it away. The pill has its own toggle.
  useEffect(() => {
    if (!menu && !card) return;
    const down = (e: PointerEvent) => {
      const t = e.target as Element | null;
      if (t?.closest('.rgit-bmenu, .rgit-mmenu, .rgit-mcard, .rgit-pill')) return;
      setMenu(null);
      setCard(null);
    };
    window.addEventListener('pointerdown', down, true);
    return () => window.removeEventListener('pointerdown', down, true);
  }, [menu, card]);

  const openCard = useCallback(
    (src: string, kind: 'branch' | 'tag', mode: 'merge' | 'rebase', anchor: Box) => {
      if (!current) return;
      setMenu(null);
      setCard({ src, kind, tgt: current, mode, anchor });
    },
    [current],
  );

  /** A chip dropped on a branch: the card for "bring the chip into that branch". */
  const onDrop = useCallback(
    (from: DragFrom, onto: string) => {
      const { x, y } = useRefDrag.getState();
      const hit = document.elementFromPoint(x, y)?.closest('[data-git-drop]');
      const anchor = hit ? layerPoint(hit) : { x: x - 20, y: y - 10, w: 40, h: 20 };
      setMenu(null);
      setCard({
        src: from.name,
        kind: from.kind === 'tag' ? 'tag' : 'branch',
        tgt: onto,
        mode: 'merge',
        anchor,
      });
    },
    [layerPoint],
  );

  const onOpenRef = useCallback(
    (chip: RefChip, el: HTMLElement) => {
      const anchor = layerPoint(el);
      setCard(null);
      setMenu({
        kind: 'mini',
        at: menuAt(anchor, 236, 150),
        name: chip.name,
        ref: chip.kind === 'tag' ? 'tag' : 'branch',
        anchor,
      });
    },
    [layerPoint, menuAt],
  );

  const onBranchHere = useCallback(
    (rev: string) => openBranches('switch', rev, true),
    [openBranches],
  );

  const goMerge = async (how: 'merge' | 'rebase') => {
    const c = card;
    if (!c) return;
    setCard(null);
    if (how === 'merge') await merge(repoId, c.src, c.tgt);
    else await rebase(repoId, c.src, c.tgt);
  };

  /** Esc: the card, then the menu, then the sheet. */
  const back = (): boolean => {
    if (card) setCard(null);
    else if (menu) setMenu(null);
    else closeGit();
    return true;
  };

  // Esc also works when the focus is not inside the sheet (after a click on a blank part of it).
  const backNow = useRef(back);
  backNow.current = back;
  useEffect(() => {
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented) return;
      // Another dialog above the sheet (the palette, for example) keeps its own Esc.
      const t = e.target as Element | null;
      if (t && t !== document.body && !t.matches?.('[data-testid="moss-app"]')) return;
      e.preventDefault();
      backNow.current();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      back();
      return;
    }
    // Tab stays inside the layer.
    if (e.key === 'Tab' && layer.current) {
      const list = [...layer.current.querySelectorAll<HTMLElement>(FOCUSABLE)].filter(
        (el) =>
          !el.classList.contains('rgit-scrim') &&
          el.tabIndex >= 0 &&
          el.getClientRects().length > 0,
      );
      if (list.length === 0) return;
      const at = list.indexOf(document.activeElement as HTMLElement);
      const next = e.shiftKey
        ? at <= 0
          ? list.length - 1
          : at - 1
        : at === list.length - 1
          ? 0
          : at + 1;
      e.preventDefault();
      list[next]?.focus();
    }
  };

  // ---- The words of the header -------------------------------------------------------------

  const behind = status?.behind ?? 0;
  const ahead = status?.ahead ?? 0;
  const remoteName = status?.upstream ?? null;
  const error = notice?.tone === 'error' && !notice.need ? notice : null;
  // An error has its own bar under the header, with what git wrote: the header does not repeat it.
  const line = working
    ? { cls: 'rgit-busy', icon: 'fetch' as const, spin: true, text: `${working}…`, undo: null }
    : notice && !error
      ? {
          cls: notice.tone === 'error' ? 'rgit-no' : 'rgit-ok',
          icon: notice.tone === 'error' ? ('warn' as const) : ('check' as const),
          spin: false,
          text: notice.text,
          undo: notice.undo ?? null,
        }
      : remoteName
        ? {
            cls: '',
            icon: null,
            spin: false,
            text:
              ahead === 0 && behind === 0
                ? `In sync with ${remoteName}`
                : `${ahead} to send · ${behind} to bring in`,
            undo: null,
          }
        : { cls: '', icon: null, spin: false, text: '', undo: null };

  const needsWrite = !write;
  const needsShell = write && !shell && (notice?.need === 'shell' || share.remote);

  /** In a small window the two columns stack: a press on a part of the bar scrolls to it. */
  const jump = (to: 'changes' | 'history') =>
    body.current
      ?.querySelector(`[data-testid="git-${to}"]`)
      ?.scrollIntoView({ behavior: reducedMotion() ? 'auto' : 'smooth', block: 'start' });

  const main = (() => {
    if (!status)
      return (
        <div className="rgit-gbody">
          <div className="rgit-fempty rgit-ani-fade" data-testid="git-nothing">
            <b>
              {g.error ? (
                'This folder has no Git yet.'
              ) : (
                <Wait activity="reading">Reading Git…</Wait>
              )}
            </b>
            <span>
              {g.error
                ? 'Run git init in the terminal, or open another folder.'
                : 'This takes a moment.'}
            </span>
          </div>
        </div>
      );
    if (status.operation) return <Conflicts repoId={repoId} />;
    return (
      <div className="rgit-gbody" ref={body}>
        <Changes repoId={repoId} />
        <History
          repoId={repoId}
          narrow={narrow}
          onDrop={onDrop}
          onOpenRef={onOpenRef}
          onBranchHere={onBranchHere}
        />
      </div>
    );
  })();

  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: the keys of the layer belong to the dialog inside it
    <div
      ref={layer}
      className={`rgit-layer ${narrow ? 'rgit-narrow' : ''}`}
      data-ide={ide}
      data-testid="git-layer"
      data-state={closing ? 'closing' : 'open'}
      onKeyDown={onKeyDown}
    >
      <button
        type="button"
        className="rgit-scrim"
        tabIndex={-1}
        aria-label="Close Git"
        data-state={closing ? 'closing' : 'open'}
        onClick={() => closeGit()}
      />
      <div
        ref={sheet}
        className="rgit-sheet rgit-glass"
        role="dialog"
        aria-modal="true"
        aria-label={`Git for ${repoName}`}
        tabIndex={-1}
        data-state={closing ? 'closing' : 'open'}
        data-testid="git-sheet"
      >
        <div
          className={`rgit-gthread ${busy || error ? 'rgit-on' : ''} ${error ? 'rgit-bad' : ''}`}
          aria-hidden="true"
        >
          <i className="rgit-base" />
          <i className="rgit-fill" />
          <i className="rgit-bead" />
        </div>
        <header className="rgit-ghead">
          <button
            ref={pill}
            type="button"
            className={`rgit-pill ${detached ? 'rgit-detached' : ''} ${current && dragOver === current ? 'rgit-target' : ''}`}
            aria-haspopup="true"
            aria-expanded={menu?.kind === 'branches'}
            aria-label={`${detached ? 'Detached head' : 'Branch'} ${label}. Switch or make a branch.`}
            data-git-drop={current ?? undefined}
            data-testid="git-pill"
            onClick={() => (menu?.kind === 'branches' ? setMenu(null) : openBranches('switch'))}
          >
            <span className="rgit-gi-ico">
              <GitIcon name={detached ? 'detached' : 'branch'} size={16} />
            </span>
            <span className="rgit-pn">{label}</span>
            <span className="rgit-chev">
              <GitIcon name="down" size={14} />
            </span>
          </button>
          <div className="rgit-gacts">
            <button
              type="button"
              className="rgit-gbtn"
              disabled={!share.canFetch}
              title={share.fetchTitle}
              onClick={() => void fetchAll(repoId)}
              data-testid="git-fetch"
            >
              <GitIcon name="fetch" size={15} />
              Fetch
            </button>
            <button
              type="button"
              className="rgit-gbtn"
              disabled={!share.canPull}
              title={share.pullTitle}
              onClick={() => void pull(repoId)}
              data-testid="git-pull"
            >
              <GitIcon name="pull" size={15} />
              Pull
              {behind > 0 ? <span className="rgit-cnt">{behind}</span> : null}
            </button>
            <button
              type="button"
              className={`rgit-gbtn ${share.canPush && (ahead > 0 || share.pushLabel === 'Publish') ? 'rgit-pri' : ''}`}
              disabled={!share.canPush}
              title={share.pushTitle}
              onClick={() => void push(repoId)}
              data-testid="git-push"
            >
              <GitIcon name="push" size={15} />
              {share.pushLabel}
              {ahead > 0 ? <span className="rgit-cnt">{ahead}</span> : null}
            </button>
          </div>
          <span
            className={`rgit-gstat ${line.cls}`}
            role="status"
            aria-live="polite"
            data-testid="git-status-line"
          >
            {line.spin && working ? (
              <Orb activity={gitActivity(working)} size={20} />
            ) : line.icon ? (
              <GitIcon name={line.icon} size={14} />
            ) : null}
            <span className={`rgit-gtext ${line.cls}`}>{line.text}</span>
            {line.undo ? (
              <button
                type="button"
                className="rgit-undo"
                data-testid="git-undo"
                onClick={() => {
                  const back = line.undo;
                  setNotice(null);
                  back?.run();
                }}
              >
                {line.undo.label}
              </button>
            ) : null}
          </span>
          <button
            type="button"
            className="rgit-xbtn"
            aria-label="Close Git"
            onClick={() => closeGit()}
            data-testid="git-close"
          >
            <GitIcon name="close" size={16} />
          </button>
        </header>
        {needsWrite ? (
          <div className="rgit-bar rgit-ani-slide" role="status" data-testid="git-bar-write">
            <span className="rgit-mk">
              <GitIcon name="lock" size={15} />
            </span>
            <span className="rgit-tx">
              <b>Read only.</b> Allow changes to stage and commit.
            </span>
            <button
              type="button"
              className="rgit-gbtn rgit-sm rgit-pri"
              onClick={() => void allowAccess(repoId, 'write')}
              data-testid="git-allow-write"
            >
              Allow changes
            </button>
          </div>
        ) : null}
        {needsShell ? (
          <div className="rgit-bar rgit-ani-slide" role="status" data-testid="git-bar-shell">
            <span className="rgit-mk">
              <GitIcon name="terminal" size={15} />
            </span>
            <span className="rgit-tx">
              <b>Terminals are off for this repo.</b> Fetch, pull and push need them.
            </span>
            <button
              type="button"
              className="rgit-gbtn rgit-sm rgit-pri"
              onClick={() => void allowAccess(repoId, 'shell').then(() => setNotice(null))}
              data-testid="git-allow-shell"
            >
              Allow terminals
            </button>
          </div>
        ) : null}
        {error ? (
          <div
            className="rgit-bar rgit-bad rgit-ani-slide"
            role="alert"
            data-testid="git-bar-error"
          >
            <span className="rgit-mk">
              <GitIcon name="warn" size={15} />
            </span>
            <span className="rgit-tx">
              <b>This did not work.</b> {error.text}
            </span>
            {error.output ? (
              <button
                type="button"
                className="rgit-gbtn rgit-sm"
                onClick={() => {
                  void navigator.clipboard.writeText(error.output ?? '').then(
                    () => toast('The output of Git is on the clipboard.'),
                    () => toast('Moss could not copy the output.', { tone: 'error' }),
                  );
                }}
              >
                Copy
              </button>
            ) : null}
            <button
              type="button"
              className="rgit-xbtn rgit-sm"
              aria-label="Dismiss"
              onClick={() => setNotice(null)}
            >
              <GitIcon name="close" size={13} />
            </button>
            {error.output ? (
              // biome-ignore lint/a11y/noNoninteractiveTabindex: a long output scrolls, also with the keys
              <pre className="rgit-said" tabIndex={0} data-testid="git-output">
                {error.output}
              </pre>
            ) : null}
          </div>
        ) : null}
        {narrow && status && !status.operation ? (
          <nav className="rgit-jump" aria-label="Show">
            <button type="button" onClick={() => jump('changes')} data-testid="git-jump-changes">
              Changes
            </button>
            <button type="button" onClick={() => jump('history')} data-testid="git-jump-history">
              History
            </button>
          </nav>
        ) : null}
        {main}
      </div>
      <div ref={morph} className="rgit-morph" aria-hidden="true" style={{ display: 'none' }} />
      {menu?.kind === 'branches' ? (
        <BranchMenu
          key={`${menu.intent}:${menu.from ?? ''}:${menu.form}`}
          repoId={repoId}
          at={menu.at}
          intent={menu.intent}
          from={menu.from}
          openForm={menu.form}
          onClose={() => setMenu(null)}
          onDrop={onDrop}
          onMerge={(name, anchor) => openCard(name, 'branch', 'merge', anchor)}
          onMore={(name, anchor) =>
            setMenu({ kind: 'mini', at: menuAt(anchor, 236, 150), name, ref: 'branch', anchor })
          }
        />
      ) : null}
      {menu?.kind === 'mini' ? (
        <MiniMenu
          name={menu.name}
          kind={menu.ref}
          current={current}
          detached={detached}
          at={menu.at}
          onClose={() => setMenu(null)}
          onMerge={() => openCard(menu.name, menu.ref, 'merge', menu.anchor)}
          onRebase={() => openCard(menu.name, menu.ref, 'rebase', menu.anchor)}
          onSwitch={() => {
            setMenu(null);
            void switchBranch(repoId, menu.name);
          }}
        />
      ) : null}
      {card ? (
        <MergeCard
          repoId={repoId}
          card={card}
          bounds={bounds}
          write={write}
          onClose={() => setCard(null)}
          onGo={(how) => void goMerge(how)}
        />
      ) : null}
      <DragOverlay repoId={repoId} layer={layer} />
    </div>
  );
}

/** The sheet for a repo. It exists while the sheet is open, and for the length of the close motion. */
export function GitSheet({ repoId }: { repoId: string }) {
  const open = useGit((s) => s.openFor === repoId);
  const [mounted, setMounted] = useState(open);
  const [closing, setClosing] = useState(false);
  const wasOpen = useRef(open);
  useEffect(() => {
    if (open) {
      wasOpen.current = true;
      setMounted(true);
      setClosing(false);
      return;
    }
    // A sheet that was never open has nothing to close.
    if (!wasOpen.current) return;
    wasOpen.current = false;
    // The sheet was open: it closes with a motion, then it goes.
    setClosing(true);
    const t = window.setTimeout(
      () => {
        setMounted(false);
        setClosing(false);
      },
      reducedMotion() ? 140 : 300,
    );
    return () => window.clearTimeout(t);
  }, [open]);
  return mounted ? <Layer repoId={repoId} closing={closing && !open} /> : null;
}
