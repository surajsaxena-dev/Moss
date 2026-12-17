/**
 * Notebooks on their way to your extensions and back.
 *
 * Moss owns the notebook that you edit. The home of the extensions has a copy of it (host/notebooks.cjs):
 * each change goes there, and what a run writes comes back. A cell that did not change goes with its name
 * only, so a long output travels once. Outputs and metadata go as texts: Enigma reads the messages for
 * addresses, and these are not for it.
 *
 * It knows no editor. `notebook/docs.ts` has the open notebooks, `notebook/follow.ts` keeps both in step.
 */
import { JUPYTER } from '../notebook/kinds.ts';
import {
  appendStream,
  insertCell,
  isJsonMime,
  languageIn,
  type NbCell,
  type NbOutput,
  type Notebook,
  nbLanguage,
} from '../notebook/model.ts';
import { type HostKernel, homeOf, hostAsk, hostTell } from './host.ts';

/** What this module needs of an open notebook. */
export interface Told {
  key: string;
  repoId: string;
  path: string;
  type: string;
  nb: Notebook | null;
  dirty: boolean;
  /** The kernel of an extension that you chose, or null. */
  kernel: string | null;
}

/** One kind of an output: a text, or its bytes in base64. */
export interface HostItem {
  mime: string;
  text?: string;
  bytes?: string;
}

export interface HostOutput {
  items: HostItem[];
  metadata: string;
}

/** A cell of the home. From Moss it has only what changed. */
export interface HostCell {
  id: string;
  kind?: 'code' | 'markdown';
  language?: string;
  text?: string;
  outputs?: HostOutput[];
  metadata?: string;
  count?: number;
}

export type HostEdit =
  | { from: number; to: number; cells: HostCell[] }
  | { cell: number; metadata: string }
  | { metadata: string };

type Json = Record<string, unknown>;

/** The most cells of a notebook: Enigma cuts a longer list. */
const MAX_CELLS = 1999;
const OWN = 'application/vnd.code.notebook.';
const STREAM = /^application\/vnd\.code\.notebook\.(stdout|stderr)$/;
/** The kinds that are bytes, not a text (as in host/notebooks.cjs). */
const BYTES =
  /^(?:image\/(?!svg)|audio\/|video\/|font\/|application\/(?:pdf|zip|wasm|octet-stream)$)/;

const jsonOf = (text: string | undefined): Json => {
  try {
    const value: unknown = JSON.parse(text ?? '{}');
    return typeof value === 'object' && value !== null ? (value as Json) : {};
  } catch {
    return {};
  }
};

// ---- Outputs ------------------------------------------------------------------------------------------------

function errorIn(text: string): NbOutput {
  const e = jsonOf(text) as { name?: string; message?: string; stack?: string };
  const { name: ename = 'Error', message: evalue = '', stack = '' } = e;
  const whole = stack !== '' && stack.includes(evalue);
  const trace = whole ? stack : `${ename}: ${evalue}\n${stack}`;
  return { output_type: 'error', ename, evalue, traceback: trace.trimEnd().split('\n') };
}

/** The outputs of an extension, as a notebook of Moss has them. */
export function outputsIn(list: readonly HostOutput[]): NbOutput[] {
  const out: NbOutput[] = [];
  for (const o of list) {
    const data: Json = {};
    for (const { mime, text, bytes } of o.items) {
      const stream = STREAM.exec(mime)?.[1] as 'stdout' | 'stderr' | undefined;
      const last = out.at(-1);
      if (stream && last?.output_type === 'stream' && last.name === stream)
        out[out.length - 1] = { ...last, text: appendStream(last.text, text ?? '') };
      else if (stream)
        out.push({ output_type: 'stream', name: stream, text: appendStream('', text ?? '') });
      else if (mime === `${OWN}error`) out.push(errorIn(text ?? '{}'));
      else if (bytes !== undefined) data[mime] = bytes;
      else if (isJsonMime(mime)) {
        try {
          data[mime] = JSON.parse(text ?? 'null');
        } catch {
          data[mime] = text;
        }
      } else data[mime] = text ?? '';
    }
    if (!Object.keys(data).length) continue;
    const meta = jsonOf(o.metadata);
    const inner = typeof meta.metadata === 'object' && meta.metadata ? (meta.metadata as Json) : {};
    // The kernels of Jupyter say which output it is, as the notebooks of VS Code do.
    const metadata = typeof meta.outputType === 'string' ? inner : meta;
    if (meta.outputType !== 'execute_result')
      out.push({ output_type: 'display_data', data, metadata });
    else {
      const count = typeof meta.executionCount === 'number' ? meta.executionCount : null;
      out.push({ output_type: 'execute_result', data, metadata, execution_count: count });
    }
  }
  return out;
}

