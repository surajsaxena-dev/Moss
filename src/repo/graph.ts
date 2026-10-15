/** The file graph of a repo: the data from the kernel (`fs.graph`), with a short cache. */
import { kernel } from '@rumi/app-sdk';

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
}

export interface RepoGraph {
  nodes: GraphNode[];
  edges: GraphEdge[];
  scanned: number;
  truncated: boolean;
}

const cache = new Map<string, { at: number; graph: Promise<RepoGraph> }>();

// A lock or the end of the session drops the copies in the page.
kernel.onState((s) => {
  if (s !== 'online') cache.clear();
});

export function loadGraph(repoId: string): Promise<RepoGraph> {
  const hit = cache.get(repoId);
  if (hit && Date.now() - hit.at < 2 * 60 * 1000) return hit.graph;
  const graph = kernel.call<RepoGraph>('fs.graph', { repoId }, 70_000);
  cache.set(repoId, { at: Date.now(), graph });
  graph.catch(() => cache.delete(repoId));
  return graph;
}
