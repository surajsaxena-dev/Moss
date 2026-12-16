/**
 * The Languages sheet: one row for each language of the repo. A thread runs
 * from the language to its server. It is dashed when there is no server, and
 * solid when there is one. While Rumi gets a server, the thread fills as the
 * download comes in, with a bead at its end.
 *
 * It opens from the chip of the language server in the status bar, from a
 * note in Blueprint, and from the palette. Esc, a click on the dim layer, or
 * the close button put it away. Motion only on a change; "reduce motion":
 * the thread jumps and the sheet fades.
 */

import { type CSSProperties, useEffect, useMemo, useRef, useState } from 'react';
import { allowAccess } from '../../kernel/access.ts';
import { useWorld } from '../../kernel/world.ts';
import { Wait } from '../../ui/fx/index.ts';
import { toast } from '../../ui/toast.ts';
import { countLanguages } from '../langtable.ts';
import { getServer, loadLspStatus, removeServer, useLsp } from '../lsp.ts';
import { filesOf } from '../Palette.tsx';
import { type Action, FIRST_ROWS, othersOf, type SheetRow, sheetOf } from './model.ts';
import { closeLanguages, useLanguagesUi } from './ui.ts';

export function LanguagesSheet({ repoId }: { repoId: string }) {
  const open = useLanguagesUi((s) => s.open);
  return open ? <Body repoId={repoId} /> : null;
}

function useRepoFiles(repoId: string): string[] {
  const [paths, setPaths] = useState<string[]>([]);
  useEffect(() => {
    let live = true;
    filesOf(repoId).then(
      (p) => live && setPaths(p),
      () => live && setPaths([]),
    );
    return () => {
      live = false;
    };
  }, [repoId]);
  return paths;
}

function Body({ repoId }: { repoId: string }) {
  const statuses = useLsp((s) => s.status[repoId]);
  const installs = useLsp((s) => s.installs);
  const focus = useLanguagesUi((s) => s.focus);
  const repoName = useWorld((s) => s.islands.find((i) => i.repoId === repoId)?.name ?? 'this repo');
  const paths = useRepoFiles(repoId);
  const [all, setAll] = useState(false);
  const [others, setOthers] = useState(false);
  const box = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    void loadLspStatus(repoId);
    box.current?.focus();
  }, [repoId]);

  // Esc puts the sheet away, also when the focus is in a button of it.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !e.defaultPrevented) {
        e.preventDefault();
        closeLanguages();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  const counts = useMemo(() => countLanguages(paths), [paths]);
  const sheet = useMemo(
    () => sheetOf(statuses ?? [], counts, installs),
    [statuses, counts, installs],
  );
  const rows = useMemo(() => {
    if (!focus) return sheet.rows;
    // The language of the file in front comes first.
    return [...sheet.rows].sort(
      (a, b) => Number(b.language === focus) - Number(a.language === focus),
    );
  }, [sheet.rows, focus]);
  const shown = all ? rows : rows.slice(0, FIRST_ROWS);
  const more = rows.length - shown.length;
  const rest = useMemo(() => othersOf(statuses ?? [], counts), [statuses, counts]);

  return (
    <div className="rumi-lang-layer" data-testid="languages-layer">
      <button
        type="button"
        className="rumi-lang-dim"
        aria-label="Close the Languages sheet"
        tabIndex={-1}
        onClick={closeLanguages}
      />
      <div
        ref={box}
        className="rumi-lang"
        role="dialog"
        aria-modal="true"
        aria-label="Languages of this repo"
        tabIndex={-1}
        data-testid="languages"
      >
        <div className="rumi-lang-head">
          <span className="rumi-lang-cap">
            Languages · <b>{repoName}</b>
          </span>
          <span className="rumi-lang-flex" />
          <span className="rumi-lang-beads" aria-hidden>
            {sheet.beads.map((b, i) => (
              // biome-ignore lint/suspicious/noArrayIndexKey: the beads have no other identity
              <i key={i} className={`is-${b}`} />
            ))}
          </span>
          <button
            type="button"
            className="rumi-lang-x"
            aria-label="Close"
            onClick={closeLanguages}
            data-testid="languages-close"
          >
            <svg
              width="14"
              height="14"
              viewBox="0 0 14 14"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.6"
              aria-hidden
            >
              <path d="M3 3l8 8M11 3l-8 8" />
            </svg>
          </button>
        </div>
        <div className="rumi-lang-title">
          <h2>{sheet.headline}</h2>
          <p>{sheet.subline}</p>
        </div>
        <div className="rumi-lang-rows" data-testid="languages-rows">
          {shown.map((row) => (
            <Row key={row.language} row={row} repoId={repoId} focused={row.language === focus} />
          ))}
          {rows.length === 0 ? (
            <p className="rumi-lang-empty">
              The repo has no files of a language that Moss knows yet.
            </p>
          ) : null}
        </div>
        <div className="rumi-lang-foot">
          {more > 0 ? (
            <button type="button" className="rumi-lang-quiet" onClick={() => setAll(true)}>
              Show {more} more {more === 1 ? 'language' : 'languages'} of this repo
            </button>
          ) : null}
          {rest.length > 0 ? (
            <button
              type="button"
              className="rumi-lang-quiet"
              onClick={() => setOthers((v) => !v)}
              aria-expanded={others}
            >
              {others ? 'Hide the other languages' : `Show the other ${rest.length} languages`}
            </button>
          ) : null}
          <span className="rumi-lang-flex" />
          <span className="rumi-lang-note">
            Moss downloads a server only when you press Get it. It checks the SHA-256 against the
            value that comes with this version of Moss.
          </span>
        </div>
        {others ? (
          <div className="rumi-lang-more">
            {rest.map((o) => (
              <span key={o.name} className="rumi-lang-pill">
                {o.name}
                {o.state ? <small>{o.state}</small> : null}
              </span>
            ))}
          </div>
        ) : null}
      </div>
    </div>
  );
}

