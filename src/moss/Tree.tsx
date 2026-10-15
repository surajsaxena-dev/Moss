/**
 * The file tree of Moss, with new file, new folder, rename and
 * remove. Each change goes through the kernel (the consent "write"); a
 * removed file goes to the trash of the repo in the Rumi home.
 *
 * With marks (Constellation), a row shows how it links to the file in
 * front: "uses" for a file that it uses, "used by" for a file that uses it.
 */
import { kernel } from '@rumi/app-sdk';
import { createContext, useContext, useEffect, useState } from 'react';
import { type DirEntry, listDir } from '../files/access.ts';
import { Glyph } from '../ui/icons.tsx';
import { toast } from '../ui/toast.ts';
import { closeEverywhere, openFile } from './docs.ts';
import { Paper } from './Paper.tsx';
import { tabId, useCode } from './store.ts';

/** How a path links to the file in front. */
export type LinkMark = 'use' | 'by';

const Marks = createContext<ReadonlyMap<string, LinkMark> | null>(null);

/** The mark of a folder: the marks of the files in it. */
function folderMark(marks: ReadonlyMap<string, LinkMark> | null, folder: string): string | null {
  if (!marks) return null;
  let use = 0;
  let by = 0;
  for (const [p, m] of marks) {
    if (!p.startsWith(`${folder}/`)) continue;
    if (m === 'use') use++;
    else by++;
  }
  if (use === 0 && by === 0) return null;
  return [use ? `→ ${use}` : '', by ? `← ${by}` : ''].filter(Boolean).join('  ');
}

function MarkText({ mark }: { mark: LinkMark | undefined }) {
  if (!mark) return null;
  return (
    <span className={`rumi-link-mark is-${mark}`}>{mark === 'use' ? '→ uses' : '← used by'}</span>
  );
}

function useVersion(repoId: string): number {
  const [n, setN] = useState(0);
  useEffect(
    () =>
      kernel.onEvent((e) => {
        if (
          (e.event === 'fs.changed' || e.event === 'git.changed') &&
          (e.data as { repoId?: string }).repoId === repoId
        ) {
          setN((v) => v + 1);
        }
      }),
    [repoId],
  );
  return n;
}

