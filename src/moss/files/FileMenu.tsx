/**
 * The menu of a file or a folder, and the field that renames it in place.
 * The tree, Blueprint and Orbit open the same menu (a right click, or the "⋯"
 * button of a row), so a file has the same actions everywhere.
 */

import { kernel } from '@engine';
import { type KeyboardEvent, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Wait } from '../../ui/fx/index.ts';
import {
  duplicatePath,
  movePath,
  newInPlace,
  removePaths,
  renameInPlace,
  renamePath,
} from './actions.ts';
import { FileIcon, type FileIconName } from './icons.tsx';
import { baseOf, folderOf, moveProblem, splitName } from './model.ts';
import { closeFileMenu, stopRename, useFileMenu, useSelection } from './store.ts';

interface Item {
  id: string;
  label: string;
  icon: FileIconName;
  keys?: string;
  danger?: boolean;
  run: () => void;
}

/** The folders of a repo, from its file list, for "Move to…". */
async function foldersOf(repoId: string): Promise<string[]> {
  const r = await kernel.call<{ paths: string[] }>('fs.files', { repoId, max: 20000 }, 30_000);
  const set = new Set<string>(['']);
  for (const p of r.paths) {
    let f = folderOf(p);
    while (f && !set.has(f)) {
      set.add(f);
      f = folderOf(f);
    }
  }
  return [...set].sort((a, b) => a.localeCompare(b));
}

export function FileMenuLayer() {
  const menu = useFileMenu((s) => s.menu);
  const renaming = useFileMenu((s) => s.renaming);
  return (
    <>
      {menu ? <Menu key={`${menu.repoId}:${menu.path}:${menu.x}:${menu.y}`} /> : null}
      {renaming ? <RenameField key={`${renaming.repoId}:${renaming.path}`} /> : null}
    </>
  );
}

