/**
 * The notebook model of Zeal (the notebook IDE of Moss): a Jupyter notebook
 * (nbformat 4) in memory, the operations on its cells and the outputs that
 * the kernel sends.
 *
 * - A text field holds one string in memory. The file holds a list of lines,
 *   and `serializeNotebook` writes the file as the Jupyter tools do: a file
 *   that they wrote comes back with the same bytes.
 * - An operation does not change the notebook that you give. It gives a new
 *   notebook, and the cells that do not change stay the same objects.
 * - The functions are pure, so the tests can check them with no browser.
 */
import type { Output } from '../jupyter.ts';

export type NbCellType = 'code' | 'markdown' | 'raw';

export type NbOutput =
  | { output_type: 'stream'; name: 'stdout' | 'stderr'; text: string }
  | {
      output_type: 'execute_result';
      data: Record<string, unknown>;
      metadata: Record<string, unknown>;
      execution_count: number | null;
    }
  | {
      output_type: 'display_data';
      data: Record<string, unknown>;
      metadata: Record<string, unknown>;
      /** The display id from the kernel. It stays in memory: the file does not keep it. */
      displayId?: string | null;
    }
  | { output_type: 'error'; ename: string; evalue: string; traceback: string[] };

export interface NbCell {
  id: string;
  type: NbCellType;
  source: string;
  /** The outputs of a code cell. The other cells have none. */
  outputs: NbOutput[];
  /** The execution count of a code cell ("In [3]"), or null. */
  count: number | null;
  metadata: Record<string, unknown>;
  /** The files of a Markdown or raw cell ("attachment:chart.png"). */
  attachments?: Record<string, unknown>;
  /** The language of a code cell in a notebook of an extension. A Jupyter notebook has it in the metadata. */
  language?: string;
}

export interface Notebook {
  cells: NbCell[];
  metadata: Record<string, unknown>;
  nbformat: 4;
  nbformatMinor: number;
}

export class NotebookError extends Error {
  /** The index of the bad cell (from 0), or null when the problem is not in a cell. */
  readonly cellIndex: number | null;

  constructor(message: string, cellIndex: number | null = null) {
    super(message);
    this.name = 'NotebookError';
    this.cellIndex = cellIndex;
  }
}

type Json = Record<string, unknown>;

const isObject = (v: unknown): v is Json =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

// ---------------------------------------------------------------------------
// Numbers: Python writes 2.0 and 1e-05, JavaScript writes 2 and 0.00001. The
// parser keeps the text of each number that JavaScript writes in another
// way, by its object and key, so an unchanged number comes back the same.

const numberTexts = new WeakMap<object, Map<string, string>>();

function keepNumberText(
  this: unknown,
  key: string,
  value: unknown,
  context?: { source?: string },
): unknown {
  const source = context?.source;
  if (
    typeof value === 'number' &&
    source !== undefined &&
    source !== String(value) &&
    typeof this === 'object' &&
    this !== null
  ) {
    let texts = numberTexts.get(this);
    if (!texts) {
      texts = new Map();
      numberTexts.set(this, texts);
    }
    texts.set(key, source);
  }
  return value;
}

/** A copy of an object, with the number texts of the object. */
function copyOf(from: Json, fill: (copy: Json) => void): Json {
  const copy: Json = {};
  fill(copy);
  const texts = numberTexts.get(from);
  if (texts) numberTexts.set(copy, texts);
  return copy;
}

// ---------------------------------------------------------------------------
// Lines and bundles of data.

/** Split a text into lines as Python's str.splitlines(True) does: each line keeps its end. */
export function splitLines(text: string): string[] {
  const out: string[] = [];
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    // \n \v \f \r, the separators 1C to 1E, NEL, LS and PS.
    const end =
      (c >= 10 && c <= 13) ||
      (c >= 0x1c && c <= 0x1e) ||
      c === 0x85 ||
      c === 0x2028 ||
      c === 0x2029;
    if (!end) continue;
    if (c === 13 && text.charCodeAt(i + 1) === 10) i++;
    out.push(text.slice(start, i + 1));
    start = i + 1;
  }
  if (start < text.length) out.push(text.slice(start));
  return out;
}

/** A text of the file: one string, or a list of lines that keep their ends. */
function textOf(v: unknown): string | null {
  if (typeof v === 'string') return v;
  if (Array.isArray(v) && v.every((x) => typeof x === 'string')) return v.join('');
  return null;
}

export const isJsonMime = (mime: string) =>
  mime === 'application/json' || (mime.startsWith('application/') && mime.endsWith('+json'));

/** Image data other than SVG is base64 text. */
const isBase64Mime = (mime: string) => mime.startsWith('image/') && mime !== 'image/svg+xml';

