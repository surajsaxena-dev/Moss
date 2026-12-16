/**
 * File access for Moss: the folders of a repo (the `fs.list` syscall, with a
 * short cache) and the repo path of a link in a file.
 *
 * An app has no session cookie of the desktop, so it cannot use the
 * `/files/<token>` addresses of the desktop. Moss reads each file through a
 * syscall (`fs.read`).
 */
import { kernel } from '@engine';

export interface DirEntry {
  name: string;
  type: 'file' | 'dir' | 'link' | 'other';
  size: number;
}

export interface Listing {
  path: string;
  entries: DirEntry[];
  hidden: number;
  truncated: boolean;
}

const listings = new Map<string, Promise<Listing>>();

// A lock or the end of a session ends the copies of the page.
// A drop of the link keeps the listings (you can read meanwhile). A new link drops them: events were missed.
kernel.onState((s) => {
  if (s === 'online' || s === 'closed') listings.clear();
});

kernel.onEvent((e) => {
  if (e.event.startsWith('repo.')) listings.clear();
  else if (e.event === 'fs.changed' || e.event === 'git.changed') {
    // Files of the repo changed: its folders load again.
    const repoId = (e.data as { repoId?: string }).repoId;
    for (const key of [...listings.keys()]) if (key.startsWith(`${repoId}:`)) listings.delete(key);
  }
});

export function listDir(repoId: string, path: string): Promise<Listing> {
  const key = `${repoId}:${path}`;
  let entry = listings.get(key);
  if (!entry) {
    entry = kernel.call<Listing>('fs.list', { repoId, path, limit: 5000 });
    listings.set(key, entry);
    entry.catch(() => listings.delete(key));
  }
  return entry;
}

/** Resolve a link of a file ("../img/a.png", "/docs/b.md") to a repo path, or null for a URL. */
export function resolveLink(from: string, href: string): string | null {
  if (!href || /^(https?:|mailto:|tel:|data:|#|\/\/)/i.test(href)) return null;
  const clean = (href.split(/[?#]/)[0] ?? '').trim();
  if (!clean) return null;
  const base = clean.startsWith('/') ? [] : from.split('/').slice(0, -1);
  for (const part of clean.replace(/^\/+/, '').split('/')) {
    if (part === '' || part === '.') continue;
    if (part === '..') base.pop();
    else base.push(decodePart(part));
  }
  return base.join('/');
}

/** "%20" gives a space. A bad escape ("100%.md") stays as it is. */
function decodePart(part: string): string {
  try {
    return decodeURIComponent(part);
  } catch {
    return part;
  }
}
