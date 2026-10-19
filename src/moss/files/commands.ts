/**
 * The commands of the palette for the file actions. They act on the selected
 * files of the tree, or on the file in front when nothing is selected.
 */
import type { Command } from '../Palette.tsx';
import { useCode } from '../store.ts';
import { duplicatePath, newInPlace, removePaths, renameInPlace } from './actions.ts';
import { folderOf } from './model.ts';
import { openFileMenu, useSelection } from './store.ts';

/** The files that a command acts on: the selection of this repo, else the file in front. */
function targets(repoId: string): string[] {
  const sel = useSelection.getState();
  if (sel.repoId === repoId && sel.paths.length > 0) return sel.paths;
  const s = useCode.getState();
  const front = s.tabs.find((t) => t.id === s.groupActive[s.focus] && t.repoId === repoId);
  return front ? [front.path] : s.selected ? [s.selected] : [];
}

export function fileCommands(repoId: string | null): Command[] {
  if (!repoId) return [];
  const folder = () => {
    const [first] = targets(repoId);
    return first ? folderOf(first) : '';
  };
  return [
    {
      id: 'files-new-file',
      title: 'Files: New File',
      run: () => void newInPlace(repoId, folder(), 'file'),
    },
    {
      id: 'files-new-folder',
      title: 'Files: New Folder',
      run: () => void newInPlace(repoId, folder(), 'folder'),
    },
    {
      id: 'files-rename',
      title: 'Files: Rename',
      run: () => {
        const [first] = targets(repoId);
        if (first) renameInPlace(repoId, first);
      },
    },
    {
      id: 'files-duplicate',
      title: 'Files: Duplicate',
      run: () => {
        for (const p of targets(repoId)) void duplicatePath(repoId, p);
      },
    },
    {
      id: 'files-move',
      title: 'Files: Move to Another Folder…',
      run: () => {
        const [first] = targets(repoId);
        if (first)
          openFileMenu({
            repoId,
            path: first,
            kind: 'file',
            x: Math.round(window.innerWidth / 2 - 110),
            y: Math.round(window.innerHeight / 3),
          });
      },
    },
    {
      id: 'files-delete',
      title: 'Files: Delete',
      run: () => void removePaths(repoId, targets(repoId)),
    },
  ];
}