/** The writer splits these types (and all "text/" types) into lines. */
const SPLIT_MIMES = new Set(['application/javascript', 'image/svg+xml']);

/** Join the lines of a bundle of data in place (the bundle is new from JSON.parse). */
function joinBundle(data: Json): void {
  for (const [mime, value] of Object.entries(data)) {
    if (isJsonMime(mime) || !Array.isArray(value)) continue;
    const text = textOf(value);
    if (text === null) continue;
    data[mime] = isBase64Mime(mime) ? text.replace(/\n/g, '') : text;
  }
}

function splitBundle(data: Json): Json {
  return copyOf(data, (copy) => {
    for (const [mime, value] of Object.entries(data)) {
      const split =
        typeof value === 'string' && (mime.startsWith('text/') || SPLIT_MIMES.has(mime));
      copy[mime] = split ? splitLines(value) : value;
    }
  });
}

// ---------------------------------------------------------------------------
// Ids.

const ID_CHARS = 'abcdefghijklmnopqrstuvwxyz0123456789';

/** A new cell id: 8 characters from a-z and 0-9, not in `taken`. */
function newId(taken: ReadonlySet<string>): string {
  let id = '';
  do {
    id = '';
    for (const b of crypto.getRandomValues(new Uint8Array(8))) {
      id += ID_CHARS.charAt(b % ID_CHARS.length);
    }
  } while (taken.has(id));
  return id;
}

const idsOf = (nb: Notebook) => new Set(nb.cells.map((c) => c.id));

function makeCell(type: NbCellType, source: string, taken: ReadonlySet<string>): NbCell {
  return { id: newId(taken), type, source, outputs: [], count: null, metadata: {} };
}

// ---------------------------------------------------------------------------
// Read a file.

/** Read a notebook file (nbformat 4). A file that Zeal cannot open gives a NotebookError. */
export function parseNotebook(text: string): Notebook {
  let raw: unknown;
  try {
    raw = JSON.parse(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text, keepNumberText);
  } catch (e) {
    throw new NotebookError(`This file is not valid JSON: ${(e as Error).message}`);
  }
  if (!isObject(raw)) throw new NotebookError('This file is not a notebook: it is not an object.');
  const major = raw.nbformat;
  if (major !== 4) {
    throw new NotebookError(
      typeof major === 'number'
        ? `This notebook uses nbformat ${major}. Zeal opens nbformat 4.`
        : 'This file is not a notebook: it has no nbformat number.',
    );
  }
  const minor = raw.nbformat_minor ?? 0;
  if (typeof minor !== 'number' || !Number.isInteger(minor) || minor < 0) {
    throw new NotebookError('The nbformat_minor of this notebook is not a number.');
  }
  const metadata = raw.metadata ?? {};
  if (!isObject(metadata))
    throw new NotebookError('The metadata of this notebook is not an object.');
  if (!Array.isArray(raw.cells)) throw new NotebookError('This notebook has no list of cells.');
  const cells = raw.cells.map((c, i) => parseCell(c, i));

  // Each cell needs a unique id (nbformat 4.5). A cell with no id, or with the id
  // of a cell before it, gets a new one.
  const all = new Set(cells.map((c) => c.id));
  const seen = new Set<string>();
  let added = false;
  for (const cell of cells) {
    if (!cell.id || seen.has(cell.id)) {
      cell.id = newId(all);
      all.add(cell.id);
      added = true;
    }
    seen.add(cell.id);
  }
  return { cells, metadata, nbformat: 4, nbformatMinor: added ? Math.max(minor, 5) : minor };
}

function parseCell(raw: unknown, index: number): NbCell {
  const bad = (why: string) => new NotebookError(`Cell ${index + 1} is not valid: ${why}.`, index);
  if (!isObject(raw)) throw bad('it is not an object');
  const type = raw.cell_type;
  if (type !== 'code' && type !== 'markdown' && type !== 'raw') {
    throw bad('its cell_type is not code, markdown or raw');
  }
  const source = textOf(raw.source ?? '');
  if (source === null) throw bad('its source is not text');
  const id = raw.id ?? '';
  if (typeof id !== 'string') throw bad('its id is not text');
  const metadata = raw.metadata ?? {};
  if (!isObject(metadata)) throw bad('its metadata is not an object');
  const cell: NbCell = { id, type, source, outputs: [], count: null, metadata };
  if (type === 'code') {
    const count = raw.execution_count ?? null;
    if (count !== null && typeof count !== 'number')
      throw bad('its execution_count is not a number');
    const outputs = raw.outputs ?? [];
    if (!Array.isArray(outputs)) throw bad('its outputs are not a list');
    cell.count = count;
    cell.outputs = outputs.map((o) => parseOutput(o, bad));
  } else if (raw.attachments !== undefined) {
    const attachments = raw.attachments;
    if (!isObject(attachments)) throw bad('its attachments are not an object');
    for (const bundle of Object.values(attachments)) if (isObject(bundle)) joinBundle(bundle);
    cell.attachments = attachments;
  }
  return cell;
}

