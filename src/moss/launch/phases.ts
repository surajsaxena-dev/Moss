/**
 * The output of a step: clean text, its parts (the bars of the Run tab) and
 * what may be kept. All of it is pure, so the tests check it with no browser.
 *
 * A terminal gives raw text with colors and with carriage returns. A part is a
 * phase of the run that a build tool or a test runner names in its output
 * ("Compile", "Run the tests", a test file). The tracker sees each finished
 * line once and notes when a new part begins.
 */
import { plain } from '../ansi.ts';

/** How much output the page keeps while a step runs, and how much it keeps for the Logs. */
export const LIVE_CHARS = 12_000;
export const KEPT_CHARS = 2_400;

// biome-ignore lint/suspicious/noControlCharactersInRegex: the escape character starts each code
const OSC = /\u001b\][\s\S]*?(?:\u0007|\u001b\\)/g;
// biome-ignore lint/suspicious/noControlCharactersInRegex: the escape character starts each code
const CHARSET = /\u001b[()][0-9A-Za-z]|\u001b[=>78]/g;
// biome-ignore lint/suspicious/noControlCharactersInRegex: control characters of a terminal
const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001a\u001c-\u001f\u007f]/g;

/**
 * Clean text: no colors, no marks of the shell (OSC 133 and the like), and a carriage return keeps the
 * last write of its line.
 */
export function clean(raw: string): string {
  return plain(raw.replace(OSC, '').replace(CHARSET, ''))
    .replace(CONTROL, '')
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((raw) => {
      // A line break written as CR LF leaves a CR at the end: it does not wipe the line.
      const line = raw.replace(/\r+$/, '');
      const at = line.lastIndexOf('\r');
      return at >= 0 ? line.slice(at + 1) : line;
    })
    .join('\n');
}

/** The last characters of a text, from the start of a line when it can. */
export function tailOf(text: string, max: number): string {
  if (text.length <= max) return text;
  const cut = text.slice(text.length - max);
  const nl = cut.indexOf('\n');
  return nl >= 0 && nl < 200 ? cut.slice(nl + 1) : cut;
}

const SECRET_KEY =
  /\b([A-Z0-9_]*(?:PASSWORD|PASSWD|SECRET|TOKEN|API_?KEY|ACCESS_?KEY|PRIVATE_?KEY|CREDENTIAL)[A-Z0-9_]*)\s*([=:])\s*(\S+)/gi;

/**
 * Take values that look like secrets out of a text before it goes to the
 * storage of the browser: KEY=value for a key that names a secret, a bearer
 * token, an AWS access key and a long run of base64.
 */
export function redact(text: string): string {
  return (
    text
      .replace(SECRET_KEY, (_m, k: string, sep: string) => `${k}${sep}••••••`)
      .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{12,}/g, '$1 ••••••')
      .replace(/\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g, '••••••')
      // A long run of base64 (a key): not a path, which has letters and slashes too.
      .replace(/\b[A-Za-z0-9+/]{40,}={0,2}(?![A-Za-z0-9+/=])/g, (run) =>
        /[A-Z]/.test(run) &&
        /[a-z]/.test(run) &&
        /\d/.test(run) &&
        (run.match(/\//g)?.length ?? 0) < 3
          ? '••••••'
          : run,
      )
  );
}

/** One part of a run, as the Run tab draws it. Times are in milliseconds from the start of the run. */
export interface Part {
  name: string;
  from: number;
  to: number;
  ok: boolean;
}

const MAVEN_GOALS: Record<string, string> = {
  'resources:resources': 'Get the files',
  'compiler:compile': 'Compile',
  'resources:testResources': 'Get the test files',
  'compiler:testCompile': 'Compile the tests',
  'surefire:test': 'Run the tests',
  'failsafe:integration-test': 'Run the integration tests',
  'jar:jar': 'Package',
  'spring-boot:repackage': 'Package',
};

const words = (camel: string): string => {
  const s = camel
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/[-_:]+/g, ' ')
    .trim()
    .toLowerCase();
  return s ? s[0]?.toUpperCase() + s.slice(1) : camel;
};

