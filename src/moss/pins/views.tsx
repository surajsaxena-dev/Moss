/**
 * Two small views of the side: the open files, and the timeline of the file in front.
 */
import { kernel } from '@engine';
import { useEffect, useMemo, useState } from 'react';
import { Wait } from '../../ui/fx/index.ts';
import { Glyph } from '../../ui/icons.tsx';
import { closeTab } from '../docs.ts';
import { ago, agoShort } from '../git/model.ts';
import { useRepoGit } from '../git/store.ts';
import { closeNotebook, openNotebook, useNotebooks } from '../notebook/docs.ts';
import { Paper } from '../Paper.tsx';
import { showScrub, type Version } from '../Scrubber.tsx';
import { showTab, useCode } from '../store.ts';

export interface OpenFile {
  key: string;
  name: string;
  folder: string;
  path: string;
  dirty: boolean;
  front: boolean;
  show(): void;
  close(): void;
}

/** The open files of the IDE in front (in Zeal: its notebooks), in the order that they opened. */
export function useOpenFiles(repoId: string): OpenFile[] {
  const ide = useCode((s) => s.ide);
  const tabs = useCode((s) => s.tabs);
  const active = useCode((s) => s.active);
  const docs = useNotebooks((s) => s.docs);
  const front = useNotebooks((s) => s.active[repoId]);
  return useMemo(() => {
    const file = (path: string) => {
      const cut = path.lastIndexOf('/');
      return { path, name: path.slice(cut + 1), folder: cut < 0 ? '' : path.slice(0, cut) };
    };
    if (ide === 'zeal')
      return Object.values(docs)
        .filter((d) => d.repoId === repoId)
        .map((d) => ({
          ...file(d.path),
          key: d.key,
          dirty: d.dirty,
          front: d.key === front,
          show: () => void openNotebook(repoId, d.path),
          close: () => closeNotebook(d.key),
        }));
    return tabs
      .filter((t) => t.repoId === repoId && t.ides.includes(ide))
      .map((t) => ({
        ...file(t.path),
        key: t.id,
        dirty: t.dirty,
        front: t.id === active,
        show: () => showTab(t.id),
        close: () => closeTab(t.id),
      }));
  }, [ide, tabs, active, docs, front, repoId]);
}

export function OpenFiles({ repoId }: { repoId: string }) {
  const files = useOpenFiles(repoId);
  if (files.length === 0) return <p className="rumi-moss-note">No file is open.</p>;
  return (
    <ul className="moss-pin-list" aria-label="Open files">
      {files.map((f) => (
        <li key={f.key} className={f.front ? 'is-front' : ''}>
          <button
            type="button"
            className="moss-pin-item"
            aria-current={f.front ? 'page' : undefined}
            title={f.path}
            onClick={f.show}
            data-testid="open-file"
          >
            <Paper name={f.name} size={13} />
            <span className="moss-pin-item-name">{f.name}</span>
            <span className="moss-pin-item-more">{f.folder}</span>
            {f.dirty ? <span className="rumi-dirty-dot" role="img" aria-label="Not saved" /> : null}
          </button>
          <button
            type="button"
            className="moss-pin-icon"
            aria-label={`Close ${f.path}`}
            onClick={f.close}
          >
            <Glyph name="close" size={9} />
          </button>
        </li>
      ))}
    </ul>
  );
}

/** The saved versions of the file in front, the newest first. A click shows the file as it was. */
export function Timeline({ repoId }: { repoId: string }) {
  const tab = useCode(
    (s) => s.tabs.find((t) => t.id === s.groupActive[s.focus] && t.repoId === repoId) ?? null,
  );
  // A commit changes the list: the last commit of the branch is a part of the question.
  const head = useRepoGit(repoId).branches?.local.find((b) => b.current)?.hash ?? '';
  const path = tab?.path ?? null;
  const [got, setGot] = useState<{
    path: string;
    versions: Version[];
    error: string | null;
  } | null>(null);
  // biome-ignore lint/correctness/useExhaustiveDependencies: `head` asks again after a commit
  useEffect(() => {
    if (!path) return;
    let live = true;
    kernel.call<{ versions: Version[] }>('git.file.versions', { repoId, path }, 25_000).then(
      (r) => live && setGot({ path, versions: r.versions, error: null }),
      (e: Error) => live && setGot({ path, versions: [], error: e.message }),
    );
    return () => {
      live = false;
    };
  }, [repoId, path, head]);

  if (!tab || !path) return <p className="rumi-moss-note">Open a file to see its versions.</p>;
  if (got?.path !== path)
    return (
      <p className="rumi-moss-note">
        <Wait activity="opening">Reading the history…</Wait>
      </p>
    );
  if (got.error) return <p className="rumi-moss-note">{got.error}</p>;
  if (got.versions.length === 0)
    return <p className="rumi-moss-note">{tab.path.split('/').pop()} is in no commit yet.</p>;
  return (
    <ul className="moss-pin-list" aria-label={`Versions of ${path}`}>
      {got.versions.map((v) => (
        <li key={v.hash}>
          <button
            type="button"
            className="moss-pin-item"
            title={`${v.subject}\n${v.author}, ${ago(v.date)}`}
            onClick={() => showScrub(tab.id, v.hash)}
            data-testid="timeline-version"
          >
            <span className="moss-pin-item-name">{v.subject}</span>
            <span className="moss-pin-item-more">{agoShort(v.date)}</span>
          </button>
        </li>
      ))}
    </ul>
  );
}