function parseOutput(raw: unknown, bad: (why: string) => NotebookError): NbOutput {
  if (!isObject(raw)) throw bad('an output is not an object');
  const kind = raw.output_type;
  switch (kind) {
    case 'stream': {
      const name = raw.name;
      const text = textOf(raw.text);
      if (name !== 'stdout' && name !== 'stderr')
        throw bad('a stream output is not stdout or stderr');
      if (text === null) throw bad('a stream output has no text');
      return { output_type: 'stream', name, text };
    }
    case 'execute_result':
    case 'display_data': {
      const data = raw.data ?? {};
      const metadata = raw.metadata ?? {};
      if (!isObject(data) || !isObject(metadata)) {
        throw bad(`an output of type ${kind} has data or metadata that is not an object`);
      }
      joinBundle(data);
      if (kind === 'display_data') return { output_type: kind, data, metadata };
      const count = raw.execution_count ?? null;
      if (count !== null && typeof count !== 'number') {
        throw bad('an execute_result has an execution_count that is not a number');
      }
      return { output_type: kind, data, metadata, execution_count: count };
    }
    case 'error': {
      const { ename, evalue, traceback } = raw;
      if (
        typeof ename !== 'string' ||
        typeof evalue !== 'string' ||
        !Array.isArray(traceback) ||
        !traceback.every((line) => typeof line === 'string')
      ) {
        throw bad('an error output has no ename, evalue or traceback');
      }
      return { output_type: 'error', ename, evalue, traceback };
    }
    default:
      throw bad('an output has an unknown output_type');
  }
}

// ---------------------------------------------------------------------------
// Write a file.

/** The writer drops these keys of the metadata: they are true only while a notebook is open. */
const NOTEBOOK_TRANSIENT = ['orig_nbformat', 'orig_nbformat_minor', 'signature'];
const CELL_TRANSIENT = ['trusted'];

function without(o: Json, keys: readonly string[]): Json {
  if (!keys.some((k) => Object.hasOwn(o, k))) return o;
  return copyOf(o, (copy) => {
    for (const [k, v] of Object.entries(o)) if (!keys.includes(k)) copy[k] = v;
  });
}

/**
 * Write a notebook file as the Jupyter tools do: sorted keys, an indent of 1,
 * texts as lists of lines, and a newline at the end.
 */
export function serializeNotebook(nb: Notebook): string {
  const doc: Json = {
    cells: nb.cells.map(cellJson),
    metadata: without(nb.metadata, NOTEBOOK_TRANSIENT),
    nbformat: 4,
    // Cell ids came with nbformat 4.5.
    nbformat_minor: nb.cells.length > 0 ? Math.max(nb.nbformatMinor, 5) : nb.nbformatMinor,
  };
  const out: string[] = [];
  writeJson(doc, '', out, undefined);
  out.push('\n');
  return out.join('');
}

function cellJson(cell: NbCell): Json {
  const json: Json = {
    cell_type: cell.type,
    id: cell.id,
    metadata: without(cell.metadata, CELL_TRANSIENT),
    source: splitLines(cell.source),
  };
  if (cell.type === 'code') {
    json.execution_count = cell.count;
    json.outputs = cell.outputs.map(outputJson);
  } else if (cell.attachments) {
    const attachments = cell.attachments;
    json.attachments = copyOf(attachments, (copy) => {
      for (const [name, bundle] of Object.entries(attachments)) {
        copy[name] = isObject(bundle) ? splitBundle(bundle) : bundle;
      }
    });
  }
  return json;
}

function outputJson(o: NbOutput): Json {
  switch (o.output_type) {
    case 'stream':
      return { name: o.name, output_type: 'stream', text: splitLines(o.text) };
    case 'execute_result':
      return {
        data: splitBundle(o.data),
        execution_count: o.execution_count,
        metadata: o.metadata,
        output_type: 'execute_result',
      };
    case 'display_data':
      return { data: splitBundle(o.data), metadata: o.metadata, output_type: 'display_data' };
    case 'error':
      return { ename: o.ename, evalue: o.evalue, output_type: 'error', traceback: o.traceback };
  }
}

/** Python sorts the keys by code point. */
function byCodePoint(a: string, b: string): number {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) {
    const x = a.codePointAt(i) as number;
    const y = b.codePointAt(i) as number;
    if (x !== y) return x - y;
    if (x > 0xffff) i++;
  }
  return a.length - b.length;
}

