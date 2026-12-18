/**
 * Fewer tokens for each question, with nothing of its meaning lost. Pure.
 *
 * Every question that Moss sends to an assistant goes through `thrift` first:
 *
 * - terminal colors, shell marks and carriage-return redraws come out (a model reads them as noise);
 * - spaces at the ends of lines come out, and a run of blank lines becomes one;
 * - a line that repeats three or more times in a row stays once, with the count;
 * - a long block of output (a fenced log, not code) keeps its head and its tail;
 * - a file named twice is attached once.
 *
 * The report says what each way saved, so the screens can show it. A token here is an estimate:
 * four characters, as the providers count English text. The money comes from the price of the
 * model (`priceOf`): the trimmed tokens at the price of fresh input, and the tokens that the program
 * read from its cache at the difference between fresh and cached input. The cache numbers are the
 * ones that the program reports; Moss does not guess them.
 */
import { clean } from '../ansi.ts';
import type { ProviderId, Usage } from './model.ts';

export type ThriftWayId = 'escapes' | 'spaces' | 'repeats' | 'long';

export interface ThriftWay {
  id: ThriftWayId;
  /** Tokens that this way took out (an estimate). */
  saved: number;
}

export interface ThriftReport {
  /** Tokens of the question before and after (estimates). */
  before: number;
  after: number;
  ways: ThriftWay[];
}

export const WAY_WORDS: Record<ThriftWayId, string> = {
  escapes: 'Took out terminal colors and redraws',
  spaces: 'Trimmed blank space',
  repeats: 'Folded repeated lines',
  long: 'Kept the head and tail of long output',
};

/** Tokens of a text, as an estimate: four characters for each token. */
export const tokensOf = (text: string): number => Math.ceil(text.length / 4);

/** A repeated line folds when it shows this many times in a row. */
const REPEAT_MIN = 3;
/** A fenced block of output longer than this keeps its head and tail. */
const LONG_LINES = 400;
const KEEP_HEAD = 120;
const KEEP_TAIL = 120;
/** The info strings of a fence that hold output, not code: only these are shortened. */
const OUTPUT_FENCE = /^(|text|txt|log|logs|output|console|shell-session|terminal)$/i;

function foldRepeats(text: string): string {
  const lines = text.split('\n');
  const out: string[] = [];
  for (let i = 0; i < lines.length; ) {
    const line = lines[i] ?? '';
    let j = i + 1;
    while (j < lines.length && lines[j] === line) j++;
    const n = j - i;
    if (n >= REPEAT_MIN && line.trim() !== '') {
      out.push(line, `… (the line above repeats ${n - 1} more times)`);
    } else for (let k = i; k < j; k++) out.push(line);
    i = j;
  }
  return out.join('\n');
}

function shortenLong(text: string): string {
  const lines = text.split('\n');
  const out: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? '';
    const open = /^(\s*)(`{3,}|~{3,})\s*([^\s`]*)\s*$/.exec(line);
    if (!open) {
      out.push(line);
      continue;
    }
    const fence = open[2] ?? '```';
    let j = i + 1;
    while (j < lines.length && !(lines[j] ?? '').trim().startsWith(fence)) j++;
    const body = lines.slice(i + 1, j);
    out.push(line);
    if (OUTPUT_FENCE.test(open[3] ?? '') && body.length > LONG_LINES) {
      const gone = body.length - KEEP_HEAD - KEEP_TAIL;
      out.push(
        ...body.slice(0, KEEP_HEAD),
        `… ${gone} lines of output left out …`,
        ...body.slice(-KEEP_TAIL),
      );
    } else out.push(...body);
    if (j < lines.length) out.push(lines[j] ?? '');
    i = j;
  }
  return out.join('\n');
}

