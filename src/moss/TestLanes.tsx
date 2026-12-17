/**
 * The test lanes: the panel view "Tests" of Soul and Gusto, and the bottom
 * pane "Tests" of Atman. In a narrow pane the rows get smaller. Each test of a
 * runner shows its last 8 runs as a lane of dots: failed tests first, then
 * flaky tests, then the others. A click on a test opens its file at the
 * line where it failed, and shows the whole failure under it.
 *
 * - The head shows the runner, the counts, and the tests that your change
 *   reaches ("Why this test?" shows the path of imports).
 * - A run starts code of the repo, so it needs the consent "shell".
 * - While a run goes, the head shows its progress, and the output comes in
 *   a drawer, with crash links.
 */

import { kernel } from '@engine';
import {
  memo,
  type ReactNode,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { useAccess } from '../kernel/access.ts';
import { Orb, Wait } from '../ui/fx/index.ts';
import { Glyph, type GlyphName } from '../ui/icons.tsx';
import { askAbout } from './ai/index.tsx';
// Assistant panels: ask from anywhere.
import { NeedsConsent } from './bar/Needs.tsx';
import { CrashText, useResolver } from './CrashText.tsx';
import { failurePlace, lastLine, type Resolver } from './crashlinks.ts';
import {
  attachTests,
  failureLine,
  flakyWords,
  formatMs,
  groupKey,
  groupName,
  headWords,
  type Impact,
  isFlaky,
  LANE_RUNS,
  type Lane,
  laneCounts,
  laneDotsWords,
  lanesOfGroup,
  laneTone,
  loadImpact,
  loadRunners,
  orderLanes,
  pickRunner,
  RUNNER_NAMES,
  type RunnerGroup,
  reachWords,
  runFailedOf,
  runningWords,
  runTestFiles,
  runTests,
  stopTests,
  type TestRunInfo,
  useDev,
} from './devtools.ts';
import { openFile } from './docs.ts';
import { ideDef, isIde } from './ides.ts';
import { useMoss } from './moss.ts';

const NO_GROUPS: RunnerGroup[] = [];
/** The rows that show at first. A button shows the others. */
const MAX_ROWS = 400;

/** Load the impact when the panel opens, and again after each change of the files or of git. */
function useImpact(repoId: string): void {
  useEffect(() => {
    void loadImpact(repoId);
    let timer = 0;
    const off = kernel.onEvent((e) => {
      const d = e.data as { repoId?: string } | null;
      if ((e.event === 'git.changed' || e.event === 'fs.changed') && d?.repoId === repoId) {
        // Many changes at once load the impact one time.
        window.clearTimeout(timer);
        timer = window.setTimeout(() => void loadImpact(repoId), 1500);
      }
    });
    return () => {
      off();
      window.clearTimeout(timer);
    };
  }, [repoId]);
}

const baseOf = (p: string) => p.slice(p.lastIndexOf('/') + 1);

/** "Why this test?": the path of imports from a changed file to each test file. */
function WhyPopover({
  repoId,
  impact,
  onClose,
}: {
  repoId: string;
  impact: Impact;
  onClose: (focusBack: boolean) => void;
}) {
  const box = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    const el = box.current;
    el?.querySelector<HTMLElement>('button')?.focus();
    const down = (e: PointerEvent) => {
      const t = e.target as Node | null;
      if (el && t && !el.contains(t) && !(t as HTMLElement).closest?.('[data-reach-chip]'))
        onClose(false);
    };
    document.addEventListener('pointerdown', down, true);
    return () => document.removeEventListener('pointerdown', down, true);
  }, [onClose]);
  const tests = impact.tests.slice(0, 40);
  return (
    <div
      ref={box}
      className="rumi-reach-pop"
      role="dialog"
      aria-label="Why these tests"
      data-testid="tests-impact-why"
      onKeyDown={(e) => {
        if (e.key === 'Escape') {
          e.preventDefault();
          e.stopPropagation();
          onClose(true);
        }
      }}
    >
      <p className="rumi-reach-pop-title">Why these tests?</p>
      <p className="rumi-reach-pop-note">
        Each test uses a file that you changed, through its imports.
      </p>
      <ul className="rumi-reach-paths">
        {tests.map((test) => {
          const path = impact.why[test] ?? [test];
          return (
            <li key={test}>
              <ol className="rumi-reach-path" aria-label={`${test}: ${path.join(', then ')}`}>
                {path.map((p, i) => (
                  <li key={p}>
                    {i > 0 ? (
                      <span className="rumi-reach-arrow" aria-hidden>
                        →
                      </span>
                    ) : null}
                    <button
                      type="button"
                      className={
                        i === path.length - 1 ? 'is-test' : i === 0 ? 'is-changed' : undefined
                      }
                      title={p}
                      onClick={() => {
                        onClose(false);
                        void openFile(repoId, p);
                      }}
                    >
                      {baseOf(p)}
                    </button>
                  </li>
                ))}
              </ol>
            </li>
          );
        })}
      </ul>
      {impact.tests.length > tests.length ? (
        <p className="rumi-reach-pop-note">
          And {impact.tests.length - tests.length} more test files.
        </p>
      ) : null}
    </div>
  );
}

