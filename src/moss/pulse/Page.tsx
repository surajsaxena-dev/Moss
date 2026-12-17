/**
 * The request page: a `.http` file opens as a page in any IDE (as a
 * notebook opens in Zeal). The file stays the editor, with its line numbers;
 * Pulse weaves the answer in (marks.ts). Around it:
 *
 * - The place of the values and Send (in the tab bar of Threadwork, or at the
 *   top right of the page), the line of a run of its set under the tabs.
 * - ⇧⌘↩ shows the plan of its set under the tabs first (Plan.tsx): nothing
 *   is sent until you say yes.
 * - The foot: the hosts that you allowed, each with End, and where the
 *   answers stay (on this computer, never in git).
 * - The history of the file (History in the status line): its versions in
 *   git, the change of each one, and "Not committed yet".
 */

import { kernel } from '@engine';
import { type CSSProperties, type ReactNode, useEffect, useMemo, useState } from 'react';
import { useAccess } from '../../kernel/access.ts';
import { Orb, Wait } from '../../ui/fx/index.ts';
import { toast } from '../../ui/toast.ts';
import { stateOf, viewOf } from '../docs.ts';
import { ideDef, isIde } from '../ides.ts';
import { lookOf, themeOf, useMoss } from '../moss.ts';
import { showSide } from '../pins/store.ts';
import { useScrub } from '../Scrubber.tsx';
import { type CodeTab, useCode } from '../store.ts';
import { themeDef } from '../themes.ts';
import { baseOf, dirOf } from './format.ts';
import { usePulseUi } from './front.ts';
import { dayText, type HistoryEntry, readHistory } from './history.ts';
import { useHistMarks } from './marks.ts';
import { PlanCard, usePlanFor } from './Plan.tsx';
import { Cap, HostsLine, Kbd, PButton, PIcon, PlaceSwitch } from './parts.tsx';
import { openPlan, usePlan } from './plan.ts';
import { sendChecked } from './room/send.ts';
import { runKey, type SetRun, setRunOf, usePulse } from './run.ts';
import { setTitle } from './sets.ts';

/** The colors of the JSON of an answer: the colors of the code of the theme in front. */
export function useSyntaxVars(): CSSProperties {
  const theme = useMoss((s) =>
    isIde(s.room)
      ? themeOf(s.room, s)
      : s.room === 'pulse'
        ? `pulse-${s.desktop}`
        : `home-${s.desktop}`,
  );
  return useMemo(() => {
    const sx = themeDef(theme).editor.syntax;
    return {
      '--pl-key': sx.property,
      '--pl-str': sx.string,
      '--pl-num': sx.number,
    } as CSSProperties;
  }, [theme]);
}

/** Send a request page, and remember it for the words of its button. */
export function sendFrom(repoId: string, path: string): void {
  void sendChecked(repoId, path);
}

/** Run the set of a request: its plan shows first, where you are (the page, the sheet or the room). */
export function runSetFrom(repoId: string, path: string): void {
  void openPlan(repoId, path);
}

/** The place and the button of a request page: Send, Send again, or Run the set after a run of its set. */
export function PulseTools({ repoId, path }: { repoId: string; path: string }) {
  const run = usePulse((s) => s.runs[runKey(repoId, path)]);
  const last = usePulseUi((s) => s.last[`${repoId}:${path}`]);
  const set = usePulse((s) => s.sets[`${repoId}:${dirOf(path)}`]);
  const planned = usePlan((s) => s.plan !== null);
  const busy =
    run?.phase === 'sending' || run?.phase === 'waiting' || set?.running === true || planned;
  const isSet = last === 'set' && set !== undefined;
  return (
    <span className="pl-tools" data-testid="pulse-tools">
      <PlaceSwitch repoId={repoId} />
      {isSet ? (
        <PButton
          lit
          keys="⇧⌘↩"
          onClick={() => runSetFrom(repoId, path)}
          disabled={busy}
          testId="pulse-run-set"
        >
          {busy ? <Orb activity="running" size={20} /> : null}
          Run the set
        </PButton>
      ) : (
        <PButton
          lit={!!run?.shot}
          keys="⌘↩"
          onClick={() => sendFrom(repoId, path)}
          disabled={busy}
          testId="pulse-send"
          title="Send the request (⌘↩). ⇧⌘↩ runs its set."
        >
          {busy ? <Orb activity="running" size={20} /> : null}
          {run?.shot ? 'Send again' : 'Send'}
        </PButton>
      )}
    </span>
  );
}

