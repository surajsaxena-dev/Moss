/**
 * The rail of the room of Pulse: the collections of the repo, each with its
 * versions as pills (the dot marks the current one), the loose sets, and
 * "Paste a cURL". A click on a collection opens its current version; a
 * click on a pill opens that version; "+" makes a new version (NewVersion).
 * The "+" of the head makes a new collection (NewCollection), also from a
 * loose set.
 */
import { useState } from 'react';
import type { Collection, Version } from '../collections.ts';
import { usePulseUi } from '../front.ts';
import type { RepoRequests } from '../sets.ts';
import { Ico } from './icons.tsx';
import { NewCollection } from './NewCollection.tsx';
import { NewVersion } from './NewVersion.tsx';

/** Open a set (a version or a loose set) in the room. */
export function openSet(dir: string): void {
  usePulseUi.setState({ roomSet: dir, roomPage: 'sets', roomOpen: null });
}

/** The version of a set folder, and its collection, or nulls for a loose set. */
export function versionAt(
  repo: RepoRequests | null,
  dir: string | null,
): { collection: Collection | null; version: Version | null } {
  for (const c of repo?.collections ?? []) {
    const v = c.versions.find((x) => x.dir === dir);
    if (v) return { collection: c, version: v };
  }
  return { collection: null, version: null };
}

/** The current version of a collection: the one marked current, else the newest. */
export function currentOf(c: Collection): Version | null {
  return (
    c.versions.find((v) => v.status === 'current') ?? c.versions[c.versions.length - 1] ?? null
  );
}

export function Rail({ repoId, repo }: { repoId: string; repo: RepoRequests }) {
  const setDir = usePulseUi((s) => s.roomSet);
  const [adding, setAdding] = useState<{ dir: string; at: DOMRect } | null>(null);
  const [making, setMaking] = useState<DOMRect | null>(null);
  const { collection: here } = versionAt(repo, setDir);
  const loose = repo.looseSets.find((s) => s.dir === setDir && s.dir !== '') ?? null;
  return (
    <aside className="pr-rail" aria-label="Collections" data-testid="pulse-rail">
      <div className="pr-rail-h">
        <span className="pr-cap">
          <b>Collections</b>
        </span>
        <button
          type="button"
          className="pr-btn is-ghost is-sm is-icon"
          aria-label="New collection"
          title="New collection"
          onClick={(e) => setMaking(e.currentTarget.getBoundingClientRect())}
          data-testid="pulse-newcoll"
        >
          <Ico name="plus" size={12} />
        </button>
      </div>
      {repo.collections.length === 0 ? (
        <div className="pr-rail-none">
          <p className="pr-empty">
            A collection keeps the versions of an API side by side: v1, v2, each a folder.
          </p>
          <button
            type="button"
            className="pr-btn is-sm"
            onClick={(e) => setMaking(e.currentTarget.getBoundingClientRect())}
            data-testid="pulse-make-collection"
          >
            <Ico name="spool" size={12} />
            {loose ? `Make ${loose.dir} a collection` : 'Make a collection'}
          </button>
        </div>
      ) : null}
      {repo.collections.map((c) => {
        const on = here?.dir === c.dir;
        const shown = on ? versionAt(repo, setDir).version : currentOf(c);
        return (
          <div key={c.dir} className={`pr-coll ${on ? 'is-on' : ''}`}>
            <button
              type="button"
              className="pr-coll-h"
              aria-current={on ? 'true' : undefined}
              onClick={() => {
                const v = currentOf(c);
                if (v) openSet(v.dir);
              }}
              data-testid={`pulse-coll-${c.name}`}
            >
              <Ico name="spool" size={15} />
              <span className="pr-nm">{c.name}</span>
              <span className="pr-n">{shown?.requests.length ?? 0}</span>
            </button>
            <fieldset className="pr-pills" aria-label={`Versions of ${c.name}`}>
              {c.versions.map((v) => (
                <button
                  key={v.dir}
                  type="button"
                  className="pr-pill"
                  aria-pressed={setDir === v.dir}
                  title={`${v.name}, ${v.status === 'current' ? 'the current version' : 'a previous version'}`}
                  onClick={() => openSet(v.dir)}
                  data-testid={`pulse-ver-${c.name}-${v.name}`}
                >
                  {v.status === 'current' ? <i className="pr-cur" aria-hidden /> : null}
                  {v.name}
                </button>
              ))}
              {on ? (
                <button
                  type="button"
                  className="pr-pill is-add"
                  aria-label="New version"
                  title="New version"
                  onClick={(e) =>
                    setAdding({ dir: c.dir, at: e.currentTarget.getBoundingClientRect() })
                  }
                  data-testid={`pulse-newver-${c.name}`}
                >
                  +
                </button>
              ) : null}
            </fieldset>
          </div>
        );
      })}
      {repo.looseSets.length > 0 ? (
        <>
          <div className="pr-cap pr-rail-sub">
            <b>Loose sets</b>
          </div>
          {repo.looseSets.map((s) => (
            <div key={s.dir} className={`pr-coll ${setDir === s.dir ? 'is-on' : ''}`}>
              <button
                type="button"
                className="pr-coll-h"
                aria-current={setDir === s.dir ? 'true' : undefined}
                onClick={() => openSet(s.dir)}
                data-testid={`pulse-set-${s.name}`}
              >
                <Ico name="folder" size={15} />
                <span className="pr-nm">{s.dir || 'the root'}</span>
                <span className="pr-n">{s.files.length}</span>
              </button>
            </div>
          ))}
        </>
      ) : null}
      <div className="pr-rail-foot">
        <button
          type="button"
          className="pr-btn is-sm"
          onClick={() => usePulseUi.setState({ curl: true })}
          data-testid="pulse-paste-curl"
        >
          <Ico name="copy" size={12} />
          Paste a cURL
        </button>
      </div>
      {making ? (
        <NewCollection
          repoId={repoId}
          repo={repo}
          from={loose?.dir ?? null}
          at={making}
          onClose={() => setMaking(null)}
        />
      ) : null}
      {adding ? (
        <NewVersion
          repoId={repoId}
          collection={repo.collections.find((c) => c.dir === adding.dir) ?? null}
          at={adding.at}
          onClose={() => setAdding(null)}
        />
      ) : null}
    </aside>
  );
}
