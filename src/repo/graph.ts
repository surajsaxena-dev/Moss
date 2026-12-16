/** The file graph of a repo: the data from the kernel (`fs.graph`), with a short cache. */
import { kernel } from '@engine';

export type EdgeKind = 'import' | 'include' | 'symbol' | 'asset' | 'link';

export interface GraphNode {
  path: string;
  lang: string;
  size: number;
}

export interface GraphEdge {
  from: string;
  to: string;
  kind: EdgeKind;
  /** Why the link exists, for links that are not an import line: COPY, ADD, build, volume, env_file, value, src, href, srcset, url. */
  via?: string;
}

export interface RepoGraph {
  nodes: GraphNode[];
  edges: GraphEdge[];
  scanned: number;
  truncated: boolean;
}

const cache = new Map<string, { at: number; graph: Promise<RepoGraph> }>();

// A lock or the end of the session drops the copies in the page.
// A drop of the link keeps the cache (you can read meanwhile). A new link drops it: events were missed.
kernel.onState((s) => {
  if (s === 'online' || s === 'closed') cache.clear();
});

/** Forget the graph of a repo: the next read asks the kernel again. */
export function invalidateGraph(repoId: string): void {
  cache.delete(repoId);
}

export function loadGraph(repoId: string): Promise<RepoGraph> {
  const hit = cache.get(repoId);
  if (hit && Date.now() - hit.at < 2 * 60 * 1000) return hit.graph;
  const graph = kernel.call<RepoGraph>('fs.graph', { repoId }, 70_000);
  cache.set(repoId, { at: Date.now(), graph });
  graph.catch(() => cache.delete(repoId));
  return graph;
}

const mentions = new Map<string, { at: number; paths: Promise<string[]> }>();

kernel.onState((s) => {
  if (s === 'online' || s === 'closed') mentions.clear();
});

kernel.onEvent((e) => {
  if (e.event === 'fs.changed' || e.event === 'git.changed') mentions.clear();
});

/**
 * The files that name a file in their text (`fs.mentions`), for a file that no
 * import links to: an image, a data file, a Dockerfile. Short cache.
 */
export function loadMentions(repoId: string, path: string): Promise<string[]> {
  const key = `${repoId}:${path}`;
  const hit = mentions.get(key);
  if (hit && Date.now() - hit.at < 60_000) return hit.paths;
  const paths = kernel
    .call<{ hits: Array<{ path: string }> }>('fs.mentions', { repoId, path }, 40_000)
    .then((r) => [...new Set(r.hits.map((h) => h.path))]);
  mentions.set(key, { at: Date.now(), paths });
  paths.catch(() => mentions.delete(key));
  return paths;
}
