/**
 * The side panels of Moss: search in the repo, and the problems
 * (diagnostics) of the open files.
 */

import { kernel } from '@engine';
import { useMemo, useState } from 'react';
import { Orb } from '../ui/fx/index.ts';
import { Glyph } from '../ui/icons.tsx';
import { severityOf } from './convert.ts';
import { openFile } from './docs.ts';
import { useLsp } from './lsp.ts';
import { useCode } from './store.ts';

interface Hit {
  path: string;
  line: number;
  column: number;
  length: number;
  text: string;
}

export function SearchPanel({ repoId }: { repoId: string }) {
  const [query, setQuery] = useState('');
  const [regex, setRegex] = useState(false);
  const [caseSensitive, setCase] = useState(false);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<{ hits: Hit[]; truncated: boolean; files: number } | null>(
    null,
  );
  const [error, setError] = useState<string | null>(null);

  const run = async () => {
    if (!query.trim()) return;
    setBusy(true);
    setError(null);
    try {
      setResult(
        await kernel.call(
          'fs.search',
          { repoId, query, regex, caseSensitive, maxHits: 500 },
          40_000,
        ),
      );
    } catch (e) {
      setError((e as Error).message);
      setResult(null);
    } finally {
      setBusy(false);
    }
  };

  const groups = useMemo(() => {
    const m = new Map<string, Hit[]>();
    for (const h of result?.hits ?? []) m.set(h.path, [...(m.get(h.path) ?? []), h]);
    return [...m.entries()];
  }, [result]);

  return (
    <div className="rumi-search flex min-h-0 flex-1 flex-col" data-testid="code-search">
      <form
        className="flex flex-col gap-1.5 p-2"
        onSubmit={(e) => {
          e.preventDefault();
          void run();
        }}
      >
        <input
          className="rumi-input py-1.5 text-[12px]"
          placeholder="Search the repo"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          aria-label="Search the repo"
          data-testid="code-search-input"
        />
        <div className="flex items-center gap-1">
          <button
            type="button"
            className="rumi-mini-button"
            aria-pressed={regex}
            onClick={() => setRegex(!regex)}
            title="Regular expression"
          >
            .*
          </button>
          <button
            type="button"
            className="rumi-mini-button"
            aria-pressed={caseSensitive}
            onClick={() => setCase(!caseSensitive)}
            title="Match the case"
          >
            Aa
          </button>
          <button type="submit" className="rumi-mini-button ml-auto" disabled={busy}>
            {busy ? <Orb activity="reading" size={20} /> : <Glyph name="seek" size={12} />}{' '}
            {busy ? 'Searching…' : 'Search'}
          </button>
        </div>
      </form>
      {error ? <p className="px-3 text-[12px] text-[color:var(--r-rose)]">{error}</p> : null}
      {result ? (
        <p className="px-3 pb-1 text-[11px] text-[color:var(--r-ink-muted)]">
          {result.hits.length} {result.hits.length === 1 ? 'hit' : 'hits'} in {groups.length}{' '}
          {groups.length === 1 ? 'file' : 'files'}
          {result.truncated ? ' (the first ones only)' : ''}. Secret files stay out.
        </p>
      ) : null}
      <ul className="min-h-0 flex-1 overflow-auto pb-3 text-[12px]">
        {groups.map(([path, hits]) => (
          <li key={path} className="mb-1">
            <p className="truncate px-3 py-1 font-semibold" title={path}>
              {path}
            </p>
            <ul>
              {hits.map((h) => (
                <li key={`${h.line}:${h.column}`}>
                  <button
                    type="button"
                    className="rumi-code-hit"
                    onClick={() => void openFile(repoId, h.path, h.line, h.column)}
                  >
                    <span className="rumi-code-hit-line">{h.line}</span>
                    <span className="truncate">{h.text.trim()}</span>
                  </button>
                </li>
              ))}
            </ul>
          </li>
        ))}
      </ul>
    </div>
  );
}

export function ProblemsPanel() {
  const diagnostics = useLsp((s) => s.diagnostics);
  const tabs = useCode((s) => s.tabs);
  const rows = tabs.flatMap((t) => (diagnostics[t.id] ?? []).map((d) => ({ tab: t, d })));
  if (rows.length === 0) {
    return (
      <p className="p-3 text-[12px] text-[color:var(--r-ink-muted)]" data-testid="code-problems">
        No problems in the open files. A language server reports problems for the files that you
        open.
      </p>
    );
  }
  return (
    <ul className="min-h-0 flex-1 overflow-auto py-2 text-[12px]" data-testid="code-problems">
      {rows.map(({ tab, d }) => {
        const sev = severityOf(d.severity);
        return (
          <li
            key={`${tab.id}:${d.range.start.line}:${d.range.start.character}:${d.message.slice(0, 40)}`}
          >
            <button
              type="button"
              className="rumi-code-hit"
              onClick={() =>
                void openFile(
                  tab.repoId,
                  tab.path,
                  d.range.start.line + 1,
                  d.range.start.character + 1,
                )
              }
            >
              <span className={`rumi-sev is-${sev}`}>{sev}</span>
              <span className="min-w-0 flex-1">
                <span className="block truncate">{d.message}</span>
                <span className="block truncate text-[11px] text-[color:var(--r-ink-muted)]">
                  {tab.path}:{d.range.start.line + 1}
                  {d.source ? ` · ${d.source}` : ''}
                </span>
              </span>
            </button>
          </li>
        );
      })}
    </ul>
  );
}