const trimSpaces = (text: string): string =>
  text
    .replace(/[ \t]+$/gm, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

/** The question with fewer tokens, its files once each, and what each way saved. */
export function thrift(
  text: string,
  files: readonly string[] = [],
): { text: string; files: string[]; report: ThriftReport } {
  const ways: ThriftWay[] = [];
  let now = text;
  const step = (id: ThriftWayId, next: string) => {
    const saved = tokensOf(now) - tokensOf(next);
    if (saved > 0) ways.push({ id, saved });
    now = next;
  };
  step('escapes', clean(now));
  step('spaces', trimSpaces(now));
  step('repeats', foldRepeats(now));
  step('long', shortenLong(now));
  const seen = new Set<string>();
  const once: string[] = [];
  for (const f of files) {
    const path = f.replace(/^\.\//, '');
    if (path && !seen.has(path)) {
      seen.add(path);
      once.push(path);
    }
  }
  return {
    text: now,
    files: once,
    report: { before: tokensOf(text), after: tokensOf(now), ways },
  };
}

// ---- prices ------------------------------------------------------------------------------------

/** US dollars for one million tokens. */
export interface Price {
  input: number;
  cached: number;
  output: number;
}

/**
 * The prices of the Claude models, first-party API rates (Anthropic's model table, November 2026).
 * A cache read costs a tenth of fresh input unless the table names its own price. The first match
 * wins, so a newer version comes before the bare family name ("opus" is Claude Code's alias for
 * the newest Opus).
 */
const CLAUDE_PRICES: ReadonlyArray<[RegExp, Price]> = [
  [/fable[-_ .]?5[-_ .]2/i, { input: 8, cached: 0.2, output: 40 }],
  [/fable[-_ .]?5([-_ .]1)?\b/i, { input: 10, cached: 1, output: 50 }],
  [/fable/i, { input: 8, cached: 0.2, output: 40 }],
  [/opus[-_ .]?5[-_ .]5/i, { input: 4, cached: 0.2, output: 20 }],
  [/opus[-_ .]?(5|4[-_ .][678])\b/i, { input: 5, cached: 0.5, output: 25 }],
  [/opus/i, { input: 4, cached: 0.2, output: 20 }],
  [/sonnet[-_ .]?5[-_ .]5/i, { input: 2, cached: 0.1, output: 10 }],
  [/sonnet[-_ .]?5\b/i, { input: 2, cached: 0.2, output: 10 }],
  [/sonnet[-_ .]?4[-_ .]6/i, { input: 3, cached: 0.3, output: 15 }],
  [/sonnet/i, { input: 2, cached: 0.1, output: 10 }],
  [/haiku[-_ .]?5[-_ .]5/i, { input: 0.1, cached: 0.01, output: 0.5 }],
  [/haiku[-_ .]?4[-_ .]5/i, { input: 1, cached: 0.1, output: 5 }],
  [/haiku/i, { input: 0.1, cached: 0.01, output: 0.5 }],
];

/** The price of a model, or null when Moss does not know it (then the screens show tokens only). */
export function priceOf(provider: ProviderId, model: string | null): Price | null {
  if (provider !== 'claude' || !model || model === 'default') return null;
  return CLAUDE_PRICES.find(([re]) => re.test(model))?.[1] ?? null;
}

/**
 * A price from what a turn cost, for a model with no known price: the shape of the Claude prices
 * (output five times input, a cache read a tenth of input) scaled to the reported cost. The input
 * count holds the cache writes, which cost a quarter more than fresh input: the input weighs 1.25
 * here, so the price is never higher than the real one, and a saving is never overstated.
 */
function priceFromCost(u: Usage): Price | null {
  if (u.costUsd === null || u.costUsd <= 0) return null;
  const weight = 1.25 * u.inputTokens + 0.1 * u.cachedTokens + 5 * u.outputTokens;
  if (weight <= 0) return null;
  const input = (u.costUsd / weight) * 1_000_000;
  return { input, cached: input * 0.1, output: input * 5 };
}

export interface Saving {
  /** The words of the way, and what it saved. */
  label: string;
  tokens: number;
  usd: number | null;
}

export interface Savings {
  /** Tokens of the question before and after the trims (estimates). */
  promptBefore: number;
  promptAfter: number;
  /** What the turn would have cost, and what it cost; null with no price. */
  usdBefore: number | null;
  usdAfter: number | null;
  ways: Saving[];
}

/**
 * What a turn saved: the trims of its question, and the tokens that the program read from its
 * cache. Null when it saved nothing.
 */
export function savingsOf(
  report: ThriftReport | undefined,
  usage: Usage,
  price: Price | null,
): Savings | null {
  const trimmed = report ? Math.max(0, report.before - report.after) : 0;
  const cached = usage.cachedTokens;
  if (trimmed === 0 && cached === 0) return null;
  const p = price ?? priceFromCost(usage);
  const usd = (tokens: number, rate: number) => (p ? (tokens * rate) / 1_000_000 : null);
  const ways: Saving[] = (report?.ways ?? []).map((w) => ({
    label: WAY_WORDS[w.id],
    tokens: w.saved,
    usd: usd(w.saved, p?.input ?? 0),
  }));
  if (cached > 0)
    ways.push({
      label: 'Read from the cache at the lower price',
      tokens: cached,
      usd: usd(cached, (p?.input ?? 0) - (p?.cached ?? 0)),
    });
  const usdAfter =
    usage.costUsd ??
    (p
      ? (usage.inputTokens * p.input + cached * p.cached + usage.outputTokens * p.output) /
        1_000_000
      : null);
  const savedUsd = ways.reduce((n, w) => n + (w.usd ?? 0), 0);
  return {
    promptBefore: report?.before ?? 0,
    promptAfter: report?.after ?? 0,
    usdBefore: usdAfter === null || !p ? null : usdAfter + savedUsd,
    usdAfter: p ? usdAfter : null,
    ways,
  };
}

/** Dollars with enough digits for one question: "$0.0185", "$1.24", "< $0.0001". */
export function fmtUsdFine(n: number): string {
  if (n <= 0) return '$0';
  if (n < 0.0001) return '< $0.0001';
  if (n < 1) return `$${n.toFixed(4)}`;
  return `$${n.toFixed(2)}`;
}
