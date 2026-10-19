/**
 * The checks of a request: the lines of its file that start with ">". They
 * are few and exact:
 *
 *     > status == 200
 *     > status in 200..299
 *     > body.id == 1042            (a number, "a string", true, false, null, or {{a value}})
 *     > body.items[0].sku exists
 *     > body.items[*].qty is number (each item of the list: string, number, boolean, array, object, null)
 *     > body.name contains "tea"   (a part of a string, or an item of a list)
 *     > header.content-type == application/json
 *     > header.content-type contains json
 *     > time < 500 ms
 *
 * `[*]` in a path reads each item of a list: the check passes when each item
 * passes, and fails on a list with no items.
 *
 * A check reads the answer only: never a secret. All functions here are pure.
 */
import { fillValues } from './format.ts';
import { type JsonNode, nodeAt, type PathPart, parseJson, sameNode, shortText } from './json.ts';

/** The types that `is` knows. */
export const JSON_TYPES = ['string', 'number', 'boolean', 'array', 'object', 'null'] as const;
export type JsonType = (typeof JSON_TYPES)[number];

export type Check =
  | { kind: 'status'; value: number }
  | { kind: 'status-in'; from: number; to: number }
  | { kind: 'body'; path: PathPart[]; label: string; value: string }
  | { kind: 'exists'; path: PathPart[]; label: string }
  | { kind: 'type'; path: PathPart[]; label: string; type: JsonType }
  | { kind: 'contains'; path: PathPart[]; label: string; value: string }
  | { kind: 'header'; name: string; value: string }
  | { kind: 'header-contains'; name: string; value: string }
  | { kind: 'time'; ms: number };

export type ParsedCheck = { ok: true; check: Check } | { ok: false; problem: string };

/** In the path of a check, EACH stands for each item of a list ("[*]"). */
export const EACH = '*';

/** The words that tell the forms of a check, for a check that Pulse does not know. */
export const CHECK_FORMS =
  'status == 200, status in 200..299, body.id == 1042, body.id exists, body.id is number, body.name contains "tea", body.items[*].sku exists, header.name == text, header.name contains text, time < 500 ms';