function Row({ row, repoId, focused }: { row: SheetRow; repoId: string; focused: boolean }) {
  const pct = row.pct ?? 0;
  const style = { '--p': pct } as CSSProperties;
  return (
    <div
      className={`rumi-lang-row is-${row.state} ${focused ? 'is-focused' : ''}`}
      data-testid={`language-${row.language}`}
      data-state={row.state}
    >
      <div className="rumi-lang-tile" aria-hidden>
        {row.tile}
      </div>
      <div className="rumi-lang-who">
        <b>{row.name}</b>
        <span>{row.files === 1 ? '1 file' : `${row.files} files`}</span>
      </div>
      <div className="rumi-lang-thread" style={style} aria-hidden>
        <i className="rumi-lang-base" />
        {row.pct !== null ? (
          <>
            <i className="rumi-lang-fill" />
            <i className="rumi-lang-bead" />
          </>
        ) : null}
        <i className="rumi-lang-node" />
      </div>
      <div
        className="rumi-lang-stat"
        {...(row.state === 'busy'
          ? {
              role: 'progressbar',
              'aria-valuenow': Math.round(pct),
              'aria-valuemin': 0,
              'aria-valuemax': 100,
              'aria-label': `${row.name}: ${row.status}`,
            }
          : {})}
      >
        <b data-testid={`language-${row.language}-status`}>
          {row.state === 'busy' ? <Wait activity="running">{row.status}</Wait> : row.status}
        </b>
        <span>{row.detail}</span>
      </div>
      <div className="rumi-lang-act">
        {row.primary ? (
          <ActionButton action={row.primary} repoId={repoId} language={row.language} />
        ) : null}
        {row.remove ? (
          <button
            type="button"
            className="rumi-lang-btn is-quiet"
            onClick={() => void removeServer(row.remove?.id ?? '')}
            data-testid={`language-${row.language}-remove`}
          >
            Remove
          </button>
        ) : null}
      </div>
    </div>
  );
}

function ActionButton({
  action,
  repoId,
  language,
}: {
  action: Action;
  repoId: string;
  language: string;
}) {
  const run = () => {
    if (action.kind === 'get') void getServer(action.id);
    else if (action.kind === 'allow') void allowAccess(repoId, action.scope);
    else
      navigator.clipboard.writeText(action.text).then(
        () => toast('Copied. Run it in a terminal, then come back.'),
        () =>
          toast('Moss could not copy the command. Select it in the sheet instead.', {
            tone: 'error',
          }),
      );
  };
  return (
    <button
      type="button"
      className="rumi-lang-btn is-primary"
      onClick={run}
      data-testid={`language-${language}-action`}
    >
      {action.label}
    </button>
  );
}