/** The line of a run of the set of a request, under the tabs: its beads and its sum. */
export function RunLine({ repoId, path }: { repoId: string; path: string }) {
  const dir = dirOf(path);
  const set = usePulse((s) => s.sets[`${repoId}:${dir}`]);
  const last = usePulseUi((s) => s.last[`${repoId}:${path}`]);
  if (!set || last !== 'set') return null;
  return (
    <div className="pl-runline" data-testid="pulse-runline">
      <Cap>
        <b>{baseOf(dir) || 'requests'}</b> · the set ran in order
      </Cap>
      <Beads set={set} />
      {set.stopped ? <Stopped text={set.stopped} /> : null}
      <SetSum set={set} />
    </div>
  );
}

/** "The set stopped: …": why a set run stopped before its end. */
export function Stopped({ text }: { text: string }) {
  return (
    <span className="pl-stopped" title={text} data-testid="pulse-set-stopped">
      <PIcon name="x" size={10} stroke={1.8} />
      <span className="pl-stopped-text">{text}</span>
    </span>
  );
}

export function Beads({ set }: { set: SetRun }) {
  return (
    <span className="pl-beads">
      {set.items.map((it, i) => (
        <span key={it.path} style={{ display: 'contents' }}>
          {i > 0 ? <i /> : null}
          <button
            type="button"
            className={`pl-bead is-${it.state === 'ok' ? 'done' : it.state}`}
            title={`${i + 1}. ${it.title}${it.text ? `: ${it.text}` : ''}`}
            onClick={() => {
              // A bead opens its request.
              void import('../docs.ts').then((d) => d.openFile(set.repoId, it.path));
            }}
          >
            {i + 1}
          </button>
        </span>
      ))}
    </span>
  );
}

/** "12 of 13 checks passed · 213 ms · local · 14:22". */
export function SetSum({ set, at = true }: { set: SetRun; at?: boolean }) {
  const time = new Date(set.at).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
  return (
    <span className="pl-sum">
      {set.running ? (
        <Wait activity="running">Running…</Wait>
      ) : (
        <>
          <b>{set.passed}</b> of {set.of} checks passed · {Math.round(set.ms)} ms
          {at ? ` · ${set.place ?? 'no place'} · ${time}` : ''}
        </>
      )}
    </span>
  );
}

/** The foot of a request page: the hosts that you allowed for the repo, and where the answers stay. */
export function PageFoot({
  repoId,
  note = 'Answers stay on this computer · not in git',
}: {
  repoId: string;
  note?: string;
}) {
  return (
    <footer className="pl-foot">
      <HostsLine repoId={repoId} />
      <Cap>{note}</Cap>
    </footer>
  );
}

/** Threadwork shows the history in the panel of the tools; the other looks in the page. */
function useLayoutOf(): { tools: boolean; head: boolean } {
  return useMoss((s) => {
    if (!isIde(s.room)) return { tools: false, head: true };
    const tw = lookOf(s.room, s) === 'threadwork' && ideDef(s.room).engine === 'workbench';
    return tw ? TW : OTHER;
  });
}
const TW = { tools: true, head: false };
const OTHER = { tools: false, head: true };