/** The impact chip: "Your change reaches 5 tests · Run them", and "Why this test?". */
function Reach({ repoId, canRun }: { repoId: string; canRun: boolean }) {
  const impact = useDev((s) => s.impact[repoId] ?? null);
  const repoLanes = useDev((s) => s.lanes[repoId]);
  const [why, setWhy] = useState(false);
  const chip = useRef<HTMLButtonElement | null>(null);
  const words = useMemo(
    () => reachWords(impact, Object.values(repoLanes ?? {})),
    [impact, repoLanes],
  );
  const close = useCallback((focusBack: boolean) => {
    setWhy(false);
    if (focusBack) chip.current?.focus();
  }, []);
  if (!impact || !words) return null;
  if (impact.tests.length === 0) {
    return <span className="rumi-lanes-reach is-none">{words}</span>;
  }
  return (
    <span className="rumi-lanes-reach">
      <button
        ref={chip}
        type="button"
        className="rumi-lanes-reach-why"
        aria-expanded={why}
        aria-haspopup="dialog"
        title="Why this test? The path of imports from your change to each test."
        onClick={() => setWhy((w) => !w)}
        data-reach-chip
        data-testid="tests-impact"
      >
        <Glyph name="orbit" size={12} />
        {words}
      </button>
      {canRun ? (
        <>
          <span className="rumi-lanes-reach-dot" aria-hidden>
            ·
          </span>
          <button
            type="button"
            className="rumi-lanes-reach-run"
            onClick={() => void runTestFiles(repoId, impact.tests)}
            data-testid="tests-run-impact"
          >
            Run them
          </button>
        </>
      ) : null}
      {why ? <WhyPopover repoId={repoId} impact={impact} onClose={close} /> : null}
    </span>
  );
}

const DOT: Record<string, string> = {
  passed: 'is-pass',
  failed: 'is-fail',
  error: 'is-fail',
  skipped: 'is-skip',
};

/** The last runs of a test as dots: the newest on the right, with a ring. */
function LaneDots({ runs }: { runs: Lane['runs'] }) {
  const pad = Math.max(0, LANE_RUNS - runs.length);
  return (
    <span className="rumi-lane-dots" role="img" aria-label={laneDotsWords(runs)}>
      {Array.from({ length: pad }, (_, i) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: the empty places of a lane keep their order
        <i key={`pad-${i}`} className="is-none" />
      ))}
      {runs.map((r, i) => (
        <i
          // biome-ignore lint/suspicious/noArrayIndexKey: the runs of a lane keep their order
          key={i}
          className={`${DOT[r.state] ?? 'is-skip'}${i === runs.length - 1 ? ' is-now' : ''}`}
        />
      ))}
    </span>
  );
}

