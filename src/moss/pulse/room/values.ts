/**
 * The values of a request in the room, with where each one comes from: a
 * script of this run, version.pulse, or the nearest file of the place in
 * front. The address of the capsule and the Query card show them.
 */
import { useEffect, useMemo, useState } from 'react';
import { parseVersionMeta, type ResolvedValue, resolveValues, versionOf } from '../collections.ts';
import { valuesFor } from '../repo.ts';
import { usePulse } from '../run.ts';
import { useRunValues } from '../scripts.ts';
import { useRequests } from '../sets.ts';

export interface Resolved {
  values: Map<string, string>;
  sources: Map<string, ResolvedValue>;
  /** The place in front is live (`live = true` in its file). */
  live: boolean;
  place: string | null;
  placeFile: string | null;
  versionFile: string | null;
}

export function useResolved(repoId: string, path: string | null): Resolved {
  const place = usePulse((s) => s.place[repoId] ?? null);
  const run = useRunValues((s) => s.byRepo[repoId]);
  const repo = useRequests((s) => s.repos[repoId] ?? null);
  const [placeValues, setPlaceValues] = useState<{
    values: Map<string, string>;
    file: string | null;
  }>({
    values: new Map(),
    file: null,
  });
  // repo.at: the files of the repo changed, so a values file may have changed too.
  // biome-ignore lint/correctness/useExhaustiveDependencies: repo.at is the trigger
  useEffect(() => {
    if (!path) return;
    let live = true;
    void valuesFor(repoId, path, place).then(
      (v) => live && setPlaceValues({ values: v.values, file: v.files[0] ?? null }),
      () => live && setPlaceValues({ values: new Map(), file: null }),
    );
    return () => {
      live = false;
    };
  }, [repoId, path, place, repo?.at]);
  return useMemo(() => {
    const at = path && repo ? versionOf(repo.collections, path) : null;
    const versionFile = at ? `${at.version.dir}/version.pulse` : null;
    const versionValues = versionFile
      ? parseVersionMeta(repo?.metaTexts.get(versionFile) ?? '').values
      : undefined;
    const sources = resolveValues({
      run: run ? new Map(Object.entries(run)) : undefined,
      version: versionValues,
      place: placeValues.values,
      placeFile: placeValues.file,
      versionFile,
    });
    const values = new Map([...sources].map(([k, v]) => [k, v.value]));
    return {
      values,
      sources,
      live: placeValues.values.get('live')?.trim().toLowerCase() === 'true',
      place,
      placeFile: placeValues.file,
      versionFile,
    };
  }, [path, repo, run, placeValues, place]);
}
