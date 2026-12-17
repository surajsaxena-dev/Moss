/**
 * Reach in Threadwork: what a change of a function reaches, in a panel next
 * to the code, and the anchor of the thread from the lens of the function.
 *
 * - The function: the lens that you clicked last, or the function at the
 *   caret (useReachFocus in reach.ts). Its lens in the code is filled.
 * - The head: the mark of the function, its name, its file and its line;
 *   chips with the files, the tests, and the tests that failed or are
 *   flaky in the test lanes.
 * - The picks: the files that a change reaches, numbered, with the calls in
 *   each file as a bar. A click opens the place. When the function changes,
 *   the picks come in 70 ms apart.
 * - The data: the references from the language server and the reach of
 *   reach.ts; the functions of the callers come from the text of their
 *   files. With no data (no language server, a file with no function), one
 *   calm line says why.
 */

import { kernel } from '@engine';
import { type CSSProperties, type RefObject, useEffect, useMemo, useRef, useState } from 'react';
import { allowAccess, useAccess } from '../../kernel/access.ts';
import { Wait } from '../../ui/fx/index.ts';
import { useDev } from '../devtools.ts';
import { openFile, stateOf } from '../docs.ts';
import { useCaret } from '../Editor.tsx';
import { laneIndex, lensTargets, type Member, type Reach } from '../gustomodel.ts';
import { GetButtons, type GetOffer } from '../languages/Get.tsx';
import {
  type RefPlace,
  senseReach,
  senseSymbols,
  senseUses,
  useReachFocus,
  useSense,
  wantReach,
  wantSymbols,
  wantUses,
} from '../reach.ts';
import { type CodeTab, tabId, useCode } from '../store.ts';
import { Icon } from './art.tsx';
import {
  type Enclosing,
  enclosingIndex,
  focusKey,
  functionAt,
  type ReachPick,
  reachPicks,
  reachTally,
} from './codemodel.ts';
import { Pick } from './parts.tsx';

/** A plain note: why a panel has nothing to show, and the consent that it needs. */
export interface CalmNote {
  text: string;
  consent: 'write' | 'shell' | null;
  /** A server that Rumi can get for this note (the Get it button). */
  get?: GetOffer;
}

/** What the Reach panel shows. */
export type ReachView =
  | { state: 'note'; note: CalmNote }
  | { state: 'wait' | 'failed' | 'none' | 'idle' }
  | {
      state: 'ready';
      tab: CodeTab;
      key: string;
      type: string | null;
      member: Member;
      refs: RefPlace[] | null;
      /** The reach, or null while it loads. */
      reach: Reach | null;
      picks: ReachPick[];
      more: number;
      tally: ReturnType<typeof reachTally> | null;
      /** The first test file of the picks that has lanes: a soft thread links them. */
      laneFile: string | null;
    };

/** The note of Blueprint, in the words of Reach. */
function reachNote(note: CalmNote): CalmNote {
  return {
    consent: note.consent,
    ...(note.get ? { get: note.get } : {}),
    text: note.text
      .replace(
        /^Blueprint shows the classes and the functions of a file of code\./,
        'Reach shows what a change of a function reaches, in a file of code.',
      )
      .replace(/^Blueprint\b/, 'Reach'),
  };
}

const texts = new Map<string, { at: number; text: Promise<string | null> }>();

/** The text of a file: the text in the editor when it is open, else the file on disk (kept 20 s). */
function readText(repoId: string, path: string): Promise<string | null> {
  const open = stateOf(tabId(repoId, path));
  if (open) return Promise.resolve(open.doc.toString());
  const k = `${repoId}:${path}`;
  const old = texts.get(k);
  if (old && Date.now() - old.at < 20_000) return old.text;
  const text = kernel
    .call<{ content: string; encoding: string }>('fs.read', {
      repoId,
      path,
      maxBytes: 512 * 1024,
    })
    .then((r) => (r.encoding === 'utf8' ? r.content : null))
    .catch(() => null);
  texts.set(k, { at: Date.now(), text });
  if (texts.size > 80) texts.delete(texts.keys().next().value as string);
  return text;
}

