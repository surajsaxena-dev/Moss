/**
 * Crash links in an output text: the code places of the repo (crash.ts) on
 * top of the ANSI colors of the text (ansi.ts). The text splits into runs:
 * plain runs, and link runs that open a file of the repo at a line.
 *
 * - Only the places that name a file of the repo become links.
 * - A long output gets links only in its last 256 KB, where a crash or a
 *   failed test usually is. The rest stays plain text with its colors.
 *
 * The functions are pure, so the tests can check them with no browser.
 */
import { type AnsiSpan, plain } from './ansi.ts';
import { type CodeLocation, findLocations } from './crash.ts';

/** A function from a code place to a file of the repo, or null (crash.ts makeResolver). */
export type Resolver = (loc: CodeLocation) => string | null;

/** A link in the plain text (the text without ANSI codes). */
export interface CrashLink {
  start: number;
  end: number;
  /** The repo path of the file. */
  path: string;
  line: number;
  column: number;
}

/** A part of the text with one style. */
export type Piece = AnsiSpan;

/** Pieces of the text in a row: a link, or plain text (link null). */
export interface CrashRun {
  link: CrashLink | null;
  pieces: Piece[];
}

/** The part of a long text that gets links: the last 256 KB. */
export const LINK_TAIL = 256 * 1024;

/** The links of a plain text: its places that are files of the repo, in the order of the text. */
export function crashLinks(plain: string, resolve: Resolver, tail = LINK_TAIL): CrashLink[] {
  let from = Math.max(0, plain.length - tail);
  if (from > 0) {
    // Start at the start of a line, so a path is not cut in two.
    const nl = plain.indexOf('\n', from);
    from = nl < 0 ? plain.length : nl + 1;
  }
  const part = from > 0 ? plain.slice(from) : plain;
  const out: CrashLink[] = [];
  for (const loc of findLocations(part)) {
    const path = resolve(loc);
    if (path) {
      out.push({
        start: loc.start + from,
        end: loc.end + from,
        path,
        line: loc.line,
        column: loc.column,
      });
    }
  }
  return out;
}

const sameStyle = (a: Piece, b: Piece) => a.fg === b.fg && a.bg === b.bg && a.bold === b.bold;

/**
 * Split the styled spans of a text at its links. `links` are in the order
 * of the text and do not overlap (crashLinks gives them so).
 */
export function crashRuns(spans: readonly AnsiSpan[], links: readonly CrashLink[]): CrashRun[] {
  const out: CrashRun[] = [];
  let current: CrashRun | null = null;
  const push = (link: CrashLink | null, piece: Piece) => {
    if (!piece.text) return;
    if (!current || current.link !== link) {
      current = { link, pieces: [] };
      out.push(current);
    }
    const last = current.pieces[current.pieces.length - 1];
    if (last && sameStyle(last, piece)) last.text += piece.text;
    else current.pieces.push(piece);
  };
  let next = 0;
  let pos = 0;
  for (const s of spans) {
    let at = 0;
    while (at < s.text.length) {
      const abs = pos + at;
      while (next < links.length && (links[next] as CrashLink).end <= abs) next++;
      const link = links[next];
      let end = s.text.length;
      let inLink: CrashLink | null = null;
      if (link && link.start <= abs) {
        inLink = link;
        end = Math.min(end, link.end - pos);
      } else if (link) {
        end = Math.min(end, link.start - pos);
      }
      push(inLink, { text: s.text.slice(at, end), fg: s.fg, bg: s.bg, bold: s.bold });
      at = end;
    }
    pos += s.text.length;
  }
  return out;
}

/** The last line of an output that has words, with no ANSI codes. It reads only the end of the text. */
export function lastLine(text: string, max = 140): string {
  const lines = plain(text.slice(-4096)).split(/\r\n|\r|\n/);
  for (let i = lines.length - 1; i >= 0; i--) {
    const l = (lines[i] as string).trim();
    if (l) return l.length > max ? `${l.slice(0, max - 1)}…` : l;
  }
  return '';
}

/**
 * The place of a failed test: the first place of its message in its own
 * file (where the test failed), else the line of the test. Runners such as
 * node --test give no line; the stack in the message has it.
 */
export function failurePlace(
  failure: { file: string | null; line: number; message: string | null },
  resolve: Resolver | null,
): { line: number; column: number } {
  if (resolve && failure.file && failure.message) {
    for (const loc of findLocations(failure.message)) {
      if (resolve(loc) === failure.file) return { line: loc.line, column: loc.column };
    }
  }
  return { line: failure.line, column: 1 };
}