/** One test: its name and suite, its lane, and its time, its flaky badge or its failure. */
function LaneRow({
  repoId,
  lane,
  n,
  resolve,
  open,
  onToggle,
}: {
  repoId: string;
  lane: Lane;
  n: number;
  resolve: Resolver | null;
  open: boolean;
  onToggle: (key: string) => void;
}) {
  const tone = laneTone(lane);
  const flaky = isFlaky(lane);
  const place = useMemo(() => failurePlace(lane, resolve), [lane, resolve]);
  const message = useRef<HTMLPreElement | null>(null);
  // A failure that opens comes into view: the panel can be short.
  useEffect(() => {
    if (open) message.current?.scrollIntoView({ block: 'nearest' });
  }, [open]);
  const why = tone === 'failed' ? failureLine(lane.message) || 'It failed.' : '';
  const at = place.line > 0 ? `line ${place.line}` : '';
  const state =
    tone === 'failed'
      ? `Failed: ${why}${at ? `, ${at}` : ''}`
      : tone === 'flaky'
        ? `Flaky: ${flakyWords(lane).replace('flaky · ', '')} runs failed`
        : tone === 'skipped'
          ? 'Skipped'
          : `Passed in ${formatMs(lane.runs.at(-1)?.ms ?? 0)}`;
  return (
    <li
      className={`rumi-lane is-${tone}${open ? ' is-open' : ''}`}
      // The end of a thread of Threadwork: Reach links a test file to its first lane.
      data-tw-anchor={lane.file ? `lane:${lane.file}` : undefined}
    >
      <button
        type="button"
        className="rumi-lane-row"
        aria-expanded={lane.message ? open : undefined}
        aria-label={`${lane.name}${lane.suite ? `, ${lane.suite}` : ''}. ${state}.`}
        title={
          lane.file
            ? `Open ${lane.file}${place.line > 0 ? ` at line ${place.line}` : ''}`
            : undefined
        }
        onClick={() => {
          if (lane.file)
            void openFile(repoId, lane.file, place.line > 0 ? place.line : undefined, place.column);
          if (lane.message) onToggle(lane.key);
        }}
        data-testid={`tests-lane-${n}`}
      >
        <span className="rumi-lane-name">
          <span className="rumi-lane-test">{lane.name}</span>
          {lane.suite ? <span className="rumi-lane-suite">{lane.suite}</span> : null}
        </span>
        <LaneDots runs={lane.runs} />
        <span className="rumi-lane-info">
          {flaky ? <span className="rumi-lane-flaky">{flakyWords(lane)}</span> : null}
          {tone === 'failed' ? <span className="rumi-lane-why">{why}</span> : null}
          {tone === 'failed' && at ? <span className="rumi-lane-at">· {at}</span> : null}
          {tone === 'skipped' ? (
            <span className="rumi-lane-time">skipped</span>
          ) : tone === 'passed' ? (
            <span className="rumi-lane-time">{formatMs(lane.runs.at(-1)?.ms ?? 0)}</span>
          ) : null}
        </span>
      </button>
      {open && lane.message ? (
        <pre
          ref={message}
          className="rumi-ansi rumi-lane-message"
          data-testid={`tests-lane-message-${n}`}
        >
          <CrashText repoId={repoId} text={lane.message} />
        </pre>
      ) : null}
      {/* Assistant panels: ask from anywhere. */}
      {open && lane.message && tone === 'failed' ? (
        <button
          type="button"
          className="gusto-fix-ai-btn rumi-lane-ask"
          onClick={() =>
            void askAbout(repoId, 'tests', lane.file ?? lane.name, `${lane.name}\n${lane.message}`)
          }
        >
          Fix it with the assistant
        </button>
      ) : null}
    </li>
  );
}

/** The rows of the lanes. It does not render again for each chunk of output. */
const LaneList = memo(function LaneList({
  repoId,
  lanes,
  resolve,
}: {
  repoId: string;
  lanes: Lane[];
  resolve: Resolver | null;
}) {
  const [open, setOpen] = useState<string | null>(null);
  const [all, setAll] = useState(false);
  const toggle = useCallback((key: string) => setOpen((k) => (k === key ? null : key)), []);
  const shown = all ? lanes : lanes.slice(0, MAX_ROWS);
  return (
    <ul className="rumi-lanes-list" aria-label="Tests">
      {shown.map((lane, i) => (
        <LaneRow
          key={lane.key}
          repoId={repoId}
          lane={lane}
          n={i}
          resolve={resolve}
          open={open === lane.key}
          onToggle={toggle}
        />
      ))}
      {!all && lanes.length > MAX_ROWS ? (
        <li className="rumi-lanes-more">
          <button type="button" className="rumi-moss-link" onClick={() => setAll(true)}>
            Show {lanes.length - MAX_ROWS} more tests
          </button>
        </li>
      ) : null}
    </ul>
  );
});