function Folder({
  repoId,
  path,
  depth,
  version,
}: {
  repoId: string;
  path: string;
  depth: number;
  version: number;
}) {
  const [entries, setEntries] = useState<DirEntry[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const expanded = useCode((s) => s.expanded);
  const selected = useCode((s) => s.selected);
  const active = useCode((s) => s.active);
  const marks = useContext(Marks);

  // biome-ignore lint/correctness/useExhaustiveDependencies: a new version lists the folder again
  useEffect(() => {
    let live = true;
    listDir(repoId, path).then(
      (l) => live && setEntries(l.entries),
      () => live && setError('This folder did not open.'),
    );
    return () => {
      live = false;
    };
  }, [repoId, path, version]);

  if (error)
    return (
      <li className="rumi-tree-note" style={{ paddingLeft: depth * 12 + 8 }}>
        {error}
      </li>
    );
  if (!entries)
    return (
      <li className="rumi-tree-note" style={{ paddingLeft: depth * 12 + 8 }}>
        Loading…
      </li>
    );
  return (
    <>
      {entries.map((e) => {
        const child = path ? `${path}/${e.name}` : e.name;
        const key = `${repoId}:${child}`;
        if (e.type === 'dir') {
          const open = Boolean(expanded[key]);
          return (
            <li key={child}>
              <button
                type="button"
                className={`rumi-ftree-row ${selected === child ? 'is-selected' : ''}`}
                style={{ paddingLeft: depth * 12 + 8 }}
                aria-expanded={open}
                onClick={() =>
                  useCode.setState((s) => ({
                    selected: child,
                    expanded: { ...s.expanded, [key]: !s.expanded[key] },
                  }))
                }
                data-testid={`code-dir-${child}`}
              >
                <span className={`rumi-moss-twisty ${open ? 'is-open' : ''}`} aria-hidden />
                <span className="rumi-ftree-folder" aria-hidden />
                <span className="truncate">{e.name}</span>
                {folderMark(marks, child) ? (
                  <span className="rumi-link-mark is-folder">{folderMark(marks, child)}</span>
                ) : null}
              </button>
              {open ? (
                <ul>
                  <Folder repoId={repoId} path={child} depth={depth + 1} version={version} />
                </ul>
              ) : null}
            </li>
          );
        }
        const current = active === tabId(repoId, child);
        return (
          <li key={child}>
            <button
              type="button"
              className={`rumi-ftree-row ${current ? 'is-current' : ''} ${selected === child ? 'is-selected' : ''}`}
              style={{ paddingLeft: depth * 12 + 22 }}
              onClick={() => {
                useCode.setState({ selected: child });
                void openFile(repoId, child);
              }}
              aria-current={current}
              data-testid={`code-file-${child}`}
            >
              <Paper name={e.name} />
              <span className="truncate">{e.name}</span>
              <MarkText mark={marks?.get(child)} />
            </button>
          </li>
        );
      })}
    </>
  );
}

type Ask = { kind: 'file' | 'folder' | 'rename'; value: string } | null;

export function CodeTree({
  repoId,
  writable,
  marks = null,
}: {
  repoId: string;
  writable: boolean;
  /** How the files link to the file in front (Constellation). */
  marks?: ReadonlyMap<string, LinkMark> | null;
}) {
  const version = useVersion(repoId);
  const selected = useCode((s) => s.selected);
  const [ask, setAsk] = useState<Ask>(null);
  const [removing, setRemoving] = useState<string | null>(null);

  // The folder of the selection: a new file goes there.
  const folderOf = (path: string | null): string => {
    if (!path) return '';
    const key = `${repoId}:${path}`;
    if (useCode.getState().expanded[key] !== undefined) return path;
    return path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '';
  };

  const run = async () => {
    if (!ask) return;
    const name = ask.value.trim().replace(/^\/+/, '');
    if (!name) return;
    try {
      if (ask.kind === 'rename' && selected) {
        const to = selected.includes('/')
          ? `${selected.slice(0, selected.lastIndexOf('/'))}/${name}`
          : name;
        await kernel.call('fs.rename', { repoId, from: selected, to });
        closeEverywhere(tabId(repoId, selected));
        useCode.setState({ selected: to });
        toast(`Renamed to ${to}.`);
      } else {
        const base = folderOf(selected);
        const path = base ? `${base}/${name}` : name;
        if (ask.kind === 'folder') {
          await kernel.call('fs.mkdir', { repoId, path });
          useCode.setState((s) => ({ expanded: { ...s.expanded, [`${repoId}:${path}`]: true } }));
        } else {
          await kernel.call('fs.write', { repoId, path, content: '', create: true });
          await openFile(repoId, path);
        }
        if (base)
          useCode.setState((s) => ({ expanded: { ...s.expanded, [`${repoId}:${base}`]: true } }));
      }
      setAsk(null);
    } catch (error) {
      toast((error as Error).message, { tone: 'error' });
    }
  };

  const remove = async (path: string) => {
    try {
      await kernel.call('fs.remove', { repoId, path });
      closeEverywhere(tabId(repoId, path));
      useCode.setState({ selected: null });
      toast(`Moved ${path} to the trash of the repo.`);
    } catch (error) {
      toast((error as Error).message, { tone: 'error' });
    }
    setRemoving(null);
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {writable ? (
        <div className="rumi-code-tree-tools">
          <button
            type="button"
            className="rumi-mini-button"
            title="New file"
            aria-label="New file"
            onClick={() => setAsk({ kind: 'file', value: '' })}
            data-testid="code-new-file"
          >
            <Glyph name="file" size={13} />
          </button>
          <button
            type="button"
            className="rumi-mini-button"
            title="New folder"
            aria-label="New folder"
            onClick={() => setAsk({ kind: 'folder', value: '' })}
          >
            <Glyph name="folder" size={13} />
          </button>
          <button
            type="button"
            className="rumi-mini-button"
            title="Rename the selected item"
            aria-label="Rename"
            disabled={!selected}
            onClick={() =>
              selected && setAsk({ kind: 'rename', value: selected.split('/').pop() ?? '' })
            }
          >
            <Glyph name="edit" size={13} />
          </button>
          <button
            type="button"
            className="rumi-mini-button"
            title="Move the selected item to the trash"
            aria-label="Remove"
            disabled={!selected}
            onClick={() => selected && setRemoving(selected)}
          >
            <Glyph name="trash" size={13} />
          </button>
        </div>
      ) : null}
      {ask ? (
        <form
          className="rumi-code-ask"
          onSubmit={(e) => {
            e.preventDefault();
            void run();
          }}
        >
          <input
            className="rumi-input w-full py-1 text-[12px]"
            // biome-ignore lint/a11y/noAutofocus: the field opens on a click and needs the keys at once
            autoFocus
            value={ask.value}
            placeholder={
              ask.kind === 'folder'
                ? 'Folder name'
                : ask.kind === 'file'
                  ? 'File name, for example src/new.ts'
                  : 'New name'
            }
            onChange={(e) => setAsk({ ...ask, value: e.target.value })}
            onKeyDown={(e) => e.key === 'Escape' && setAsk(null)}
            aria-label={ask.kind === 'rename' ? 'New name' : `Name of the new ${ask.kind}`}
            data-testid="code-ask"
          />
        </form>
      ) : null}
      {removing ? (
        <div className="rumi-code-ask text-[12px]">
          <p>
            Move <b>{removing}</b> to the trash of the repo?
          </p>
          <div className="mt-1 flex gap-1">
            <button
              type="button"
              className="rumi-mini-button"
              onClick={() => void remove(removing)}
            >
              Move to trash
            </button>
            <button type="button" className="rumi-mini-button" onClick={() => setRemoving(null)}>
              Cancel
            </button>
          </div>
        </div>
      ) : null}
      <Marks.Provider value={marks}>
        <ul className="min-h-0 flex-1 overflow-auto pb-3" aria-label="Files">
          <Folder repoId={repoId} path="" depth={0} version={version} />
        </ul>
      </Marks.Provider>
    </div>
  );
}
