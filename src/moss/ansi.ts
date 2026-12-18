/**
 * The colors of ANSI text (SGR codes), for the tracebacks and the output of
 * the console. Only the 16 basic colors, bold and the reset: a 256-color or
 * a 24-bit color shows as the default color. The function is pure.
 */

export interface AnsiSpan {
  text: string;
  /** 0 to 15, or null for the default color. */
  fg: number | null;
  bg: number | null;
  bold: boolean;
}

// biome-ignore lint/suspicious/noControlCharactersInRegex: the escape character starts each code
const SGR = /\u001b\[([0-9;]*)m/g;
// biome-ignore lint/suspicious/noControlCharactersInRegex: other escape codes go away
const OTHER = /\u001b\[[0-9;?]*[A-Za-ln-z]|\u001b\][^\u0007]*\u0007/g;

export function ansiSpans(input: string): AnsiSpan[] {
  const text = input.replace(OTHER, '');
  const out: AnsiSpan[] = [];
  let fg: number | null = null;
  let bg: number | null = null;
  let bold = false;
  let last = 0;
  const push = (s: string) => {
    if (!s) return;
    const prev = out[out.length - 1];
    if (prev && prev.fg === fg && prev.bg === bg && prev.bold === bold) prev.text += s;
    else out.push({ text: s, fg, bg, bold });
  };
  for (const m of text.matchAll(SGR)) {
    push(text.slice(last, m.index));
    last = (m.index ?? 0) + m[0].length;
    const codes = (m[1] ?? '').split(';').map((c) => (c === '' ? 0 : Number(c)));
    for (let i = 0; i < codes.length; i++) {
      const c = codes[i] as number;
      if (c === 0) {
        fg = null;
        bg = null;
        bold = false;
      } else if (c === 1) bold = true;
      else if (c === 22) bold = false;
      else if (c >= 30 && c <= 37) fg = c - 30;
      else if (c >= 90 && c <= 97) fg = c - 90 + 8;
      else if (c === 39) fg = null;
      else if (c >= 40 && c <= 47) bg = c - 40;
      else if (c >= 100 && c <= 107) bg = c - 100 + 8;
      else if (c === 49) bg = null;
      else if (c === 38 || c === 48) {
        // 38;5;n or 38;2;r;g;b: skip the arguments.
        i += codes[i + 1] === 5 ? 2 : codes[i + 1] === 2 ? 4 : 0;
      }
    }
  }
  push(text.slice(last));
  return out;
}

/** The text with no ANSI codes. */
export function plain(input: string): string {
  return ansiSpans(input)
    .map((s) => s.text)
    .join('');
}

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
