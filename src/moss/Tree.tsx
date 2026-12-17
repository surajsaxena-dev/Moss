/**
 * The file tree of Moss, with new file, new folder, rename, move,
 * duplicate and delete (moss/files). Each change goes through the kernel
 * (the consent "write"); a removed file goes to the trash of the repo in the
 * Rumi home, and a toast offers Undo.
 *
 * - ⌘-click and ⇧-click select several files (the selection store).
 * - A right click, or the "⋯" button of a row, opens the menu of the file.
 * - A row drags onto a folder to move it. Files from Finder drop on a folder
 *   (or on a file, for its folder) and upload there.
 *
 * With marks (Constellation), a row shows how it links to the file in
 * front: "uses" for a file that it uses, "used by" for a file that uses it.
 */

import { kernel } from '@engine';
import {
  createContext,
  type DragEvent,
  type KeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  useCallback,
  useContext,
  useEffect,
  useState,
} from 'react';
import { type DirEntry, listDir } from '../files/access.ts';
import { Wait } from '../ui/fx/index.ts';
import { openFile } from './docs.ts';
import {
  duplicatePath,
  movePath,
  newInPlace,
  removePaths,
  renameInPlace,
} from './files/actions.ts';
import { DropVeil } from './files/DropViews.tsx';
import { useFileDrop } from './files/drop.ts';
import { FileIcon } from './files/icons.tsx';
import { baseOf, folderOf } from './files/model.ts';
import {
  modeOf,
  noteListing,
  openFileMenu,
  selectPath,
  useFx,
  useSelection,
} from './files/store.ts';
import { FolderPaper, Paper } from './Paper.tsx';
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

/** The folder that files from Finder would land in now, or null. */
const DropAt = createContext<string | null>(null);

const MIME = 'application/x-moss-paths';
const NONE: string[] = [];

/** The rows that a drag carries: the selection when the row is in it, else the row. */
function startDrag(e: DragEvent, repoId: string, path: string): void {
  const sel = useSelection.getState();
  const paths = sel.repoId === repoId && sel.paths.includes(path) ? sel.paths : [path];
  e.dataTransfer.setData(MIME, JSON.stringify({ repoId, paths }));
  e.dataTransfer.effectAllowed = 'move';
}

function readDrag(e: DragEvent): { repoId: string; paths: string[] } | null {
  if (![...e.dataTransfer.types].includes(MIME)) return null;
  try {
    const v = JSON.parse(e.dataTransfer.getData(MIME)) as { repoId: string; paths: string[] };
    return Array.isArray(v.paths) ? v : null;
  } catch {
    return null;
  }
}

const hasDrag = (e: DragEvent) => [...e.dataTransfer.types].includes(MIME);