const skipped = (v: unknown) => v === undefined || typeof v === 'function' || typeof v === 'symbol';

/** Write JSON as Python's json.dumps(indent=1, sort_keys=True, ensure_ascii=False) does. */
function writeJson(value: unknown, pad: string, out: string[], written: string | undefined): void {
  if (typeof value === 'string') {
    out.push(JSON.stringify(value));
  } else if (typeof value === 'number') {
    if (written !== undefined && Object.is(Number(written), value)) out.push(written);
    else out.push(Number.isFinite(value) ? String(value) : 'null');
  } else if (typeof value === 'boolean') {
    out.push(value ? 'true' : 'false');
  } else if (Array.isArray(value)) {
    if (value.length === 0) {
      out.push('[]');
      return;
    }
    const inner = `${pad} `;
    const texts = numberTexts.get(value);
    out.push('[');
    for (let i = 0; i < value.length; i++) {
      out.push(i === 0 ? '\n' : ',\n', inner);
      const v: unknown = value[i];
      writeJson(skipped(v) ? null : v, inner, out, texts?.get(String(i)));
    }
    out.push('\n', pad, ']');
  } else if (isObject(value)) {
    const keys = Object.keys(value)
      .filter((k) => !skipped(value[k]))
      .sort(byCodePoint);
    if (keys.length === 0) {
      out.push('{}');
      return;
    }
    const inner = `${pad} `;
    const texts = numberTexts.get(value);
    out.push('{');
    for (const [i, key] of keys.entries()) {
      out.push(i === 0 ? '\n' : ',\n', inner, JSON.stringify(key), ': ');
      writeJson(value[key], inner, out, texts?.get(key));
    }
    out.push('\n', pad, '}');
  } else {
    out.push('null');
  }
}

// ---------------------------------------------------------------------------
// Cell operations. Each one gives a new notebook. An id that is not in the
// notebook does nothing.

const clampIndex = (index: number, length: number) =>
  Math.min(Math.max(0, Math.trunc(index) || 0), length);

function mapCell(nb: Notebook, id: string, change: (cell: NbCell) => NbCell): Notebook {
  const i = nb.cells.findIndex((c) => c.id === id);
  const cell = nb.cells[i];
  if (!cell) return nb;
  const next = change(cell);
  if (next === cell) return nb;
  const cells = [...nb.cells];
  cells[i] = next;
  return { ...nb, cells };
}

/** Insert a new cell at an index. The answer has the id of the new cell. */
export function insertCell(
  nb: Notebook,
  index: number,
  type: NbCellType,
  source = '',
): { nb: Notebook; id: string } {
  const cell = makeCell(type, source, idsOf(nb));
  const cells = [...nb.cells];
  cells.splice(clampIndex(index, cells.length), 0, cell);
  return { nb: { ...nb, cells }, id: cell.id };
}

export interface RemovedCell {
  /** The index of the cell before the delete. */
  index: number;
  cell: NbCell;
}

/** Delete cells. Keep `removed` to undo the delete with `restoreCells`. */
export function deleteCells(
  nb: Notebook,
  ids: readonly string[],
): { nb: Notebook; removed: RemovedCell[] } {
  const drop = new Set(ids);
  const removed: RemovedCell[] = [];
  const cells = nb.cells.filter((cell, index) => {
    if (!drop.has(cell.id)) return true;
    removed.push({ index, cell });
    return false;
  });
  return { nb: removed.length > 0 ? { ...nb, cells } : nb, removed };
}

/** Undo a delete: put the cells back at their indexes. */
export function restoreCells(nb: Notebook, removed: readonly RemovedCell[]): Notebook {
  if (removed.length === 0) return nb;
  const cells = [...nb.cells];
  const taken = idsOf(nb);
  for (const { index, cell } of [...removed].sort((a, b) => a.index - b.index)) {
    // A cell with this id came in after the delete: the cell that comes back gets a new id.
    const back = taken.has(cell.id) ? { ...cell, id: newId(taken) } : cell;
    taken.add(back.id);
    cells.splice(clampIndex(index, cells.length), 0, back);
  }
  return { ...nb, cells };
}

/**
 * Move cells up (a negative delta) or down. Each step moves each cell past
 * the next cell that does not move, so the gaps of a selection stay. A cell
 * at the top or the bottom stays.
 */