/** The kinds of an output, as an extension reads them. */
export function itemsOut(data: Json): HostItem[] {
  return Object.entries(data).map(([mime, value]) => {
    if (typeof value === 'string' && BYTES.test(mime)) return { mime, bytes: value };
    const text = typeof value === 'string' && !isJsonMime(mime) ? value : JSON.stringify(value);
    return { mime, text };
  });
}

/** The outputs of Moss, as an extension has them. */
export function outputsOut(list: readonly NbOutput[]): HostOutput[] {
  return list.map((o) => {
    if (o.output_type === 'stream')
      return { items: [{ mime: `${OWN}${o.name}`, text: o.text }], metadata: '{}' };
    if (o.output_type === 'error') {
      const error = { name: o.ename, message: o.evalue, stack: o.traceback.join('\n') };
      return { items: [{ mime: `${OWN}error`, text: JSON.stringify(error) }], metadata: '{}' };
    }
    const more =
      o.output_type === 'execute_result'
        ? { outputType: o.output_type, executionCount: o.execution_count, metadata: o.metadata }
        : o.metadata;
    return { items: itemsOut(o.data), metadata: JSON.stringify(more) };
  });
}

// ---- Cells --------------------------------------------------------------------------------------------------

/** A Jupyter notebook has its metadata one level deeper in VS Code. */
const metaOut = (jupyter: boolean, metadata: Json, more: Json): string =>
  JSON.stringify(jupyter ? { ...more, metadata } : metadata);
function metaIn(jupyter: boolean, text: string | undefined): Json {
  const all = jsonOf(text);
  if (!jupyter) return all;
  return typeof all.metadata === 'object' && all.metadata ? (all.metadata as Json) : {};
}

export const cellsIn = (cells: readonly HostCell[], type: string): NbCell[] =>
  cells.map((c) => {
    const markdown = c.kind === 'markdown';
    return {
      id: c.id,
      type: markdown ? 'markdown' : 'code',
      source: c.text ?? '',
      outputs: markdown ? [] : outputsIn(c.outputs ?? []),
      count: c.count ?? null,
      metadata: metaIn(type === JUPYTER, c.metadata),
      ...(markdown ? {} : { language: c.language ?? 'plaintext' }),
    };
  });

const kindOut = (c: NbCell) => (c.type === 'markdown' ? 'markdown' : 'code');
const langOut = (nb: Notebook, c: NbCell) => (c.type === 'raw' ? 'raw' : languageIn(nb, c));

/** What changed of a cell since the home had it. A cell without `had` is new there. */
export function cellOut(
  nb: Notebook,
  c: NbCell,
  had: NbCell | undefined,
  jupyter: boolean,
): HostCell {
  if (had === c) return { id: c.id };
  const out: HostCell = { id: c.id };
  const code = c.type !== 'markdown';
  if (!had || kindOut(had) !== kindOut(c)) out.kind = kindOut(c);
  if (code && (!had || langOut(nb, had) !== langOut(nb, c))) out.language = langOut(nb, c);
  if (had?.source !== c.source) out.text = c.source;
  if (code && had?.outputs !== c.outputs) out.outputs = outputsOut(c.outputs);
  if (had?.metadata !== c.metadata) out.metadata = metaOut(jupyter, c.metadata, { id: c.id });
  return out;
}

// ---- What the home has ----------------------------------------------------------------------------------------

