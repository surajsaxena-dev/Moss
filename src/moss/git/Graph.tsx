/**
 * The right column of the Git sheet: the history as a graph, in the look that
 * you chose in Settings (Braid, Tideline or Pleats). The three looks share one
 * layout (layout.ts). The graph is a list of rows with an SVG of strands and
 * beads over its left side.
 *
 * - A click on a row opens the details of its commit, with its files.
 * - A chip of a branch or a tag is dragged onto a branch to merge it.
 * - Pleats folds a straight run of plain commits into one strip.
 * - A commit that comes (a commit, a pull, a merge) springs into the list.
 *   After a merge, a bead travels along the strand that joined.
 */

import { kernel } from '@engine';
import {
  type CSSProperties,
  type KeyboardEvent,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { reducedMotion } from '../../motion/spring.ts';
import { Wait } from '../../ui/fx/index.ts';
import { toast } from '../../ui/toast.ts';
import { gitGraphOf, setGitGraph, useMoss } from '../moss.ts';
import { stageAll } from './actions.ts';
import type { DragFrom } from './drag.ts';
import { useRefDrag } from './drag.ts';
import { GitIcon, type GitIconName } from './icons.tsx';
import {
  buildGraph,
  type GraphLayout,
  type GraphLook,
  type Item,
  pointOn,
  prefOf,
  sampleStrand,
  strandPath,
} from './layout.ts';
import { agoShort, dayLabel, type GitCommit, type RefChip, shortHash, whenLabel } from './model.ts';
import { Avatar, laneVar, Peek, RefChipView } from './parts.tsx';
import { draftOf, refreshGraph, repoGit, useGit } from './store.ts';

const LOOK_ICON: Record<GraphLook, GitIconName> = {
  braid: 'braid',
  tideline: 'tideline',
  pleats: 'pleats',
};
const LOOK_WORDS: Record<GraphLook, { name: string; title: string }> = {
  braid: { name: 'Braid', title: 'Braid: strands that weave' },
  tideline: { name: 'Tideline', title: 'Tideline: time runs down' },
  pleats: { name: 'Pleats', title: 'Pleats: runs fold away' },
};

interface CommitInfo {
  hash: string;
  author: string;
  date: string;
  message: string;
  files: Array<{ path: string; added: number | null; deleted: number | null; status?: string }>;
  hidden: number;
}

/** The message and the files of a commit. */
function useCommitInfo(repoId: string, hash: string): CommitInfo | null | 'error' {
  const [info, setInfo] = useState<CommitInfo | null | 'error'>(null);
  useEffect(() => {
    let live = true;
    setInfo(null);
    kernel.call<CommitInfo>('git.show', { repoId, rev: hash }, 20_000).then(
      (r) => live && setInfo(r),
      () => live && setInfo('error'),
    );
    return () => {
      live = false;
    };
  }, [repoId, hash]);
  return info;
}

const dirOf = (p: string) => (p.includes('/') ? p.slice(0, p.lastIndexOf('/') + 1) : '');
const baseOf = (p: string) => p.slice(p.lastIndexOf('/') + 1);
const stClass = (s: string | undefined) =>
  s === 'A' ? 'A' : s === 'D' ? 'D' : s === 'R' ? 'R' : '';

/** The details of the selected commit: who, when, the message and the files with a peek at each one. */
function Details({
  repoId,
  commit,
  me,
  onClose,
  onBranch,
}: {
  repoId: string;
  commit: GitCommit;
  me: string | null;
  onClose: () => void;
  onBranch: (hash: string) => void;
}) {
  const info = useCommitInfo(repoId, commit.hash);
  const [open, setOpen] = useState<string | null>(null);
  const ready = info && info !== 'error' ? info : null;
  const lines = (ready ? ready.message : commit.subject).split('\n');
  const body = lines.slice(1).join('\n').trim();
  const files = ready ? ready.files : [];
  return (
    <section
      className="rgit-dt"
      aria-label={`Commit ${shortHash(commit.hash)}`}
      data-testid="git-details"
    >
      <div className="rgit-dt-top">
        <span className="rgit-mono">{shortHash(commit.hash)}</span>
        <Avatar name={commit.author} me={me} />
        <span className="rgit-who">{commit.author}</span>
        <span className="rgit-when">{whenLabel(commit.date)}</span>
        <span className="rgit-sp" />
        <button
          type="button"
          className="rgit-gbtn rgit-sm rgit-ghost"
          onClick={() => {
            void navigator.clipboard.writeText(commit.hash).then(
              () => toast('Copied the hash.'),
              () => toast('Moss could not copy the hash.', { tone: 'error' }),
            );
          }}
        >
          Copy hash
        </button>
        <button
          type="button"
          className="rgit-gbtn rgit-sm rgit-ghost"
          onClick={() => onBranch(commit.hash)}
          data-testid="git-branch-here"
        >
          Make a branch here
        </button>
        <button
          type="button"
          className="rgit-xbtn rgit-sm"
          aria-label="Close the details"
          onClick={onClose}
        >
          <GitIcon name="close" size={13} />
        </button>
      </div>
      <div className="rgit-dt-msg">
        <b>{lines[0] ?? commit.subject}</b>
        {body}
        {ready && files.length === 0 && ready.hidden === 0 ? (
          <span className="rgit-note" style={{ display: 'block' }}>
            This commit joins two lines of work. It has no changes of its own.
          </span>
        ) : null}
      </div>
      <div className="rgit-dt-files">
        <span className="rgit-cap">
          {info === null ? (
            <Wait activity="reading">Reading the files…</Wait>
          ) : (
            `Changed files · ${files.length}`
          )}
        </span>
        {info === 'error' ? (
          <span className="rgit-note">Moss could not read this commit.</span>
        ) : null}
        {files.map((f) => (
          <div key={f.path}>
            <button
              type="button"
              className="rgit-dfile"
              aria-expanded={open === f.path}
              onClick={() => setOpen(open === f.path ? null : f.path)}
            >
              <span className={`rgit-fst rgit-${stClass(f.status)}`}>{f.status ?? 'M'}</span>
              <span className="rgit-fpath">
                <span className="rgit-fdir">{dirOf(f.path)}</span>
                <b>{baseOf(f.path)}</b>
              </span>
              {f.added !== null ? (
                <span className="rgit-fcnt">
                  <span className="rgit-a">+{f.added}</span>
                  <span className="rgit-d">−{f.deleted ?? 0}</span>
                </span>
              ) : null}
              <span className="rgit-fchev">
                <GitIcon name="right" size={14} />
              </span>
            </button>
            {open === f.path ? (
              <Peek
                repoId={repoId}
                path={f.path}
                source={{ kind: 'commit', rev: commit.hash }}
                onClose={() => setOpen(null)}
              />
            ) : null}
          </div>
        ))}
      </div>
    </section>
  );
}

/** The commits that came since the last read: they spring into the list for a moment. */
function useFresh(repoId: string, commits: readonly GitCommit[]): ReadonlySet<string> {
  const seen = useRef<{ repoId: string; hashes: Set<string> } | null>(null);
  const timer = useRef(0);
  const [fresh, setFresh] = useState<ReadonlySet<string>>(new Set());
  useEffect(() => {
    const before = seen.current;
    seen.current = { repoId, hashes: new Set(commits.map((c) => c.hash)) };
    if (!before || before.repoId !== repoId || before.hashes.size === 0) return;
    // News is at the top of the list. A long run of new commits is a new read, not news.
    const added = commits
      .slice(0, 40)
      .filter((c) => !before.hashes.has(c.hash))
      .map((c) => c.hash);
    if (added.length === 0 || added.length > 12) return;
    setFresh(new Set(added));
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => setFresh(new Set()), 1500);
  }, [repoId, commits]);
  useEffect(() => () => window.clearTimeout(timer.current), []);
  return fresh;
}