/** The path of a body in a check: ".items[0].sku", ".items[*].sku". */
const PATH = String.raw`((?:\.[A-Za-z_$][\w$-]*|\[(?:\d+|\*)\])*)`;
const BODY_EXISTS = new RegExp(`^body${PATH}\\s+exists$`);
const BODY_IS = new RegExp(`^body${PATH}\\s+is\\s+(\\S+)$`);
const BODY_EQUALS = new RegExp(`^body${PATH}\\s*==\\s*(.+)$`);
const BODY_CONTAINS = new RegExp(`^body${PATH}\\s+contains\\s+(.+)$`);
const HEADER_EQUALS = /^header\.([!#$%&'*+.^_`|~0-9A-Za-z-]+)\s*==\s*(.+)$/;
const HEADER_CONTAINS = /^header\.([!#$%&'*+.^_`|~0-9A-Za-z-]+)\s+contains\s+(.+)$/;

/** "body.items[0].sku" → ["items", 0, "sku"], "items[*].sku" → ["items", EACH, "sku"], or null. */
export function parsePath(text: string): PathPart[] | null {
  if (text === '') return [];
  const out: PathPart[] = [];
  const re = /^(?:\.([A-Za-z_$][\w$-]*)|\[(\d+|\*)\])/;
  let rest = text.startsWith('[') ? text : `.${text}`;
  while (rest.length > 0) {
    const m = re.exec(rest);
    if (!m) return null;
    out.push(m[1] !== undefined ? m[1] : m[2] === '*' ? EACH : Number(m[2]));
    rest = rest.slice(m[0].length);
  }
  return out;
}

/** Read one check (the text after ">"), with the values of the place in it. */
export function parseCheck(text: string, values: ReadonlyMap<string, string>): ParsedCheck {
  if (/\{\{\s*secret\s*:/i.test(text))
    return { ok: false, problem: 'A check cannot read a secret.' };
  const { text: t, missing } = fillValues(text.trim(), values);
  if (missing.length > 0) return { ok: false, problem: `No value for ${missing[0]}` };
  let m = /^status\s*==\s*(\d{3})$/.exec(t);
  if (m) return { ok: true, check: { kind: 'status', value: Number(m[1]) } };
  m = /^status\s+in\s+(\d{3})\s*\.\.\s*(\d{3})$/.exec(t);
  if (m) return { ok: true, check: { kind: 'status-in', from: Number(m[1]), to: Number(m[2]) } };
  m = /^time\s*<\s*(\d+(?:\.\d+)?)\s*ms$/.exec(t);
  if (m) return { ok: true, check: { kind: 'time', ms: Number(m[1]) } };
  m = HEADER_EQUALS.exec(t);
  if (m)
    return {
      ok: true,
      check: { kind: 'header', name: m[1] as string, value: (m[2] as string).trim() },
    };
  m = HEADER_CONTAINS.exec(t);
  if (m)
    return {
      ok: true,
      check: { kind: 'header-contains', name: m[1] as string, value: (m[2] as string).trim() },
    };
  const pathOf = (raw: string) => parsePath(raw.replace(/^\./, ''));
  m = BODY_EXISTS.exec(t);
  if (m) {
    const path = pathOf(m[1] as string);
    if (path) return { ok: true, check: { kind: 'exists', path, label: `body${m[1]}` } };
  }
  m = BODY_IS.exec(t);
  if (m) {
    const path = pathOf(m[1] as string);
    const type = (m[2] as string).toLowerCase();
    if (path && !(JSON_TYPES as readonly string[]).includes(type))
      return { ok: false, problem: `Pulse knows these types: ${JSON_TYPES.join(', ')}.` };
    if (path)
      return {
        ok: true,
        check: { kind: 'type', path, label: `body${m[1]}`, type: type as JsonType },
      };
  }
  m = BODY_EQUALS.exec(t);
  if (m) {
    const path = pathOf(m[1] as string);
    if (path)
      return {
        ok: true,
        check: { kind: 'body', path, label: `body${m[1]}`, value: (m[2] as string).trim() },
      };
  }
  m = BODY_CONTAINS.exec(t);
  if (m) {
    const path = pathOf(m[1] as string);
    if (path)
      return {
        ok: true,
        check: { kind: 'contains', path, label: `body${m[1]}`, value: (m[2] as string).trim() },
      };
  }
  return { ok: false, problem: `Pulse knows these checks: ${CHECK_FORMS}.` };
}

/** What a check reads of an answer. */
export interface CheckAnswer {
  status: number;
  headers: ReadonlyArray<readonly [string, string]>;
  /** The body as JSON, or null. */
  json: JsonNode | null;
  /** The body as text, or null for a body that is not text. */
  text: string | null;
  /** The whole time of the request, in ms. */
  totalMs: number;
}

export interface CheckResult {
  /** The line of the check in the file (1-based). */
  line: number;
  /** The text of the check, as written. */
  text: string;
  /** true: it passed; false: it failed; null: it could not run (see problem). */
  ok: boolean | null;
  /** What the answer had, as it came. */
  got: string;
  /** What the check wanted, when it failed. */
  want: string | null;
  problem: string | null;
}

/** A time for people: one decimal under 10 ms, whole ms above. */
export function msText(ms: number): string {
  if (!Number.isFinite(ms)) return '–';
  // A phase shorter than 0.05 ms is not "0".
  if (ms > 0 && ms < 0.05) return '<0.1';
  if (ms < 10) return `${Math.round(ms * 10) / 10}`;
  return `${Math.round(ms)}`;
}

/** The node that a wanted value means: JSON when it is JSON, else a string. */
function wanted(text: string): JsonNode {
  return parseJson(text) ?? { t: 'str', raw: JSON.stringify(text), value: text };
}

/** The text that `contains` looks for: the value of a "quoted" string, else the text as written. */
function plainOf(text: string): string {
  const n = parseJson(text);
  return n?.t === 'str' ? n.value : text;
}

/** The type of a JSON value, in the words of `is`. */
function typeOf(n: JsonNode): JsonType {
  if (n.t === 'str') return 'string';
  if (n.t === 'num') return 'number';
  if (n.t === 'arr') return 'array';
  if (n.t === 'obj') return 'object';
  return n.raw === 'null' ? 'null' : 'boolean';
}

type BodyCheck = Extract<Check, { kind: 'body' | 'exists' | 'type' | 'contains' }>;

/** What a body check wants, for a check that failed. */
function wantOf(check: BodyCheck): string {
  if (check.kind === 'exists') return 'a value';
  if (check.kind === 'type') return check.type;
  return check.value;
}

/** Run a body check on one node: did it pass, and what the node had. */
function onNode(check: BodyCheck, node: JsonNode | undefined): { ok: boolean; got: string } {
  if (!node) return { ok: false, got: 'missing' };
  const got = shortText(node, 40);
  switch (check.kind) {
    case 'exists':
      return { ok: true, got };
    case 'body':
      return { ok: sameNode(node, wanted(check.value)), got };
    case 'type': {
      const type = typeOf(node);
      return { ok: type === check.type, got: type };
    }
    case 'contains': {
      if (node.t === 'str') return { ok: node.value.includes(plainOf(check.value)), got };
      if (node.t === 'arr') {
        const want = wanted(check.value);
        return { ok: node.items.some((x) => sameNode(x, want)), got };
      }
      if (node.t === 'obj') return { ok: false, got };
      return { ok: node.raw.includes(plainOf(check.value)), got };
    }
  }
}

/** The nodes at a path with EACH in it, with the indexes of each ("[2]"), or why there are none. */
function eachAt(
  root: JsonNode,
  path: readonly PathPart[],
): Array<{ at: string; node: JsonNode | undefined }> | { fail: string } {
  let level: Array<{ at: string; node: JsonNode | undefined }> = [{ at: '', node: root }];
  for (const p of path) {
    if (p !== EACH) {
      level = level.map((x) => ({ at: x.at, node: x.node && nodeAt(x.node, [p]) }));
      continue;
    }
    const next: typeof level = [];
    for (const x of level) {
      const where = x.at ? ` at ${x.at}` : '';
      if (!x.node) return { fail: `missing${where}` };
      if (x.node.t !== 'arr') return { fail: `not a list${where}` };
      if (x.node.items.length === 0) return { fail: `no items${where}` };
      x.node.items.forEach((node, i) => {
        next.push({ at: `${x.at}[${i}]`, node });
      });
    }
    level = next;
  }
  return level;
}

/** Run one check on an answer. */
export function runCheck(check: Check, a: CheckAnswer): Omit<CheckResult, 'line' | 'text'> {
  const pass = (ok: boolean, got: string, want: string) => ({
    ok,
    got,
    want: ok ? null : want,
    problem: null,
  });
  switch (check.kind) {
    case 'status':
      return pass(a.status === check.value, String(a.status), String(check.value));
    case 'status-in':
      return pass(
        a.status >= check.from && a.status <= check.to,
        String(a.status),
        `${check.from}..${check.to}`,
      );
    case 'time':
      return pass(a.totalMs < check.ms, `${msText(a.totalMs)} ms`, `under ${check.ms} ms`);
    case 'header':
    case 'header-contains': {
      const name = check.name.toLowerCase();
      const hit = a.headers.find(([n]) => n.toLowerCase() === name);
      if (!hit) return pass(false, 'no such header', check.value);
      const value = hit[1].trim();
      const ok =
        check.kind === 'header' ? value === check.value : value.includes(plainOf(check.value));
      return pass(ok, value, check.value);
    }
    case 'exists':
    case 'body':
    case 'type':
    case 'contains': {
      // The whole body as text: "body contains" reads any answer, JSON or not.
      if (check.kind === 'contains' && check.path.length === 0 && a.text !== null)
        return pass(
          a.text.includes(plainOf(check.value)),
          shortText({ t: 'str', raw: JSON.stringify(a.text), value: a.text }),
          check.value,
        );
      if (!a.json) {
        if (check.kind === 'body' && check.path.length === 0 && a.text !== null)
          return pass(
            a.text.trim() === check.value,
            shortText({ t: 'str', raw: JSON.stringify(a.text), value: a.text }),
            check.value,
          );
        return { ok: false, got: 'not JSON', want: null, problem: null };
      }
      if (!check.path.includes(EACH)) {
        const r = onNode(check, nodeAt(a.json, check.path));
        return pass(r.ok, r.got, wantOf(check));
      }
      const items = eachAt(a.json, check.path);
      if ('fail' in items) return pass(false, items.fail, wantOf(check));
      for (const it of items) {
        const r = onNode(check, it.node);
        if (!r.ok) return pass(false, `${r.got} at ${it.at}`, wantOf(check));
      }
      return pass(true, `all ${items.length} items`, '');
    }
  }
}

/** Run the checks of a file on an answer. */
export function runChecks(
  checks: ReadonlyArray<{ text: string; line: number }>,
  values: ReadonlyMap<string, string>,
  a: CheckAnswer,
): CheckResult[] {
  return checks.map(({ text, line }) => {
    const parsed = parseCheck(text, values);
    if (!parsed.ok) return { line, text, ok: null, got: '', want: null, problem: parsed.problem };
    return { line, text, ...runCheck(parsed.check, a) };
  });
}

/** The checks that passed and their number: "12 of 13". */
export function passedOf(results: readonly CheckResult[]): { passed: number; of: number } {
  return { passed: results.filter((r) => r.ok === true).length, of: results.length };
}

/**
 * The line of the answer (its id) that a check reads: "body.total == 42.80"
 * reads "$.total". A path with [*] reads its list: "body.items[*].sku exists" reads "$.items".
 */
export function lineOfCheck(text: string): string | null {
  const m = /^body((?:\.[A-Za-z_$][\w$-]*|\[(?:\d+|\*)\])*)\s*(==|exists\b|is\b|contains\b)/.exec(
    text.trim(),
  );
  if (!m) return null;
  const all: string[] = (m[1] as string).match(/[A-Za-z_$][\w$-]*|\d+|\*/g) ?? [];
  const star = all.indexOf('*');
  const path = star < 0 ? all : all.slice(0, star);
  return path.length === 0 ? '$' : `$.${path.join('.')}`;
}
