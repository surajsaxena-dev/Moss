/**
 * The env doctor: a sheet over Moss with the tools that the repo asks for
 * (Node, Python, Java, Go and more), the file and the line that ask for
 * each one, the version on this computer, and what is missing. Then the
 * notes of the repo: the packages, the virtual environment, the .env file,
 * the databases and Docker.
 *
 * - A fix is a command with a Copy button. Rumi never runs it.
 * - The kernel runs only the version command of each tool, in the root
 *   folder (devtools.ts loadEnv). It downloads and installs nothing.
 */

import { useEffect, useRef } from 'react';
import { useWorld } from '../kernel/world.ts';
import { Orb, Wait } from '../ui/fx/index.ts';
import { Glyph, type GlyphName } from '../ui/icons.tsx';
import {
  CHECK_WORDS,
  type EnvCheck,
  type EnvNote,
  envWords,
  loadEnv,
  TOOL_NAMES,
  useDev,
} from './devtools.ts';
import { openFile } from './docs.ts';
import { useDialogFocus } from './focus.ts';
import { CopyCommand, useSheetKeys } from './Guard.tsx';
import { useCode } from './store.ts';

const STATE_ICONS: Record<EnvCheck['state'], GlyphName> = {
  ok: 'check',
  missing: 'close',
  'wrong-version': 'problems',
  unknown: 'help',
};

const NOTE_ICONS: Record<EnvNote['kind'], GlyphName> = {
  venv: 'layers',
  dependencies: 'cube',
  'env-file': 'lock',
  database: 'database',
  docker: 'container',
};

function close(): void {
  if (useCode.getState().sheet === 'env') useCode.setState({ sheet: null });
}

function Check({
  repoId,
  check,
  testId,
  fix,
}: {
  repoId: string;
  check: EnvCheck;
  testId: string;
  /** The number of the Copy button of its fix, or -1. */
  fix: number;
}) {
  const r = check.requirement;
  const name = TOOL_NAMES[r.tool] ?? r.tool;
  const place = r.line > 0 ? `${r.file}:${r.line}` : r.file;
  return (
    <li className={`rumi-env-item is-${check.state}`} data-testid={testId}>
      <span className="rumi-env-icon" aria-hidden>
        <Glyph name={STATE_ICONS[check.state]} size={13} />
      </span>
      <div className="rumi-env-text">
        <p className="rumi-env-line">
          <span className="rumi-env-name">{name}</span>
          {r.range ? <span className="rumi-env-asks">asks for {r.range}</span> : null}
          <span className="rumi-env-state">{CHECK_WORDS[check.state]}</span>
          <span className="rumi-env-found">
            {check.found?.version
              ? `found ${check.found.version}`
              : check.found
                ? 'found, no version'
                : 'not on this computer'}
          </span>
        </p>
        <p className="rumi-env-why">
          {r.why}
          {r.file ? (
            <>
              {' · '}
              <button
                type="button"
                className="rumi-env-place"
                title={`Open ${place}`}
                onClick={() => {
                  close();
                  void openFile(repoId, r.file, r.line > 0 ? r.line : undefined);
                }}
              >
                {place}
              </button>
            </>
          ) : null}
        </p>
        {check.state !== 'ok' && check.detail ? (
          <p className="rumi-env-detail">{check.detail}</p>
        ) : null}
        {check.fix && fix >= 0 ? (
          <CopyCommand command={check.fix} testId={`env-copy-${fix}`} />
        ) : null}
      </div>
    </li>
  );
}

function Note({ note, fix }: { note: EnvNote; fix: number }) {
  return (
    <li className={`rumi-env-item is-${note.state === 'ok' ? 'ok' : 'note'}`}>
      <span className="rumi-env-icon" aria-hidden>
        <Glyph name={NOTE_ICONS[note.kind]} size={13} />
      </span>
      <div className="rumi-env-text">
        <p className="rumi-env-line">
          <span className="rumi-env-name">{note.title}</span>
          <span className="rumi-env-state">{note.state === 'ok' ? 'Ready' : 'Missing'}</span>
        </p>
        {note.detail ? <p className="rumi-env-detail">{note.detail}</p> : null}
        {note.fix && fix >= 0 ? (
          <CopyCommand command={note.fix} testId={`env-copy-${fix}`} />
        ) : null}
      </div>
    </li>
  );
}