/** The output of the run in front, in a drawer that you can open and close. */
function OutputDrawer({
  repoId,
  runId,
  open,
  onOpen,
}: {
  repoId: string;
  runId: string;
  open: boolean;
  onOpen: (open: boolean) => void;
}) {
  const text = useDev((s) => s.output[runId] ?? '');
  const running = useDev((s) => s.runs[runId]?.state === 'running');
  const tail = useMemo(() => {
    if (open || !text) return '';
    if (running) return lastLine(text);
    const lines = text.split('\n').filter((l) => l.trim() !== '').length;
    return `${lines} ${lines === 1 ? 'line' : 'lines'}`;
  }, [open, text, running]);
  const box = useRef<HTMLPreElement | null>(null);
  const stick = useRef(true);
  // The drawer stays at the end while the output grows, unless you scrolled up.
  // biome-ignore lint/correctness/useExhaustiveDependencies: scroll each time the output grows
  useLayoutEffect(() => {
    const el = box.current;
    if (el && stick.current) el.scrollTop = el.scrollHeight;
  }, [text, open]);
  return (
    <section className={`rumi-lanes-drawer${open ? ' is-open' : ''}`} aria-label="The output">
      <button
        type="button"
        className="rumi-lanes-drawer-head"
        aria-expanded={open}
        onClick={() => onOpen(!open)}
        data-testid="tests-output-toggle"
      >
        <span className={`rumi-moss-twisty${open ? ' is-open' : ''}`} aria-hidden />
        <span className="rumi-lanes-drawer-title">Output</span>
        {tail ? <span className="rumi-lanes-drawer-tail">{tail}</span> : null}
      </button>
      {open ? (
        <pre
          ref={box}
          className="rumi-ansi rumi-lanes-out"
          data-testid="tests-output"
          onScroll={(e) => {
            const el = e.currentTarget;
            stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 24;
          }}
        >
          {text ? (
            <CrashText repoId={repoId} text={text} />
          ) : running ? (
            'The output of the tests comes here.'
          ) : (
            'This run wrote no output.'
          )}
        </pre>
      ) : null}
    </section>
  );
}

/** What the head says about the run in front that ended: why it stopped, or that no test ran. */
function endNote(run: TestRunInfo | null): { text: string; error: boolean } | null {
  if (run?.state !== 'ended') return null;
  const none = run.passed + run.failed + run.skipped === 0;
  if (run.message) return { text: run.message, error: !/^You stopped/.test(run.message) };
  if (none) return { text: 'The runner ran no test.', error: false };
  return null;
}

function headGlyph(running: boolean, tests: number, failed: number): [GlyphName, string] {
  if (running) return ['pulse', 'is-running'];
  if (tests === 0) return ['flask', 'is-idle'];
  return failed > 0 ? ['problems', 'is-failed'] : ['check', 'is-passed'];
}