function Menu() {
  const menu = useFileMenu((s) => s.menu);
  const many = useSelection((s) => s.paths);
  const selRepo = useSelection((s) => s.repoId);
  const ref = useRef<HTMLDivElement>(null);
  const [view, setView] = useState<'main' | 'move'>('main');
  const [folders, setFolders] = useState<string[] | null>(null);
  const [pos, setPos] = useState<{ x: number; y: number } | null>(null);

  // A menu on a file inside a selection of several files acts on all of them.
  const targets = useMemo(() => {
    if (!menu) return [];
    return menu.kind === 'file' &&
      selRepo === menu.repoId &&
      many.length > 1 &&
      many.includes(menu.path)
      ? many
      : [menu.path];
  }, [menu, many, selRepo]);

  useEffect(() => {
    if (view !== 'move' || !menu || folders) return;
    foldersOf(menu.repoId).then(setFolders, () => setFolders(['']));
  }, [view, menu, folders]);

  // Keep the menu inside the window.
  // biome-ignore lint/correctness/useExhaustiveDependencies: a new view or list changes the size of the menu
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el || !menu) return;
    const r = el.getBoundingClientRect();
    setPos({
      x: Math.max(8, Math.min(menu.x, window.innerWidth - r.width - 8)),
      y: Math.max(8, Math.min(menu.y, window.innerHeight - r.height - 8)),
    });
  }, [menu, view, folders]);

  useEffect(() => {
    const close = (e: Event) => {
      if (e.target instanceof Node && ref.current?.contains(e.target)) return;
      closeFileMenu();
    };
    window.addEventListener('pointerdown', close, true);
    window.addEventListener('blur', closeFileMenu);
    window.addEventListener('resize', closeFileMenu);
    return () => {
      window.removeEventListener('pointerdown', close, true);
      window.removeEventListener('blur', closeFileMenu);
      window.removeEventListener('resize', closeFileMenu);
    };
  }, []);

  // biome-ignore lint/correctness/useExhaustiveDependencies: a new view or list puts the focus on its first item
  useEffect(() => {
    ref.current?.querySelector<HTMLElement>('button')?.focus();
  }, [view, folders]);

  if (!menu) return null;
  const { repoId, path, kind } = menu;
  const here = kind === 'dir' ? path : folderOf(path);
  const several = targets.length > 1;
  const run = (fn: () => void) => () => {
    closeFileMenu();
    fn();
  };

  const items: Array<Item | '-'> =
    kind === 'dir'
      ? [
          {
            id: 'new-file',
            label: 'New File',
            icon: 'file-plus',
            run: run(() => void newInPlace(repoId, here, 'file')),
          },
          {
            id: 'new-folder',
            label: 'New Folder',
            icon: 'folder-plus',
            run: run(() => void newInPlace(repoId, here, 'folder')),
          },
          '-',
          {
            id: 'rename',
            label: 'Rename',
            icon: 'pencil',
            keys: 'F2',
            run: run(() => renameInPlace(repoId, path)),
          },
          {
            id: 'move',
            label: 'Move to…',
            icon: 'move',
            run: () => setView('move'),
          },
          '-',
          {
            id: 'delete',
            label: 'Delete',
            icon: 'trash',
            keys: '⌘⌫',
            danger: true,
            run: run(() => void removePaths(repoId, [path])),
          },
        ]
      : [
          {
            id: 'new-file',
            label: 'New File',
            icon: 'file-plus',
            run: run(() => void newInPlace(repoId, here, 'file')),
          },
          {
            id: 'new-folder',
            label: 'New Folder',
            icon: 'folder-plus',
            run: run(() => void newInPlace(repoId, here, 'folder')),
          },
          '-',
          ...(several
            ? []
            : [
                {
                  id: 'rename',
                  label: 'Rename',
                  icon: 'pencil' as const,
                  keys: 'F2',
                  run: run(() => renameInPlace(repoId, path)),
                },
              ]),
          {
            id: 'duplicate',
            label: several ? `Duplicate ${targets.length} Files` : 'Duplicate',
            icon: 'copy',
            keys: '⌘D',
            run: run(() => {
              for (const t of targets) void duplicatePath(repoId, t);
            }),
          },
          {
            id: 'move',
            label: several ? `Move ${targets.length} Files to…` : 'Move to…',
            icon: 'move',
            run: () => setView('move'),
          },
          '-',
          {
            id: 'delete',
            label: several ? `Delete ${targets.length} Files` : 'Delete',
            icon: 'trash',
            keys: '⌘⌫',
            danger: true,
            run: run(() => void removePaths(repoId, targets)),
          },
        ];

  const onKey = (e: KeyboardEvent) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      if (view === 'move') setView('main');
      else closeFileMenu();
      return;
    }
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
    e.preventDefault();
    const buttons = [...(ref.current?.querySelectorAll<HTMLElement>('button') ?? [])];
    const i = buttons.indexOf(document.activeElement as HTMLElement);
    const next = (i + (e.key === 'ArrowDown' ? 1 : buttons.length - 1)) % buttons.length;
    buttons[next]?.focus();
  };

  return (
    <div
      ref={ref}
      className="rfil-menu"
      role="menu"
      aria-label={`Actions for ${baseOf(path) || 'the top folder'}`}
      style={{
        left: pos?.x ?? menu.x,
        top: pos?.y ?? menu.y,
        visibility: pos ? 'visible' : 'hidden',
      }}
      onKeyDown={onKey}
      onContextMenu={(e) => e.preventDefault()}
      data-testid="file-menu"
    >
      {view === 'main' ? (
        <>
          <p className="rfil-menu-head">{several ? `${targets.length} files` : baseOf(path)}</p>
          {items.map((it, i) =>
            it === '-' ? (
              // biome-ignore lint/suspicious/noArrayIndexKey: a divider has no other identity
              <hr key={`d${i}`} />
            ) : (
              <button
                key={it.id}
                type="button"
                role="menuitem"
                className={it.danger ? 'is-danger' : ''}
                onClick={it.run}
                data-testid={`file-menu-${it.id}`}
              >
                <FileIcon name={it.icon} size={15} />
                <span>{it.label}</span>
                {it.keys ? <kbd>{it.keys}</kbd> : null}
              </button>
            ),
          )}
        </>
      ) : (
        <>
          <button
            type="button"
            role="menuitem"
            className="rfil-menu-back"
            onClick={() => setView('main')}
          >
            <span aria-hidden>‹</span>
            <span>Move to</span>
          </button>
          <div className="rfil-menu-scroll">
            {(folders ?? []).map((f) => {
              const problem = targets.map((t) => moveProblem(t, f)).find(Boolean);
              return (
                <button
                  key={f || '/'}
                  type="button"
                  role="menuitem"
                  disabled={Boolean(problem)}
                  title={problem ?? undefined}
                  onClick={() => {
                    closeFileMenu();
                    for (const t of targets) void movePath(repoId, t, f);
                  }}
                >
                  <FileIcon name="folder" size={15} />
                  <span>{f || 'Top folder'}</span>
                </button>
              );
            })}
            {folders === null ? (
              <p className="rfil-menu-note">
                <Wait activity="reading">Reading the folders…</Wait>
              </p>
            ) : null}
          </div>
        </>
      )}
    </div>
  );
}

/** The name of a row, as a field on top of it. Return keeps the name, Escape leaves it. */
function RenameField() {
  const r = useFileMenu((s) => s.renaming);
  const ref = useRef<HTMLInputElement>(null);
  const done = useRef(false);
  const name = r ? baseOf(r.path) : '';

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.focus();
    // The stem is selected, so a new extension stays.
    el.setSelectionRange(0, splitName(el.value).stem.length);
  }, []);

  if (!r) return null;
  const finish = (keep: boolean) => {
    if (done.current) return;
    done.current = true;
    const value = ref.current?.value ?? name;
    stopRename();
    if (keep && value.trim() !== name) void renamePath(r.repoId, r.path, value);
  };
  const rect = r.rect;
  return (
    <input
      ref={ref}
      className="rfil-rename"
      aria-label={`New name for ${name}`}
      defaultValue={name}
      style={
        rect
          ? {
              left: Math.max(4, rect.left),
              top: rect.top + rect.height / 2 - 13,
              width: Math.max(160, rect.width),
            }
          : { left: '50%', top: '40%', width: 240, marginLeft: -120 }
      }
      onKeyDown={(e) => {
        e.stopPropagation();
        if (e.key === 'Enter') finish(true);
        else if (e.key === 'Escape') finish(false);
      }}
      onBlur={() => finish(true)}
      data-testid="file-rename"
    />
  );
}
