/**
 * Blueprint for any file: the outline of a JSON, YAML, TOML, Markdown, SQL,
 * CSS, Dockerfile, .http, CSV, notebook, image or PDF file, or the symbols of
 * code that has no language server (read by pattern). `MultiBlueprint` shows
 * several selected files: the files that they share first, then one section
 * for each file in the color of its mark in Orbit.
 *
 * - A row goes to its line. A folded branch opens with its arrow.
 * - "Used by" lists the files that import the file, and the files that only
 *   name it (the kernel finds them by their text).
 * - A right click on a file row opens the menu of the file actions.
 */

import { type ReactNode, useEffect, useMemo, useState } from 'react';
import { loadGraph, loadMentions, type RepoGraph } from '../../repo/graph.ts';
import { Wait } from '../../ui/fx/index.ts';
import { openFile } from '../docs.ts';
import { baseOf, folderOf } from '../files/model.ts';
import { openFileMenu, selectPath } from '../files/store.ts';
import { memberColor, orbitOfMany } from '../Orbit.tsx';
import { type FileOutline, type OutlineRow, outlineKindOf } from './outline.ts';
import { useFileOutline } from './useOutline.ts';

// ---- Small parts ----------------------------------------------------------------------------------

/** The letters of a kind of file, for its badge. */
function kindLetters(path: string): { text: string; tone: string } {
  const k = outlineKindOf(path);
  switch (k) {
    case 'json':
      return { text: '{ }', tone: 'apr' };
    case 'yaml':
    case 'toml':
      return { text: k === 'yaml' ? 'Ym' : 'Tm', tone: 'apr' };
    case 'markdown':
      return { text: 'Md', tone: 'sky' };
    case 'sql':
      return { text: 'SQL', tone: 'lav' };
    case 'css':
      return { text: 'Css', tone: 'sky' };
    case 'dockerfile':
      return { text: 'Dk', tone: 'info' };
    case 'http':
      return { text: 'Rq', tone: 'mint' };
    case 'csv':
      return { text: 'Csv', tone: 'mint' };
    case 'notebook':
      return { text: 'Nb', tone: 'lav' };
    case 'image':
      return { text: '▲', tone: 'peach' };
    case 'pdf':
      return { text: 'Pdf', tone: 'peach' };
    default:
      return { text: '‹›', tone: 'mint' };
  }
}

export function KindBadge({ path, large = false }: { path: string; large?: boolean }) {
  const { text, tone } = kindLetters(path);
  return (
    <span className={`rbp-badge is-${tone} ${large ? 'is-large' : ''}`} aria-hidden>
      {text}
    </span>
  );
}

const GLYPH: Record<string, [string, string]> = {
  obj: ['{}', 'ink'],
  arr: ['[]', 'ink'],
  str: ['"', 'mint'],
  num: ['#', 'apr'],
  bool: ['?', 'lav'],
  null: ['∅', 'dim'],
  h1: ['H1', 'sky'],
  h2: ['H2', 'sky'],
  h3: ['H3', 'sky'],
  h4: ['H4', 'sky'],
  table: ['▤', 'lav'],
  column: ['·', 'ink'],
  pk: ['●', 'apr'],
  fk: ['→', 'lav'],
  view: ['◫', 'sky'],
  index: ['#', 'apr'],
  stage: ['↳', 'info'],
  port: ['⇢', 'mint'],
  env: ['$', 'apr'],
  selector: ['.', 'sky'],
  variable: ['--', 'apr'],
  media: ['@', 'lav'],
  request: ['↗', 'mint'],
  header: ['H', 'ink'],
  check: ['✓', 'mint'],
  script: ['ƒ', 'lav'],
  'cell-code': ['‹›', 'mint'],
  'cell-text': ['¶', 'sky'],
  page: ['▯', 'peach'],
  fn: ['ƒ', 'sky'],
  class: ['C', 'lav'],
  type: ['T', 'lav'],
  var: ['v', 'apr'],
  'link-file': ['↗', 'mint'],
  'link-missing': ['!', 'warn'],
  'link-web': ['↗', 'dim'],
  code: ['‹›', 'mint'],
};

function Mark({ glyph }: { glyph: string }) {
  const [text, tone] = GLYPH[glyph] ?? ['·', 'ink'];
  return (
    <span className={`rbp-mark is-${tone}`} aria-hidden>
      {text}
    </span>
  );
}

