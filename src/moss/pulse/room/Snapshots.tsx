/**
 * The snapshots of a version: a list, newest first, with "Now" at the top.
 *
 * - A snapshot is one file in the repo (`<version>/_snapshots/*.pulsesnap`)
 *   with the texts of the requests, the scripts and version.pulse. Git
 *   keeps it like any file.
 * - Compare shows each file that differs from now, line by line.
 * - Restore writes the files of the snapshot back. It stops when a file
 *   changed after the compare, saves a snapshot of now first (you can turn
 *   that off), checks the sha of each file before it writes, and keeps a
 *   file that came since.
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import { toast } from '../../../ui/toast.ts';
import { useDialogFocus } from '../../focus.ts';
import {
  type Collection,
  compareSnapshot,
  makeSnapshot,
  parseSnapshot,
  restorePlan,
  type Snapshot,
  type SnapshotChange,
  snapshotFiles,
  snapshotName,
  type Version,
} from '../collections.ts';
import { baseOf } from '../format.ts';
import { textOf } from '../repo.ts';
import type { RepoRequests } from '../sets.ts';
import { InRoom } from './InRoom.tsx';
import { Ico } from './icons.tsx';
import { canWrite, readFile, reload, removePath, restorePath, say, writeFile } from './io.ts';

interface Kept {
  path: string;
  snap: Snapshot;
}

function dayText(iso: string): string {
  const d = new Date(iso);
  return `${d.toLocaleDateString([], { day: 'numeric', month: 'short' })}, ${d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`;
}

/** The texts of the files of a version now, by name. */
async function nowOf(
  repoId: string,
  repo: RepoRequests,
  v: Version,
): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const p of snapshotFiles(repo.paths, v.dir))
    out[baseOf(p)] = await textOf(repoId, p).catch(() => '');
  return out;
}

/** The rows of a line diff: kind, the line before, the line now, the text. One line around each change. */
function diffRows(
  before: string,
  after: string,
  c: SnapshotChange,
): Array<['+' | '-' | '=', number | null, number | null, string]> {
  if (!c.diff) return [];
  const a = before.split('\n');
  const b = after.split('\n');
  const removed = new Set(c.diff.removed);
  const added = new Set(c.diff.added);
  const all: Array<['+' | '-' | '=', number | null, number | null, string]> = [];
  let i = 0;
  let j = 0;
  while (i < a.length || j < b.length) {
    if (i < a.length && removed.has(i + 1)) {
      all.push(['-', i + 1, null, a[i] as string]);
      i++;
    } else if (j < b.length && added.has(j + 1)) {
      all.push(['+', null, j + 1, b[j] as string]);
      j++;
    } else {
      all.push(['=', i + 1, j + 1, a[i] ?? '']);
      i++;
      j++;
    }
  }
  const change = (k: number) => !!all[k] && all[k]?.[0] !== '=';
  return all.filter(([k], n) => k !== '=' || change(n - 1) || change(n + 1)).slice(0, 300);
}