const easeInOut = (t: number) => (t < 0.5 ? 2 * t * t : 1 - (-2 * t + 2) ** 2 / 2);

/** After a merge, a bead travels from the tip that joined to the new merge commit. */
function Traveller({ points, lane }: { points: Array<[number, number]>; lane: number }) {
  const bead = useRef<SVGGElement | null>(null);
  useEffect(() => {
    const el = bead.current;
    if (!el) return;
    const start = performance.now();
    let raf = 0;
    const step = (now: number) => {
      const t = Math.min(1, (now - start) / 820);
      const [x, y] = pointOn(points, easeInOut(t));
      el.setAttribute('transform', `translate(${x} ${y})`);
      el.setAttribute('opacity', String(t < 0.85 ? 1 : 1 - (t - 0.85) / 0.15));
      if (t < 1) raf = requestAnimationFrame(step);
    };
    raf = requestAnimationFrame(step);
    return () => cancelAnimationFrame(raf);
  }, [points]);
  const first = points[0] ?? [0, 0];
  return (
    <g
      ref={bead}
      className="rgit-travel"
      style={{ '--c': laneVar(lane) } as CSSProperties}
      transform={`translate(${first[0]} ${first[1]})`}
    >
      <circle className="rgit-t-halo" r="11" />
      <circle className="rgit-t-core" r="5.5" />
    </g>
  );
}

