/** The snippets of your extensions, as completions of the editor. */
import type {
  Completion,
  CompletionContext,
  CompletionResult,
  CompletionSource,
} from '@codemirror/autocomplete';
import { snippet } from '@codemirror/autocomplete';
import { kernel } from '@engine';
import type { Installed } from './model.ts';
import { templateOf } from './snippet.ts';

interface Snip {
  languages: string[];
  prefix: string;
  body: string;
  name: string;
  note: string;
  from: string;
}

let all: readonly Snip[] = [];

export async function loadSnippets(list: readonly Installed[]): Promise<void> {
  if (!list.some((e) => e.enabled && e.parts.snippets.length)) {
    all = [];
    return;
  }
  try {
    all = (await kernel.call<{ snippets: Snip[] }>('ext.snippets', {})).snippets;
  } catch {
    // The snippets of before stay.
  }
}

/** The names that VS Code has for the language of a file. */
const NAMES: Record<string, readonly string[]> = {
  ts: ['typescript'],
  mts: ['typescript'],
  cts: ['typescript'],
  tsx: ['typescriptreact', 'typescript'],
  js: ['javascript'],
  mjs: ['javascript'],
  cjs: ['javascript'],
  jsx: ['javascriptreact', 'javascript'],
  py: ['python'],
  rs: ['rust'],
  go: ['go'],
  java: ['java'],
  kt: ['kotlin'],
  swift: ['swift'],
  rb: ['ruby'],
  php: ['php'],
  c: ['c'],
  h: ['c', 'cpp'],
  cc: ['cpp'],
  cpp: ['cpp'],
  hpp: ['cpp'],
  cs: ['csharp'],
  css: ['css'],
  scss: ['scss'],
  less: ['less'],
  html: ['html'],
  vue: ['vue', 'html'],
  svelte: ['svelte', 'html'],
  json: ['json'],
  md: ['markdown'],
  yml: ['yaml'],
  yaml: ['yaml'],
  xml: ['xml'],
  sql: ['sql'],
  sh: ['shellscript'],
  r: ['r'],
  lua: ['lua'],
  dart: ['dart'],
};

export function languagesOf(path: string): readonly string[] {
  const end = path.split('.').pop()?.toLowerCase() ?? '';
  return NAMES[end] ?? [end];
}

export const snippetsFor = (path: string, list: readonly Snip[] = all): Snip[] => {
  const names = languagesOf(path);
  // A snippet with no language is for every file.
  return list.filter((s) => s.languages.length === 0 || s.languages.some((l) => names.includes(l)));
};

/** Completions from the snippets of your extensions, for a file. */
export function snippetCompletion(path: string): CompletionSource {
  return (ctx: CompletionContext): CompletionResult | null => {
    const word = ctx.matchBefore(/[\w$!#@.:-]+/);
    if (!word && !ctx.explicit) return null;
    const found = snippetsFor(path);
    if (!found.length) return null;
    const options = found.map(
      (s): Completion => ({
        label: s.prefix,
        detail: s.name === s.prefix ? s.from : s.name,
        type: 'text',
        info: s.note || s.body,
        apply: (view, completion, from, to) => {
          const selected = view.state.sliceDoc(
            view.state.selection.main.from,
            view.state.selection.main.to,
          );
          snippet(templateOf(s.body, { path, selected }))(view, completion, from, to);
        },
      }),
    );
    return { from: word?.from ?? ctx.pos, options, validFor: /^[\w$!#@.:-]*$/ };
  };
}
