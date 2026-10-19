/**
 * Files from Finder drop on Blueprint too. They go to the folder of the file
 * that Blueprint shows, and the frame says so before you let go.
 */
import { type ReactNode, useCallback } from 'react';
import { DropVeil } from '../files/DropViews.tsx';
import { useFileDrop } from '../files/drop.ts';
import { baseOf, dropFolder } from '../files/model.ts';

export function BlueprintDrop({
  repoId,
  path,
  children,
}: {
  repoId: string;
  /** The file that Blueprint shows. */
  path: string | null;
  children: ReactNode;
}) {
  const target = useCallback(
    () => ({
      folder: dropFolder(path),
      note: path ? `next to ${baseOf(path)}` : 'the top folder of the repo',
    }),
    [path],
  );
  const drop = useFileDrop(repoId, target);
  return (
    <div className="rbp-drop" {...drop.props}>
      {children}
      {drop.over ? (
        <DropVeil folder={drop.over.folder} note={drop.over.note} count={drop.over.count} />
      ) : null}
    </div>
  );
}