export function TestLanes({ repoId }: { repoId: string }) {
  const info = useDev((s) => s.runners[repoId]);
  const repoLanes = useDev((s) => s.lanes[repoId]);
  const picked = useDev((s) => s.picked[repoId] ?? null);
  const frontId = useDev((s) => s.front[repoId] ?? null);
  const run = useDev((s) => (frontId ? s.runs[frontId] : undefined)) ?? null;
  const access = useAccess((s) => s.repos[repoId]);
  const gusto = useMoss((s) => isIde(s.room) && ideDef(s.room).flavor === 'java');
  const resolve = useResolver(repoId);
  const [looked, setLooked] = useState(false);
  const [starting, setStarting] = useState(false);
  /** The id of the run that you stopped, until it ends. */
  const [stopping, setStopping] = useState<string | null>(null);
  const [outOpen, setOutOpen] = useState(false);

  useEffect(() => {
    let live = true;
    void loadRunners(repoId).finally(() => {
      if (live) setLooked(true);
    });
    void attachTests(repoId);
    return () => {
      live = false;
    };
  }, [repoId]);
  useImpact(repoId);

  const groups = info?.groups ?? NO_GROUPS;
  const group = groups.find((g) => groupKey(g) === picked) ?? groups[0] ?? null;
  const lanes = useMemo(
    () => orderLanes(lanesOfGroup(repoLanes, group, groups)),
    [repoLanes, group, groups],
  );
  const counts = useMemo(() => laneCounts(lanes), [lanes]);
  const running = run?.state === 'running';
  const canRun = !access || access.shell;
  const note = endNote(run);
  const none = run?.state === 'ended' && run.passed + run.failed + run.skipped === 0;

  // A run that ended with no test results opens its output: it tells why.
  useEffect(() => {
    if (none) setOutOpen(true);
  }, [none]);

  const start = async (tests: 'all' | 'failed') => {
    if (!group) return;
    setStarting(true);
    try {
      pickRunner(repoId, groupKey(group));
      if (tests === 'all') await runTests(repoId, group, 'all');
      else await runFailedOf(repoId, group);
    } finally {
      setStarting(false);
    }
  };

  const [glyph, tone] = headGlyph(running, counts.tests, counts.failed);
  const name = group ? groupName(group) : '';
  const words =
    running && run ? runningWords(run) : headWords(groups.length > 1 ? '' : name, counts);

  let body: ReactNode;
  if (!info && !looked) {
    body = (
      <p className="rumi-lanes-empty">
        <Wait activity="reading">Moss looks for the test runners of this repo…</Wait>
      </p>
    );
  } else if (!info) {
    body = <p className="rumi-lanes-empty">Moss could not read the test runners of this repo.</p>;
  } else if (groups.length === 0) {
    const found = [...new Set(info.runners.map((r) => RUNNER_NAMES[r.runner]))];
    body = (
      <div className="rumi-lanes-empty">
        <Glyph name="flask" size={22} />
        <p>
          {found.length > 0
            ? `Moss found ${found.join(', ')} in this repo, but no test files for ${found.length === 1 ? 'it' : 'them'}.`
            : 'Moss found no test runner in this repo: vitest, Jest, node --test, pytest, go test, Gradle or Maven.'}
        </p>
      </div>
    );
  } else if (lanes.length === 0) {
    body = (
      <div className="rumi-lanes-empty">
        <Glyph name="flask" size={22} />
        <p>
          {running ? (
            <Wait activity="running">
              The tests run now. Each test gets its lane when the run ends.
            </Wait>
          ) : (
            'Run the tests: each test gets a lane of its last 8 runs.'
          )}
        </p>
      </div>
    );
  } else {
    body = <LaneList repoId={repoId} lanes={lanes} resolve={resolve} />;
  }

  return (
    <div className="rumi-lanes" data-testid="tests-panel">
      <header className="rumi-lanes-head">
        <span className={`rumi-lanes-mark ${tone}`} aria-hidden>
          {running ? <Orb activity="running" size={20} /> : <Glyph name={glyph} size={14} />}
        </span>
        <h3 className="rumi-lanes-title">Test lanes</h3>
        {groups.length > 1 && group ? (
          <select
            className="rumi-moss-select rumi-lanes-runner"
            value={groupKey(group)}
            onChange={(e) => pickRunner(repoId, e.target.value)}
            aria-label="The runner of the test lanes"
            data-testid="tests-runner"
          >
            {groups.map((g) => (
              <option key={groupKey(g)} value={groupKey(g)}>
                {groupName(g)}
              </option>
            ))}
          </select>
        ) : null}
        {counts.tests > 0 || running ? (
          <p
            className={`rumi-lanes-sum${running ? ' is-running' : ''}`}
            title={words}
            aria-live="polite"
          >
            {words}
          </p>
        ) : null}
        <span className="rumi-lanes-break" aria-hidden />
        <Reach repoId={repoId} canRun={canRun && !running} />
        <span className="rumi-lanes-gap" />
        {!canRun ? (
          <span className="rumi-lanes-actions">
            <NeedsConsent repoId={repoId} scope="shell" why="A test run starts commands." />
          </span>
        ) : running && run ? (
          <span className="rumi-lanes-actions">
            <button
              type="button"
              className="rumi-moss-button"
              disabled={stopping === run.id}
              onClick={() => {
                setStopping(run.id);
                void stopTests(run.id);
              }}
              data-testid="tests-stop"
            >
              <Glyph name="stop" size={12} />
              {stopping === run.id ? 'Stopping…' : 'Stop'}
            </button>
          </span>
        ) : group ? (
          <span className="rumi-lanes-actions">
            {counts.failed > 0 ? (
              <button
                type="button"
                className="rumi-moss-button rumi-lanes-quiet"
                disabled={starting}
                onClick={() => void start('failed')}
                data-testid="tests-run-failed"
              >
                {counts.failed === 1 ? 'Run the failed test' : 'Run the failed tests'}
              </button>
            ) : null}
            <button
              type="button"
              className="rumi-moss-button is-primary"
              disabled={starting}
              onClick={() => void start('all')}
              data-testid="tests-run-all"
            >
              Run all
              {gusto ? <kbd className="rumi-moss-kbd rumi-lanes-key">⌃⇧R</kbd> : null}
            </button>
          </span>
        ) : null}
      </header>
      {note ? (
        <p
          className={`rumi-lanes-note${note.error ? ' is-error' : ''}`}
          role="status"
          data-testid="tests-note"
        >
          {note.text}
        </p>
      ) : null}
      <div className="rumi-lanes-body">{body}</div>
      {frontId ? (
        <OutputDrawer repoId={repoId} runId={frontId} open={outOpen} onOpen={setOutOpen} />
      ) : null}
    </div>
  );
}
