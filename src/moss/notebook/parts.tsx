/**
 * The parts of a notebook that each look shows in the same way: why it is not here yet, the language of a
 * cell, and an output that an extension draws.
 */
import { type ReactNode, useEffect, useRef, useState } from 'react';
import { Wait } from '../../ui/fx/index.ts';
import { type HostKernel, useHomes } from '../extensions/host.ts';
import { useExtensions } from '../extensions/installed.ts';
import type { Installed } from '../extensions/model.ts';
import { closeFrame, drawInHost, kernelOf } from '../extensions/notebooks.ts';
import { freeHold, holdOf } from '../extensions/Status.tsx';
import { WebFrame } from '../extensions/Views.tsx';
import { useCode } from '../store.ts';
import { loadNotebook, type NbDoc, openNotebook, patch } from './docs.ts';
import { isNotebook, JUPYTER, kindOfType } from './kinds.ts';
import { languageIn, type NbCell, setLanguage } from './model.ts';

/** A notebook that comes to the front (Go to File, or from another IDE) opens. */
export function useFrontNotebook(repoId: string): void {
  const front = useCode(
    (s) => s.tabs.find((t) => t.id === s.active && t.repoId === repoId)?.path ?? null,
  );
  // With a new extension, a file that you have open can be a notebook too.
  const book = useExtensions(() => front !== null && isNotebook(front));
  useEffect(() => {
    if (front && book) void openNotebook(repoId, front);
  }, [front, book, repoId]);
}

/** In the place of a notebook that is not here: it opens, it did not open, or its extension does not run. */
export function NotebookWait({ doc, className }: { doc: NbDoc; className: string }) {
  const home = useHomes((s) => s.homes[doc.repoId]);
  const known = useExtensions(() => doc.type === JUPYTER || kindOfType(doc.type) !== undefined);
  const hold = doc.type === JUPYTER || home?.state === 'on' ? null : holdOf(home);
  const error = known ? doc.error : 'The extension that reads this notebook is not on.';
  const again = hold
    ? { text: hold.button, run: () => freeHold(doc.repoId, home) }
    : doc.type !== JUPYTER && known && doc.error
      ? { text: 'Try again', run: () => void loadNotebook(doc.key) }
      : null;
  if (!hold && !error)
    return (
      <p className={className}>
        <Wait activity="opening">Opening {doc.path}…</Wait>
      </p>
    );
  return (
    <div
      className={`${className} rumi-zeal-wait ${hold ? '' : 'is-error'}`}
      data-testid="notebook-wait"
    >
      <p>{hold ? `An extension reads this notebook. ${hold.text}` : error}</p>
      {again ? (
        <button type="button" className="rumi-moss-button is-primary" onClick={again.run}>
          {again.text}
        </button>
      ) : null}
    </div>
  );
}

/** The code cells whose values Moss can follow: it reads Python. */
export const cellsToFollow = (doc: NbDoc | null): NbCell[] => {
  const nb = doc?.nb;
  if (!nb) return [];
  const any = doc.type === JUPYTER && !doc.kernel;
  return nb.cells.filter((c) => c.type === 'code' && (any || languageIn(nb, c) === 'python'));
};

/** The kernel of an extension that runs a notebook, or null: Moss runs it, or nothing does yet. */
export const useExtKernel = (doc: NbDoc): HostKernel | null =>
  useHomes((s) => kernelOf(doc, s.homes[doc.repoId]?.kernels ?? []));

/** The language of a cell, when its kernel runs more than one. */
export function CellLanguage({ doc, cell }: { doc: NbDoc; cell: NbCell }) {
  const languages = useExtKernel(doc)?.languages;
  if (!doc.nb || !languages || languages.length < 2) return null;
  const now = languageIn(doc.nb, cell);
  return (
    <select
      className="rumi-zc-language"
      aria-label="The language of the cell"
      value={now}
      onChange={(e) => {
        const to = e.target.value;
        patch(doc.key, (d) =>
          d.nb ? { nb: setLanguage(d.nb, cell.id, to, d.type === JUPYTER), dirty: true } : {},
        );
      }}
      data-testid="cell-language"
    >
      {[...new Set([now, ...languages])].map((l) => (
        <option key={l} value={l}>
          {l}
        </option>
      ))}
    </select>
  );
}

// ---- An output that an extension draws ------------------------------------------------------------------------

/** What Moss draws well itself. An extension draws the rest. */
const OWN =
  /^(?:image\/(?:png|jpeg|gif|svg\+xml)|text\/(?:html|markdown|plain|x-[\w.+-]+)|application\/json)$/;

export interface Drawer {
  renderer: string;
  mime: string;
  /** The name of the extension. */
  name: string;
}

/** The extension that draws an output, or null: Moss shows it. */
export function drawerOf(
  list: readonly Installed[],
  data: Readonly<Record<string, unknown>>,
): Drawer | null {
  for (const mime of Object.keys(data)) {
    if (OWN.test(mime)) continue;
    for (const e of list) {
      if (!e.enabled || !e.codeAllowed) continue;
      const fits = (k: string) =>
        k === mime || (k.endsWith('*') && mime.startsWith(k.slice(0, -1)));
      const r = e.parts.renderers.find((x) => x.kinds.some(fits));
      if (r) return { renderer: r.id, mime, name: e.name };
    }
  }
  return null;
}

type Data = Record<string, unknown>;
type Frame = { id: string; url: string } | null;

/** An output in the frame of its extension. Until the frame has it, Moss shows what it can (`children`). */
export function Drawn({
  repoId,
  by,
  data,
  metadata,
  children,
}: {
  repoId: string;
  by: Drawer;
  data: Data;
  metadata: Data;
  children: ReactNode;
}) {
  const { renderer, mime, name } = by;
  const on = useHomes((s) => s.homes[repoId]?.state === 'on');
  const [frame, setFrame] = useState<Frame>(null);
  const [height, setHeight] = useState(0);
  const box = useRef<HTMLIFrameElement | null>(null);
  /** One draw after another: the frame of the first one takes the next ones. */
  const turn = useRef<Promise<Frame>>(Promise.resolve(null));

  useEffect(() => {
    if (!on) return;
    return () => {
      const last = turn.current;
      turn.current = Promise.resolve(null);
      setFrame(null);
      setHeight(0);
      void last.then((f) => f && closeFrame(repoId, f.id));
    };
  }, [repoId, on]);

  useEffect(() => {
    if (!on) return;
    let live = true;
    turn.current = turn.current.then(async (now) => {
      if (!live) return now;
      const p = { frame: now?.id ?? null, renderer, mime, data, metadata };
      const next = await drawInHost(repoId, p).catch(() => null);
      if (live && next) setFrame((f) => (f?.url === next.url ? f : next));
      return next ?? now;
    });
    return () => {
      live = false;
    };
  }, [repoId, on, renderer, mime, data, metadata]);

  useEffect(() => {
    const hear = (e: MessageEvent) => {
      const size: unknown = (e.data as { mossSize?: unknown } | null)?.mossSize;
      if (typeof size === 'number' && e.source === box.current?.contentWindow) setHeight(size);
    };
    window.addEventListener('message', hear);
    return () => window.removeEventListener('message', hear);
  }, []);

  return (
    <>
      {height ? null : children}
      {frame ? (
        <WebFrame ref={box} url={frame.url} title={`Output: ${name}`} height={height} />
      ) : null}
    </>
  );
}
