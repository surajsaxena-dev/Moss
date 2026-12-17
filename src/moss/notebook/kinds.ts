/**
 * The files that are notebooks: the ones of Jupyter (.ipynb), and the kinds that your extensions
 * read ("*.restbook"). All of Moss asks here, so a file of an extension opens as an .ipynb does.
 *
 * A kind never takes a file that Moss opens itself: an extension that says "*.md" or "*.py" gets the
 * ones that you open with its command.
 */
import type { Installed } from '../extensions/model.ts';
import { OPENED_EXTENSIONS } from '../opens.ts';

/** The type of a notebook of Jupyter, as VS Code names it. Moss reads and writes it itself. */
export const JUPYTER = 'jupyter-notebook';

export interface NotebookKind {
  type: string;
  label: string;
  /** The extension that reads it. */
  ext: string;
  /** Its files. */
  fits: (path: string) => boolean;
  /** The files open with it at once. */
  takes: boolean;
  /** The ending of a new file, or null when its files have none of their own. */
  ending: string | null;
}

let kinds: readonly NotebookKind[] = [];
/** The files that you opened as a notebook yourself. */
const chosen = new Map<string, string>();

const nameOf = (path: string) => path.split('/').pop() ?? path;

/** A pattern for the name of a file: "*.restbook", "*.{a,b}". */
function test(pattern: string): (name: string) => boolean {
  const parts = pattern.split(/(\*+|\?|\{[^{}]*\})/).map((p) => {
    if (p.startsWith('*')) return '.*';
    if (p === '?') return '.';
    const plain = (t: string) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return /^\{.*\}$/.test(p) ? `(?:${p.slice(1, -1).split(',').map(plain).join('|')})` : plain(p);
  });
  const re = new RegExp(`^${parts.join('')}$`, 'i');
  return (name) => re.test(name);
}

/** The kinds of the extensions that may run their code. */
export function setKinds(list: readonly Installed[]): void {
  kinds = list
    .filter((e) => e.enabled && e.codeAllowed && e.parts.runsCode)
    .flatMap((e) =>
      e.parts.notebooks.map((n): NotebookKind => {
        const tests = n.files.map(test);
        const fits = (path: string) => tests.some((t) => t(nameOf(path)));
        const ending = /^\*(\.[\w.-]+)$/.exec(n.files[0] ?? '')?.[1] ?? null;
        const takes = !n.option && !OPENED_EXTENSIONS.some((end) => fits(`x${end}`));
        return { type: n.type, label: n.label, ext: e.id, fits, takes, ending };
      }),
    );
}

export const notebookKinds = (): readonly NotebookKind[] => kinds;

export const kindOfType = (type: string): NotebookKind | undefined =>
  kinds.find((k) => k.type === type);

/** The type of the notebook in a file, or null: the file is none. */
export function notebookType(path: string): string | null {
  const own = chosen.get(path);
  if (own) return own;
  if (path.toLowerCase().endsWith('.ipynb')) return JUPYTER;
  return kinds.find((k) => k.takes && k.fits(path))?.type ?? null;
}

export const isNotebook = (path: string): boolean => notebookType(path) !== null;

/** The kinds that a file can open as, besides the one that it has. */
export function otherKinds(path: string): NotebookKind[] {
  const now = notebookType(path);
  return kinds.filter((k) => k.type !== now && k.fits(path));
}

/** Open a file as a notebook of a kind from now on, or (null) as it opens without your choice. */
export function openAs(path: string, type: string | null): void {
  if (type && type !== notebookType(path)) chosen.set(path, type);
  else if (!type) chosen.delete(path);
}
