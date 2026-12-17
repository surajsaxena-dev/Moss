/**
 * The time scrubber: drag through the history of the file in front. Each
 * commit that changed the file is a stop on a line of time; "now" is the
 * file as it is in the editor. A stop in the past shows the file of that
 * commit, read-only, and its lines that differ from now glow.
 *
 * - The history follows renames (git log --follow), and it never shows a
 *   secret file.
 * - "Use this version" puts the old text into the editor as a change that
 *   you can undo. Nothing goes to the disk before you save.
 * - Left and Right move between the stops; Escape closes the scrubber.
 */

import { EditorState, RangeSetBuilder, StateField } from '@codemirror/state';
import { Decoration, type DecorationSet, EditorView, lineNumbers } from '@codemirror/view';
import { kernel } from '@engine';
import { useEffect, useMemo, useRef, useState } from 'react';
import { create } from 'zustand';
import { useAccess } from '../kernel/access.ts';
import { Wait } from '../ui/fx/index.ts';
import { Glyph } from '../ui/icons.tsx';
import { toast } from '../ui/toast.ts';
import { stateOf, viewOf } from './docs.ts';
import { languageOf } from './languages.ts';
import { lineDiff } from './linediff.ts';
import { themeOf, useMoss } from './moss.ts';
import type { CodeTab } from './store.ts';
import { editorTheme } from './theme.ts';

export interface Version {
  hash: string;
  author: string;
  date: string;
  subject: string;
  path: string;
}

/** The tab that shows its scrubber, or null. `at`: the version to show first (the timeline of the side view). */
export const useScrub = create<{ tabId: string | null; at: string | null }>(() => ({
  tabId: null,
  at: null,
}));

export function toggleScrub(tabId: string | null): void {
  useScrub.setState((s) => ({ tabId: s.tabId === tabId ? null : tabId, at: null }));
}

/** Show a tab as it was in a version. */
export function showScrub(tabId: string, hash: string): void {
  useScrub.setState({ tabId, at: hash });
}

const texts = new Map<string, Promise<{ text: string | null; binary: boolean; size: number }>>();

function textAt(repoId: string, v: Version) {
  const key = `${repoId}:${v.hash}:${v.path}`;
  let p = texts.get(key);
  if (!p) {
    p = kernel.call('git.file.at', { repoId, rev: v.hash, path: v.path }, 25_000);
    texts.set(key, p);
    p.catch(() => texts.delete(key));
  }
  return p;
}

const glowLine = Decoration.line({ class: 'cm-scrub-changed' });

const glowTheme = EditorView.theme({
  '.cm-scrub-changed': {
    backgroundColor: 'color-mix(in srgb, var(--moss-warn, #e8b44a) 16%, transparent)',
    boxShadow: 'inset 3px 0 0 var(--moss-warn, #e8b44a)',
  },
});

function glowField(lines: readonly number[]) {
  return StateField.define<DecorationSet>({
    create(state) {
      const b = new RangeSetBuilder<Decoration>();
      for (const n of lines) {
        if (n >= 1 && n <= state.doc.lines) {
          const line = state.doc.line(n);
          b.add(line.from, line.from, glowLine);
        }
      }
      return b.finish();
    },
    update: (deco) => deco,
    provide: (f) => EditorView.decorations.from(f),
  });
}

const when = (iso: string) => {
  const d = new Date(iso);
  return Number.isNaN(d.getTime())
    ? ''
    : d.toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
};

/** The read-only view of one old version, with its changed lines. */
function OldText({
  path,
  text,
  changed,
  ide,
}: {
  path: string;
  text: string;
  changed: number[];
  ide: string;
}) {
  const box = useRef<HTMLDivElement | null>(null);
  const theme = useMoss((s) => themeOf(ide, s));
  useEffect(() => {
    const host = box.current;
    if (!host) return;
    const shadow = host.shadowRoot ?? host.attachShadow({ mode: 'open' });
    let view: EditorView | null = null;
    let live = true;
    void languageOf(path).then((lang) => {
      if (!live) return;
      view = new EditorView({
        root: shadow,
        parent: shadow,
        state: EditorState.create({
          doc: text,
          extensions: [
            lineNumbers(),
            EditorState.readOnly.of(true),
            EditorView.editable.of(false),
            editorTheme(theme),
            glowTheme,
            glowField(changed),
            ...(lang ? [lang] : []),
          ],
        }),
      });
      const first = changed[0];
      if (first) {
        const line = view.state.doc.line(Math.min(first, view.state.doc.lines));
        view.dispatch({ effects: EditorView.scrollIntoView(line.from, { y: 'center' }) });
      }
    });
    return () => {
      live = false;
      view?.destroy();
    };
  }, [path, text, changed, theme]);
  return <div ref={box} className="rumi-cm rumi-scrub-cm" data-testid="moss-scrub-view" />;
}