export function moveCells(nb: Notebook, ids: readonly string[], delta: number): Notebook {
  const moving = new Set(ids);
  const cells = [...nb.cells];
  const steps = Math.min(Math.abs(Math.trunc(delta) || 0), cells.length);
  let changed = false;
  const swap = (i: number) => {
    const a = cells[i] as NbCell;
    cells[i] = cells[i + 1] as NbCell;
    cells[i + 1] = a;
    changed = true;
  };
  for (let s = 0; s < steps; s++) {
    if (delta < 0) {
      for (let i = 0; i + 1 < cells.length; i++) {
        if (moving.has((cells[i + 1] as NbCell).id) && !moving.has((cells[i] as NbCell).id))
          swap(i);
      }
    } else {
      for (let i = cells.length - 2; i >= 0; i--) {
        if (moving.has((cells[i] as NbCell).id) && !moving.has((cells[i + 1] as NbCell).id))
          swap(i);
      }
    }
  }
  return changed ? { ...nb, cells } : nb;
}

/**
 * Merge cells into the first of them, in the order of the notebook. The
 * sources join with a newline. The merged cell keeps the id, the type and
 * the metadata of the first cell, and it has no outputs.
 */
export function mergeCells(nb: Notebook, ids: readonly string[]): Notebook {
  const pick = new Set(ids);
  const chosen = nb.cells.filter((c) => pick.has(c.id));
  const first = chosen[0];
  if (!first || chosen.length < 2) return nb;
  const merged: NbCell = {
    id: first.id,
    type: first.type,
    source: chosen.map((c) => c.source).join('\n'),
    outputs: [],
    count: null,
    metadata: first.metadata,
    ...(first.language ? { language: first.language } : {}),
  };
  if (first.type !== 'code') {
    const files: Json = {};
    for (const c of chosen) Object.assign(files, c.attachments);
    if (Object.keys(files).length > 0) merged.attachments = files;
  }
  const cells: NbCell[] = [];
  for (const c of nb.cells) {
    if (c === first) cells.push(merged);
    else if (!pick.has(c.id)) cells.push(c);
  }
  return { ...nb, cells };
}

/**
 * Split a cell at a character offset of its source. The new cell comes
 * after it, with the same type. The outputs stay on the first cell. The
 * newlines at the split go away.
 */
export function splitCell(nb: Notebook, id: string, offset: number): Notebook {
  const i = nb.cells.findIndex((c) => c.id === id);
  const cell = nb.cells[i];
  if (!cell) return nb;
  const at = clampIndex(offset, cell.source.length);
  const first: NbCell = { ...cell, source: cell.source.slice(0, at).replace(/\n+$/, '') };
  const second = makeCell(cell.type, cell.source.slice(at).replace(/^\n+/, ''), idsOf(nb));
  if (cell.attachments) second.attachments = cell.attachments;
  if (cell.language) second.language = cell.language;
  const cells = [...nb.cells];
  cells.splice(i, 1, first, second);
  return { ...nb, cells };
}

/** Change the type of a cell. A code cell that becomes Markdown or raw loses its outputs. */
export function changeType(nb: Notebook, id: string, type: NbCellType): Notebook {
  return mapCell(nb, id, (cell) => {
    if (cell.type === type) return cell;
    const { attachments, ...rest } = cell;
    const next: NbCell = { ...rest, type, outputs: [], count: null };
    // A code cell has no attachments.
    if (attachments && type !== 'code') next.attachments = attachments;
    return next;
  });
}

export function setSource(nb: Notebook, id: string, source: string): Notebook {
  return mapCell(nb, id, (cell) => (cell.source === source ? cell : { ...cell, source }));
}

/** The language of a code cell: its own one, or the one of its notebook. */
export function languageIn(nb: Notebook, cell: NbCell): string {
  const { vscode } = cell.metadata;
  const own = isObject(vscode) && typeof vscode.languageId === 'string' ? vscode.languageId : null;
  return cell.language ?? own ?? nbLanguage(nb);
}

/** Give a code cell a language, where its kind of notebook keeps it. */
export function setLanguage(
  nb: Notebook,
  id: string,
  language: string,
  jupyter: boolean,
): Notebook {
  return mapCell(nb, id, (cell) => {
    if (!jupyter) return { ...cell, language };
    const { vscode: _, ...metadata } = cell.metadata;
    if (language !== nbLanguage(nb)) metadata.vscode = { languageId: language };
    return { ...cell, metadata };
  });
}

/**
 * The same notebook with the language of each code cell in its place: a cell comes from an extension,
 * from the clipboard, or from a text that became code. `first`: the language when no cell has one.
 */
export function withLanguages(nb: Notebook, jupyter: boolean, first: string): Notebook {
  let near = nb.cells.find((c) => c.language)?.language ?? first;
  let changed = false;
  const cells = nb.cells.map((cell) => {
    if (cell.type !== 'code') return cell;
    if (jupyter ? !cell.language : cell.language) {
      near = cell.language ?? near;
      return cell;
    }
    changed = true;
    if (!jupyter) return { ...cell, language: near };
    const { language, ...rest } = cell;
    if (language === 'raw') return { ...rest, type: 'raw' as const, outputs: [], count: null };
    if (language === nbLanguage(nb)) return rest;
    return { ...rest, metadata: { ...cell.metadata, vscode: { languageId: language } } };
  });
  return changed ? { ...nb, cells } : nb;
}

