/**
 * Which extensions with code work in Moss. Moss runs the code of every extension that you get; this is
 * what we know about it: the ones that we tried, and the kinds that Moss has no place for yet.
 */
import type { Card, Parts } from './model.ts';

export interface Standing {
  /** "works": we tried it. "soon": it gives nothing in Moss yet. "new": it should run, we did not try it. */
  is: 'works' | 'soon' | 'new';
  why?: string;
}

/** Tried in Moss, with a real project: e2e/real.e2e.test.ts has the check of each one. */
const TRIED = new Set(
  `aaron-bond.better-comments alefragnani.bookmarks astro-build.astro-vscode biomejs.biome
  bmewburn.vscode-intelephense-client bradlc.vscode-tailwindcss charliermarsh.ruff
  christian-kohler.path-intellisense davidanson.vscode-markdownlint dbaeumer.vscode-eslint
  detachhead.basedpyright eamodio.gitlens editorconfig.editorconfig esbenp.prettier-vscode
  formulahendry.auto-close-tag formulahendry.auto-rename-tag formulahendry.code-runner
  gruntfuggly.todo-tree hashicorp.terraform humao.rest-client llvm-vs-code-extensions.vscode-clangd
  mechatroner.rainbow-csv meta.pyrefly ms-azuretools.vscode-containers ms-python.black-formatter ms-python.debugpy ms-python.isort
  ms-python.python naumovs.color-highlight oderwat.indent-rainbow prisma.prisma redhat.vscode-xml
  redhat.vscode-yaml ritwickdey.liveserver rust-lang.rust-analyzer
  streetsidesoftware.code-spell-checker stylelint.vscode-stylelint svelte.svelte-vscode
  tamasfe.even-better-toml usernamehw.errorlens vscodevim.vim wix.vscode-import-cost
  yoavbls.pretty-ts-errors`.split(/\s+/),
);

/** Tried too, and they do not do their work in Moss yet. */
const NOT_YET: Readonly<Record<string, string>> = {
  'vue.volar':
    'It needs the TypeScript extension of VS Code. Moss has its own help for Vue: see Languages.',
};

const NOTEBOOKS = 'It is for notebooks, and Moss does not open its own to extensions yet.';

/** What we know of an extension with code: from its id, its manifest, and the shelf that it is on. */
export function standingOf(id: string, parts?: Parts | null, kind?: string | null): Standing {
  const key = id.toLowerCase();
  if (TRIED.has(key)) return { is: 'works' };
  const why = NOT_YET[key];
  if (why) return { is: 'soon', why };
  const only = parts?.notebooks && !parts.languages.length && !parts.debuggers.length;
  if (only || kind === 'notebooks') return { is: 'soon', why: NOTEBOOKS };
  return { is: 'new' };
}

/** The ones that we tried first, else in the order of the gallery. */
export function triedFirst(cards: readonly Card[]): Card[] {
  const rank = (c: Card) => ['works', 'new', 'soon'].indexOf(standingOf(c.id).is);
  return [...cards].sort((a, b) => rank(a) - rank(b));
}
