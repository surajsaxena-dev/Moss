/**
 * The auth of a request: its own Authorization header, the `auth` of its
 * version (version.pulse) or of its collection (collection.pulse), or none.
 * A nearer one wins: the request, then the version, then the collection.
 */
import { parseVersionMeta, versionOf } from '../collections.ts';
import type { RequestDoc } from '../format.ts';
import { useRequests } from '../sets.ts';

export interface AuthSource {
  from: 'own' | 'version' | 'collection' | 'none';
  /** The value of the header ("Bearer {{secret:shop.token}}"), or null. */
  value: string | null;
  /** The words of its chip: "Bearer", "from v2", "none". */
  label: string;
  /** The file that holds an inherited auth. */
  file: string | null;
}

/** Where the auth of a request comes from: its own header, its version, its collection, or none. */
export function authOf(doc: RequestDoc, path: string, repoId: string): AuthSource {
  const own = doc.headers.find((h) => h.name.toLowerCase() === 'authorization');
  if (own)
    return { from: 'own', value: own.value, label: own.value.split(' ')[0] ?? 'own', file: null };
  const repo = useRequests.getState().repos[repoId];
  const at = repo ? versionOf(repo.collections, path) : null;
  if (at) {
    const v = parseVersionMeta(
      repo?.metaTexts.get(`${at.version.dir}/version.pulse`) ?? '',
    ).values.get('auth');
    if (v)
      return {
        from: 'version',
        value: v,
        label: `from ${at.version.name}`,
        file: `${at.version.dir}/version.pulse`,
      };
    const cf = `${at.collection.dir}/collection.pulse`;
    const c = repo?.metaTexts.get(cf);
    const cv = c ? /^\s*auth\s*=\s*(.+)$/m.exec(c)?.[1]?.trim() : undefined;
    if (cv) return { from: 'collection', value: cv, label: `from ${at.collection.name}`, file: cf };
  }
  return { from: 'none', value: null, label: 'none', file: null };
}
