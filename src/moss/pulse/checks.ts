/**
 * The checks of a request: the lines of its file that start with ">". They
 * are few and exact:
 *
 *     > status == 200
 *     > status in 200..299
 *     > body.id == 1042            (a number, "a string", true, false, null, or {{a value}})
 *     > body.items[0].sku exists
 *     > header.content-type == application/json
 *     > time < 500 ms
 *
 * A check reads the answer only: never a secret. All functions here are pure.
 */
import { fillValues } from './format.ts';
import { type JsonNode, nodeAt, type PathPart, parseJson, sameNode, shortText } from './json.ts';

export type Check =
  | { kind: 'status'; value: number }
  | { kind: 'status-in'; from: number; to: number }
  | { kind: 'body'; path: PathPart[]; label: string; value: string }
  | { kind: 'exists'; path: PathPart[]; label: string }
  | { kind: 'header'; name: string; value: string }
  | { kind: 'time'; ms: number };

export type ParsedCheck = { ok: true; check: Check } | { ok: false; problem: string };

/** The words that tell the forms of a check, for a check that Pulse does not know. */
export const CHECK_FORMS =
  'status == 200, status in 200..299, body.id == 1042, body.id exists, header.name == text, time < 500 ms';

/** "body.items[0].sku" → ["items", 0, "sku"], or null. */
export function parsePath(text: string): PathPart[] | null {
  if (text === '') return [];
  const out: PathPart[] = [];
  const re = /^(?:\.([A-Za-z_$][\w$-]*)|\[(\d+)\])/;
  let rest = text.startsWith('[') ? text : `.${text}`;
  while (rest.length > 0) {
    const m = re.exec(rest);
    if (!m) return null;
    out.push(m[1] !== undefined ? m[1] : Number(m[2]));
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
  m = /^header\.([!#$%&'*+.^_`|~0-9A-Za-z-]+)\s*==\s*(.+)$/.exec(t);
  if (m)
    return {
      ok: true,
      check: { kind: 'header', name: m[1] as string, value: (m[2] as string).trim() },
    };
  m = /^body((?:\.[A-Za-z_$][\w$-]*|\[\d+\])*)\s+exists$/.exec(t);
  if (m) {
    const path = parsePath((m[1] as string).replace(/^\./, ''));
    if (path) return { ok: true, check: { kind: 'exists', path, label: `body${m[1]}` } };
  }
  m = /^body((?:\.[A-Za-z_$][\w$-]*|\[\d+\])*)\s*==\s*(.+)$/.exec(t);
  if (m) {
    const path = parsePath((m[1] as string).replace(/^\./, ''));
    if (path)
      return {
        ok: true,
        check: { kind: 'body', path, label: `body${m[1]}`, value: (m[2] as string).trim() },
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
    case 'header': {
      const name = check.name.toLowerCase();
      const hit = a.headers.find(([n]) => n.toLowerCase() === name);
      if (!hit) return pass(false, 'no such header', check.value);
      return pass(hit[1].trim() === check.value, hit[1].trim(), check.value);
    }
    case 'exists':
    case 'body': {
      if (!a.json) {
        if (check.kind === 'body' && check.path.length === 0 && a.text !== null)
          return pass(
            a.text.trim() === check.value,
            shortText({ t: 'str', raw: JSON.stringify(a.text), value: a.text }),
            check.value,
          );
        return { ok: false, got: 'not JSON', want: null, problem: null };
      }
      const node = nodeAt(a.json, check.path);
      if (check.kind === 'exists')
        return node ? pass(true, shortText(node, 40), '') : pass(false, 'missing', 'a value');
      if (!node) return pass(false, 'missing', check.value);
      return pass(sameNode(node, wanted(check.value)), shortText(node, 40), check.value);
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

/** The line of the answer (its id) that a check reads: "body.total == 42.80" reads "$.total". */
export function lineOfCheck(text: string): string | null {
  const m = /^body((?:\.[A-Za-z_$][\w$-]*|\[\d+\])*)\s*(==|exists)/.exec(text.trim());
  if (!m) return null;
  const path = (m[1] as string).match(/[A-Za-z_$][\w$-]*|\d+/g) ?? [];
  return path.length === 0 ? '$' : `$.${path.join('.')}`;
}