function EnvBody({ repoId }: { repoId: string }) {
  const report = useDev((s) => s.env[repoId] ?? null);
  const loading = useDev((s) => s.envLoading[repoId] ?? false);
  const name = useWorld((s) => s.islands.find((i) => i.repoId === repoId)?.name ?? 'repo');
  const box = useRef<HTMLDivElement | null>(null);
  useDialogFocus(box);

  useEffect(() => {
    void loadEnv(repoId);
  }, [repoId]);

  useSheetKeys(box);

  // The Copy buttons are numbered in the order of the sheet.
  let fixes = 0;
  const seen = new Map<string, number>();
  const testIdOf = (tool: string) => {
    const k = (seen.get(tool) ?? 0) + 1;
    seen.set(tool, k);
    return k === 1 ? `env-check-${tool}` : `env-check-${tool}-${k}`;
  };
  const checks = report?.checks ?? [];
  const notes = report?.notes ?? [];
  const anyFix = checks.some((c) => c.fix) || notes.some((n) => n.fix);

  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: a click outside the sheet closes it
    // biome-ignore lint/a11y/useKeyWithClickEvents: Escape closes it too
    <div className="rumi-dialog-back rumi-sheet-back" onClick={close}>
      <div
        ref={box}
        tabIndex={-1}
        className="rumi-sheet rumi-env"
        role="dialog"
        aria-modal="true"
        aria-labelledby="rumi-env-title"
        onClick={(e) => e.stopPropagation()}
        onKeyDown={(e) => {
          if (e.key === 'Escape') {
            e.preventDefault();
            close();
          }
        }}
        data-testid="env-sheet"
      >
        <header className="rumi-sheet-head">
          <span className="rumi-sheet-mark" aria-hidden>
            <Glyph name="pulse" size={20} />
          </span>
          <div className="min-w-0 flex-1">
            <h2 id="rumi-env-title" className="rumi-sheet-title">
              Env doctor · {name}
            </h2>
            <p className="rumi-sheet-sub">
              {report ? (
                envWords(report)
              ) : loading ? (
                <Wait activity="reading">Moss reads the repo and looks for the tools…</Wait>
              ) : (
                'Moss could not check the tools of this repo.'
              )}
            </p>
          </div>
          <button
            type="button"
            className="rumi-moss-button"
            disabled={loading}
            onClick={() => void loadEnv(repoId)}
            data-testid="env-refresh"
          >
            {loading ? <Orb activity="reading" size={20} /> : <Glyph name="refresh" size={12} />}
            {loading ? 'Checking…' : 'Refresh'}
          </button>
          <button
            type="button"
            className="rumi-moss-icon"
            aria-label="Close the env doctor"
            onClick={close}
            data-testid="env-close"
          >
            <Glyph name="close" size={14} />
          </button>
        </header>
        <div className={`rumi-sheet-body${loading && report ? ' is-busy' : ''}`}>
          {anyFix ? (
            <p className="rumi-env-never">
              <Glyph name="terminal" size={12} />
              Each fix is a command for you. Copy it and run it in a terminal: Moss never runs it.
            </p>
          ) : null}
          {checks.length > 0 ? (
            <section aria-label="The tools">
              <p className="rumi-sheet-group">The tools</p>
              <ul className="rumi-env-list">
                {checks.map((c) => (
                  <Check
                    key={`${c.requirement.tool}:${c.requirement.file}:${c.requirement.line}`}
                    repoId={repoId}
                    check={c}
                    testId={testIdOf(c.requirement.tool)}
                    fix={c.fix ? fixes++ : -1}
                  />
                ))}
              </ul>
            </section>
          ) : report ? (
            <p className="rumi-sheet-empty">
              The repo asks for no tool that Moss knows: no package.json, pyproject.toml, go.mod or
              build file.
            </p>
          ) : null}
          {notes.length > 0 ? (
            <section aria-label="The repo">
              <p className="rumi-sheet-group">The repo</p>
              <ul className="rumi-env-list">
                {notes.map((n) => (
                  <Note key={`${n.kind}:${n.title}`} note={n} fix={n.fix ? fixes++ : -1} />
                ))}
              </ul>
            </section>
          ) : null}
        </div>
        <footer className="rumi-sheet-foot is-note">
          <p className="rumi-sheet-note">
            Moss runs only the version command of each tool, in the root folder. It downloads and
            installs nothing.
          </p>
          <button type="button" className="rumi-moss-button is-primary" onClick={close}>
            Done
          </button>
        </footer>
      </div>
    </div>
  );
}

export function EnvSheet({ repoId }: { repoId: string }) {
  const open = useCode((s) => s.sheet === 'env');
  return open ? <EnvBody repoId={repoId} /> : null;
}