/** The part that a line of output begins, or null. */
export function phaseOf(line: string): string | null {
  let m = /^\[INFO\] --- (?:maven-)?([\w.-]+?)(?:-plugin)?:[\w.-]+:([\w.-]+)/.exec(line);
  if (m) {
    const plugin = (m[1] ?? '').replace(/-maven$/, '');
    return MAVEN_GOALS[`${plugin}:${m[2]}`] ?? words(`${plugin} ${m[2]}`);
  }
  m = /^> Task :(?:[\w.-]+:)*([\w-]+)/.exec(line);
  if (m) return words(m[1] ?? '');
  m = /^> [^\s>]+@\S+ (\S+)/.exec(line);
  if (m) return words(m[1] ?? '');
  m = /^\s*(?:✓|✔|✗|✕|×|❯|PASS|FAIL)\s+(?:\S+\/)?(\S+\.(?:test|spec)\.\w+)/.exec(line);
  if (m) return m[1] ?? null;
  m = /^(?:\S*\/)?(test_?\w*\.py|\w+_test\.py)\s+[.FEsxX]+/.exec(line);
  if (m) return m[1] ?? null;
  m = /^\s*(Downloading|Downloaded)\s/.exec(line);
  if (m) return 'Get the libraries';
  m = /^\s*Compiling\s+\S+/.exec(line);
  if (m) return 'Compile';
  m = /^\s*Running\s+(?:unittests|tests)\b/.exec(line);
  if (m) return 'Run the tests';
  m = /^\s*Doc-tests\s/.exec(line);
  if (m) return 'Run the doc tests';
  m = /^(?:ok|FAIL)\s+(\S+)\s/.exec(line);
  if (m) return m[1] ?? null;
  m = /^#\d+ \[[^\]]*\]\s+(\w+)/.exec(line);
  if (m) return words(m[1] ?? '');
  m = /^\s*Container\s+\S+\s+(Creating|Created|Starting|Started)\b/.exec(line);
  if (m) return 'Start the containers';
  return null;
}

const BAD_LINE = /\b(FAIL|FAILED|ERROR|BUILD FAILURE)\b|[✕✗×]/;

/** Follows the output of one run and notes its parts, with the time of each. */
export class PhaseTracker {
  private carry = '';
  private readonly list: Array<{ name: string; at: number; bad: boolean }> = [];
  private readonly started: number;
  /** All the text that was fed, cleaned, for the tail. */
  private text = '';

  constructor(started: number) {
    this.started = started;
  }

  /** Give a new chunk of output with the time it came. */
  feed(chunk: string, now: number): void {
    this.text = tailOf(this.text + clean(chunk), LIVE_CHARS * 2);
    const lines = (this.carry + chunk).split('\n');
    this.carry = lines.pop() ?? '';
    for (const raw of lines) {
      const line = clean(raw);
      const name = phaseOf(line);
      const last = this.list[this.list.length - 1];
      if (name && last?.name !== name) this.list.push({ name, at: now - this.started, bad: false });
      if (BAD_LINE.test(line)) {
        const cur = this.list[this.list.length - 1];
        if (cur) cur.bad = true;
      }
    }
  }

  /** The text of the run so far (cleaned). */
  output(): string {
    // A terminal often starts with an empty line: the output starts at the first line with text.
    return tailOf(this.text + clean(this.carry), LIVE_CHARS).replace(/^\s*\n/, '');
  }

  /** The parts, closed at `ms` (the length of the run). `failed` marks the last part as failed. */
  parts(ms: number, failed: boolean, fallback: string): Part[] {
    if (this.list.length < 2)
      return [{ name: this.list[0]?.name ?? fallback, from: 0, to: Math.max(ms, 1), ok: !failed }];
    const merged = this.list.slice(0, 7);
    // More than seven parts: the rest joins the last one.
    const rest = this.list.slice(7);
    const out: Part[] = merged.map((p, i) => {
      const next = merged[i + 1]?.at ?? rest[0]?.at ?? ms;
      const last = i === merged.length - 1 && rest.length === 0;
      return {
        name: p.name,
        from: i === 0 ? 0 : p.at,
        to: Math.max(next, p.at + 1),
        ok: !p.bad && !(failed && last),
      };
    });
    if (rest.length > 0)
      out.push({
        name: `${rest.length} more`,
        from: rest[0]?.at ?? ms,
        to: Math.max(ms, (rest[0]?.at ?? 0) + 1),
        ok: !rest.some((r) => r.bad) && !failed,
      });
    return out;
  }
}

/** The text of a time: "0.4 s", "41 s", "1 min 42 s". */
export function secs(ms: number): string {
  if (ms < 10_000) return `${(ms / 1000).toFixed(1)} s`;
  if (ms < 60_000) return `${Math.round(ms / 1000)} s`;
  const m = Math.floor(ms / 60_000);
  return `${m} min ${Math.round((ms % 60_000) / 1000)} s`;
}
