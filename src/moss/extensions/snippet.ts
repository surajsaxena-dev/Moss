/**
 * A snippet of VS Code as a template of the editor.
 *
 * VS Code: `$1`, `${1:name}`, `${1|a,b|}`, `$0`, `$TM_FILENAME`, `${TM_FILENAME:x}`, `\$`.
 * The editor (CodeMirror): `${1}`, `${1:name}`, `${0}`, and `\{` for a brace. A field inside a field
 * becomes the text of the outer one, and a choice takes its first value.
 */

/** The values that Moss knows. Another variable gives its default, or nothing. */
export interface SnippetPlace {
  path: string;
  selected: string;
  now?: Date;
}

function variable(name: string, at: SnippetPlace): string | null {
  const file = at.path.split('/').pop() ?? '';
  const d = at.now ?? new Date();
  const two = (n: number) => String(n).padStart(2, '0');
  switch (name) {
    case 'TM_FILENAME':
      return file;
    case 'TM_FILENAME_BASE':
      return file.replace(/\.[^.]+$/, '');
    case 'TM_FILEPATH':
    case 'RELATIVE_FILEPATH':
      return at.path;
    case 'TM_DIRECTORY':
      return at.path.split('/').slice(0, -1).join('/');
    case 'TM_SELECTED_TEXT':
      return at.selected;
    case 'CURRENT_YEAR':
      return String(d.getFullYear());
    case 'CURRENT_MONTH':
      return two(d.getMonth() + 1);
    case 'CURRENT_DATE':
      return two(d.getDate());
    case 'CURRENT_HOUR':
      return two(d.getHours());
    case 'CURRENT_MINUTE':
      return two(d.getMinutes());
    default:
      return null;
  }
}

/** The text with the braces that the editor would read as a field made plain. */
const plain = (s: string): string => s.replace(/[{}]/g, (c) => `\\${c}`);

/** The end of the `${` that opens at `at`: the place of its `}`. */
function closing(body: string, at: number): number {
  let depth = 0;
  for (let i = at; i < body.length; i++) {
    if (body[i] === '\\') i++;
    else if (body[i] === '$' && body[i + 1] === '{') {
      depth++;
      i++;
    } else if (body[i] === '}') {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/** The body as words: each field gives its text. */
function words(body: string, at: SnippetPlace): string {
  return templateOf(body, at, true);
}

export function templateOf(body: string, at: SnippetPlace, flat = false): string {
  let out = '';
  for (let i = 0; i < body.length; i++) {
    const c = body[i] as string;
    if (c === '\\' && i + 1 < body.length && /[$}\\]/.test(body[i + 1] as string)) {
      out += flat ? body[i + 1] : plain(body[i + 1] as string);
      i++;
      continue;
    }
    if (c !== '$') {
      out += flat ? c : plain(c);
      continue;
    }
    const short = /^\$(\d+|[A-Za-z_]\w*)/.exec(body.slice(i));
    if (short) {
      const name = short[1] as string;
      if (/^\d/.test(name)) out += flat ? '' : `\${${name}}`;
      else {
        const v = variable(name, at) ?? '';
        out += flat ? v : plain(v);
      }
      i += short[0].length - 1;
      continue;
    }
    const end = body[i + 1] === '{' ? closing(body, i) : -1;
    if (end < 0) {
      out += c;
      continue;
    }
    const inner = body.slice(i + 2, end);
    const m = /^(\d+|[A-Za-z_]\w*)(?::([\s\S]*)|\|([\s\S]*)\||\/[\s\S]*)?$/.exec(inner);
    if (m) {
      const name = m[1] as string;
      const choice = m[3]?.split(/(?<!\\),/)[0]?.replace(/\\,/g, ',');
      const text = choice ?? (m[2] === undefined ? '' : words(m[2], at));
      if (/^\d/.test(name)) {
        // A field of the editor cannot hold a brace: then its text stands as it is.
        if (flat) out += text;
        else if (/[{}]/.test(text)) out += plain(text);
        else out += text ? `\${${name}:${text}}` : `\${${name}}`;
      } else {
        const v = variable(name, at) || text;
        out += flat ? v : plain(v);
      }
    }
    i = end;
  }
  return out;
}
