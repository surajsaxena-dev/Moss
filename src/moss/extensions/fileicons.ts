/**
 * The file icons of an extension in the lists of files. Moss has its own tiles (Paper.tsx); an icon
 * theme that you choose takes their place. Enigma gives the map of the theme (`ext.icons`), and the
 * pictures that a list needs, some at a time (`ext.iconFiles`).
 */
import { kernel } from '@engine';
import { create } from 'zustand';
import type { Installed } from './model.ts';

const KEY = 'rumi.moss.ext.icons';

type Names = Record<string, string> | null | undefined;
/** The map of an icon theme: the keys of its pictures by name of a file or of a folder. */
export interface IconMap {
  file?: string | null;
  folder?: string | null;
  folderExpanded?: string | null;
  fileExtensions?: Names;
  fileNames?: Names;
  folderNames?: Names;
  folderNamesExpanded?: Names;
  languageIds?: Names;
  paths: Record<string, string>;
  [light: `light.${string}`]: unknown;
}

interface FileIcons {
  /** "publisher.name/icon-theme-id", or null for the tiles of Moss. */
  choice: string | null;
  map: IconMap | null;
  /** The extension of the map. */
  from: string | null;
  /** The pictures that came, by their path. An empty text: the file has none. */
  pictures: Readonly<Record<string, string>>;
}

function saved(): string | null {
  try {
    return localStorage.getItem(KEY);
  } catch {
    return null;
  }
}

export const useFileIcons = create<FileIcons>(() => ({
  choice: saved(),
  map: null,
  from: null,
  pictures: {},
}));

export const iconsId = (ext: string, id: string): string => `${ext.toLowerCase()}/${id}`;

/** The languages of VS Code by the end of a file name, for the themes that name only languages. */
const LANGUAGES: Record<string, string> = {
  ts: 'typescript',
  mts: 'typescript',
  cts: 'typescript',
  tsx: 'typescriptreact',
  js: 'javascript',
  mjs: 'javascript',
  cjs: 'javascript',
  jsx: 'javascriptreact',
  py: 'python',
  rs: 'rust',
  go: 'go',
  java: 'java',
  kt: 'kotlin',
  swift: 'swift',
  rb: 'ruby',
  php: 'php',
  c: 'c',
  h: 'c',
  cpp: 'cpp',
  cs: 'csharp',
  css: 'css',
  scss: 'scss',
  less: 'less',
  html: 'html',
  json: 'json',
  md: 'markdown',
  yml: 'yaml',
  yaml: 'yaml',
  xml: 'xml',
  sql: 'sql',
  sh: 'shellscript',
};

/** The key of the picture of a file or of a folder in a map, or null. */
export function pictureKey(
  map: IconMap,
  name: string,
  kind: 'file' | 'folder' | 'open',
  light = false,
): string | null {
  const base = (name.split('/').pop() ?? name).toLowerCase();
  // A light theme names only what is different from its dark one.
  const names = (key: keyof IconMap): Array<Record<string, string>> =>
    [light ? map[`light.${key as string}` as `light.${string}`] : null, map[key]].filter(
      (x): x is Record<string, string> => !!x && typeof x === 'object',
    );
  const one = (key: 'file' | 'folder' | 'folderExpanded'): string | null => {
    const v = light ? map[`light.${key}`] : null;
    return (typeof v === 'string' ? v : null) ?? map[key] ?? null;
  };
  const look = (key: keyof IconMap, word: string): string | null => {
    for (const n of names(key)) {
      if (n[word]) return n[word] as string;
      const same = Object.keys(n).find((k) => k.toLowerCase() === word);
      if (same) return n[same] as string;
    }
    return null;
  };
  if (kind !== 'file')
    return (
      (kind === 'open' ? look('folderNamesExpanded', base) : null) ??
      look('folderNames', base) ??
      (kind === 'open' ? one('folderExpanded') : null) ??
      one('folder')
    );
  const whole = look('fileNames', base);
  if (whole) return whole;
  // "app.test.ts" asks for "test.ts" first, then for "ts".
  const parts = base.split('.').slice(1);
  for (let i = 0; i < parts.length; i++) {
    const hit = look('fileExtensions', parts.slice(i).join('.'));
    if (hit) return hit;
  }
  const language = LANGUAGES[parts.at(-1) ?? ''];
  return (language ? look('languageIds', language) : null) ?? one('file');
}

/** Read the map of the icon theme that you chose. The choice of an extension that is gone ends. */
export async function loadIcons(list: readonly Installed[]): Promise<void> {
  const { choice } = useFileIcons.getState();
  if (!choice) return;
  const ext = list.find((e) => e.parts.iconThemes.some((t) => iconsId(e.id, t.id) === choice));
  const part = ext?.parts.iconThemes.find((t) => iconsId(ext.id, t.id) === choice);
  if (!ext || !part) return chooseIcons(null);
  // Off: the tiles of Moss, until it is on again.
  if (!ext.enabled) return useFileIcons.setState({ map: null, from: null, pictures: {} });
  try {
    const map = await kernel.call<IconMap>('ext.icons', { id: ext.id, part: part.id });
    asked.clear();
    useFileIcons.setState({ map, from: ext.id, pictures: {} });
  } catch {
    useFileIcons.setState({ map: null, from: null, pictures: {} });
  }
}

/** Use the icons of an extension (its id and the id of the icon theme), or the tiles of Moss (null). */
export function chooseIcons(choice: string | null): void {
  useFileIcons.setState({ choice, map: null, from: null, pictures: {} });
  try {
    if (choice) localStorage.setItem(KEY, choice);
    else localStorage.removeItem(KEY);
  } catch {
    // The choice stays for this page only.
  }
}

// ---- The pictures --------------------------------------------------------------------------------

/** The most pictures that one call takes (enigma-ext, data.rs). */
const BATCH = 200;
let wanted = new Set<string>();
const asked = new Map<string, Set<string>>();

/** Ask for the picture of a path. A list asks for many at once: one call takes them together. */
function want(from: string, path: string): void {
  const before = asked.get(from) ?? new Set();
  if (before.has(path)) return;
  before.add(path);
  asked.set(from, before);
  if (wanted.size === 0)
    queueMicrotask(() => {
      const all = [...wanted];
      wanted = new Set();
      for (let i = 0; i < all.length; i += BATCH) void fetchPictures(from, all.slice(i, i + BATCH));
    });
  wanted.add(path);
}

async function fetchPictures(from: string, paths: string[]): Promise<void> {
  let got: Record<string, string> = {};
  try {
    got = await kernel.call<Record<string, string>>('ext.iconFiles', { id: from, paths });
  } catch {
    // The tiles of Moss stay.
  }
  if (useFileIcons.getState().from !== from) {
    asked.delete(from);
    return;
  }
  useFileIcons.setState((s) => ({
    pictures: { ...s.pictures, ...Object.fromEntries(paths.map((p) => [p, got[p] ?? ''])) },
  }));
}

/** The picture of a file or of a folder, as a data address, or null: then the tile of Moss shows. */
export function usePicture(
  name: string,
  kind: 'file' | 'folder' | 'open',
  light: boolean,
): string | null {
  const path = useFileIcons((s) => {
    if (!s.map) return null;
    const key = pictureKey(s.map, name, kind, light);
    return key ? (s.map.paths[key] ?? null) : null;
  });
  const picture = useFileIcons((s) => (path ? s.pictures[path] : undefined));
  if (path && picture === undefined) {
    const from = useFileIcons.getState().from;
    if (from) want(from, path);
  }
  return picture || null;
}