/** Clear the outputs and the execution counts of some code cells, or of all of them. */
export function clearOutputs(nb: Notebook, ids?: readonly string[]): Notebook {
  const pick = ids ? new Set(ids) : null;
  let changed = false;
  const cells = nb.cells.map((cell) => {
    if (cell.type !== 'code' || (pick && !pick.has(cell.id))) return cell;
    if (cell.outputs.length === 0 && cell.count === null) return cell;
    changed = true;
    return { ...cell, outputs: [], count: null };
  });
  return changed ? { ...nb, cells } : nb;
}

/** Copies of cells, in the order of the notebook. They get new ids when you paste them. */
export function copyCells(nb: Notebook, ids: readonly string[]): NbCell[] {
  const pick = new Set(ids);
  return nb.cells.filter((c) => pick.has(c.id)).map((c) => ({ ...c }));
}

/** Paste copies of cells at an index. Each copy gets a new id. */
export function pasteCells(nb: Notebook, index: number, cells: readonly NbCell[]): Notebook {
  if (cells.length === 0) return nb;
  const taken = idsOf(nb);
  const copies = cells.map((cell) => {
    const id = newId(taken);
    taken.add(id);
    return { ...cell, id };
  });
  const next = [...nb.cells];
  next.splice(clampIndex(index, next.length), 0, ...copies);
  return { ...nb, cells: next };
}

// ---------------------------------------------------------------------------
// The outputs of the kernel.

const hasControl = (text: string) => text.includes('\r') || text.includes('\b');

/**
 * The screen of a terminal after a text: the finished lines, the characters
 * of the last line and the column of the cursor. A carriage return goes back
 * to the start of the line, a backspace goes back one character, and the next
 * characters write over the old ones.
 */
function screenOf(text: string): { done: string; line: string[]; col: number } {
  let done = '';
  let line: string[] = [];
  let col = 0;
  for (const ch of text) {
    if (ch === '\n') {
      done += `${line.join('')}\n`;
      line = [];
      col = 0;
    } else if (ch === '\r') {
      col = 0;
    } else if (ch === '\b') {
      col = Math.max(0, col - 1);
    } else {
      line[col] = ch;
      col++;
    }
  }
  return { done, line, col };
}

function joinStream(before: string, text: string): { text: string; waits: boolean } {
  const cut = before.lastIndexOf('\n') + 1;
  const tail = before.slice(cut) + text;
  if (!hasControl(tail)) return { text: before + text, waits: false };
  const { done, line, col } = screenOf(tail);
  const waits = col < line.length;
  const wait = waits ? `\r${line.slice(0, col).join('')}` : '';
  return { text: before.slice(0, cut) + done + line.join('') + wait, waits };
}

/**
 * Add stream text to the text before it, as a terminal shows them.
 *
 * A cursor that is not at the end of the last line waits for more text. The
 * text then ends with a carriage return and the characters before the
 * cursor ("Doneing...\rDone"), so the next text writes at the right place.
 * Show a stream with `streamView`.
 */
export function appendStream(before: string, text: string): string {
  return joinStream(before, text).text;
}

/** The stream outputs with a cursor that waits in the middle of the last line. */
const waitingStreams = new WeakSet<object>();

type StreamOutput = Extract<NbOutput, { output_type: 'stream' }>;

/**
 * A stream output with more text. JavaScript copies a long string when the
 * code reads it after a join, so text with no carriage return or backspace
 * joins with no read of the text before it: a long output stays fast.
 */
function addStream(last: StreamOutput | null, out: StreamOutput): StreamOutput {
  const before = last?.text ?? '';
  if (!hasControl(out.text) && !(last && waitingStreams.has(last))) {
    return { ...out, text: before + out.text };
  }
  const joined = joinStream(before, out.text);
  const next = { ...out, text: joined.text };
  if (joined.waits) waitingStreams.add(next);
  return next;
}

/** The text of a stream as a terminal shows it, with no carriage returns or backspaces. */
export function streamView(text: string): string {
  if (!hasControl(text)) return text;
  const { done, line } = screenOf(text);
  return done + line.join('');
}

/** The metadata of an output of the kernel, when it sends one. */
function metadataOf(out: object): Json {
  const metadata = (out as { metadata?: unknown }).metadata;
  return isObject(metadata) ? metadata : {};
}

/**
 * Put one output of the kernel into a cell. `clearNext` comes from a
 * clear_output with wait: the next output clears the cell first. Keep the
 * `clearNext` of the answer for the next output of the run.
 */