interface Sent {
  repoId: string;
  path: string;
  /** Null until the first time that Moss tells the whole notebook. */
  order: string | null;
  cells: Map<string, NbCell>;
  metadata: Json | null;
  language: string;
  dirty: boolean;
  kernel: string | null;
}

const sent = new Map<string, Sent>();
const place = (path: string) => ({ path, external: null });
const runs = (repoId: string) => homeOf(repoId).state === 'on';

/** Cells that the home gave: it has them already. */
export function knownCells(d: Told, cells: readonly NbCell[]): void {
  const had = sent.get(d.key) ?? {
    ...{ repoId: d.repoId, path: d.path, order: null, metadata: null, language: '' },
    ...{ cells: new Map<string, NbCell>(), dirty: false, kernel: null },
  };
  sent.set(d.key, had);
  for (const c of cells) had.cells.set(c.id, c);
}

/** The edits of an extension. Each one names its cells as they were before all of them. */
export function withEdits(d: Told, nb: Notebook, edits: readonly HostEdit[]): Notebook {
  const jupyter = d.type === JUPYTER;
  let { metadata } = nb;
  const cells = [...nb.cells];
  const parts: Array<{ from: number; to: number; cells: NbCell[]; n: number }> = [];
  for (const [n, e] of edits.entries()) {
    if ('from' in e) parts.push({ from: e.from, to: e.to, cells: cellsIn(e.cells, d.type), n });
    else if ('cell' in e) {
      const c = cells[e.cell];
      if (c) cells[e.cell] = { ...c, metadata: metaIn(jupyter, e.metadata) };
    } else metadata = metaIn(jupyter, e.metadata);
  }
  // The last place first, so that the places before it stay right.
  parts.sort((a, b) => b.to - a.to || b.n - a.n);
  for (const p of parts) cells.splice(p.from, p.to - p.from, ...p.cells);
  knownCells(
    d,
    parts.flatMap((p) => p.cells),
  );
  const next = { ...nb, metadata, cells };
  return cells.length ? next : insertCell(next, 0, 'code').nb;
}

/** The outputs that a run wrote: they do not go back. */
export function knownOutputs(key: string, id: string, outputs: NbOutput[]): void {
  const had = sent.get(key)?.cells;
  const cell = had?.get(id);
  if (cell) had?.set(id, { ...cell, outputs });
}

/** Bring the home up to the notebook that you see. `saved`: its file has it now. */
export function tellNotebook(d: Told, kernel: string | null, saved = false): void {
  const { nb } = d;
  if (!nb || !runs(d.repoId)) return;
  const jupyter = d.type === JUPYTER;
  const had = sent.get(d.key);
  const language = nbLanguage(nb);
  // The cells with no language of their own follow the one of the notebook.
  const same = had && (had.order === null || had.language === language);
  const cells = nb.cells.map((c) =>
    cellOut(nb, c, same ? had.cells.get(c.id) : undefined, jupyter),
  );
  const order = nb.cells.map((c) => c.id).join(' ');
  const quiet =
    had?.order === order &&
    had.metadata === nb.metadata &&
    had.dirty === d.dirty &&
    had.kernel === kernel &&
    !saved &&
    cells.every((c) => Object.keys(c).length === 1);
  if (quiet) return;
  const more = { nbformat: nb.nbformat, nbformat_minor: nb.nbformatMinor };
  hostTell(d.repoId, 'moss/notebook', {
    ...place(d.path),
    type: d.type,
    cells,
    ...(had?.metadata === nb.metadata ? {} : { metadata: metaOut(jupyter, nb.metadata, more) }),
    dirty: d.dirty,
    saved,
    kernel,
  });
  sent.set(d.key, {
    repoId: d.repoId,
    path: d.path,
    order,
    cells: new Map(nb.cells.map((c) => [c.id, c])),
    metadata: nb.metadata,
    language,
    dirty: d.dirty,
    kernel,
  });
}

export const isTold = (key: string): boolean => typeof sent.get(key)?.order === 'string';