/** The files that import a file, and the files that only name it. */
export function useUsedBy(
  repoId: string,
  path: string,
): { graph: RepoGraph | null; by: Array<{ path: string; why: string }> } {
  const [graph, setGraph] = useState<RepoGraph | null>(null);
  const [named, setNamed] = useState<string[]>([]);
  useEffect(() => {
    let live = true;
    loadGraph(repoId).then(
      (g) => live && setGraph(g),
      () => {},
    );
    loadMentions(repoId, path).then(
      (p) => live && setNamed(p),
      () => live && setNamed([]),
    );
    return () => {
      live = false;
    };
  }, [repoId, path]);
  const by = useMemo(() => {
    const out = new Map<string, string>();
    for (const e of graph?.edges ?? []) {
      if (e.to === path && e.from !== path && !out.has(e.from)) out.set(e.from, e.via ?? e.kind);
    }
    for (const p of named) if (p !== path && !out.has(p)) out.set(p, 'names it');
    return [...out.entries()]
      .map(([p, why]) => ({ path: p, why }))
      .sort((a, b) => a.path.localeCompare(b.path));
  }, [graph, named, path]);
  return { graph, by };
}

/** A row that names a file: its badge, its name and a short reason. It opens the file. */
function FileRow({
  repoId,
  path,
  why,
  children,
}: {
  repoId: string;
  path: string;
  why?: string;
  children?: ReactNode;
}) {
  return (
    <button
      type="button"
      className="rbp-row"
      title={path}
      data-fpath={path}
      onClick={(e) => {
        if (e.metaKey || e.ctrlKey || e.shiftKey)
          selectPath(repoId, path, e.shiftKey ? 'range' : 'toggle');
        else {
          selectPath(repoId, path, 'one');
          void openFile(repoId, path);
        }
      }}
      onContextMenu={(e) => {
        e.preventDefault();
        openFileMenu({ repoId, path, kind: 'file', x: e.clientX, y: e.clientY });
      }}
    >
      <KindBadge path={path} />
      <span className="rbp-name-text">{baseOf(path)}</span>
      {children}
      {why ? <span className="rbp-why">{why}</span> : null}
    </button>
  );
}

// ---- One file -------------------------------------------------------------------------------------

/** The rows that show now: a row is hidden when a branch above it is folded. */
function visibleRows(rows: OutlineRow[], folded: Set<string>): OutlineRow[] {
  const hidden = new Set<string>();
  const out: OutlineRow[] = [];
  for (const r of rows) {
    if (r.parent !== null && (folded.has(r.parent) || hidden.has(r.parent))) {
      hidden.add(r.id);
      continue;
    }
    out.push(r);
  }
  return out;
}

function Section({
  repoId,
  path,
  title,
  rows,
  count,
  limit,
}: {
  repoId: string;
  path: string;
  title: string;
  rows: OutlineRow[];
  count?: number;
  limit?: number;
}) {
  const parents = useMemo(
    () => new Set(rows.map((r) => r.parent).filter((p): p is string => p !== null)),
    [rows],
  );
  // A branch is open unless its row says closed (depth 2 and below start closed).
  const [toggled, setToggled] = useState<Set<string>>(new Set());
  const folded = useMemo(() => {
    const f = new Set<string>();
    for (const r of rows) {
      if (!parents.has(r.id)) continue;
      const open = (r.open ?? r.depth < 2) !== toggled.has(r.id);
      if (!open) f.add(r.id);
    }
    return f;
  }, [rows, parents, toggled]);
  const shown = visibleRows(rows, folded);
  const cut = limit !== undefined ? shown.slice(0, limit) : shown;
  const go = (r: OutlineRow) => {
    if (r.target) void openFile(repoId, r.target);
    else if (r.line) void openFile(repoId, path, r.line, 1);
    else if (parents.has(r.id))
      setToggled((t) => {
        const n = new Set(t);
        n.has(r.id) ? n.delete(r.id) : n.add(r.id);
        return n;
      });
  };
  return (
    <section className="rbp-sec" aria-label={title}>
      <h4 className="rbp-sh">
        {title}
        {count !== undefined ? <span>{count}</span> : null}
      </h4>
      <ul className="rbp-rows">
        {cut.map((r) => {
          const branch = parents.has(r.id);
          const open = branch && !folded.has(r.id);
          return (
            <li key={r.id}>
              <div
                className={`rbp-row is-plain ${r.tone ? `is-${r.tone}` : ''}`}
                style={{ paddingLeft: 6 + r.depth * 15 }}
              >
                {branch ? (
                  <button
                    type="button"
                    className={`rbp-twisty ${open ? 'is-open' : ''}`}
                    aria-label={`${open ? 'Fold' : 'Open'} ${r.label}`}
                    aria-expanded={open}
                    onClick={() =>
                      setToggled((t) => {
                        const n = new Set(t);
                        n.has(r.id) ? n.delete(r.id) : n.add(r.id);
                        return n;
                      })
                    }
                  />
                ) : (
                  <span className="rbp-twisty is-none" />
                )}
                <button
                  type="button"
                  className="rbp-go"
                  onClick={() => go(r)}
                  title={r.line ? `${r.label} · line ${r.line}` : r.label}
                >
                  <Mark glyph={r.glyph} />
                  <span className="rbp-name-text">{r.label}</span>
                  {r.detail ? <span className="rbp-detail">{r.detail}</span> : null}
                  {r.count !== undefined ? <span className="rbp-count">{r.count}</span> : null}
                </button>
              </div>
            </li>
          );
        })}
      </ul>
      {cut.length < shown.length ? (
        <p className="rbp-more">+{shown.length - cut.length} more rows</p>
      ) : null}
    </section>
  );
}