export function applyOutput(
  cell: NbCell,
  out: Output,
  state: { clearNext: boolean },
): { cell: NbCell; clearNext: boolean } {
  const add = (o: NbOutput) => {
    const outputs = state.clearNext ? [] : [...cell.outputs];
    const last = outputs[outputs.length - 1];
    if (o.output_type !== 'stream') {
      outputs.push(o);
    } else if (last?.output_type === 'stream' && last.name === o.name) {
      // Stream text of one name joins the text before it.
      outputs[outputs.length - 1] = addStream(last, o);
    } else {
      outputs.push(addStream(null, o));
    }
    return { cell: { ...cell, outputs }, clearNext: false };
  };
  switch (out.type) {
    case 'stream':
      return add({ output_type: 'stream', name: out.name, text: out.text });
    case 'result':
      return add({
        output_type: 'execute_result',
        data: out.data,
        metadata: metadataOf(out),
        execution_count: out.count,
      });
    case 'display':
      return add({
        output_type: 'display_data',
        data: out.data,
        metadata: metadataOf(out),
        displayId: out.displayId,
      });
    case 'error':
      return add({
        output_type: 'error',
        ename: out.ename,
        evalue: out.evalue,
        traceback: out.traceback,
      });
    case 'clear':
      if (out.wait) return { cell, clearNext: true };
      return { cell: cell.outputs.length > 0 ? { ...cell, outputs: [] } : cell, clearNext: false };
    case 'done':
      return {
        cell: cell.count === out.count ? cell : { ...cell, count: out.count },
        clearNext: state.clearNext,
      };
    default:
      // input, input-request, input-reply, restart and update do not change a cell.
      return { cell, clearNext: state.clearNext };
  }
}

/** Give new data to each display with this display id, in all cells. */
export function updateDisplay(
  nb: Notebook,
  displayId: string,
  data: Record<string, unknown>,
): Notebook {
  const hit = (o: NbOutput) => o.output_type === 'display_data' && o.displayId === displayId;
  let changed = false;
  const cells = nb.cells.map((cell) => {
    if (!cell.outputs.some(hit)) return cell;
    changed = true;
    return { ...cell, outputs: cell.outputs.map((o) => (hit(o) ? { ...o, data } : o)) };
  });
  return changed ? { ...nb, cells } : nb;
}

// ---------------------------------------------------------------------------
// Helpers.

/** The language of a notebook in lowercase: kernelspec.language, language_info.name or python. */
export function nbLanguage(nb: Notebook): string {
  const spec = nb.metadata.kernelspec;
  const info = nb.metadata.language_info;
  if (isObject(spec) && typeof spec.language === 'string' && spec.language.trim()) {
    return spec.language.trim().toLowerCase();
  }
  if (isObject(info) && typeof info.name === 'string' && info.name.trim()) {
    return info.name.trim().toLowerCase();
  }
  return 'python';
}

/** The name of the kernel of a notebook ("python3"), or null. */
export function kernelName(nb: Notebook): string | null {
  const spec = nb.metadata.kernelspec;
  return isObject(spec) && typeof spec.name === 'string' && spec.name ? spec.name : null;
}

/** The comment mark of a language, for the cell marks of a script. */
function commentMark(language: string): string {
  switch (language.toLowerCase()) {
    case 'javascript':
    case 'typescript':
    case 'java':
    case 'kotlin':
    case 'scala':
    case 'groovy':
    case 'go':
    case 'rust':
    case 'c':
    case 'c++':
    case 'cpp':
    case 'csharp':
    case 'c#':
    case 'swift':
    case 'dart':
      return '//';
    case 'sql':
    case 'lua':
    case 'haskell':
      return '--';
    case 'matlab':
    case 'octave':
      return '%';
    default:
      return '#';
  }
}

/**
 * The notebook as a script with "# %%" cells: a Markdown cell becomes
 * "# %% [markdown]" with its lines as comments. A language with other
 * comments uses its own mark ("// %%").
 */
export function toScript(nb: Notebook): string {
  const mark = commentMark(nbLanguage(nb));
  const parts = nb.cells.map((cell) => {
    if (cell.type === 'code') return cell.source ? `${mark} %%\n${cell.source}` : `${mark} %%`;
    const lines = cell.source ? cell.source.split('\n') : [];
    const body = lines.map((l) => (l ? `${mark} ${l}` : mark));
    return [`${mark} %% [${cell.type}]`, ...body].join('\n');
  });
  return parts.length > 0 ? `${parts.join('\n\n')}\n` : '';
}

