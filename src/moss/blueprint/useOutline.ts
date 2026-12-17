/**
 * The outline of a file for Blueprint: the kernel reads the file (`fs.read`),
 * and the pure model (outline.ts) makes the rows. The text kinds read 1 MB,
 * a picture reads 2 MB (enough for the size and a small preview), and a PDF
 * reads 4 MB to count its pages. The outline reads again when the file
 * changes on disk.
 */
import { kernel } from '@engine';
import { useEffect, useState } from 'react';
import { type FileOutline, outlineKindOf, outlineOf } from './outline.ts';

interface Read {
  size: number;
  encoding: 'utf8' | 'base64';
  content: string;
  truncated: boolean;
}

export interface OutlineState {
  status: 'loading' | 'ready' | 'error';
  outline: FileOutline | null;
  /** A data address of a small picture, for the plate in Blueprint. */
  preview: string | null;
  message: string | null;
}

const LOADING: OutlineState = { status: 'loading', outline: null, preview: null, message: null };

const MIME: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  bmp: 'image/bmp',
  ico: 'image/x-icon',
  svg: 'image/svg+xml',
};

function bytesOf(base64: string): Uint8Array {
  const bin = atob(base64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

// ---- The known files of a repo (so a Markdown link can say "not found") ------------------------

const known = new Map<string, Promise<ReadonlySet<string>>>();

kernel.onState((s) => {
  if (s === 'online' || s === 'closed') known.clear();
});
kernel.onEvent((e) => {
  if (e.event !== 'fs.changed') return;
  const d = e.data as { repoId?: string; kind?: string };
  if (d.repoId && (d.kind === 'create' || d.kind === 'rename' || d.kind === 'remove'))
    known.delete(d.repoId);
});

function knownFiles(repoId: string): Promise<ReadonlySet<string>> {
  let p = known.get(repoId);
  if (!p) {
    p = kernel
      .call<{ paths: string[] }>('fs.files', { repoId, max: 50_000 }, 30_000)
      .then((r) => new Set(r.paths) as ReadonlySet<string>)
      .catch(() => new Set<string>() as ReadonlySet<string>);
    known.set(repoId, p);
  }
  return p;
}

export async function readOutline(repoId: string, path: string): Promise<OutlineState> {
  const kind = outlineKindOf(path);
  if (!kind)
    return {
      status: 'error',
      outline: null,
      preview: null,
      message: 'No outline for this kind of file.',
    };
  const ext = path.split('.').pop()?.toLowerCase() ?? '';
  const maxBytes =
    kind === 'image' ? 2 * 1024 * 1024 : kind === 'pdf' ? 4 * 1024 * 1024 : 1024 * 1024;
  const r = await kernel.call<Read>('fs.read', { repoId, path, maxBytes }, 20_000);
  const known = kind === 'markdown' ? await knownFiles(repoId) : undefined;
  const base = { path, size: r.size, truncated: r.truncated, ...(known ? { known } : {}) };
  if (kind === 'image' || kind === 'pdf') {
    const bytes =
      r.encoding === 'base64' ? bytesOf(r.content) : new TextEncoder().encode(r.content);
    const text = kind === 'image' && ext === 'svg' ? new TextDecoder().decode(bytes) : null;
    const outline = outlineOf({ ...base, bytes, text });
    const preview =
      kind === 'image' && !r.truncated && MIME[ext]
        ? `data:${MIME[ext]};base64,${r.encoding === 'base64' ? r.content : btoa(unescape(encodeURIComponent(r.content)))}`
        : null;
    return { status: 'ready', outline, preview, message: null };
  }
  if (r.encoding !== 'utf8')
    return { status: 'error', outline: null, preview: null, message: 'This file is not text.' };
  return {
    status: 'ready',
    outline: outlineOf({ ...base, text: r.content }),
    preview: null,
    message: null,
  };
}

/** The outline of a file, with its state. A path of null gives no outline. */
export function useFileOutline(repoId: string, path: string | null): OutlineState {
  const [state, setState] = useState<OutlineState>(LOADING);
  const [version, setVersion] = useState(0);

  useEffect(
    () =>
      kernel.onEvent((e) => {
        if (e.event !== 'fs.changed' || !path) return;
        const d = e.data as { repoId?: string; paths?: string[] };
        if (d.repoId === repoId && d.paths?.includes(path)) setVersion((v) => v + 1);
      }),
    [repoId, path],
  );

  // biome-ignore lint/correctness/useExhaustiveDependencies: a new version of the file reads it again
  useEffect(() => {
    if (!path) {
      setState(LOADING);
      return;
    }
    let live = true;
    // The old outline stays on screen while the new one loads: no flash of an empty pane.
    readOutline(repoId, path).then(
      (s) => live && setState(s),
      (error) =>
        live &&
        setState({
          status: 'error',
          outline: null,
          preview: null,
          message: (error as Error).message || 'Moss could not read this file.',
        }),
    );
    return () => {
      live = false;
    };
  }, [repoId, path, version]);

  return state;
}