/** The strands and the beads, over the left side of the list. */
function Strands({
  layout,
  hl,
  target,
  fresh,
  armed,
  travel,
  onHover,
  onPick,
}: {
  layout: GraphLayout;
  hl: number | null;
  target: string | null;
  fresh: ReadonlySet<string>;
  armed: boolean;
  travel: { points: Array<[number, number]>; lane: number } | null;
  onHover: (id: string | null, el: Element | null) => void;
  onPick: (id: string) => void;
}) {
  const { look, geometry, gutter, height } = layout;
  const headBead = layout.beads.find((b) => b.head);
  return (
    <svg
      className={`rgit-strands ${hl !== null ? 'rgit-hl' : ''}`}
      width={gutter}
      height={height}
      viewBox={`0 0 ${gutter} ${height}`}
      aria-hidden="true"
    >
      {layout.strands.map((e) => {
        const d = strandPath(look, e, geometry);
        return (
          <g
            key={`${e.from}>${e.to}`}
            className={`rgit-edge ${e.L === 0 ? 'rgit-main' : ''} ${hl !== null && hl === e.L ? 'rgit-on' : ''} ${fresh.has(e.from) ? 'rgit-fresh' : ''}`}
            style={{ '--c': laneVar(e.L) } as CSSProperties}
          >
            <path className="rgit-e-halo" d={d} />
            <path className="rgit-e-mid" d={d} />
            <path className="rgit-e-core" d={d} />
            <path className="rgit-e-twist" d={d} />
          </g>
        );
      })}
      {look === 'pleats'
        ? layout.pleats.map((p) => (
            <g key={`z:${p.id}`} style={{ '--c': laneVar(p.lane) } as CSSProperties}>
              <path
                className="rgit-pz-bg"
                d={`M${p.x - 10} ${p.y - 16} L${p.x + 10} ${p.y - 16} L${p.x + 10} ${p.y + 16} L${p.x - 10} ${p.y + 16}Z`}
              />
              <path
                className="rgit-pz"
                d={`M${p.x - 8} ${p.y - 14} L${p.x + 8} ${p.y - 7} L${p.x - 8} ${p.y} L${p.x + 8} ${p.y + 7} L${p.x - 8} ${p.y + 14}`}
              />
            </g>
          ))
        : null}
      {layout.beads.map((b) => (
        <g
          key={b.id}
          className={`rgit-bead ${b.merge ? 'rgit-merge' : ''} ${hl !== null && hl === b.lane ? 'rgit-on' : ''} ${target !== null && b.branch === target ? 'rgit-target' : ''} ${fresh.has(b.id) ? 'rgit-fresh' : ''}`}
          style={
            { '--c': laneVar(b.lane), transform: `translate(${b.x}px, ${b.y}px)` } as CSSProperties
          }
        >
          <g className="rgit-b-s">
            <circle className="rgit-b-halo" r="9.5" />
            <circle className="rgit-b-core" r="5" />
            <rect
              className="rgit-b-dia"
              x="-5"
              y="-5"
              width="10"
              height="10"
              transform="rotate(45)"
            />
            <circle className="rgit-b-ring" r="2.3" />
            <circle className="rgit-b-head" r="9" />
          </g>
          {/* biome-ignore lint/a11y/noStaticElementInteractions: the row of the commit has the keys; this is the mouse way to it */}
          <circle
            className={`rgit-b-hit ${b.branch ? 'rgit-drop' : ''}`}
            r="11"
            data-git-drop={b.branch ?? undefined}
            onPointerEnter={(ev) => onHover(b.id, ev.currentTarget)}
            onPointerLeave={() => onHover(null, null)}
            onClick={() => onPick(b.id)}
          />
        </g>
      ))}
      {travel ? <Traveller points={travel.points} lane={travel.lane} /> : null}
      {headBead ? (
        <g
          className={`rgit-bead rgit-headmark ${armed ? 'rgit-anim' : ''}`}
          style={
            {
              '--c': laneVar(headBead.lane),
              transform: `translate(${headBead.x}px, ${headBead.y}px)`,
            } as CSSProperties
          }
        >
          <circle className="rgit-hm" r="10.5" />
        </g>
      ) : null}
    </svg>
  );
}

