/**
 * Text of an output with crash links: each file:line of the repo in the
 * text (a stack trace, a compiler error, a failed test) is a link that opens
 * the file at that line and column. The other text stays plain, with its
 * ANSI colors.
 *
 * - Moss gets the file list of a repo one time and keeps it for a minute.
 * - A long output gets links only in its last 256 KB (crashlinks.ts).
 * - The text is always text: nothing of it renders as HTML.
 */
import { Fragment, useDeferredValue, useEffect, useMemo, useState } from 'react';
import { ansiSpans } from './ansi.ts';
import { makeResolver } from './crash.ts';
import {
  type CrashLink,
  type CrashRun,
  crashLinks,
  crashRuns,
  type Resolver,
} from './crashlinks.ts';
import { openFile } from './docs.ts';
import { fitOfPath, IDES, ideDef, isIde } from './ides.ts';
import { switchTo, useMoss } from './moss.ts';
import { isNotebook } from './notebook/kinds.ts';
import { filesOf } from './Palette.tsx';

const FRESH_MS = 60_000;

interface Cached {
  at: number;
  resolve: Resolver | null;
  wait: Promise<Resolver | null> | null;
}

const resolvers = new Map<string, Cached>();

/** The resolver of the files of a repo, from a short cache. Null when the file list did not load. */
export function resolverOf(repoId: string): Promise<Resolver | null> {
  const hit = resolvers.get(repoId);
  if (hit?.wait) return hit.wait;
  if (hit && Date.now() - hit.at < FRESH_MS) return Promise.resolve(hit.resolve);
  const wait = filesOf(repoId)
    .then(
      (paths) => makeResolver(paths),
      () => null,
    )
    .then((resolve) => {
      resolvers.set(repoId, { at: Date.now(), resolve, wait: null });
      return resolve;
    });
  resolvers.set(repoId, { at: hit?.at ?? 0, resolve: hit?.resolve ?? null, wait });
  return wait;
}

/** The resolver of the files of a repo, or null while the file list loads. */
export function useResolver(repoId: string): Resolver | null {
  const [resolve, setResolve] = useState<Resolver | null>(
    () => resolvers.get(repoId)?.resolve ?? null,
  );
  useEffect(() => {
    let live = true;
    setResolve(() => resolvers.get(repoId)?.resolve ?? null);
    void resolverOf(repoId).then((r) => {
      if (live && r) setResolve(() => r);
    });
    return () => {
      live = false;
    };
  }, [repoId]);
  return resolve;
}

/** The IDE that shows a file as a text, when a notebook IDE is in front: the file goes there. */
export function codeIdeFor(path: string): string | null {
  const fits = fitOfPath(path);
  if (fits && ideDef(fits).engine !== 'notebook') return fits;
  const science = /\.(?:py|r|jl)$/i.test(path)
    ? IDES.find((d) => d.engine === 'science')
    : undefined;
  return (science ?? IDES.find((d) => d.engine === 'workbench' && !d.flavor))?.id ?? null;
}

/** Open the place of a link. A notebook IDE cannot show a code file, so another IDE opens it. */
export function openPlace(repoId: string, path: string, line: number, column = 1): void {
  const room = useMoss.getState().room;
  if (isIde(room) && ideDef(room).engine === 'notebook' && !isNotebook(path)) {
    const ide = codeIdeFor(path);
    if (ide) switchTo(ide);
  }
  void openFile(repoId, path, line, column);
}

function Pieces({ run }: { run: CrashRun }) {
  return run.pieces.map((p, i) => {
    const cls = [
      p.fg !== null ? `fg-${p.fg}` : '',
      p.bg !== null ? `bg-${p.bg}` : '',
      p.bold ? 'is-bold' : '',
    ]
      .filter(Boolean)
      .join(' ');
    return cls ? (
      // biome-ignore lint/suspicious/noArrayIndexKey: the pieces of a run keep their order
      <span key={i} className={cls}>
        {p.text}
      </span>
    ) : (
      // biome-ignore lint/suspicious/noArrayIndexKey: the pieces of a run keep their order
      <Fragment key={i}>{p.text}</Fragment>
    );
  });
}

function linkLabel(link: CrashLink): string {
  return `Open ${link.path} at line ${link.line}${link.column > 1 ? `, column ${link.column}` : ''}`;
}

export function CrashText({
  repoId,
  text,
  className,
}: {
  repoId: string;
  text: string;
  className?: string;
}) {
  const resolve = useResolver(repoId);
  // A fast stream of output renders the newest text when the page has time.
  const shown = useDeferredValue(text);
  const runs = useMemo<CrashRun[]>(() => {
    const spans = ansiSpans(shown);
    if (!resolve) return [{ link: null, pieces: spans }];
    const plain = spans.map((s) => s.text).join('');
    return crashRuns(spans, crashLinks(plain, resolve));
  }, [shown, resolve]);
  return (
    <span className={className}>
      {runs.map((run, i) => {
        const link = run.link;
        if (!link) {
          // biome-ignore lint/suspicious/noArrayIndexKey: the runs of a text keep their order
          return <Pieces key={i} run={run} />;
        }
        const open = () => openPlace(repoId, link.path, link.line, link.column);
        return (
          // A link of the output flows with the text, as a word of it: a button cannot break across lines.
          // biome-ignore lint/a11y/useSemanticElements: the link opens a file of the repo, not a web page
          <span
            // biome-ignore lint/suspicious/noArrayIndexKey: the runs of a text keep their order
            key={i}
            role="link"
            tabIndex={0}
            className="rumi-crash-link"
            title={linkLabel(link)}
            aria-label={linkLabel(link)}
            data-testid="crash-link"
            onClick={open}
            onKeyDown={(e) => {
              if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                open();
              }
            }}
          >
            <Pieces run={run} />
          </span>
        );
      })}
    </span>
  );
}