/** The scrubber of a tab: the line of time over the editor, and the old text in a stop of the past. */
export function TimeScrubber({ tab }: { tab: CodeTab }) {
  const ide = useMoss((s) => s.room);
  const writable = useAccess((s) => s.repos[tab.repoId]?.write === true);
  const [versions, setVersions] = useState<Version[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [at, setAt] = useState(-1);
  const [old, setOld] = useState<{ text: string | null; binary: boolean } | null>(null);
  const track = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    let live = true;
    setVersions(null);
    setAt(-1);
    kernel
      .call<{ versions: Version[] }>(
        'git.file.versions',
        { repoId: tab.repoId, path: tab.path },
        25_000,
      )
      .then(
        (r) => live && setVersions(r.versions),
        (e: Error) => live && setError(e.message),
      );
    return () => {
      live = false;
    };
  }, [tab.repoId, tab.path]);

  // The oldest stop on the left, "now" on the right.
  const stops = useMemo(() => [...(versions ?? [])].reverse(), [versions]);
  const picked = at >= 0 ? stops[at] : undefined;

  // A version that you chose in the timeline shows first.
  const wish = useScrub((s) => s.at);
  useEffect(() => {
    if (!wish || stops.length === 0) return;
    setAt(stops.findIndex((v) => v.hash === wish));
    useScrub.setState({ at: null });
  }, [wish, stops]);

  useEffect(() => {
    if (!picked) {
      setOld(null);
      return;
    }
    let live = true;
    textAt(tab.repoId, picked).then(
      (r) => live && setOld({ text: r.text, binary: r.binary }),
      (e: Error) => live && toast(e.message, { tone: 'error' }),
    );
    return () => {
      live = false;
    };
  }, [picked, tab.repoId]);

  const now = stateOf(tab.id)?.doc.toString() ?? '';
  const changed = useMemo(
    () => (old?.text != null ? lineDiff(now, old.text).added : []),
    [old, now],
  );

  const move = (step: number) =>
    setAt((i) => {
      const n = stops.length;
      const cur = i < 0 ? n : i;
      const next = Math.max(0, Math.min(n, cur + step));
      return next >= n ? -1 : next;
    });

  const fromPointer = (clientX: number) => {
    const el = track.current;
    if (!el || stops.length === 0) return;
    const r = el.getBoundingClientRect();
    const f = Math.max(0, Math.min(1, (clientX - r.left) / r.width));
    const i = Math.round(f * stops.length);
    setAt(i >= stops.length ? -1 : i);
  };

  const use = () => {
    const view = viewOf(tab.id);
    if (!view || old?.text == null) return;
    view.dispatch({
      changes: { from: 0, to: view.state.doc.length, insert: old.text },
      userEvent: 'input.scrub',
    });
    toast(
      `The text of ${picked?.hash.slice(0, 7)} is in the editor. Undo takes it back; save keeps it.`,
    );
    useScrub.setState({ tabId: null });
  };

  const pos = (i: number) => (stops.length === 0 ? 100 : (i / stops.length) * 100);
  return (
    <div className="rumi-scrub" data-testid="moss-scrub">
      <div
        className="rumi-scrub-bar"
        role="slider"
        tabIndex={0}
        aria-label={`The history of ${tab.path}`}
        aria-valuemin={0}
        aria-valuemax={stops.length}
        aria-valuenow={at < 0 ? stops.length : at}
        aria-valuetext={picked ? `${picked.subject}, ${when(picked.date)}` : 'Now'}
        onKeyDown={(e) => {
          if (e.key === 'ArrowLeft') {
            e.preventDefault();
            move(-1);
          } else if (e.key === 'ArrowRight') {
            e.preventDefault();
            move(1);
          } else if (e.key === 'Escape') {
            e.preventDefault();
            useScrub.setState({ tabId: null });
          }
        }}
      >
        <Glyph name="history" size={14} />
        <span className="rumi-scrub-title">
          {picked ? (
            <>
              <b>{picked.subject}</b> · {picked.author} · {when(picked.date)}{' '}
              <code>{picked.hash.slice(0, 7)}</code>
            </>
          ) : versions ? (
            <>
              <b>Now</b> · {versions.length} {versions.length === 1 ? 'commit' : 'commits'} changed
              this file
            </>
          ) : (
            (error ?? <Wait activity="reading">Reading the history…</Wait>)
          )}
        </span>
        <div
          ref={track}
          className="rumi-scrub-track"
          onPointerDown={(e) => {
            e.currentTarget.setPointerCapture(e.pointerId);
            fromPointer(e.clientX);
          }}
          onPointerMove={(e) => {
            if (e.buttons & 1) fromPointer(e.clientX);
          }}
        >
          <span className="rumi-scrub-line" />
          {stops.map((v, i) => (
            <span
              key={v.hash}
              className={`rumi-scrub-stop ${i === at ? 'is-on' : ''}`}
              style={{ left: `${pos(i)}%` }}
              title={`${v.subject} · ${when(v.date)}`}
            />
          ))}
          <span
            className={`rumi-scrub-stop is-now ${at < 0 ? 'is-on' : ''}`}
            style={{ left: '100%' }}
          />
        </div>
        {picked && old?.text != null ? (
          <span className="rumi-scrub-count">
            {changed.length} {changed.length === 1 ? 'line differs' : 'lines differ'}
          </span>
        ) : null}
        {picked ? (
          <button type="button" className="rumi-moss-button" onClick={() => setAt(-1)}>
            Back to now
          </button>
        ) : null}
        {picked && writable && old?.text != null ? (
          <button
            type="button"
            className="rumi-moss-button is-primary"
            onClick={use}
            data-testid="moss-scrub-use"
          >
            Use this version
          </button>
        ) : null}
        <button
          type="button"
          className="rumi-moss-icon"
          aria-label="Close the time scrubber"
          onClick={() => useScrub.setState({ tabId: null })}
        >
          <Glyph name="close" size={13} />
        </button>
      </div>
      {picked ? (
        <div className="rumi-scrub-old">
          {old === null ? (
            <p className="rumi-group-note">
              Reading {picked.path} of {picked.hash.slice(0, 7)}…
            </p>
          ) : old.text === null ? (
            <p className="rumi-group-note">
              {old.binary ? 'This version is not text.' : 'This version is larger than 2 MB.'}
            </p>
          ) : (
            <OldText path={picked.path} text={old.text} changed={changed} ide={ide} />
          )}
        </div>
      ) : null}
    </div>
  );
}