export function History({
  repoId,
  narrow,
  onDrop,
  onOpenRef,
  onBranchHere,
}: {
  repoId: string;
  narrow: boolean;
  onDrop: (from: DragFrom, onto: string) => void;
  onOpenRef: (chip: RefChip, anchor: HTMLElement) => void;
  onBranchHere: (rev: string) => void;
}) {
  const g = useGit((s) => repoGit(repoId, s));
  const draft = useGit((s) => draftOf(repoId, s));
  const look = useMoss(gitGraphOf);
  const dragFrom = useRefDrag((s) => s.from);
  const dragOver = useRefDrag((s) => s.over);
  const [selected, setSelected] = useState<string | null>(null);
  const [unfolded, setUnfolded] = useState<ReadonlySet<string>>(new Set());
  const [hl, setHl] = useState<number | null>(null);
  const [hover, setHover] = useState<{ id: string; x: number; y: number } | null>(null);
  const [armed, setArmed] = useState(false);
  // One row of the list takes the Tab key; the arrow keys move between the rows.
  const [rove, setRove] = useState<string | null>(null);
  const [travel, setTravel] = useState<{ points: Array<[number, number]>; lane: number } | null>(
    null,
  );
  const box = useRef<HTMLDivElement | null>(null);
  const status = g.status;
  const me = status?.identity?.name ?? null;
  const remotes = useMemo(() => {
    const names = new Set<string>();
    for (const b of g.branches?.remote ?? []) names.add(b.name.split('/')[0] ?? '');
    const up = status?.upstream?.split('/')[0];
    if (up) names.add(up);
    return names;
  }, [g.branches, status?.upstream]);
  const layout = useMemo(
    () =>
      buildGraph({
        commits: g.commits,
        remotes,
        look,
        head: status?.head ?? null,
        selected,
        unfolded,
        pref: prefOf(repoId),
        compact: narrow,
        more: g.more,
      }),
    [g.commits, remotes, look, status?.head, selected, unfolded, repoId, narrow, g.more],
  );
  const layoutRef = useRef(layout);
  layoutRef.current = layout;
  const byHash = useMemo(() => new Map(g.commits.map((c) => [c.hash, c])), [g.commits]);
  const fresh = useFresh(repoId, g.commits);
  const empty = status?.head === null && status?.branch !== null;
  const detached = status ? status.branch === null && status.head !== null : false;
  const branchCount = g.branches?.local.length ?? 0;

  // The ring of HEAD slides to a new commit. It stays still on the first draw.
  useEffect(() => {
    const t = window.setTimeout(() => setArmed(true), 60);
    return () => window.clearTimeout(t);
  }, []);

  // A commit that is not in the history any more is not selected.
  useEffect(() => {
    if (selected && !byHash.has(selected)) setSelected(null);
  }, [selected, byHash]);

  // A merge that just came: a bead travels from the tip that joined to the merge commit.
  useEffect(() => {
    if (fresh.size === 0 || reducedMotion()) return setTravel(null);
    const now = layoutRef.current;
    const merge = now.units.find((u) => fresh.has(u.id) && u.parents.length > 1);
    const strand = merge ? now.strands.find((s) => s.from === merge.id && s.k === 1) : undefined;
    if (!strand) return setTravel(null);
    const points = sampleStrand(now.look, strand, now.geometry).reverse();
    setTravel({ points, lane: strand.L });
    const t = window.setTimeout(() => setTravel(null), 900);
    return () => window.clearTimeout(t);
  }, [fresh]);

  const toggleFold = (id: string) =>
    setUnfolded((cur) => {
      const next = new Set(cur);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  const onKey = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      const hits = [...e.currentTarget.querySelectorAll<HTMLElement>('[data-cid]')];
      const at = hits.indexOf(document.activeElement as HTMLElement);
      if (at === -1) return;
      e.preventDefault();
      hits[Math.max(0, Math.min(hits.length - 1, at + (e.key === 'ArrowDown' ? 1 : -1)))]?.focus();
    } else if (e.key === 'Escape' && selected) {
      e.preventDefault();
      e.stopPropagation();
      setSelected(null);
    }
  };

  const hovered = hover ? byHash.get(hover.id) : undefined;
  const gut = { '--gut': `${layout.gutter}px` } as CSSProperties;
  const firstRow = layout.items.find((x) => x.kind === 'row');
  const stop =
    rove && byHash.has(rove) ? rove : firstRow?.kind === 'row' ? firstRow.unit.commit.hash : null;

  const rowItem = (it: Extract<Item, { kind: 'row' }>) => {
    const c = it.unit.commit;
    const sel = selected === c.hash;
    const isNew = fresh.has(c.hash);
    const chips = it.unit.chips;
    // A chip of a remote next to the branch of the same name says only the remote: "main" and "origin".
    const here = new Set(chips.filter((x) => x.kind === 'branch').map((x) => x.name));
    const shortOf = (x: RefChip) =>
      x.kind === 'remote' && here.has(x.name.replace(/^[^/]+\//, ''))
        ? x.name.split('/')[0]
        : undefined;
    return (
      <li
        key={it.key}
        className={`rgit-gi rgit-row ${sel ? 'rgit-sel' : ''} ${c.hash === status?.head ? 'rgit-head' : ''} ${isNew ? 'rgit-ani-row' : ''}`}
        data-testid={`git-commit-${shortHash(c.hash)}`}
        style={gut}
      >
        <button
          type="button"
          className="rgit-row-hit"
          data-cid={c.hash}
          tabIndex={stop === c.hash ? 0 : -1}
          onFocus={() => setRove(c.hash)}
          aria-expanded={sel}
          aria-label={`${c.subject}, ${c.author}, ${agoShort(c.date)}, ${shortHash(c.hash)}`}
          onClick={() => setSelected(sel ? null : c.hash)}
        />
        <span className="rgit-r-sub">{c.subject}</span>
        <span className="rgit-r-chips">
          {chips.slice(0, 3).map((chip) => (
            <RefChipView
              key={`${chip.kind}:${chip.name}`}
              chip={chip}
              label={shortOf(chip)}
              lane={it.unit.lane}
              dragging={dragFrom?.name === chip.name}
              target={dragOver === chip.name && chip.kind === 'branch'}
              onDrop={onDrop}
              onOpen={onOpenRef}
              onHover={setHl}
            />
          ))}
          {chips.length > 3 ? (
            <span
              className="rgit-rmore"
              title={chips
                .slice(3)
                .map((x) => x.name)
                .join(', ')}
            >
              +{chips.length - 3}
            </span>
          ) : null}
        </span>
        <Avatar name={c.author} me={me} className="rgit-r-av" />
        <span className="rgit-r-hash">{shortHash(c.hash)}</span>
        <span className="rgit-r-time">{agoShort(c.date)}</span>
      </li>
    );
  };

  const renderItem = (it: Item, at: number) => {
    switch (it.kind) {
      case 'mark': {
        // The commits of this tide: the rows after the mark and before the next one.
        const mine: GitCommit[] = [];
        for (let i = at + 1; i < layout.items.length; i++) {
          const x = layout.items[i] as Item;
          if (x.kind === 'mark') break;
          if (x.kind === 'row') mine.push(x.unit.commit);
        }
        const authors = [...new Set(mine.map((c) => c.author))].slice(0, 4);
        return (
          <li key={it.key} className="rgit-gi rgit-mark" style={gut}>
            <span className="rgit-wave">
              <GitIcon name="wave" size={14} />
            </span>
            <span className="rgit-lbl">{it.label}</span>
            <span className="rgit-n">
              {mine.length} {mine.length === 1 ? 'commit' : 'commits'}
            </span>
            <span className="rgit-avs">
              {authors.map((a) => (
                <Avatar key={a} name={a} me={me} />
              ))}
            </span>
          </li>
        );
      }
      case 'row':
        return rowItem(it);
      case 'pleat': {
        const cs = it.run.map((h) => byHash.get(h)).filter((c): c is GitCommit => !!c);
        const authors = [...new Set(cs.map((c) => c.author))].slice(0, 4);
        const oldest = cs[cs.length - 1];
        const newest = cs[0];
        return (
          <li key={it.key} className="rgit-gi rgit-pleat" style={gut}>
            <button
              type="button"
              className="rgit-pleat-btn"
              aria-expanded="false"
              aria-label={`${it.run.length} commits are folded. Unfold them.`}
              onClick={() => toggleFold(it.unit.id)}
              data-testid={`git-pleat-${shortHash(it.unit.id)}`}
            >
              <span className="rgit-zz">
                <GitIcon name="pleats" size={15} />
              </span>
              <span>
                <b>{it.run.length} commits</b> · tap to unfold
              </span>
              <span className="rgit-rng">
                {oldest && newest ? `${dayLabel(oldest.date)} – ${dayLabel(newest.date)}` : ''}
              </span>
              <span className="rgit-avs">
                {authors.map((a) => (
                  <Avatar key={a} name={a} me={me} />
                ))}
              </span>
            </button>
          </li>
        );
      }
      case 'foldbar':
        return (
          <li key={it.key} className="rgit-gi rgit-foldbar rgit-ani-fade" style={gut}>
            <button
              type="button"
              className="rgit-foldbtn"
              aria-label={`Fold ${it.run.length} commits`}
              onClick={() => toggleFold(it.id)}
            >
              <span className="rgit-zz">
                <GitIcon name="pleats" size={14} />
              </span>
              Fold {it.run.length} commits
            </button>
          </li>
        );
      case 'details':
        return (
          <li key={it.key} className="rgit-gi rgit-details rgit-ani-peek" style={gut}>
            <Details
              repoId={repoId}
              commit={it.commit}
              me={me}
              onClose={() => setSelected(null)}
              onBranch={onBranchHere}
            />
          </li>
        );
      case 'more':
        return (
          <li key={it.key} className="rgit-gi rgit-more" style={gut}>
            <span>Showing the last {it.shown} commits</span>
            <button
              type="button"
              className="rgit-gbtn rgit-sm"
              disabled={g.graphLoading}
              onClick={() => void refreshGraph(repoId, true)}
              data-testid="git-load-more"
            >
              Load more
            </button>
          </li>
        );
      case 'end':
        return (
          <li key={it.key} className="rgit-gi rgit-end" style={gut}>
            {it.shown === 1 ? 'The only commit is shown.' : `All ${it.shown} commits are shown.`}
          </li>
        );
    }
  };

  // The guide of an empty repo shows where you are: files chosen, a message written, then the commit.
  const staged = status
    ? status.entries.filter(
        (e) => e.kind !== 'untracked' && e.kind !== 'conflict' && e.index !== '.',
      ).length
    : 0;
  const step = staged > 0 ? (draft.message.trim() ? 3 : 2) : 1;

  return (
    <section className="rgit-gcol rgit-gright" aria-label="History" data-testid="git-history">
      <div className="rgit-chead">
        <span className="rgit-cap">History</span>
        <span className="rgit-meta" data-testid="git-meta">
          {g.commits.length} {g.commits.length === 1 ? 'commit' : 'commits'} · {branchCount}{' '}
          {branchCount === 1 ? 'branch' : 'branches'}
        </span>
        <span className="rgit-sp" />
        <div className="rgit-looks" role="radiogroup" aria-label="Graph look">
          {(['braid', 'tideline', 'pleats'] as const).map((id) => (
            // biome-ignore lint/a11y/useSemanticElements: a segmented control of buttons; a radio input has no room for the picture
            <button
              key={id}
              type="button"
              role="radio"
              aria-checked={look === id}
              className={look === id ? 'rgit-on' : ''}
              aria-label={LOOK_WORDS[id].name}
              title={LOOK_WORDS[id].title}
              onClick={() => setGitGraph(id)}
              data-testid={`git-look-${id}`}
            >
              <GitIcon name={LOOK_ICON[id]} size={15} />
              <span>{LOOK_WORDS[id].name}</span>
            </button>
          ))}
        </div>
      </div>
      {detached ? (
        <div className="rgit-dbanner rgit-ani-slide" data-testid="git-detached">
          <span className="rgit-tx">
            <b>You are on {shortHash(status?.head ?? '')}, not on a branch.</b> New commits here can
            get lost.
          </span>
          <button type="button" className="rgit-gbtn rgit-sm" onClick={() => onBranchHere('HEAD')}>
            Make a branch here
          </button>
        </div>
      ) : null}
      {empty ? (
        <div className="rgit-guide rgit-ani-fade" data-testid="git-guide">
          <div className="rgit-gsteps" aria-hidden="true">
            {['Choose files', 'Write a message', 'Commit'].map((label, i) => (
              <div key={label} className={`rgit-gstep ${step >= i + 1 ? 'rgit-on' : ''}`}>
                <span className="rgit-nd">{i + 1}</span>
                <span>{label}</span>
              </div>
            ))}
          </div>
          <h3>No commits yet.</h3>
          <p>
            Your first commit is the first bead of this thread. Choose the files to keep, write a
            short message, then commit.
          </p>
          <button
            type="button"
            className="rgit-gbtn rgit-pri"
            disabled={!status || status.entries.length === 0}
            onClick={() => void stageAll(repoId)}
          >
            <GitIcon name="plus" size={15} />
            Stage all files
          </button>
        </div>
      ) : (
        // biome-ignore lint/a11y/noStaticElementInteractions: the arrow keys move between the rows
        <div className="rgit-hist-scroll" ref={box} onKeyDown={onKey}>
          <div
            className={`rgit-hist rgit-look-${look === 'tideline' ? 'tide' : look}`}
            style={{ height: layout.height, ...gut }}
          >
            <ul className="rgit-gl" aria-label="Commits" data-testid="git-graph">
              {layout.items.map(renderItem)}
            </ul>
            <Strands
              layout={layout}
              hl={hl}
              target={dragOver}
              fresh={fresh}
              armed={armed}
              travel={travel}
              onHover={(id, el) => {
                if (!id || !el || !box.current) return setHover(null);
                const r = el.getBoundingClientRect();
                const b = box.current.getBoundingClientRect();
                setHover({
                  id,
                  x: r.right - b.left + 10,
                  y: r.top - b.top + box.current.scrollTop - 6,
                });
              }}
              onPick={(id) => setSelected(selected === id ? null : id)}
            />
            {hovered && hover && !dragFrom ? (
              <div
                className="rgit-hcard rgit-pop rgit-ani-pop"
                style={{ left: hover.x, top: hover.y }}
                role="tooltip"
              >
                <span className="rgit-sub">{hovered.subject}</span>
                <span className="rgit-row2">
                  <span className="rgit-mono">{shortHash(hovered.hash)}</span>
                  <Avatar name={hovered.author} me={me} />
                  {hovered.author} · {agoShort(hovered.date)}
                </span>
                <span className="rgit-tip">
                  Click for the details. Drag a branch chip to merge it.
                </span>
              </div>
            ) : null}
          </div>
        </div>
      )}
    </section>
  );
}
