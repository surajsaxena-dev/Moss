/**
 * The commit guard. `guardBeforeCommit` checks the staged change before a
 * commit (devtools.ts checkCommit) and returns true when the commit can go
 * on. With findings, a sheet over the IDE shows them and waits for your
 * answer:
 *
 * - A block (a secret, a secret file, a file over 50 MB, a conflict marker)
 *   stops the commit. "Unstage" takes a secret file or a large file out of
 *   the commit, and the guard checks again.
 * - With warnings only (a debug print, a focused test, a large file, a
 *   failing test), "Commit anyway" goes on.
 * - "Git: Check the Staged Change" shows the sheet with no commit.
 *
 * The sheet never shows the value of a secret: the details of the kernel
 * name only its kind.
 */

import { kernel } from '@engine';
import { Fragment, type RefObject, useEffect, useRef, useState } from 'react';
import { create } from 'zustand';
import { Wait } from '../ui/fx/index.ts';
import { Glyph, type GlyphName } from '../ui/icons.tsx';
import { toast } from '../ui/toast.ts';
import {
  canUnstage,
  checkCommit,
  type FindingGroup,
  type GuardFinding,
  type GuardReport,
  groupFindings,
  guardTitle,
  guardVerdict,
  guardWords,
  sortFindings,
  unstageCommand,
} from './devtools.ts';
import { openFile } from './docs.ts';
import { useDialogFocus } from './focus.ts';
import { useCode } from './store.ts';

interface GuardState {
  repoId: string | null;
  /** "commit": the answer goes on with the commit, or stops it. "check": only a look. */
  mode: 'commit' | 'check';
  report: GuardReport | null;
  files: number;
  busy: boolean;
}

const useGuard = create<GuardState>(() => ({
  repoId: null,
  mode: 'check',
  report: null,
  files: 0,
  busy: false,
}));

/** The question that waits for the sheet: true goes on with the commit. */
let answer: ((ok: boolean) => void) | null = null;
/** The number of the question. A late result of an older question changes nothing. */
let question = 0;
/** The sheets on the page. With none, nothing can answer. */
let sheets = 0;

function settle(ok: boolean): void {
  const done = answer;
  answer = null;
  question++;
  if (useCode.getState().sheet === 'guard') useCode.setState({ sheet: null });
  done?.(ok);
}

// The sheet can also close another way (another sheet, the IDE goes away): the commit stops.
useCode.subscribe((s, before) => {
  if (before.sheet === 'guard' && s.sheet !== 'guard') settle(false);
});

function ask(repoId: string, report: GuardReport, files: number, mode: GuardState['mode']) {
  // An older question ends: its commit stops.
  settle(false);
  return new Promise<boolean>((resolve) => {
    answer = resolve;
    question++;
    useGuard.setState({ repoId, mode, report, files, busy: false });
    useCode.setState({ sheet: 'guard' });
  });
}

/** Check the staged change before a commit. True: the commit goes on. */
export async function guardBeforeCommit(repoId: string): Promise<boolean> {
  const r = await checkCommit(repoId);
  // The guard could not check the change (checkCommit tells why): the commit stops.
  if (!r) return false;
  // Only a report that says "ok" lets the commit go on with no question.
  if (r.report.ok && r.report.findings.length === 0) return true;
  if (sheets === 0) {
    toast(`${guardTitle(r.report.findings)}. Commit from Soul or Gusto to see them.`, {
      tone: 'error',
    });
    return false;
  }
  return ask(repoId, r.report, r.files, 'commit');
}

/** "Git: Check the Staged Change": the guard with no commit. */
export async function checkStaged(repoId: string): Promise<void> {
  const r = await checkCommit(repoId);
  if (!r) return;
  void ask(repoId, r.report, r.files, 'check');
}

const ICONS: Record<GuardFinding['kind'], GlyphName> = {
  secret: 'lock',
  'secret-file': 'file',
  'large-file': 'cube',
  'conflict-marker': 'branch',
  'debug-print': 'bug',
  'focused-test': 'seek',
  'failing-test': 'flask',
};