/** A notebook is closed here. */
export function closeInHost(key: string): void {
  const had = sent.get(key);
  if (!sent.delete(key) || typeof had?.order !== 'string') return;
  hostTell(had.repoId, 'moss/notebookClose', place(had.path));
}

/** The home of a project is another one now: it knows no notebook. */
export function forgetNotebooks(repoId: string): void {
  for (const [key, had] of sent) if (had.repoId === repoId) sent.delete(key);
}

// ---- Files ----------------------------------------------------------------------------------------------------

/** Let the extension of a notebook read its file. */
export async function readNotebook(
  d: Told,
  text: string,
): Promise<{ nb: Notebook; transient: boolean }> {
  const r = await hostAsk<{ cells: HostCell[]; metadata: string; transient: boolean }>(
    d.repoId,
    'moss/notebookRead',
    { ...place(d.path), type: d.type, text },
  );
  if (!r) throw new Error('The extension of this notebook does not run.');
  if (r.cells.length > MAX_CELLS) throw new Error('This notebook has too many cells for Moss.');
  const cells = cellsIn(r.cells, d.type);
  sent.delete(d.key);
  knownCells(d, cells);
  return {
    nb: { cells, metadata: jsonOf(r.metadata), nbformat: 4, nbformatMinor: 5 },
    transient: r.transient,
  };
}

/** The text of the file of a notebook, from its extension. */
export async function writeNotebook(d: Told, kernel: string | null): Promise<string> {
  if ((d.nb?.cells.length ?? 0) > MAX_CELLS)
    throw new Error('This notebook has too many cells for Moss.');
  tellNotebook(d, kernel);
  const r = await hostAsk<{ text: string }>(d.repoId, 'moss/notebookWrite', place(d.path));
  if (!r) throw new Error('The extension of this notebook does not run, so Moss cannot save it.');
  return r.text;
}

// ---- Kernels --------------------------------------------------------------------------------------------------

/** The kernels of your extensions that can run a kind of notebook. */
export const kernelsFor = (type: string, all: readonly HostKernel[]): HostKernel[] =>
  all.filter((k) => k.type === type || k.type === '*');

/**
 * The kernel of an extension that runs a notebook: the one that you chose, or else the one that its
 * extension wants. A Jupyter notebook has none until you choose one: Moss runs it.
 */
export function kernelOf(
  d: Pick<Told, 'type' | 'path' | 'kernel'>,
  all: readonly HostKernel[],
): HostKernel | null {
  const list = kernelsFor(d.type, all);
  const yours = d.kernel ? list.find((k) => k.id === d.kernel) : undefined;
  if (yours || d.type === JUPYTER) return yours ?? null;
  const wanted = list.find((k) => k.first.some((f) => f.path === d.path));
  return wanted ?? list.find((k) => k.type === d.type) ?? list[0] ?? null;
}

export const runInHost = (d: Told, cells: readonly string[]): Promise<unknown> =>
  hostAsk(d.repoId, 'moss/notebookRun', { ...place(d.path), cells });

export const stopInHost = (d: Told): Promise<unknown> =>
  hostAsk(d.repoId, 'moss/notebookStop', place(d.path));

/** The notebook in front and the cells that you chose in it, or none. */
export function tellFront(repoId: string, d: Told | null, from = 0, to = 1): void {
  hostTell(repoId, 'moss/notebookFront', d && isTold(d.key) ? { ...place(d.path), from, to } : {});
}

/** Draw an output with the renderer of an extension, in a frame that you have or in a new one. */
export const drawInHost = (
  repoId: string,
  p: { frame: string | null; renderer: string; data: Json; mime: string; metadata: Json },
): Promise<{ id: string; url: string } | null> => {
  const items = itemsOut(p.data);
  return hostAsk(repoId, 'moss/notebookDraw', {
    ...(p.frame ? { frame: p.frame } : {}),
    renderer: p.renderer,
    item: items.find((i) => i.mime === p.mime),
    items,
    metadata: JSON.stringify(p.metadata),
  });
};

export const closeFrame = (repoId: string, id: string): void =>
  hostTell(repoId, 'moss/webEvent', { id, event: 'closed' });