function Folder({
  repoId,
  path,
  depth,
  version,
  writable,
}: {
  repoId: string;
  path: string;
  depth: number;
  version: number;
  writable: boolean;
}) {
  const [entries, setEntries] = useState<DirEntry[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [dragOver, setDragOver] = useState<string | null>(null);
  const expanded = useCode((s) => s.expanded);
  const selected = useCode((s) => s.selected);
  const active = useCode((s) => s.active);
  const marks = useContext(Marks);
  const dropAt = useContext(DropAt);
  const picked = useSelection((s) => (s.repoId === repoId ? s.paths : NONE));
  const fresh = useFx((s) => s.fresh);

  // biome-ignore lint/correctness/useExhaustiveDependencies: a new version lists the folder again
  useEffect(() => {
    let live = true;
    listDir(repoId, path).then(
      (l) => {
        if (!live) return;
        noteListing(repoId, path, l.entries);
        setEntries(l.entries);
      },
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
        <Wait activity="reading">Loading…</Wait>
      </li>
    );
  const many = picked.length > 1;
  const keys = (e: KeyboardEvent<HTMLElement>, child: string) => {
    if (!writable) return;
    const group = picked.includes(child) ? picked : [child];
    if (e.key === 'F2') {
      e.preventDefault();
      renameInPlace(repoId, child);
    } else if (e.key === 'Delete' || (e.metaKey && e.key === 'Backspace')) {
      e.preventDefault();
      void removePaths(repoId, group);
    } else if (e.metaKey && e.key.toLowerCase() === 'd') {
      e.preventDefault();
      for (const p of group) void duplicatePath(repoId, p);
    }
  };
  const menu = (e: ReactMouseEvent, child: string, kind: 'file' | 'dir') => {
    if (!writable) return;
    e.preventDefault();
    if (kind === 'file' && !picked.includes(child)) selectPath(repoId, child, 'one');
    openFileMenu({ repoId, path: child, kind, x: e.clientX, y: e.clientY });
  };
  const more = (child: string, kind: 'file' | 'dir') =>
    writable ? (
      <button
        type="button"
        className="rfil-more"
        aria-label={`More actions for ${baseOf(child)}`}
        onClick={(e) => {
          e.stopPropagation();
          const r = e.currentTarget.getBoundingClientRect();
          openFileMenu({ repoId, path: child, kind, x: r.left, y: r.bottom + 2 });
        }}
      >
        <FileIcon name="more" size={14} />
      </button>
    ) : null;
  return (
    <>
      {entries.map((e) => {
        const child = path ? `${path}/${e.name}` : e.name;
        const key = `${repoId}:${child}`;
        const isFresh = fresh[child] !== undefined;
        if (e.type === 'dir') {
          const open = Boolean(expanded[key]);
          return (
            <li key={child}>
              <button
                type="button"
                className={`rumi-ftree-row ${selected === child ? 'is-selected' : ''} ${isFresh ? 'is-fresh' : ''} ${dragOver === child || dropAt === child ? 'is-drop' : ''}`}
                style={{ paddingLeft: depth * 12 + 8 }}
                aria-expanded={open}
                draggable={writable}
                data-fpath={child}
                data-dropfolder={child}
                onDragStart={(ev) => startDrag(ev, repoId, child)}
                onDragOver={(ev) => {
                  if (!hasDrag(ev)) return;
                  ev.preventDefault();
                  setDragOver(child);
                }}
                onDragLeave={() => setDragOver((v) => (v === child ? null : v))}
                onDrop={(ev) => {
                  const m = readDrag(ev);
                  if (!m) return;
                  ev.preventDefault();
                  ev.stopPropagation();
                  setDragOver(null);
                  for (const p of m.paths) void movePath(repoId, p, child);
                }}
                onContextMenu={(ev) => menu(ev, child, 'dir')}
                onKeyDown={(ev) => keys(ev, child)}
                onClick={() => {
                  selectPath(repoId, child, 'one');
                  useCode.setState((s) => ({
                    expanded: { ...s.expanded, [key]: !s.expanded[key] },
                  }));
                }}
                data-testid={`code-dir-${child}`}
              >
                <span className={`rumi-moss-twisty ${open ? 'is-open' : ''}`} aria-hidden />
                <FolderPaper name={e.name} open={open} />
                <span className="truncate">{e.name}</span>
                {folderMark(marks, child) ? (
                  <span className="rumi-link-mark is-folder">{folderMark(marks, child)}</span>
                ) : null}
                {more(child, 'dir')}
              </button>
              {open ? (
                <ul>
                  <Folder
                    repoId={repoId}
                    path={child}
                    depth={depth + 1}
                    version={version}
                    writable={writable}
                  />
                </ul>
              ) : null}
            </li>
          );
        }
        const current = active === tabId(repoId, child);
        const isPicked = picked.includes(child);
        return (
          <li key={child}>
            <button
              type="button"
              className={`rumi-ftree-row ${current ? 'is-current' : ''} ${selected === child ? 'is-selected' : ''} ${isPicked ? 'is-picked' : ''} ${many ? 'is-many' : ''} ${isFresh ? 'is-fresh' : ''}`}
              style={{ paddingLeft: depth * 12 + 22 }}
              draggable={writable}
              data-fpath={child}
              data-dropfolder={path}
              onDragStart={(ev) => startDrag(ev, repoId, child)}
              onContextMenu={(ev) => menu(ev, child, 'file')}
              onKeyDown={(ev) => keys(ev, child)}
              onClick={(ev) => {
                const mode = modeOf(ev);
                selectPath(repoId, child, mode);
                if (mode === 'one') void openFile(repoId, child);
              }}
              aria-current={current}
              aria-pressed={isPicked && many ? true : undefined}
              data-testid={`code-file-${child}`}
            >
              <Paper name={e.name} />
              <span className="truncate">{e.name}</span>
              <MarkText mark={marks?.get(child)} />
              <span className="rfil-check" aria-hidden>
                <FileIcon name="check" size={10} />
              </span>
              {more(child, 'file')}
            </button>
          </li>
        );
      })}
    </>
  );
}

/** The folder that a new file goes to: the selected folder, or the folder of the selected file. */
function folderFor(repoId: string, path: string | null): string {
  if (!path) return '';
  if (useCode.getState().expanded[`${repoId}:${path}`] !== undefined) return path;
  return folderOf(path);
}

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
  const picked = useSelection((s) => (s.repoId === repoId ? s.paths : NONE));
  const group = selected && picked.includes(selected) ? picked : selected ? [selected] : [];

  // Files from Finder go to the folder of the row under the pointer.
  const target = useCallback((e: DragEvent) => {
    const row = (e.target as HTMLElement).closest<HTMLElement>('[data-dropfolder]');
    const folder = row?.dataset.dropfolder ?? '';
    return { folder, note: 'Release to add them' };
  }, []);
  const drop = useFileDrop(repoId, target);

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {writable ? (
        <div className="rumi-code-tree-tools">
          <button
            type="button"
            className="rumi-mini-button"
            title="New file"
            aria-label="New file"
            onClick={() => void newInPlace(repoId, folderFor(repoId, selected), 'file')}
            data-testid="code-new-file"
          >
            <FileIcon name="file-plus" size={14} />
          </button>
          <button
            type="button"
            className="rumi-mini-button"
            title="New folder"
            aria-label="New folder"
            onClick={() => void newInPlace(repoId, folderFor(repoId, selected), 'folder')}
          >
            <FileIcon name="folder-plus" size={14} />
          </button>
          <button
            type="button"
            className="rumi-mini-button"
            title="Rename the selected item (F2)"
            aria-label="Rename"
            disabled={!selected || group.length > 1}
            onClick={() => selected && renameInPlace(repoId, selected)}
          >
            <FileIcon name="pencil" size={14} />
          </button>
          <button
            type="button"
            className="rumi-mini-button"
            title="Duplicate the selected items"
            aria-label="Duplicate"
            disabled={group.length === 0}
            onClick={() => {
              for (const p of group) void duplicatePath(repoId, p);
            }}
          >
            <FileIcon name="copy" size={14} />
          </button>
          <button
            type="button"
            className="rumi-mini-button"
            title="Delete the selected items. Undo brings them back."
            aria-label="Delete"
            disabled={group.length === 0}
            onClick={() => void removePaths(repoId, group)}
          >
            <FileIcon name="trash" size={14} />
          </button>
        </div>
      ) : null}
      <DropAt.Provider value={drop.over?.folder ?? null}>
        <Marks.Provider value={marks}>
          {/* biome-ignore lint/a11y/noStaticElementInteractions: the area takes files from Finder and rows of the tree */}
          <div
            className="rfil-tree-drop"
            {...drop.props}
            onDragOver={(e) => {
              if (hasDrag(e)) e.preventDefault();
              else drop.props.onDragOver(e);
            }}
            onDrop={(e) => {
              const m = readDrag(e);
              if (!m) return drop.props.onDrop(e);
              e.preventDefault();
              for (const p of m.paths) void movePath(repoId, p, '');
            }}
          >
            <ul className="min-h-0 flex-1 overflow-auto pb-3" aria-label="Files">
              <Folder repoId={repoId} path="" depth={0} version={version} writable={writable} />
            </ul>
            {drop.over ? (
              <DropVeil folder={drop.over.folder} note={drop.over.note} count={drop.over.count} />
            ) : null}
          </div>
        </Marks.Provider>
      </DropAt.Provider>
    </div>
  );
}