const KINDS: Record<GuardFinding['kind'], string> = {
  secret: 'Secret',
  'secret-file': 'Secret file',
  'large-file': 'Large file',
  'conflict-marker': 'Conflict marker',
  'debug-print': 'Debug print',
  'focused-test': 'Focused test',
  'failing-test': 'Failing test',
};

const PLURAL: Record<GuardFinding['kind'], string> = {
  secret: 'Secrets',
  'secret-file': 'Secret files',
  'large-file': 'Large files',
  'conflict-marker': 'Conflict markers',
  'debug-print': 'Debug prints',
  'focused-test': 'Focused tests',
  'failing-test': 'Failing tests',
};

const baseOf = (p: string) => p.slice(p.lastIndexOf('/') + 1);
const placeOf = (file: string, line: number) => (line > 0 ? `${file}:${line}` : file);

function kindWords(g: FindingGroup): string {
  if (g.kind === 'large-file' && g.severity === 'block') return 'File over 50 MB';
  return g.lines.length > 1 ? PLURAL[g.kind] : KINDS[g.kind];
}

/** A command for you to run, with a Copy button. Rumi never runs it. */
export function CopyCommand({ command, testId }: { command: string; testId: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <div className="rumi-command">
      <code className="rumi-command-text">{command}</code>
      <button
        type="button"
        className="rumi-moss-button rumi-command-copy"
        aria-label={`Copy the command: ${command}`}
        onClick={() => {
          void navigator.clipboard?.writeText(command).then(
            () => {
              setCopied(true);
              window.setTimeout(() => setCopied(false), 1600);
            },
            () => toast('Moss could not copy the command.', { tone: 'error' }),
          );
        }}
        data-testid={testId}
      >
        <Glyph name={copied ? 'check' : 'copy'} size={12} />
        {copied ? 'Copied' : 'Copy'}
      </button>
    </div>
  );
}

/** One row of the sheet: the findings of one kind in one file. */
function Finding({
  g,
  n,
  busy,
  onOpen,
  onUnstage,
}: {
  g: FindingGroup;
  n: number;
  busy: boolean;
  onOpen: (file: string, line: number) => void;
  onUnstage: (file: string) => void;
}) {
  // The command for a terminal shows only when the sheet has no button for it.
  const command = canUnstage(g) ? null : unstageCommand(g);
  const [first = 0, ...more] = g.lines;
  return (
    <li className={`rumi-guard-item is-${g.severity}`} data-testid={`guard-finding-${n}`}>
      <span className="rumi-guard-icon" aria-hidden>
        <Glyph name={ICONS[g.kind]} size={14} />
      </span>
      <div className="rumi-guard-text">
        <p className="rumi-guard-what">
          <span className="rumi-guard-kind">{kindWords(g)}</span>
          {g.file ? (
            <span className="rumi-guard-places">
              <button
                type="button"
                className="rumi-guard-place"
                title={`Open ${placeOf(g.file, first)}`}
                onClick={() => onOpen(g.file, first)}
              >
                {placeOf(g.file, first)}
              </button>
              {more.map((line) => (
                <Fragment key={line}>
                  <span className="rumi-guard-dot" aria-hidden>
                    ·
                  </span>
                  <button
                    type="button"
                    className="rumi-guard-place"
                    title={`Open ${placeOf(g.file, line)}`}
                    aria-label={`Open ${g.file} at line ${line}`}
                    onClick={() => onOpen(g.file, line)}
                  >
                    {line}
                  </button>
                </Fragment>
              ))}
            </span>
          ) : null}
        </p>
        <p className="rumi-guard-detail">
          {g.detail}
          {more.length > 0
            ? ` ${more.length} more ${more.length === 1 ? 'is' : 'are'} in this file.`
            : ''}
        </p>
        {command ? (
          <>
            <p className="rumi-guard-hint">
              Moss does not touch a secret file. Take it out of the commit in a terminal:
            </p>
            <CopyCommand command={command} testId={`guard-copy-${n}`} />
          </>
        ) : null}
      </div>
      {canUnstage(g) ? (
        <button
          type="button"
          className="rumi-moss-button rumi-guard-unstage"
          disabled={busy}
          onClick={() => onUnstage(g.file)}
          title={`Take ${g.file} out of the commit. The file stays as it is.`}
          data-testid={`guard-unstage-${n}`}
        >
          Unstage {baseOf(g.file)}
        </button>
      ) : null}
    </li>
  );
}