export function SnapshotsLine({
  repoId,
  repo,
  collection,
  version,
}: {
  repoId: string;
  repo: RepoRequests;
  collection: Collection;
  version: Version;
}) {
  const [open, setOpen] = useState(false);
  const [list, setList] = useState<Kept[]>([]);
  const [now, setNow] = useState<Record<string, string>>({});
  const [pick, setPick] = useState<string | null>(null);
  const [comparing, setComparing] = useState(false);
  const [saving, setSaving] = useState<string | null>(null);
  const [restoring, setRestoring] = useState(false);
  const [first, setFirst] = useState(true);
  const [file, setFile] = useState<string | null>(null);
  /** The texts of now that the compare showed: a file that changes after it stops a restore. */
  const [seen, setSeen] = useState<Record<string, string>>({});

  // biome-ignore lint/correctness/useExhaustiveDependencies: read again when the files change (repo.at)
  useEffect(() => {
    let live = true;
    void (async () => {
      const kept: Kept[] = [];
      for (const p of version.snapshots) {
        const snap = parseSnapshot(await textOf(repoId, p).catch(() => ''));
        if (snap) kept.push({ path: p, snap });
      }
      const n = await nowOf(repoId, repo, version);
      if (live) {
        setList(kept);
        setNow(n);
      }
    })();
    return () => {
      live = false;
    };
  }, [repoId, version.dir, version.snapshots.join('|'), repo.at]);

  const latest = list[0];
  const changesSince = useMemo(
    () => (latest ? compareSnapshot(latest.snap.files, now) : []),
    [latest, now],
  );
  const picked = list.find((k) => k.path === pick) ?? null;
  const changes = useMemo(
    () => (picked ? compareSnapshot(picked.snap.files, now) : []),
    [picked, now],
  );
  const shown = changes.find((c) => c.name === file) ?? changes[0] ?? null;

  const save = async (label: string, quiet = false): Promise<boolean> => {
    if (!(await canWrite(repoId))) return false;
    const at = new Date();
    const files = await nowOf(repoId, repo, version);
    const name = snapshotName(label, at, version.snapshots);
    try {
      await writeFile(
        repoId,
        `${version.dir}/_snapshots/${name}`,
        makeSnapshot(label, at, files),
        'create',
      );
      await reload(repoId);
      if (!quiet) toast(`Saved the snapshot “${label}”.`);
      return true;
    } catch (error) {
      toast(say(error), { tone: 'error' });
      return false;
    }
  };

  const restore = async () => {
    if (!picked) return;
    if (!(await canWrite(repoId))) return;
    const withSha: Record<string, { text: string; sha: string }> = {};
    for (const p of snapshotFiles(repo.paths, version.dir)) {
      const f = await readFile(repoId, p);
      if (f) withSha[baseOf(p)] = { text: f.text, sha: f.sha };
    }
    const moved = [...new Set([...Object.keys(seen), ...Object.keys(withSha)])]
      .filter((n) => (withSha[n]?.text ?? '') !== (seen[n] ?? ''))
      .sort();
    if (moved.length > 0) {
      setSeen(Object.fromEntries(Object.entries(withSha).map(([n, f]) => [n, f.text])));
      setRestoring(false);
      toast(
        `${moved.join(', ')} changed after you compared. Nothing was written: compare again, then restore.`,
        { tone: 'error' },
      );
      return;
    }
    if (first && !(await save(`Before restoring “${picked.snap.label}”`, true))) return;
    const plan = restorePlan(picked.snap.files, withSha, version.dir);
    let n = 0;
    try {
      for (const w of plan.writes) {
        await writeFile(repoId, w.path, w.text, w.baseSha ?? 'create');
        n++;
      }
      await reload(repoId);
      setRestoring(false);
      setComparing(false);
      toast(
        `Restored ${n} ${n === 1 ? 'file' : 'files'} of “${picked.snap.label}”.${first ? ' A snapshot of before is in the list.' : ''}${plan.keeps.length ? ` ${plan.keeps.length} newer ${plan.keeps.length === 1 ? 'file stays' : 'files stay'}.` : ''}`,
      );
    } catch (error) {
      await reload(repoId);
      toast(`${say(error)} ${n} of ${plan.writes.length} files were written.`, { tone: 'error' });
    }
  };

  const remove = async (k: Kept) => {
    if (!(await canWrite(repoId))) return;
    try {
      const trash = await removePath(repoId, k.path);
      await reload(repoId);
      setPick(null);
      toast(`Deleted the snapshot “${k.snap.label}”.`, {
        action: {
          label: 'Undo',
          run: () => void restorePath(repoId, trash).then(() => reload(repoId)),
        },
      });
    } catch (error) {
      toast(say(error), { tone: 'error' });
    }
  };

  if (!open)
    return (
      <button
        type="button"
        className="pr-snl"
        aria-expanded={false}
        onClick={() => setOpen(true)}
        data-testid="pulse-snapshots"
      >
        <Ico name="clock" size={14} />
        <span>
          <b>Snapshots</b> · {list.length}
        </span>
        <span className="pr-m">
          {latest
            ? `latest “${latest.snap.label}” on ${dayText(latest.snap.at)}${changesSince.length ? ` · ${changesSince.length} ${changesSince.length === 1 ? 'file' : 'files'} changed since` : ''}`
            : 'none yet: save one before a change you may undo'}
        </span>
        <Ico name="chev" size={12} />
      </button>
    );

  const fileCount = (s: Snapshot) => {
    const names = Object.keys(s.files);
    return {
      requests: names.filter((n) => n.endsWith('.http')).length,
      scripts: names.filter((n) => n.endsWith('.js')).length,
    };
  };

  return (
    <>
      <section className="pr-snaps" aria-label="Snapshots" data-testid="pulse-snapshots-list">
        <div className="pr-snaph">
          <span className="pr-cap">
            <b>Snapshots</b> · {collection.name} {version.name} · saved in the repo · newest first
          </span>
          {saving !== null ? (
            <span className="pr-sin">
              <input
                className="pr-input"
                value={saving}
                placeholder="Label, for example after review"
                aria-label="Label of the snapshot"
                // biome-ignore lint/a11y/noAutofocus: the field opens to write the label
                autoFocus
                onChange={(e) => setSaving(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && saving.trim())
                    void save(saving.trim()).then((ok) => ok && setSaving(null));
                  if (e.key === 'Escape') setSaving(null);
                }}
              />
              <button
                type="button"
                className="pr-btn is-pri is-sm"
                disabled={!saving.trim()}
                onClick={() => void save(saving.trim()).then((ok) => ok && setSaving(null))}
                data-testid="pulse-snapshot-save"
              >
                Save
              </button>
              <button
                type="button"
                className="pr-btn is-ghost is-sm"
                onClick={() => setSaving(null)}
              >
                Cancel
              </button>
            </span>
          ) : (
            <span className="pr-end">
              <button
                type="button"
                className="pr-link"
                onClick={() => setSaving('')}
                data-testid="pulse-snapshot-new"
              >
                Save snapshot…
              </button>
              <button type="button" className="pr-link" onClick={() => setOpen(false)}>
                Hide
              </button>
            </span>
          )}
        </div>
        <ul className="pr-sl">
          <li className="pr-sr is-now">
            <div className="pr-srb">
              <span className="pr-sdot" />
              <b>Now</b>
              <span className="pr-m">
                {!latest
                  ? 'no snapshot yet'
                  : changesSince.length
                    ? `${changesSince.length} ${changesSince.length === 1 ? 'file' : 'files'} changed since “${latest.snap.label}”`
                    : `the same as “${latest.snap.label}”`}
              </span>
            </div>
          </li>
          {list.map((k) => {
            const on = k.path === pick;
            const c = fileCount(k.snap);
            return (
              <li key={k.path} className={`pr-sr ${on ? 'is-on' : ''}`}>
                <button
                  type="button"
                  className="pr-srb"
                  aria-pressed={on}
                  title={k.path}
                  onClick={() => {
                    setPick(on ? null : k.path);
                    setComparing(false);
                  }}
                >
                  <span className="pr-sdot" />
                  <b>{k.snap.label}</b>
                  <span className="pr-m">
                    {dayText(k.snap.at)} · {c.requests} {c.requests === 1 ? 'request' : 'requests'}{' '}
                    · {c.scripts} {c.scripts === 1 ? 'script' : 'scripts'}
                  </span>
                </button>
                {on && !comparing ? (
                  <span className="pr-sact">
                    <button
                      type="button"
                      className="pr-btn is-pri is-sm"
                      onClick={() => {
                        setSeen(now);
                        setComparing(true);
                      }}
                      data-testid="pulse-snapshot-compare"
                    >
                      Compare with now
                    </button>
                    <button
                      type="button"
                      className="pr-btn is-sm"
                      onClick={() => {
                        setSeen(now);
                        setRestoring(true);
                      }}
                      data-testid="pulse-snapshot-restore"
                    >
                      <Ico name="restore" size={12} />
                      Restore…
                    </button>
                    <button
                      type="button"
                      className="pr-btn is-ghost is-sm is-icon"
                      aria-label="Delete this snapshot"
                      title="Delete this snapshot"
                      onClick={() => void remove(k)}
                    >
                      <Ico name="trash" size={13} />
                    </button>
                  </span>
                ) : null}
              </li>
            );
          })}
        </ul>
      </section>
      {comparing && picked ? (
        <section className="pr-cmp" aria-label="Compare" data-testid="pulse-compare">
          <div className="pr-cmph">
            <div className="pr-t">
              “{picked.snap.label}”{' '}
              <span>
                compared with now · {changes.length}{' '}
                {changes.length === 1 ? 'file differs' : 'files differ'}
              </span>
            </div>
            <button
              type="button"
              className="pr-btn is-pri is-sm"
              disabled={changes.length === 0}
              onClick={() => setRestoring(true)}
            >
              <Ico name="restore" size={12} />
              Restore…
            </button>
            <button type="button" className="pr-btn is-sm" onClick={() => setComparing(false)}>
              Done
            </button>
          </div>
          {changes.length === 0 ? (
            <p className="pr-empty">Now is the same as this snapshot.</p>
          ) : null}
          <fieldset className="pr-cfl" aria-label="Files that differ">
            {changes.map((c) => (
              <button
                key={c.name}
                type="button"
                aria-pressed={shown?.name === c.name}
                onClick={() => setFile(c.name)}
              >
                <span
                  className={`pr-mk is-${c.kind}`}
                  title={
                    c.kind === 'M' ? 'Changed' : c.kind === 'A' ? 'Added since' : 'Removed since'
                  }
                >
                  {c.kind}
                </span>
                <span className="pr-nm">{c.name}</span>
                <span className="pr-quiet">
                  {c.kind === 'A' ? 'new' : c.kind === 'D' ? 'gone' : `+${c.added} −${c.removed}`}
                </span>
              </button>
            ))}
          </fieldset>
          {shown ? (
            <div className="pr-cdf">
              <header>
                <span className="pr-mono">{shown.name}</span>
                <span className="pr-cap">− snapshot · + now</span>
              </header>
              {shown.kind === 'A' ? (
                <div className="pr-cnote">
                  <Ico name="info" size={14} />
                  <span>This file came after the snapshot. A restore keeps it.</span>
                </div>
              ) : shown.kind === 'D' ? (
                <div className="pr-cnote">
                  <Ico name="info" size={14} />
                  <span>This file is only in the snapshot. A restore brings it back.</span>
                </div>
              ) : (
                diffRows(picked.snap.files[shown.name] ?? '', now[shown.name] ?? '', shown).map(
                  ([k, a, b, x]) => (
                    <div
                      key={`${k}:${a ?? ''}:${b ?? ''}`}
                      className={`pr-dl4 ${k === '+' ? 'is-add' : k === '-' ? 'is-del' : ''}`}
                    >
                      <span className="pr-g">{a ?? ''}</span>
                      <span className="pr-g">{b ?? ''}</span>
                      <span className="pr-s">{k === '=' ? '' : k === '+' ? '+' : '−'}</span>
                      <span className="pr-x">{x}</span>
                    </div>
                  ),
                )
              )}
              {shown.json ? (
                <div className="pr-cnote">
                  <Ico name="info" size={14} />
                  <span>
                    In the body: {shown.json.marks.counts.changed} changed,{' '}
                    {shown.json.marks.counts.added} new, {shown.json.marks.counts.gone} gone.
                  </span>
                </div>
              ) : null}
            </div>
          ) : null}
        </section>
      ) : null}
      {restoring && picked ? (
        <RestoreSheet
          snap={picked.snap}
          changes={changes}
          first={first}
          onFirst={setFirst}
          onCancel={() => setRestoring(false)}
          onRestore={() => void restore()}
        />
      ) : null}
    </>
  );
}