/** The texts of some files of the repo (the files of the callers). */
function useTexts(repoId: string, paths: readonly string[]): ReadonlyMap<string, string> {
  const key = paths.join('\n');
  const [out, setOut] = useState<ReadonlyMap<string, string>>(() => new Map());
  useEffect(() => {
    let live = true;
    const list = key ? key.split('\n') : [];
    void Promise.all(list.map(async (p) => [p, await readText(repoId, p)] as const)).then(
      (pairs) => {
        if (!live) return;
        const m = new Map<string, string>();
        for (const [p, t] of pairs) if (t !== null) m.set(p, t);
        setOut(m);
      },
    );
    return () => {
      live = false;
    };
  }, [repoId, key]);
  return out;
}

/** The model of the Reach panel for the file in front. */
export function useReachView(
  repoId: string,
  tab: CodeTab | null,
  note: CalmNote | null,
): ReachView {
  const rev = useSense((s) => s.rev);
  const focus = useCode((s) => s.focus);
  const line = useCaret((s) => s.pos[focus].line);
  const movedAt = useCaret((s) => s.movedAt);
  const typedAt = useCaret((s) => s.typedAt);
  const picked = useReachFocus((s) => s.picked);
  const lanes = useDev((s) => s.lanes[repoId]);
  const last = useRef(new Map<string, string>());

  // biome-ignore lint/correctness/useExhaustiveDependencies: a change of the text or of the sense reads the symbols again
  useEffect(() => {
    if (tab && !note) wantSymbols(tab);
  }, [tab, note, typedAt, rev]);

  // The functions of the file: they change with the sense (rev), not with the caret.
  // biome-ignore lint/correctness/useExhaustiveDependencies: rev tells that the sense changed
  const outline = useMemo(() => {
    if (!tab)
      return {
        state: 'note' as const,
        note: {
          text: 'Open a file of code. Reach shows what a change of a function reaches.',
          consent: null,
        },
      };
    if (note) return { state: 'note' as const, note: reachNote(note) };
    const sense = senseSymbols(tab.id);
    if (!sense.tree) return { state: sense.failed ? ('failed' as const) : ('wait' as const) };
    const targets = lensTargets(sense.tree);
    if (targets.length === 0) return { state: 'none' as const };
    const spans = targets.map((t) => ({
      key: t.member.key,
      startLine: t.member.startLine,
      endLine: t.member.endLine,
    }));
    return {
      state: 'outline' as const,
      tab,
      fresh: sense.fresh,
      targets,
      spans,
      keys: new Set(spans.map((x) => x.key)),
    };
  }, [tab, note, rev]);

  // The function at the caret, or the one of the lens that you clicked: a key, cheap on each move.
  const key =
    outline.state === 'outline'
      ? focusKey({
          keys: outline.keys,
          caret: { key: functionAt(outline.spans, line - 1)?.key ?? null, at: movedAt },
          picked: picked?.tabId === outline.tab.id ? picked : null,
          last: last.current.get(outline.tab.id) ?? null,
        })
      : null;

  // The target changes only when its function changes: a move inside a function costs nothing.
  const target = useMemo(() => {
    if (outline.state !== 'outline') return outline;
    const t = key ? outline.targets.find((x) => x.member.key === key) : undefined;
    if (!t) return { state: 'idle' as const };
    return {
      state: 'target' as const,
      tab: outline.tab,
      fresh: outline.fresh,
      type: t.type,
      member: t.member,
    };
  }, [outline, key]);

  // Remember the function of each file, and ask for its uses and its reach.
  // biome-ignore lint/correctness/useExhaustiveDependencies: rev tells that the uses came
  useEffect(() => {
    if (target.state !== 'target') return;
    last.current.set(target.tab.id, target.member.key);
    if (!target.fresh) return;
    const place = {
      key: target.member.key,
      line: target.member.line,
      character: target.member.character,
    };
    wantUses(target.tab, place);
    wantReach(target.tab, place);
  }, [target, rev]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: rev tells that the uses or the reach changed
  const sense = useMemo(() => {
    if (target.state !== 'target') return null;
    const refs = senseUses(target.tab.id, target.member.key).refs;
    const reach = senseReach(target.tab.id, target.member.key).reach;
    return { refs, reach };
  }, [target, rev]);

  const callers = useMemo(() => {
    if (target.state !== 'target' || !sense?.refs) return [];
    const files = new Set<string>();
    for (const r of sense.refs) if (r.path && r.path !== target.tab.path) files.add(r.path);
    return [...files].slice(0, 8);
  }, [target, sense]);
  const textsNow = useTexts(repoId, callers);
  // One reading of each file of the callers: the function around each of its calls.
  const finders = useMemo(() => {
    const m = new Map<string, ((line0: number) => Enclosing | null) | null>();
    for (const [path, text] of textsNow) m.set(path, enclosingIndex(text, path));
    return m;
  }, [textsNow]);

  return useMemo((): ReachView => {
    if (target.state !== 'target') return target;
    const refs = sense?.refs ?? null;
    const known = sense?.reach ?? null;
    const file = target.tab.path;
    // While the reach loads, the files of the references show already.
    const reach: Reach = known ?? {
      direct: [...new Set((refs ?? []).map((r) => r.path).filter((p): p is string => !!p))],
      indirect: [],
      tests: [],
    };
    const { picks, more } = refs
      ? reachPicks({
          file,
          refs,
          reach,
          enclosing: (path, line0) => finders.get(path)?.(line0) ?? null,
          max: 20,
        })
      : { picks: [], more: 0 };
    const laneFiles = new Set(Object.values(lanes ?? {}).map((l) => l.file));
    return {
      state: 'ready',
      tab: target.tab,
      key: target.member.key,
      type: target.type,
      member: target.member,
      refs,
      reach: known,
      picks,
      more,
      tally: known ? reachTally(known, file, laneIndex(lanes ?? {})) : null,
      laneFile: picks.find((p) => p.test && laneFiles.has(p.path))?.path ?? null,
    };
  }, [target, sense, finders, lanes]);
}

/** One calm line, and the consent that it needs as a small button. */
export function Calm({ repoId, note }: { repoId: string; note: CalmNote }) {
  const asking = useAccess((s) => s.asking[repoId] ?? null);
  return (
    <div className="tw-calm" role="status">
      <p>{note.text}</p>
      {note.consent ? (
        <button
          type="button"
          className="tw-btn is-small"
          disabled={asking !== null}
          onClick={() => void allowAccess(repoId, note.consent as 'write' | 'shell')}
        >
          <Icon name={note.consent === 'write' ? 'lock' : 'term'} size={13} />
          {note.consent === 'write' ? 'Allow changes…' : 'Allow terminals…'}
        </button>
      ) : null}
      {note.get ? <GetButtons offer={note.get} /> : null}
    </div>
  );
}

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/** The text of a state of the Reach panel with nothing to pick. */
function waitWords(view: ReachView): string | null {
  switch (view.state) {
    case 'wait':
      return 'Reading the functions of the file…';
    case 'failed':
      return 'The language server did not give the functions of this file. Reach asks again after the next change.';
    case 'none':
      return 'This file has no function. Reach shows what a change of a function reaches.';
    case 'idle':
      return 'Put the caret in a function, or click its lens: Reach shows what a change of it reaches.';
    default:
      return null;
  }
}

/** A bar of a share from 0 to 1. */
export function WeightBar({ weight }: { weight: number }) {
  return (
    <span className="tw-wbar" aria-hidden>
      <i
        className="tw-wbar-fill"
        style={{ width: weight > 0 ? `${Math.max(4, Math.round(weight * 100))}%` : 0 }}
      />
    </span>
  );
}

/** The numbered picks: the files that a change of the function reaches. */
function Picks({ repoId, view }: { repoId: string; view: Extract<ReachView, { state: 'ready' }> }) {
  const name = view.member.name;
  if (!view.refs)
    return (
      <p className="tw-calm-line">
        <Wait activity="reading">Reading the uses of {name}…</Wait>
      </p>
    );
  if (view.picks.length === 0) {
    const here = view.refs.filter((r) => r.path === view.tab.path).length;
    return (
      <p className="tw-calm-line">
        {view.reach === null && view.refs.length > 0 ? (
          <Wait activity="reading">Reading the files that use {name}…</Wait>
        ) : here > 0 ? (
          `No other file uses ${name}. It has ${plural(here, 'use', 'uses')} in this file.`
        ) : (
          `No code of the repo uses ${name}.`
        )}
      </p>
    );
  }
  return (
    <>
      {/* A new function draws its picks again: one after the other. */}
      <ol className="tw-reach-picks" key={view.key} aria-label={`What a change of ${name} reaches`}>
        {view.picks.map((p, i) => (
          <li key={p.path} style={{ '--i': i } as CSSProperties}>
            <button
              type="button"
              className="tw-reach-pick"
              onClick={() => void openFile(repoId, p.path, p.line)}
              title={`Open ${p.path}${p.line > 1 ? ` at line ${p.line}` : ''}`}
              aria-label={`${i + 1}. ${p.label}, ${p.detail}. Open it.`}
              data-tw-anchor={p.test ? `pick:${p.path}` : undefined}
            >
              <Pick n={i + 1} />
              <span className="tw-reach-pick-text">
                <span className="tw-reach-pick-label">{p.label}</span>
                <small>{p.detail}</small>
              </span>
              {p.weight !== null ? <WeightBar weight={p.weight} /> : null}
            </button>
          </li>
        ))}
      </ol>
      {view.more > 0 ? (
        <p className="tw-reach-more">And {plural(view.more, 'other file', 'other files')}.</p>
      ) : null}
    </>
  );
}

/**
 * The content of the Reach panel. Soul shows the head of the function and
 * its chips; Gusto shows the picks under its Blueprint (the head is there).
 */
export function ReachBody({
  repoId,
  view,
  head = true,
}: {
  repoId: string;
  view: ReachView;
  /** The head of the function and its chips. */
  head?: boolean;
}) {
  if (view.state === 'note') return <Calm repoId={repoId} note={view.note} />;
  const wait = waitWords(view);
  if (wait || view.state !== 'ready')
    return (
      <p className="tw-calm-line">
        {view.state === 'wait' ? <Wait activity="reading">{wait}</Wait> : wait}
      </p>
    );
  const t = view.tally;
  const showTests = () => useCode.setState({ panel: true, panelTab: 'tests' });
  return (
    <div className="tw-reach">
      {head ? (
        <>
          <div className="tw-reach-head">
            <span className="tw-reach-node" data-tw-anchor="tw-reach-node" aria-hidden>
              ƒ
            </span>
            <span className="tw-reach-who">
              <b className="tw-reach-name">{view.member.name}</b>
              <span className="tw-reach-where">
                {view.tab.path} · line {view.member.line + 1}
              </span>
            </span>
          </div>
          {t ? (
            <div className="tw-reach-chips">
              <span className="tw-pill is-hue">
                <Icon name="files" size={12} />
                {plural(t.files, 'file', 'files')}
              </span>
              <button
                type="button"
                className="tw-pill is-hue"
                onClick={showTests}
                title="Show the test lanes"
              >
                <Icon name="lanes" size={12} />
                {plural(t.tests, 'test', 'tests')}
              </button>
              {t.failed > 0 ? (
                <button
                  type="button"
                  className="tw-pill is-bad"
                  onClick={showTests}
                  title="Show the test lanes"
                >
                  <Icon name="warn" size={12} />
                  {t.failed} failed
                </button>
              ) : null}
              {t.flaky > 0 ? (
                <button
                  type="button"
                  className="tw-pill"
                  onClick={showTests}
                  title="Show the test lanes"
                >
                  <Icon name="warn" size={12} />
                  {t.flaky} flaky
                </button>
              ) : null}
            </div>
          ) : null}
        </>
      ) : null}
      <Picks repoId={repoId} view={view} />
    </div>
  );
}

/**
 * The anchor of the thread from the lens of the function in the code. The
 * lens lives in the shadow root of the editor, where a thread cannot find
 * it: a small hidden element in the panel takes its place and its size,
 * and follows it when the code scrolls or changes. It hides when the lens
 * is out of view, so the thread hides too.
 */
export function LensAnchor({
  root,
  tab,
  lensKey,
}: {
  root: RefObject<HTMLElement | null>;
  tab: CodeTab | null;
  lensKey: string | null;
}) {
  const proxy = useRef<HTMLSpanElement | null>(null);
  const path = tab?.path ?? null;
  useEffect(() => {
    const box = root.current;
    const el = proxy.current;
    if (!box || !el) return;
    if (!path || !lensKey) {
      el.hidden = true;
      return;
    }
    let frame = 0;
    const watched = new Set<ShadowRoot>();
    const mutate = new MutationObserver(() => schedule());
    const resize = new ResizeObserver(() => schedule());
    resize.observe(box);
    // The threads measure again when an anchor moves (Threads.tsx listens to scroll events).
    const notify = () => el.dispatchEvent(new Event('scroll'));
    const measure = () => {
      frame = 0;
      let pill: HTMLElement | null = null;
      let scroller: HTMLElement | null = null;
      for (const host of box.querySelectorAll<HTMLElement>('.rumi-cm[data-path]')) {
        const shadow = host.shadowRoot;
        if (!shadow || host.dataset.path !== path) continue;
        if (!watched.has(shadow)) {
          watched.add(shadow);
          mutate.observe(shadow, { subtree: true, childList: true, attributes: true });
          shadow.addEventListener('scroll', schedule, true);
          resize.observe(host);
        }
        pill = shadow.querySelector<HTMLElement>(`[data-tw-lens="${CSS.escape(lensKey)}"]`);
        scroller = shadow.querySelector<HTMLElement>('.cm-scroller');
        if (pill) break;
      }
      const r = pill?.getBoundingClientRect();
      const s = scroller?.getBoundingClientRect();
      // The part of the lens in view: a lens at the end of a long line can go past the edge.
      const left = r && s ? Math.max(r.left, s.left) : (r?.left ?? 0);
      const right = r && s ? Math.min(r.right, s.right) : (r?.right ?? 0);
      const mid = r ? r.top + r.height / 2 : 0;
      const visible =
        !!r && right - left >= 12 && (!s || (mid >= s.top + 4 && mid <= s.bottom - 4));
      if (visible && r) {
        const b = box.getBoundingClientRect();
        el.style.left = `${left - b.left}px`;
        el.style.top = `${r.top - b.top}px`;
        el.style.width = `${right - left}px`;
        el.style.height = `${r.height}px`;
      }
      el.hidden = !visible;
      notify();
    };
    const schedule = () => {
      if (!frame) frame = requestAnimationFrame(measure);
    };
    // New editors (a split, another tab) come into the panel.
    const children = new MutationObserver(() => schedule());
    children.observe(box, { subtree: true, childList: true });
    window.addEventListener('resize', schedule);
    schedule();
    return () => {
      if (frame) cancelAnimationFrame(frame);
      mutate.disconnect();
      resize.disconnect();
      children.disconnect();
      for (const shadow of watched) shadow.removeEventListener('scroll', schedule, true);
      window.removeEventListener('resize', schedule);
    };
  }, [root, path, lensKey]);
  return (
    <span ref={proxy} className="tw-lens-anchor" data-tw-anchor="tw-lens" hidden aria-hidden />
  );
}
