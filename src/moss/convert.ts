/**
 * Conversions between the Language Server Protocol and CodeMirror: places,
 * edits, completion kinds, hover text and diagnostics. The functions are
 * pure, so the tests can check them with no browser.
 *
 * LSP counts characters in UTF-16 code units, as JavaScript strings do, so a
 * character number is an offset in the line.
 */
import type { Text } from '@codemirror/state';

export interface Position {
  line: number;
  character: number;
}

export interface Range {
  start: Position;
  end: Position;
}

export interface TextEdit {
  range: Range;
  newText: string;
}

/** The offset of a place in a document. A place past the end comes to the end. */
export function offsetOf(doc: Text, p: Position): number {
  if (p.line < 0) return 0;
  if (p.line >= doc.lines) return doc.length;
  const line = doc.line(p.line + 1);
  return Math.min(line.to, line.from + Math.max(0, p.character));
}

export function positionOf(doc: Text, offset: number): Position {
  const line = doc.lineAt(Math.max(0, Math.min(offset, doc.length)));
  return { line: line.number - 1, character: offset - line.from };
}

/** Edits as CodeMirror changes, in the coordinates of the document before them. */
export function changesOf(
  doc: Text,
  edits: readonly TextEdit[],
): Array<{ from: number; to: number; insert: string }> {
  const out = edits
    .map((e) => ({
      from: offsetOf(doc, e.range.start),
      to: offsetOf(doc, e.range.end),
      insert: e.newText,
    }))
    .sort((a, b) => a.from - b.from || a.to - b.to);
  // Overlapping edits are not valid in LSP. Keep the first one of each overlap.
  const kept: typeof out = [];
  let end = -1;
  for (const c of out) {
    if (c.from < end) continue;
    kept.push(c);
    end = c.to;
  }
  return kept;
}

/** The text after a list of edits, for a plain string. */
export function applyEdits(text: string, edits: readonly TextEdit[]): string {
  const lines = text.split('\n');
  const starts: number[] = [];
  let at = 0;
  for (const l of lines) {
    starts.push(at);
    at += l.length + 1;
  }
  const off = (p: Position) =>
    p.line >= lines.length
      ? text.length
      : (starts[p.line] as number) + Math.min(p.character, (lines[p.line] as string).length);
  const sorted = [...edits].sort(
    (a, b) => off(b.range.start) - off(a.range.start) || off(b.range.end) - off(a.range.end),
  );
  let out = text;
  for (const e of sorted)
    out = out.slice(0, off(e.range.start)) + e.newText + out.slice(off(e.range.end));
  return out;
}

/** The CodeMirror completion type for an LSP CompletionItemKind. */
export function completionType(kind: number | undefined): string {
  switch (kind) {
    case 2:
    case 3:
      return 'function';
    case 4:
      return 'function';
    case 5:
    case 10:
      return 'property';
    case 6:
      return 'variable';
    case 7:
    case 22:
      return 'class';
    case 8:
      return 'interface';
    case 9:
      return 'namespace';
    case 13:
    case 20:
      return 'enum';
    case 14:
      return 'keyword';
    case 15:
      return 'text';
    case 21:
      return 'constant';
    case 25:
      return 'type';
    default:
      return 'variable';
  }
}

/** The text of a hover answer: markdown or plain text. */
export function hoverText(contents: unknown): string {
  if (!contents) return '';
  if (typeof contents === 'string') return contents;
  if (Array.isArray(contents)) return contents.map(hoverText).filter(Boolean).join('\n\n');
  const c = contents as { kind?: string; value?: string; language?: string };
  if (typeof c.value !== 'string') return '';
  // A MarkedString with a language is code.
  return c.language ? `\`\`\`${c.language}\n${c.value}\n\`\`\`` : c.value;
}

const HTML = /<(?:span|div|br|p|a\s|h[1-6]|code|hr|img|table|details)(?:[^<>]*)>/i;
const TAG =
  /<\/?(?:a|b|br|code|details|div|em|h[1-6]|hr|i|img|kbd|li|ol|p|pre|small|span|strong|sub|summary|sup|table|tbody|td|th|thead|tr|ul)(?:\s[^<>]*)?\/?>/gi;
const SIGNS: Record<string, string> = {
  lt: '<',
  gt: '>',
  amp: '&',
  quot: '"',
  apos: "'",
  nbsp: ' ',
};