/**
 * The keys of a sheet of Moss (the guard and the env doctor): the keys of
 * the IDE (with ⌘, ⌃ or ⌥, the function keys and Shift) do not reach the
 * IDE while the sheet is open. The other keys work as usual in the sheet.
 */
export function useSheetKeys(box: RefObject<HTMLElement | null>): void {
  useEffect(() => {
    const el = box.current;
    if (!el) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey || e.key === 'Shift' || /^F\d{1,2}$/.test(e.key))
        e.stopPropagation();
    };
    el.addEventListener('keydown', onKey);
    return () => el.removeEventListener('keydown', onKey);
  }, [box]);
}

function GuardBody() {
  const repoId = useGuard((s) => s.repoId);
  const mode = useGuard((s) => s.mode);
  const report = useGuard((s) => s.report);
  const files = useGuard((s) => s.files);
  const busy = useGuard((s) => s.busy);
  const box = useRef<HTMLDivElement | null>(null);
  const primary = useRef<HTMLButtonElement | null>(null);
  useDialogFocus(box);
  const findings = sortFindings(report?.findings ?? []);
  const verdict = guardVerdict(report);
  const groups = groupFindings(findings);
  const blocks = groups.filter((g) => g.severity === 'block');
  const warns = groups.filter((g) => g.severity === 'warn');
  const commit = mode === 'commit' && files > 0;

  // The default button takes the focus, as in a sheet of macOS: Return presses it.
  useEffect(() => {
    primary.current?.focus();
  }, []);

  useSheetKeys(box);

  const open = (file: string, line: number) => {
    if (!repoId || !file) return;
    settle(false);
    void openFile(repoId, file, line > 0 ? line : undefined);
  };

  const unstage = async (file: string) => {
    if (!repoId) return;
    // The results belong to this question only. Another question can start while they come.
    const q = question;
    useGuard.setState({ busy: true });
    try {
      await kernel.call('git.unstage', { repoId, paths: [file] }, 130_000);
      toast(`${file} is out of the commit. The file did not change.`);
    } catch (e) {
      toast((e as Error).message, { tone: 'error' });
      if (q === question) useGuard.setState({ busy: false });
      return;
    }
    if (q !== question) return;
    // The staged change is different now: check it again.
    const r = await checkCommit(repoId);
    if (q !== question) return;
    useGuard.setState(r ? { report: r.report, files: r.files, busy: false } : { busy: false });
  };

  const title =
    files === 0
      ? 'Nothing is staged'
      : findings.length === 0
        ? mode === 'commit'
          ? 'The commit guard found nothing more'
          : 'The commit guard found nothing'
        : guardTitle(findings);

  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: a click outside the sheet closes it
    // biome-ignore lint/a11y/useKeyWithClickEvents: Escape closes it too
    <div className="rumi-dialog-back rumi-sheet-back" onClick={() => !busy && settle(false)}>
      <div
        ref={box}
        tabIndex={-1}
        className={`rumi-sheet rumi-guard is-${verdict}`}
        role="dialog"
        aria-modal="true"
        aria-labelledby="rumi-guard-title"
        onClick={(e) => e.stopPropagation()}
        onKeyDown={(e) => {
          if (e.key === 'Escape') {
            e.preventDefault();
            settle(false);
          }
        }}
        data-testid="guard-sheet"
      >
        <header className="rumi-sheet-head">
          <span className="rumi-sheet-mark" aria-hidden>
            <Glyph name="shield" size={20} />
          </span>
          <div className="min-w-0 flex-1">
            <h2 id="rumi-guard-title" className="rumi-sheet-title">
              {title}
            </h2>
            <p className="rumi-sheet-sub">
              {busy ? (
                <Wait activity="reading">The guard checks the staged change again…</Wait>
              ) : (
                guardWords(findings, files)
              )}
            </p>
          </div>
        </header>
        <div className="rumi-sheet-body">
          {blocks.length > 0 ? (
            <section aria-label="Blocks the commit">
              <p className="rumi-sheet-group">Blocks the commit</p>
              <ul className="rumi-guard-list">
                {blocks.map((g, i) => (
                  <Finding
                    key={`${g.kind}:${g.file}:${g.lines[0]}:${g.detail}`}
                    g={g}
                    n={i}
                    busy={busy}
                    onOpen={open}
                    onUnstage={(file) => void unstage(file)}
                  />
                ))}
              </ul>
            </section>
          ) : null}
          {warns.length > 0 ? (
            <section aria-label="Warnings">
              <p className="rumi-sheet-group">Warnings</p>
              <ul className="rumi-guard-list">
                {warns.map((g, i) => (
                  <Finding
                    key={`${g.kind}:${g.file}:${g.lines[0]}:${g.detail}`}
                    g={g}
                    n={blocks.length + i}
                    busy={busy}
                    onOpen={open}
                    onUnstage={(file) => void unstage(file)}
                  />
                ))}
              </ul>
            </section>
          ) : null}
          {findings.length === 0 ? (
            <p className="rumi-sheet-empty">
              {files === 0
                ? 'Stage the changes that you want to commit, then commit again.'
                : `No secret, no large file and no conflict marker in ${files === 1 ? 'the staged file' : `the ${files} staged files`}.`}
            </p>
          ) : null}
        </div>
        <footer className="rumi-sheet-foot">
          {verdict === 'block' ? (
            <p className="rumi-sheet-note">Moss never shows the value of a secret.</p>
          ) : null}
          {mode === 'check' || files === 0 ? (
            <button
              ref={primary}
              type="button"
              className="rumi-moss-button is-primary"
              onClick={() => settle(false)}
              data-testid="guard-close"
            >
              Close
            </button>
          ) : verdict === 'block' ? (
            <>
              <button
                type="button"
                className="rumi-moss-button"
                disabled={busy || !blocks[0]?.file}
                onClick={() => blocks[0] && open(blocks[0].file, blocks[0].lines[0] ?? 0)}
                title={
                  blocks[0]?.file
                    ? `Open ${placeOf(blocks[0].file, blocks[0].lines[0] ?? 0)}`
                    : undefined
                }
                data-testid="guard-open"
              >
                Open
              </button>
              <button
                ref={primary}
                type="button"
                className="rumi-moss-button is-primary"
                onClick={() => settle(false)}
                data-testid="guard-cancel"
              >
                Cancel the commit
              </button>
            </>
          ) : (
            <>
              <button
                type="button"
                className="rumi-moss-button"
                onClick={() => settle(false)}
                data-testid="guard-cancel"
              >
                Cancel
              </button>
              <button
                ref={primary}
                type="button"
                className="rumi-moss-button is-primary"
                disabled={busy || !commit}
                onClick={() => settle(true)}
                data-testid="guard-commit-anyway"
              >
                {findings.length > 0 ? 'Commit anyway' : 'Commit'}
              </button>
            </>
          )}
        </footer>
      </div>
    </div>
  );
}

export function GuardSheet(_props: { repoId: string }) {
  const open = useCode((s) => s.sheet === 'guard');
  const ready = useGuard((s) => s.report !== null);
  useEffect(() => {
    sheets++;
    return () => {
      sheets--;
      // The last sheet goes away (the IDE closes): nothing can answer, so the commit stops.
      if (sheets === 0) settle(false);
    };
  }, []);
  return open && ready ? <GuardBody /> : null;
}