function RestoreSheet({
  snap,
  changes,
  first,
  onFirst,
  onCancel,
  onRestore,
}: {
  snap: Snapshot;
  changes: SnapshotChange[];
  first: boolean;
  onFirst: (v: boolean) => void;
  onCancel: () => void;
  onRestore: () => void;
}) {
  const writes = changes.filter((c) => c.kind !== 'A').length;
  const sheet = useRef<HTMLDivElement | null>(null);
  useDialogFocus(sheet);
  return (
    <InRoom>
      <button type="button" className="pr-dim" aria-label="Cancel" onClick={onCancel} />
      <div
        ref={sheet}
        className="pr-sheet pr-glass pr-rsheet"
        role="dialog"
        aria-label="Restore"
        onKeyDown={(e) => {
          if (e.key === 'Escape') onCancel();
        }}
        data-testid="pulse-restore"
      >
        <div className="pr-sh">
          <h3>Restore “{snap.label}”?</h3>
        </div>
        <p>This writes the files of the version back as they were on {dayText(snap.at)}.</p>
        <div className="pr-rlist">
          {changes.map((c) => (
            <div key={c.name}>
              <span className={`pr-mk is-${c.kind}`}>{c.kind}</span>
              <span className="pr-mono">{c.name}</span>
              <em>
                {c.kind === 'M' ? 'restored' : c.kind === 'D' ? 'comes back' : 'stays, it is newer'}
              </em>
            </div>
          ))}
        </div>
        <label className="pr-chk">
          <input type="checkbox" checked={first} onChange={(e) => onFirst(e.target.checked)} /> Save
          a snapshot of now first
        </label>
        <p>
          Pulse checks each file before it writes. If a file changed after you compared, Pulse stops
          and tells you.
        </p>
        <div className="pr-btns">
          <button type="button" className="pr-btn is-ghost" onClick={onCancel}>
            Cancel
          </button>
          <button
            type="button"
            className="pr-btn is-pri"
            disabled={writes === 0}
            onClick={onRestore}
            data-testid="pulse-restore-ok"
          >
            Restore {writes} {writes === 1 ? 'file' : 'files'}
          </button>
        </div>
      </div>
    </InRoom>
  );
}