/** The words of a markdown text that has HTML in it (some extensions write their hover help so). */
function noHtml(markdown: string): string {
  if (!HTML.test(markdown)) return markdown;
  return (
    markdown
      // A name or a type in the middle of a sentence, written as a block of one line.
      .replace(
        /(<span[^<>]*>)\s*```[^\n]*\n([^\n]+)\n\s*```\s*(?=<\/span>)/gi,
        (_, tag: string, name: string) => `${tag}'${name.trim()}'`,
      )
      .split(/(```[\s\S]*?```)/)
      .map((part) =>
        part.startsWith('```')
          ? `\n${part}\n`
          : part
              .replace(/\s*\n\s*(?=<)|(?<=>)\s*\n\s*/g, ' ')
              .replace(/<br\s*\/?>|<hr\s*\/?>|<\/(?:p|div|li|tr|h[1-6]|summary)>/gi, '\n')
              .replace(TAG, '')
              .replace(/&(lt|gt|amp|quot|apos|nbsp);/g, (_, name: string) => SIGNS[name] ?? '')
              .replace(/&#(\d{1,6});/g, (_, n: string) =>
                String.fromCodePoint(Math.min(+n, 0x10ffff)),
              )
              .replace(/[ \t]{2,}/g, ' ')
              .replace(/ +(?=[.,;:](?:\s|$))/g, '')
              .replace(/ *\n */g, '\n')
              .replace(/\n{3,}/g, '\n\n'),
      )
      .join('')
  );
}

/** Parts of a markdown text: code blocks and paragraphs. The hover shows them as text. */
export function markdownParts(raw: string): Array<{ code: boolean; text: string }> {
  const text = noHtml(raw);
  const parts: Array<{ code: boolean; text: string }> = [];
  const re = /```[^\n]*\n([\s\S]*?)```/g;
  let at = 0;
  for (const m of text.matchAll(re)) {
    const before = text.slice(at, m.index).trim();
    if (before) parts.push({ code: false, text: plain(before) });
    parts.push({ code: true, text: (m[1] ?? '').replace(/\n$/, '') });
    at = (m.index ?? 0) + m[0].length;
  }
  const rest = text.slice(at).trim();
  if (rest) parts.push({ code: false, text: plain(rest) });
  return parts;
}

/** Markdown marks out of a paragraph: emphasis, inline code marks and links. */
function plain(text: string): string {
  return text
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/(\*\*|__)(.+?)\1/g, '$2')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/^#+\s*/gm, '')
    .replace(/^\s*(?:-{3,}|\*{3,})\s*$/gm, '')
    .replace(/\\([\\`*_{}[\]()#+\-.!])/g, '$1');
}

export type Severity = 'error' | 'warning' | 'info' | 'hint';

export function severityOf(n: number | undefined): Severity {
  return n === 2 ? 'warning' : n === 3 ? 'info' : n === 4 ? 'hint' : 'error';
}

export interface Place {
  /** A repo path, or null for a place outside the repo. */
  path: string | null;
  /** The file name of a place outside the repo. */
  external: string | null;
  line: number;
  character: number;
}

/**
 * A path of the repo, as the kernel writes it: relative, with "/", no "."
 * or ".." part and no control character. The page opens no other path that
 * an answer names.
 */
export function isRepoPath(p: unknown): p is string {
  if (typeof p !== 'string' || p.length === 0 || p.length > 4096) return false;
  // biome-ignore lint/suspicious/noControlCharactersInRegex: a control character is never in a path of the repo
  if (p.startsWith('/') || p.includes('\\') || /[\u0000-\u001f]/.test(p)) return false;
  return p.split('/').every((part) => part !== '' && part !== '.' && part !== '..');
}

/** The places of a definition answer: Location, Location[] or LocationLink[] (repo paths from the kernel). */
export function placesOf(result: unknown): Place[] {
  const list = Array.isArray(result) ? result : result ? [result] : [];
  const out: Place[] = [];
  for (const raw of list) {
    const r = raw as Record<string, unknown> | null;
    if (!r || typeof r !== 'object') continue;
    const link = 'targetPath' in r || 'targetExternal' in r;
    const range = (link ? (r.targetSelectionRange ?? r.targetRange) : r.range) as Range | undefined;
    const path = link ? r.targetPath : r.path;
    const external = link ? r.targetExternal : r.external;
    out.push({
      path: isRepoPath(path) ? path : null,
      external: typeof external === 'string' ? external : null,
      line: range?.start.line ?? 0,
      character: range?.start.character ?? 0,
    });
  }
  return out;
}
