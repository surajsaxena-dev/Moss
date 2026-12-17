/**
 * The colors of code that extensions bring: the TextMate grammar of a language that Moss has no syntax
 * for (CSV, Prisma, go.mod). A language that Moss knows keeps its own syntax (languages.ts).
 *
 * The engine is the one of the code blocks of Moss (shiki). It reads a line and gives a scope to each
 * part, such as "keyword.control.go". The theme of the editor has a color for each kind of code, so a
 * scope becomes a kind here (KINDS).
 */
import { StreamLanguage, type StreamParser } from '@codemirror/language';
import type { Extension } from '@codemirror/state';
import { kernel } from '@engine';
import { type Tag, tags as t } from '@lezer/highlight';
import type { LanguageRegistration } from 'shiki/core';
import type { GrammarPart, Installed } from './model.ts';

/** What `ext.grammar` gives. */
export interface Grammar {
  grammar: Record<string, unknown>;
  /** The marks of its comments, from the settings of the language. */
  line: string | null;
  block: [string, string] | null;
}

/** The kinds of code of the theme, by the start of a scope. The first that fits wins. */
const KINDS: ReadonlyArray<readonly [scopes: string, kind: Tag]> = [
  ['comment', t.comment],
  ['string.regexp', t.regexp],
  ['string markup.inline.raw', t.string],
  ['constant.numeric', t.number],
  ['constant.character', t.special(t.string)],
  ['constant support.constant', t.atom],
  ['keyword.operator', t.operator],
  ['keyword.control', t.controlKeyword],
  ['keyword storage', t.keyword],
  ['entity.name.function support.function', t.function(t.variableName)],
  ['entity.name.tag', t.tagName],
  ['entity.name.section markup.heading', t.heading],
  ['entity.other.attribute-name', t.attributeName],
  ['support.type.property-name variable.other.property variable.other.member', t.propertyName],
  ['entity.name entity.other.inherited-class support.type support.class', t.typeName],
  ['variable.language', t.self],
  ['variable', t.variableName],
  ['markup.bold', t.strong],
  ['markup.italic', t.emphasis],
  ['markup.inserted', t.inserted],
  ['markup.deleted', t.deleted],
  ['markup.underline.link', t.link],
  ['invalid', t.invalid],
];
const RULES = KINDS.flatMap(([scopes], i) => scopes.split(' ').map((s) => [s, `k${i}`] as const));
const KIND_TAGS = Object.fromEntries(KINDS.map(([, tag], i) => [`k${i}`, tag]));

/** The kind of a part of a line: its inner scope says it, else the scopes around it. */
export function kindOfScopes(scopes: readonly string[]): string | null {
  for (let i = scopes.length - 1; i >= 0; i--) {
    const scope = `${scopes[i]}.`;
    const rule = RULES.find(([start]) => scope.startsWith(`${start}.`));
    if (rule) return rule[1];
  }
  return null;
}

/** A line that takes longer keeps its last part without colors. */
const LINE_MS = 100;

/** A syntax for the editor, from a grammar. */
export async function syntaxOf(name: string, scope: string, from: Grammar): Promise<Extension> {
  const [{ createHighlighterCore }, { createJavaScriptRegexEngine }] = await Promise.all([
    import('shiki/core'),
    import('shiki/engine/javascript'),
  ]);
  const raw = { patterns: [], repository: {}, ...from.grammar, name, scopeName: scope };
  const shiki = await createHighlighterCore({
    langs: [raw as unknown as LanguageRegistration],
    themes: [],
    // "forgiving": a pattern that the engine cannot run is skipped, not fatal.
    engine: createJavaScriptRegexEngine({ forgiving: true }),
  });
  const grammar = shiki.getLanguage(name);
  type Line = ReturnType<typeof grammar.tokenizeLine>;
  interface State {
    stack: Line['ruleStack'] | null;
    tokens: Line['tokens'];
    at: number;
  }
  const read = (state: State, text: string) => {
    const line = grammar.tokenizeLine(text, state.stack, LINE_MS);
    state.stack = line.ruleStack;
    state.tokens = line.tokens;
    state.at = 0;
  };
  const parser: StreamParser<State> = {
    name,
    tokenTable: KIND_TAGS,
    languageData: {
      commentTokens: {
        ...(from.line ? { line: from.line } : {}),
        ...(from.block ? { block: { open: from.block[0], close: from.block[1] } } : {}),
      },
    },
    startState: () => ({ stack: null, tokens: [], at: 0 }),
    copyState: (s) => ({ ...s }),
    blankLine: (s) => read(s, ''),
    token(stream, state) {
      if (stream.sol()) read(state, stream.string);
      while ((state.tokens[state.at]?.endIndex ?? Infinity) <= stream.pos) state.at++;
      const token = state.tokens[state.at];
      stream.pos = Math.min(token?.endIndex ?? Infinity, stream.string.length);
      return token ? kindOfScopes(token.scopes) : null;
    },
  };
  return StreamLanguage.define(parser);
}

interface Found {
  ext: string;
  part: GrammarPart;
  key: string;
}

/** The grammar of each file name (".csv", "go.mod"), in small letters. */
let files = new Map<string, Found>();
/** The grammar of each language, by the name that VS Code has for it. */
let languages = new Map<string, Found>();
const loaded = new Map<string, Promise<Extension | null>>();

/** Take the grammars of the extensions that are on. Their files come when a file needs them. */
export function loadGrammars(list: readonly Installed[]): void {
  files = new Map();
  languages = new Map();
  for (const e of list.filter((x) => x.enabled))
    for (const part of e.parts.grammars) {
      const found = { ext: e.id, part, key: `${e.id}@${e.version}/${part.path}` };
      if (!languages.has(part.language)) languages.set(part.language, found);
      for (const f of part.files) if (!files.has(f)) files.set(f, found);
    }
}

/** The syntax that an extension brings for a language, or null. */
export function grammarOfLanguage(language: string): Promise<Extension | null> {
  const hit = languages.get(language);
  return hit ? syntaxFrom(hit) : Promise.resolve(null);
}

/** The syntax that an extension brings for a file, or null. */
export function grammarOf(path: string): Promise<Extension | null> {
  const name = (path.split('/').pop() ?? '').toLowerCase();
  let hit = files.get(name);
  for (let dot = name.indexOf('.'); !hit && dot >= 0; dot = name.indexOf('.', dot + 1))
    hit = files.get(name.slice(dot));
  return hit ? syntaxFrom(hit) : Promise.resolve(null);
}

function syntaxFrom({ ext, part, key }: Found): Promise<Extension | null> {
  let syntax = loaded.get(key);
  if (!syntax) {
    syntax = kernel
      .call<Grammar>('ext.grammar', { id: ext, part: part.path })
      .then((g) => syntaxOf(part.language, part.scope, g))
      .catch(() => {
        // No colors and no error: the next file tries again.
        loaded.delete(key);
        return null;
      });
    loaded.set(key, syntax);
  }
  return syntax;
}
