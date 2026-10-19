/**
 * Helpers for the viewers of an answer: its shape in plain words, the first
 * list of records as a table, a chart for that table, the times of a run,
 * and the table as CSV.
 *
 * All functions here are pure.
 */
import type { JsonNode } from './json.ts';

export type ShapeType =
  | 'string'
  | 'number'
  | 'boolean'
  | 'null'
  | 'object'
  | 'array'
  | 'date'
  | 'mixed';

export interface ShapeRow {
  depth: number;
  key: string;
  type: ShapeType;
  /** A short note in plain words: "5 items", "1,250 to 9,900", "always \"EUR\"", "like pay_9f2c41". */
  note: string;
}

export interface ShapeOptions {
  /** The most rows (300). */
  maxRows?: number;
  /** The most items that Pulse reads of each list (200). */
  maxItems?: number;
}

const MAX_ROWS = 300;
const MAX_ITEMS = 200;
/** The most values that a shape reads in all, so a deep answer stays quick. */
const MAX_NODES = 50_000;
/** The longest text of a value in a note. */
const NOTE_TEXT = 32;
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

const ISO_DATE =
  /^(\d{4})-(\d{2})-(\d{2})(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?$/;

/** True for a date in ISO form: "2026-10-14" or "2026-10-14T09:30:00Z". */
export function isIsoDate(s: string): boolean {
  const m = ISO_DATE.exec(s);
  if (!m) return false;
  const month = Number(m[2]);
  const day = Number(m[3]);
  return month >= 1 && month <= 12 && day >= 1 && day <= 31 && Number.isFinite(Date.parse(s));
}

/** A number with a comma in each group of three digits: "1250" → "1,250". It keeps "12.40". */
function groupDigits(raw: string): string {
  const m = /^(-?)(\d+)(\.\d+)?$/.exec(raw);
  if (!m) return raw;
  return `${m[1]}${(m[2] as string).replace(/\B(?=(\d{3})+(?!\d))/g, ',')}${m[3] ?? ''}`;
}

const count = (n: number) => groupDigits(String(n));

/** A value for a note: on one line, at most 32 characters. */
function short(s: string): string {
  const one = s.replace(/\s+/g, ' ');
  return one.length > NOTE_TEXT ? `${one.slice(0, NOTE_TEXT - 1)}…` : one;
}

/** The day of an ISO date as written (no time zone shift): "14 Oct", or "14 Oct 2026". */
function dayText(iso: string, year: boolean): string {
  const [y, m, d] = iso.slice(0, 10).split('-');
  return `${Number(d)} ${MONTHS[Number(m) - 1]}${year ? ` ${y}` : ''}`;
}

// ---- The shape of an answer ----------------------------------------------------------------------

/** What Pulse saw at one place of the answer, across the items of the lists above it. */
interface Seen {
  /** The values read here (null too). */
  n: number;
  nulls: number;
  strs: number;
  /** The strings that are ISO dates. */
  dates: number;
  /** Up to 4 distinct strings. */
  distinct: Set<string>;
  firstText: string | null;
  dateMin: { t: number; text: string } | null;
  dateMax: { t: number; text: string } | null;
  nums: number;
  numMin: { v: number; raw: string } | null;
  numMax: { v: number; raw: string } | null;
  bools: number;
  trues: number;
  objs: number;
  keys: Map<string, Seen>;
  arrs: number;
  lenMin: number;
  lenMax: number;
  items: Seen | null;
  /** A list here had more items than Pulse reads. */
  capped: boolean;
}

function seen(): Seen {
  return {
    n: 0,
    nulls: 0,
    strs: 0,
    dates: 0,
    distinct: new Set(),
    firstText: null,
    dateMin: null,
    dateMax: null,
    nums: 0,
    numMin: null,
    numMax: null,
    bools: 0,
    trues: 0,
    objs: 0,
    keys: new Map(),
    arrs: 0,
    lenMin: Number.POSITIVE_INFINITY,
    lenMax: 0,
    items: null,
    capped: false,
  };
}

function read(s: Seen, node: JsonNode, budget: { left: number }, maxItems: number): void {
  if (budget.left <= 0) return;
  budget.left--;
  s.n++;
  if (node.t === 'lit') {
    if (node.raw === 'null') s.nulls++;
    else {
      s.bools++;
      if (node.raw === 'true') s.trues++;
    }
  } else if (node.t === 'num') {
    s.nums++;
    if (!s.numMin || node.value < s.numMin.v) s.numMin = { v: node.value, raw: node.raw };
    if (!s.numMax || node.value > s.numMax.v) s.numMax = { v: node.value, raw: node.raw };
  } else if (node.t === 'str') {
    s.strs++;
    const v = node.value;
    if (s.distinct.size <= 3) s.distinct.add(v);
    if (s.firstText === null && v !== '') s.firstText = v;
    if (isIsoDate(v)) {
      s.dates++;
      const t = Date.parse(v);
      if (!s.dateMin || t < s.dateMin.t) s.dateMin = { t, text: v };
      if (!s.dateMax || t > s.dateMax.t) s.dateMax = { t, text: v };
    }
  } else if (node.t === 'obj') {
    s.objs++;
    // The first entry of a key wins, as nodeAt reads it.
    const here = new Set<string>();
    for (const [k, v] of node.entries) {
      if (here.has(k)) continue;
      here.add(k);
      let child = s.keys.get(k);
      if (!child) {
        child = seen();
        s.keys.set(k, child);
      }
      read(child, v, budget, maxItems);
    }
  } else {
    s.arrs++;
    s.lenMin = Math.min(s.lenMin, node.items.length);
    s.lenMax = Math.max(s.lenMax, node.items.length);
    if (node.items.length > maxItems) s.capped = true;
    const items = s.items ?? seen();
    s.items = items;
    for (const item of node.items.slice(0, maxItems)) read(items, item, budget, maxItems);
  }
}

function typeOf(s: Seen): ShapeType {
  const kinds = kindsOf(s);
  if (kinds.length === 0) return 'null';
  return kinds.length === 1 ? (kinds[0] as ShapeType) : 'mixed';
}

/** The kinds of the values that are not null. */
function kindsOf(s: Seen): ShapeType[] {
  const out: ShapeType[] = [];
  if (s.strs > 0) out.push(s.dates === s.strs ? 'date' : 'string');
  if (s.nums > 0) out.push('number');
  if (s.bools > 0) out.push('boolean');
  if (s.objs > 0) out.push('object');
  if (s.arrs > 0) out.push('array');
  return out;
}

/** "a, b or c". */
function either(words: readonly string[]): string {
  if (words.length <= 1) return words[0] ?? '';
  return `${words.slice(0, -1).join(', ')} or ${words[words.length - 1]}`;
}

const ITEM_WORDS: Partial<Record<ShapeType, [string, string]>> = {
  string: ['string', 'strings'],
  number: ['number', 'numbers'],
  date: ['date', 'dates'],
  array: ['list', 'lists'],
};

function stringNote(s: Seen): string {
  const values = [...s.distinct];
  if (values.length === 1) {
    const v = JSON.stringify(short(values[0] as string));
    return s.strs > 1 ? `always ${v}` : v;
  }
  if (values.length <= 3 && s.strs > values.length)
    return either(values.map((v) => JSON.stringify(short(v))));
  return `like ${short(s.firstText ?? '')}`;
}

function dateNote(s: Seen): string {
  const min = s.dateMin?.text ?? '';
  const max = s.dateMax?.text ?? '';
  if (s.distinct.size === 1)
    return s.dates > 1 ? `always ${dayText(min, true)}` : dayText(min, true);
  if (min.slice(0, 10) === max.slice(0, 10)) return dayText(min, true);
  const sameYear = min.slice(0, 4) === max.slice(0, 4);
  return `${dayText(min, !sameYear)} to ${dayText(max, !sameYear)}`;
}

function numberNote(s: Seen): string {
  const min = s.numMin as { v: number; raw: string };
  const max = s.numMax as { v: number; raw: string };
  if (s.nums === 1) return groupDigits(min.raw);
  if (min.v === max.v) return `always ${groupDigits(min.raw)}`;
  return `${groupDigits(min.raw)} to ${groupDigits(max.raw)}`;
}

function boolNote(s: Seen): string {
  if (s.bools === 1) return s.trues === 1 ? 'true' : 'false';
  if (s.trues === s.bools) return 'always true';
  if (s.trues === 0) return 'always false';
  return 'true or false';
}

function arrayNote(s: Seen, maxItems: number): string {
  const items = s.items;
  const kind = items ? typeOf(items) : 'null';
  const [one, many] = ITEM_WORDS[kind] ?? ['item', 'items'];
  let text: string;
  if (s.lenMax === 0) text = 'empty';
  else if (s.lenMin === s.lenMax) text = `${count(s.lenMax)} ${s.lenMax === 1 ? one : many}`;
  else text = `${count(s.lenMin)} to ${count(s.lenMax)} ${many}`;
  // A list of plain values has no rows below it: its note tells of its values.
  if (items && s.lenMax > 0 && (kind === 'string' || kind === 'number' || kind === 'date'))
    text += ` · ${noteOf(items, kind, maxItems)}`;
  if (s.capped) text += ` · shape of the first ${count(maxItems)}`;
  return text;
}

function noteOf(s: Seen, type: ShapeType, maxItems: number): string {
  switch (type) {
    case 'string':
      return stringNote(s);
    case 'date':
      return dateNote(s);
    case 'number':
      return numberNote(s);
    case 'boolean':
      return boolNote(s);
    case 'null':
      return s.n > 1 ? 'always null' : '';
    case 'object':
      return s.keys.size === 0
        ? 'empty'
        : `${count(s.keys.size)} ${s.keys.size === 1 ? 'key' : 'keys'}`;
    case 'array':
      return arrayNote(s, maxItems);
    case 'mixed':
      return either(kindsOf(s));
  }
}

interface Emit {
  rows: ShapeRow[];
  maxRows: number;
  maxItems: number;
}

/** The rows of one place: its row, then the rows below it. `of` is the number of objects above it. */
function emit(key: string, s: Seen, depth: number, of: number, out: Emit): void {
  if (out.rows.length >= out.maxRows) return;
  const type = typeOf(s);
  const parts = [noteOf(s, type, out.maxItems)];
  if (of > 1 && s.n < of) parts.push(`in ${count(s.n)} of ${count(of)} items`);
  if (s.nulls > 0 && type !== 'null') parts.push('sometimes null');
  out.rows.push({ depth, key, type, note: parts.filter((p) => p !== '').join(' · ') });
  below(s, depth + 1, out);
}

/** The rows below a place: the keys of its objects, and the keys of the objects in its lists. */
function below(s: Seen, depth: number, out: Emit): void {
  for (const [k, child] of s.keys) emit(k, child, depth, s.objs, out);
  // A list shows the keys of its objects right below it (a list of lists, below that).
  let items = s.items;
  while (items) {
    for (const [k, child] of items.keys) emit(k, child, depth, items.objs, out);
    items = items.items;
  }
}

/**
 * The shape of an answer in plain words, a row for each key. The keys of a
 * root object are the rows of depth 0; a root that is not an object gives a
 * first row with an empty key. The items of a list of objects merge into one
 * shape (Pulse reads at most 200 items of each list), and a key that is not
 * in each item says so ("in 3 of 5 items"). At most 300 rows.
 */
export function shapeOf(root: JsonNode, opts: ShapeOptions = {}): ShapeRow[] {
  const maxItems = Math.max(1, opts.maxItems ?? MAX_ITEMS);
  const out: Emit = { rows: [], maxRows: opts.maxRows ?? MAX_ROWS, maxItems };
  const s = seen();
  read(s, root, { left: MAX_NODES }, maxItems);
  if (root.t === 'obj') below(s, 0, out);
  else emit('', s, 0, 1, out);
  return out.rows;
}

// ---- A table of records --------------------------------------------------------------------------

export interface Table {
  /** Where the list is: "body" for a root list, else "body.data". */
  path: string;
  rows: Array<Record<string, unknown>>;
  columns: string[];
}

/** The most items that give the columns of a table. */
const COLUMN_ITEMS = 50;

/**
 * A JSON value as a plain value: a number stays a number unless it is too
 * large to keep each digit (then it stays its text, "12345678901234567890").
 */
function plain(n: JsonNode): unknown {
  switch (n.t) {
    case 'str':
      return n.value;
    case 'num':
      return Number.isFinite(n.value) &&
        (!Number.isInteger(n.value) || Number.isSafeInteger(n.value))
        ? n.value
        : n.raw;
    case 'lit':
      return n.raw === 'null' ? null : n.raw === 'true';
    case 'arr':
      return n.items.map(plain);
    case 'obj':
      return record(n.entries);
  }
}

/** The entries of an object as a record (the first entry of a key wins). */
function record(entries: ReadonlyArray<[string, JsonNode]>): Record<string, unknown> {
  const kept: Array<[string, unknown]> = [];
  const keys = new Set<string>();
  for (const [k, v] of entries) {
    if (keys.has(k)) continue;
    keys.add(k);
    kept.push([k, plain(v)]);
  }
  return Object.fromEntries(kept);
}

const isRecords = (n: JsonNode): n is { t: 'arr'; items: JsonNode[] } =>
  n.t === 'arr' && n.items.length > 0 && n.items.slice(0, COLUMN_ITEMS).every((i) => i.t === 'obj');

/**
 * The first list of objects of an answer as a table: the root list, or the
 * first such member, breadth first ("body.data" before "body.meta.pages").
 * The columns are the keys of the first 50 items, in the order Pulse first
 * sees them. A nested object or list stays as one value. Null when the
 * answer has no list of objects.
 */
export function rowsOf(root: JsonNode, base = 'body'): Table | null {
  const queue: Array<[JsonNode, string]> = [[root, base]];
  for (let i = 0; i < queue.length && i < MAX_NODES; i++) {
    const [n, path] = queue[i] as [JsonNode, string];
    if (isRecords(n)) {
      const columns: string[] = [];
      const known = new Set<string>();
      for (const item of n.items.slice(0, COLUMN_ITEMS)) {
        if (item.t !== 'obj') continue;
        for (const [k] of item.entries) {
          if (known.has(k)) continue;
          known.add(k);
          columns.push(k);
        }
      }
      const rows = n.items.flatMap((item) => (item.t === 'obj' ? [record(item.entries)] : []));
      return { path, rows, columns };
    }
    if (n.t === 'obj')
      for (const [k, v] of n.entries)
        if (v.t === 'obj' || v.t === 'arr') queue.push([v, `${path}.${k}`]);
  }
  return null;
}

export interface Chart {
  x: string;
  y: string;
  type: 'bar' | 'line';
}

/** A column that names a record (id, order_id, userId): a poor measure for a chart. */
const ID_COLUMN = /^(id|Id|ID)$|[_-](id|ID)$|[a-z0-9](Id|ID)$/;

/** The kind of the values of a column in the first 50 rows, or null when they differ. */
function columnKind(rows: ReadonlyArray<Record<string, unknown>>, col: string) {
  let kind: 'number' | 'date' | 'string' | null = null;
  for (const r of rows.slice(0, COLUMN_ITEMS)) {
    const v = r[col];
    if (v === null || v === undefined) continue;
    const k =
      typeof v === 'number'
        ? 'number'
        : typeof v === 'string'
          ? isIsoDate(v)
            ? 'date'
            : 'string'
          : null;
    if (k === null) return null;
    if (kind === null || kind === k) kind = k;
    else if (kind !== 'number' && k !== 'number') kind = 'string';
    else return null;
  }
  return kind;
}

/**
 * A chart for a table: y is the first column of numbers (a column like "id"
 * only when no other one is there), x the first column of dates (a line) or
 * else the first column of strings (bars). Null when it has none.
 */
export function chartOf(table: Pick<Table, 'rows' | 'columns'> | null): Chart | null {
  if (!table || table.rows.length === 0) return null;
  const kinds = table.columns.map((c) => [c, columnKind(table.rows, c)] as const);
  const numbers = kinds.filter(([, k]) => k === 'number').map(([c]) => c);
  const y = numbers.find((c) => !ID_COLUMN.test(c)) ?? numbers[0];
  if (!y) return null;
  const date = kinds.find(([, k]) => k === 'date')?.[0];
  if (date) return { x: date, y, type: 'line' };
  const text = kinds.find(([, k]) => k === 'string')?.[0];
  return text ? { x: text, y, type: 'bar' } : null;
}

// ---- Times and CSV -------------------------------------------------------------------------------

/**
 * The times of a run (ms): the count, the median, the 95th percentile (both
 * by nearest rank), the least and the most. A time that is not a finite
 * number does not count. No time gives zeros.
 */
export function stats(times: readonly number[]): {
  n: number;
  p50: number;
  p95: number;
  min: number;
  max: number;
} {
  const xs = times.filter((t) => Number.isFinite(t)).sort((a, b) => a - b);
  const n = xs.length;
  if (n === 0) return { n: 0, p50: 0, p95: 0, min: 0, max: 0 };
  const rank = (q: number) => xs[Math.min(n - 1, Math.max(0, Math.ceil(q * n) - 1))] as number;
  return { n, p50: rank(0.5), p95: rank(0.95), min: xs[0] as number, max: xs[n - 1] as number };
}

/** A cell of CSV (RFC 4180): quoted when it holds a comma, a quote or a line break. */
function csvCell(v: unknown): string {
  const s =
    v === null || v === undefined
      ? ''
      : typeof v === 'string'
        ? v
        : typeof v === 'object'
          ? JSON.stringify(v)
          : String(v);
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

/**
 * A table as CSV (RFC 4180): a line of column names, then a line for each
 * row, each line ends with CRLF. A nested object or list is its JSON text,
 * null is an empty cell. The values stay as they are: a cell may start with
 * "=", so a spreadsheet may read it as a formula.
 */
export function csvOf(table: Pick<Table, 'rows' | 'columns'>): string {
  const lines = [
    table.columns.map(csvCell).join(','),
    ...table.rows.map((r) => table.columns.map((c) => csvCell(r[c])).join(',')),
  ];
  return `${lines.join('\r\n')}\r\n`;
}