/** The request page around the editor of a `.http` file. */
export function RequestPage({ tab, children }: { tab: CodeTab; children: ReactNode }) {
  const vars = useSyntaxVars();
  const layout = useLayoutOf();
  const history = useScrub((s) => s.tabId === tab.id);
  const plan = usePlanFor('page', tab.repoId, { path: tab.path });
  // Escape closes the history.
  useEffect(() => {
    if (!history) return;
    const key = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented) return;
      useScrub.setState({ tabId: null });
    };
    window.addEventListener('keydown', key);
    return () => window.removeEventListener('keydown', key);
  }, [history]);
  return (
    <div className="pl-page pl-scope" style={vars} data-testid="pulse-page" data-path={tab.path}>
      {plan ? (
        <div className="pl-plan-slot">
          <PlanCard plan={plan} where="page" />
        </div>
      ) : (
        <RunLine repoId={tab.repoId} path={tab.path} />
      )}
      <div className="pl-page-row">
        <div className="pl-page-editor">{children}</div>
        {history && !layout.tools ? <HistoryPanel tab={tab} /> : null}
      </div>
      {layout.head ? (
        <div className="pl-page-head">
          <PulseTools repoId={tab.repoId} path={tab.path} />
        </div>
      ) : null}
      <PageFoot repoId={tab.repoId} note={history ? 'Esc closes the history' : undefined} />
    </div>
  );
}

// ---- The history of a request --------------------------------------------------------------------

const TOK = /(\{\{secret:[a-z0-9._-]+\}\}|\{\{\s*[A-Za-z_][\w.-]*\s*\}\})/;

function DiffText({ text }: { text: string }) {
  return (
    <>
      {text.split(TOK).map((part, i) =>
        TOK.test(part) ? (
          // biome-ignore lint/suspicious/noArrayIndexKey: the parts of a line keep their order
          <span key={i} className={part.startsWith('{{secret:') ? 'pl-stok-t' : 'pl-tok'}>
            {part}
          </span>
        ) : (
          part
        ),
      )}
    </>
  );
}