function Head({ repoId, path, outline }: { repoId: string; path: string; outline: FileOutline }) {
  return (
    <>
      <header className="rbp-head">
        <KindBadge path={path} large />
        <div className="rbp-head-text">
          <button
            type="button"
            className="rbp-title"
            title={path}
            data-fpath={path}
            onClick={() => void openFile(repoId, path)}
            onContextMenu={(e) => {
              e.preventDefault();
              openFileMenu({ repoId, path, kind: 'file', x: e.clientX, y: e.clientY });
            }}
          >
            {baseOf(path)}
          </button>
          <p className="rbp-kind">
            {outline.label} · {folderOf(path) || 'top folder'}
          </p>
        </div>
      </header>
      <div className="rbp-chips">
        {outline.chips.map((c) => (
          <span key={c.text} className={`rbp-chip ${c.tone ? `is-${c.tone}` : ''}`}>
            {c.text}
          </span>
        ))}
        <span className="rbp-chip is-source">
          {outline.source === 'file' ? 'Read from the file' : 'Read by pattern'}
        </span>
      </div>
    </>
  );
}

export function FileBlueprint({ repoId, path }: { repoId: string; path: string }) {
  const s = useFileOutline(repoId, path);
  const { by } = useUsedBy(repoId, path);
  if (s.status === 'loading')
    return (
      <div className="rbp" data-testid="file-blueprint">
        <p className="rbp-note">
          <Wait activity="reading">Reading {baseOf(path)}…</Wait>
        </p>
      </div>
    );
  if (s.status === 'error' || !s.outline)
    return (
      <div className="rbp" data-testid="file-blueprint">
        <p className="rbp-note">{s.message ?? 'Blueprint has no outline for this file.'}</p>
      </div>
    );
  const o = s.outline;
  const image = outlineKindOf(path) === 'image';
  return (
    <div className="rbp" data-testid="file-blueprint">
      <Head repoId={repoId} path={path} outline={o} />
      {image && s.preview ? (
        <div className="rbp-plate">
          <img src={s.preview} alt={`Preview of ${baseOf(path)}`} />
        </div>
      ) : null}
      {o.facts.length ? (
        <dl className="rbp-facts">
          {o.facts.map(([k, v]) => (
            <div key={k}>
              <dt>{k}</dt>
              <dd>{v}</dd>
            </div>
          ))}
        </dl>
      ) : null}
      {o.sections.map((sec) => (
        <Section
          key={sec.id}
          repoId={repoId}
          path={path}
          title={sec.title}
          rows={sec.rows}
          count={sec.rows.filter((r) => r.parent === null).length}
        />
      ))}
      {o.sections.length === 0 && o.facts.length === 0 ? (
        <p className="rbp-note">Nothing to outline in this file.</p>
      ) : null}
      <section className="rbp-sec" aria-label="Used by">
        <h4 className="rbp-sh">
          Used by
          <span>{by.length}</span>
        </h4>
        {by.length === 0 ? (
          <p className="rbp-empty">No file uses or names {baseOf(path)}.</p>
        ) : (
          <ul className="rbp-rows">
            {by.slice(0, 40).map((b) => (
              <li key={b.path}>
                <FileRow repoId={repoId} path={b.path} why={b.why} />
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}

// ---- Several files --------------------------------------------------------------------------------

function FileSection({
  repoId,
  path,
  color,
  graph,
}: {
  repoId: string;
  path: string;
  color: string;
  graph: RepoGraph | null;
}) {
  const s = useFileOutline(repoId, path);
  const rows = s.outline?.sections.flatMap((x) => x.rows.filter((r) => r.depth <= 1)) ?? [];
  const imports = new Set((graph?.edges ?? []).filter((e) => e.from === path).map((e) => e.to))
    .size;
  const usedBy = new Set((graph?.edges ?? []).filter((e) => e.to === path).map((e) => e.from)).size;
  return (
    <section className="rbp-file" style={{ ['--mc' as string]: color }} aria-label={baseOf(path)}>
      <header>
        <i className="rbp-dot" aria-hidden />
        <button
          type="button"
          className="rbp-title is-small"
          title={path}
          data-fpath={path}
          onClick={() => {
            selectPath(repoId, path, 'one');
            void openFile(repoId, path);
          }}
          onContextMenu={(e) => {
            e.preventDefault();
            openFileMenu({ repoId, path, kind: 'file', x: e.clientX, y: e.clientY });
          }}
        >
          {baseOf(path)}
        </button>
        <span className="rbp-count">
          {s.outline ? `${rows.length} ${rows.length === 1 ? 'row' : 'rows'}` : ''}
        </span>
      </header>
      {s.status === 'loading' ? (
        <p className="rbp-note">
          <Wait activity="reading">Reading…</Wait>
        </p>
      ) : null}
      {s.status === 'error' ? <p className="rbp-note">{s.message}</p> : null}
      {rows.length > 0 ? (
        <Section repoId={repoId} path={path} title="Outline" rows={rows.slice(0, 40)} limit={8} />
      ) : null}
      <div className="rbp-chips is-tight">
        <span className="rbp-chip">Imports {imports}</span>
        <span className="rbp-chip">Used by {usedBy}</span>
      </div>
    </section>
  );
}

export function MultiBlueprint({ repoId, paths }: { repoId: string; paths: string[] }) {
  const [graph, setGraph] = useState<RepoGraph | null>(null);
  useEffect(() => {
    let live = true;
    loadGraph(repoId).then(
      (g) => live && setGraph(g),
      () => {},
    );
    return () => {
      live = false;
    };
  }, [repoId]);
  const shared = useMemo(() => {
    if (!graph) return [];
    const o = orbitOfMany(paths, graph.edges);
    return o.nodes.filter((n) => n.who && n.who.length > 1);
  }, [graph, paths]);
  const members = useMemo(() => paths.slice(0, 8), [paths]);
  return (
    <div className="rbp" data-testid="multi-blueprint">
      <header className="rbp-head">
        <span className="rbp-badge is-mint is-large" aria-hidden>
          {paths.length}
        </span>
        <div className="rbp-head-text">
          <p className="rbp-title is-static">{paths.length} files</p>
          <p className="rbp-kind">{paths.map(baseOf).join(' · ')}</p>
        </div>
      </header>
      <div className="rbp-chips">
        <span className="rbp-chip">{shared.length} shared</span>
        <span className="rbp-chip">
          {shared.filter((n) => n.share === 'all').length} shared by all
        </span>
      </div>
      <section className="rbp-shared" aria-label="Shared by the selection">
        <h4 className="rbp-sh">
          Shared by the selection <span>{shared.length}</span>
        </h4>
        {shared.length === 0 ? (
          <p className="rbp-empty">
            {graph ? (
              'These files share no links.'
            ) : (
              <Wait activity="reading">Reading the links…</Wait>
            )}
          </p>
        ) : (
          <ul className="rbp-rows">
            {shared.map((n) => (
              <li key={n.path}>
                <FileRow repoId={repoId} path={n.path}>
                  <span
                    className="rbp-pips"
                    role="img"
                    aria-label={`${n.who?.length} of ${paths.length}`}
                  >
                    {members.map((m, i) => (
                      <i
                        key={m}
                        className={n.who?.includes(m) ? 'is-on' : ''}
                        style={{ ['--mc' as string]: memberColor(i) }}
                      />
                    ))}
                  </span>
                  <span className="rbp-count">
                    {n.who?.length} of {paths.length}
                  </span>
                </FileRow>
              </li>
            ))}
          </ul>
        )}
      </section>
      {members.map((p, i) => (
        <FileSection key={p} repoId={repoId} path={p} color={memberColor(i)} graph={graph} />
      ))}
      {paths.length > members.length ? (
        <p className="rbp-more">+{paths.length - members.length} more files selected</p>
      ) : null}
    </div>
  );
}
