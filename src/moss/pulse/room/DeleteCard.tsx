/**
 * "Delete this set": a small card beside its button. It says how many
 * requests go, and for a version it can take the whole collection. The
 * files go to the trash of the repo, and the toast has "Undo".
 */
import { useLayoutEffect, useRef } from 'react';
import { isInside } from '../../files/model.ts';
import { useDialogFocus } from '../../focus.ts';
import type { RepoRequests } from '../sets.ts';
import { InRoom } from './InRoom.tsx';
import { deleteFolder } from './manage.ts';
import { versionAt } from './Rail.tsx';

const count = (n: number) => `${n} ${n === 1 ? 'request' : 'requests'}`;

export function DeleteCard({
  repoId,
  repo,
  dir,
  at,
  onClose,
}: {
  repoId: string;
  repo: RepoRequests;
  dir: string;
  at: DOMRect;
  onClose(): void;
}) {
  const card = useRef<HTMLDivElement | null>(null);
  const first = useRef<HTMLButtonElement | null>(null);
  useDialogFocus(card, first);
  useLayoutEffect(() => {
    const el = card.current;
    const host = el?.offsetParent as HTMLElement | null;
    if (!el || !host) return;
    const box = host.getBoundingClientRect();
    el.style.left = `${Math.max(12, Math.min(at.right - box.left - el.offsetWidth, box.width - el.offsetWidth - 12))}px`;
    el.style.top = `${at.bottom - box.top + 8}px`;
  }, [at]);
  const { collection, version } = versionAt(repo, dir);
  const files = version
    ? repo.paths.filter((p) => isInside(p, dir))
    : (repo.looseSets.find((s) => s.dir === dir)?.files ?? []);
  const whole = collection ? repo.paths.filter((p) => isInside(p, collection.dir)) : [];
  const name = version ? `${collection?.name} ${version.name}` : dir || 'the root';
  const many = version ? version.requests.length : files.length;
  const go = (folder: string, mine: readonly string[]) => {
    onClose();
    void deleteFolder(repoId, folder, mine);
  };
  return (
    <InRoom>
      <button type="button" className="pr-dim is-clear" aria-label="Close" onClick={onClose} />
      <div
        ref={card}
        className="pr-float pr-glass is-part"
        role="dialog"
        aria-label={`Delete ${name}`}
        onKeyDown={(e) => {
          if (e.key !== 'Escape') return;
          e.preventDefault();
          e.stopPropagation();
          onClose();
        }}
        data-testid="pulse-delete-card"
      >
        <div className="pr-fh">Delete {name}?</div>
        <p className="pr-note" style={{ marginTop: 0 }}>
          {count(many)} {many === 1 ? 'goes' : 'go'} to the trash of the project. Undo brings{' '}
          {many === 1 ? 'it' : 'them'} back.
        </p>
        <div className="pr-btns">
          <button ref={first} type="button" className="pr-btn is-ghost" onClick={onClose}>
            Cancel
          </button>
          {collection && collection.versions.length > 1 ? (
            <button
              type="button"
              className="pr-btn is-bad"
              onClick={() => go(collection.dir, whole)}
              data-testid="pulse-delete-collection"
            >
              All {collection.versions.length} versions
            </button>
          ) : null}
          <button
            type="button"
            className="pr-btn is-bad"
            onClick={() =>
              // The last version takes its collection with it: an empty one shows nowhere.
              collection && collection.versions.length === 1
                ? go(collection.dir, whole)
                : go(dir, files)
            }
            data-testid="pulse-delete-go"
          >
            Delete {version ? version.name : count(many)}
          </button>
        </div>
      </div>
    </InRoom>
  );
}