/** The history of a request file in a panel: its versions on a thread, with the change of each one. */
export function HistoryPanel({ tab, panel = false }: { tab: CodeTab; panel?: boolean }) {
  const [entries, setEntries] = useState<HistoryEntry[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [picked, setPicked] = useState<number | null>(null);
  const [tick, setTick] = useState(0);
  const writable = useAccess((s) => s.repos[tab.repoId]?.write === true);
  const dirty = useCode((s) => s.tabs.find((t) => t.id === tab.id)?.dirty ?? false);

  // biome-ignore lint/correctness/useExhaustiveDependencies: a save, a commit or an edit reads the history again
  useEffect(() => {
    let live = true;
    const now = stateOf(tab.id)?.doc.toString() ?? '';
    const t = window.setTimeout(() => {
      readHistory(tab.repoId, tab.path, now).then(
        (e) => {
          if (!live) return;
          setEntries(e);
          setError(null);
        },
        (e: Error) => live && setError(e.message),
      );
    }, 120);
    return () => {
      live = false;
      window.clearTimeout(t);
    };
  }, [tab.id, tab.repoId, tab.path, dirty, tick]);

  // A commit, a save on disk: the history again.
  useEffect(() => {
    return kernel.onEvent((e) => {
      const d = e.data as { repoId?: string };
      if (d.repoId === tab.repoId && (e.event === 'git.changed' || e.event === 'fs.changed'))
        setTick((n) => n + 1);
    });
  }, [tab.repoId]);

  // The page lights the lines of the version that you pick, and marks the lines that are not committed.
  useEffect(() => {
    const now = entries?.find((e) => e.hash === null);
    const sel = picked !== null ? entries?.[picked] : undefined;
    useHistMarks.setState((s) => ({
      marks: {
        ...s.marks,
        [tab.id]: { hist: sel?.hash ? sel.touched : [], changed: now?.touched ?? [] },
      },
    }));
  }, [entries, picked, tab.id]);
  useEffect(
    () => () =>
      useHistMarks.setState((s) => {
        const marks = { ...s.marks };
        delete marks[tab.id];
        return { marks };
      }),
    [tab.id],
  );

  const undo = async () => {
    const head = entries?.find((e) => e.hash !== null);
    const view = viewOf(tab.id);
    if (!head?.hash || !view) return;
    const r = await kernel.call<{ text: string | null }>('git.file.at', {
      repoId: tab.repoId,
      rev: head.hash,
      path: tab.path,
    });
    if (r.text === null) return;
    view.dispatch({
      changes: { from: 0, to: view.state.doc.length, insert: r.text },
      userEvent: 'input.history',
    });
    toast('The committed text is in the editor. Undo takes it back; save keeps it.');
  };

  const name = baseOf(tab.path);
  return (
    <aside
      className={`pl-hist ${panel ? 'is-panel' : ''}`}
      aria-label={`The history of ${name}`}
      data-testid="pulse-history"
    >
      <header className="pl-hist-head">
        <span className="pl-hist-key">H</span>
        <Cap>
          <b>History</b> · {name}
        </Cap>
        {entries ? (
          <Cap className="pl-hist-n">{entries.filter((e) => e.hash !== null).length}</Cap>
        ) : null}
      </header>
      {error ? (
        <p className="pl-hist-empty">{error}</p>
      ) : entries === null ? (
        <p className="pl-hist-empty">
          <Wait activity="reading">Reading the history…</Wait>
        </p>
      ) : entries.length === 0 ? (
        <p className="pl-hist-empty">No commit has this file yet.</p>
      ) : (
        <div className="pl-vlist">
          {entries.map((h, i) => {
            const now = h.hash === null;
            const open = now || picked === i;
            return (
              <div
                key={h.hash ?? 'now'}
                className={`pl-ver ${now ? 'is-now' : ''} ${picked === i ? 'is-sel' : ''}`}
              >
                <span className="pl-vk" />
                <div className="pl-vt">
                  <button
                    type="button"
                    className="pl-ver-pick"
                    aria-pressed={picked === i}
                    disabled={now}
                    onClick={() => setPicked((p) => (p === i ? null : i))}
                    title={now ? undefined : 'Light the lines that this version changed'}
                  >
                    <b>{h.subject}</b>
                    <span className="pl-vmeta">
                      {now
                        ? 'Now · on this computer'
                        : `${dayText(h.date)} · ${h.hash?.slice(0, 7)} · ${h.author}`}
                    </span>
                  </button>
                  {open && h.lines.length > 0 ? (
                    <div className="pl-vdiff">
                      {h.lines.map((l, j) => (
                        // biome-ignore lint/suspicious/noArrayIndexKey: the lines of a change keep their order
                        <div key={j} className={l.sign === '-' ? 'is-del' : 'is-ins'}>
                          <i>{l.sign}</i>
                          <DiffText text={l.text} />
                        </div>
                      ))}
                      {h.more > 0 ? (
                        <div>
                          <i />
                          {h.more} more {h.more === 1 ? 'line' : 'lines'}
                        </div>
                      ) : null}
                    </div>
                  ) : null}
                  {now ? (
                    <span className="pl-vbtns">
                      <PButton
                        onClick={() => showSide('scm')}
                        title="Open the changes of the repo, to commit"
                      >
                        Commit…
                      </PButton>
                      {writable && entries.some((e) => e.hash !== null) ? (
                        <PButton
                          plain
                          onClick={() => void undo()}
                          title="Put the committed text in the editor"
                        >
                          Undo
                        </PButton>
                      ) : null}
                    </span>
                  ) : null}
                </div>
              </div>
            );
          })}
        </div>
      )}
      <footer className="pl-hist-foot">
        <Cap>Each change is a plain-text diff</Cap>
      </footer>
    </aside>
  );
}

/** The run of the set of a folder, for a component. */
export function useSetRun(repoId: string, dir: string): SetRun | null {
  return usePulse((s) => s.sets[`${repoId}:${dir}`] ?? null) ?? setRunOf(repoId, dir);
}

export { Kbd, PIcon, setTitle };