const escapeRegExp = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Read a script with "# %%" cells (the reverse of toScript) as a new notebook. */
export function fromScript(text: string, language: string): Notebook {
  const mark = commentMark(language);
  const cellMark = new RegExp(`^\\s*${escapeRegExp(mark)}\\s*%%(.*)$`);
  const taken = new Set<string>();
  const cells: NbCell[] = [];
  let type: NbCellType = 'code';
  let lines: string[] = [];
  let started = false;
  const flush = () => {
    let a = 0;
    let b = lines.length;
    while (a < b && !lines[a]?.trim()) a++;
    while (b > a && !lines[b - 1]?.trim()) b--;
    const body = lines.slice(a, b);
    if (!started && body.length === 0) return;
    const source = (
      type === 'code'
        ? body
        : body.map((l) => {
            const t = l.trimStart();
            if (t.startsWith(`${mark} `)) return t.slice(mark.length + 1);
            return t.startsWith(mark) ? t.slice(mark.length) : l;
          })
    ).join('\n');
    const cell = makeCell(type, source, taken);
    taken.add(cell.id);
    cells.push(cell);
  };
  for (const line of text.replace(/\r\n?/g, '\n').split('\n')) {
    const m = cellMark.exec(line);
    if (!m) {
      lines.push(line);
      continue;
    }
    flush();
    started = true;
    const tag = (m[1] ?? '').toLowerCase();
    type = /\[(markdown|md)\]/.test(tag) ? 'markdown' : /\[raw\]/.test(tag) ? 'raw' : 'code';
    lines = [];
  }
  flush();
  if (cells.length === 0) cells.push(makeCell('code', '', taken));
  return {
    cells,
    metadata: { language_info: { name: language } },
    nbformat: 4,
    nbformatMinor: 5,
  };
}

export interface NotebookStats {
  cells: number;
  codeCells: number;
  outputs: number;
  /** The size of the text and the data of the outputs, in UTF-8 bytes. */
  outputBytes: number;
}

function utf8Bytes(s: string): number {
  let n = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c < 0x80) n += 1;
    else if (c < 0x800) n += 2;
    else if (c >= 0xd800 && c <= 0xdbff && i + 1 < s.length) {
      n += 4;
      i++;
    } else n += 3;
  }
  return n;
}

const valueBytes = (v: unknown) => utf8Bytes(typeof v === 'string' ? v : (JSON.stringify(v) ?? ''));

export function stats(nb: Notebook): NotebookStats {
  let codeCells = 0;
  let outputs = 0;
  let outputBytes = 0;
  for (const cell of nb.cells) {
    if (cell.type === 'code') codeCells++;
    outputs += cell.outputs.length;
    for (const o of cell.outputs) {
      if (o.output_type === 'stream') outputBytes += utf8Bytes(o.text);
      else if (o.output_type === 'error') {
        outputBytes += utf8Bytes(o.ename) + utf8Bytes(o.evalue);
        for (const line of o.traceback) outputBytes += utf8Bytes(line);
      } else {
        for (const v of Object.values(o.data)) outputBytes += valueBytes(v);
      }
    }
  }
  return { cells: nb.cells.length, codeCells, outputs, outputBytes };
}

/** A new notebook for a kernel, with one empty code cell (nbformat 4.5). */
export function newNotebook(kernel: {
  name: string;
  displayName: string;
  language: string;
}): Notebook {
  return {
    cells: [makeCell('code', '', new Set())],
    metadata: {
      kernelspec: {
        display_name: kernel.displayName,
        language: kernel.language,
        name: kernel.name,
      },
      language_info: { name: kernel.language },
    },
    nbformat: 4,
    nbformatMinor: 5,
  };
}

/** The images that a notebook cell can hold. An SVG shows as an image, so no script of it runs. */
const ATTACHED_IMAGES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/svg+xml'];

/** The images of a Markdown cell ("attachment:chart.png") as data URLs, by name. */
export function attachmentUrls(cell: {
  attachments?: Record<string, unknown> | undefined;
}): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, bundle] of Object.entries(cell.attachments ?? {})) {
    if (!bundle || typeof bundle !== 'object') continue;
    for (const mime of ATTACHED_IMAGES) {
      const raw = (bundle as Record<string, unknown>)[mime];
      const text = Array.isArray(raw) ? raw.join('') : raw;
      if (typeof text !== 'string' || text.length === 0) continue;
      if (mime === 'image/svg+xml' && text.trimStart().startsWith('<')) {
        const bytes = new TextEncoder().encode(text);
        let s = '';
        for (const b of bytes) s += String.fromCharCode(b);
        out[name] = `data:${mime};base64,${btoa(s)}`;
        break;
      }
      const b64 = text.replace(/\s+/g, '');
      if (!/^[A-Za-z0-9+/]+=*$/.test(b64)) continue;
      out[name] = `data:${mime};base64,${b64}`;
      break;
    }
  }
  return out;
}
