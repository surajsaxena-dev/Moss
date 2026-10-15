/**
 * Which IDE fits a repo: Moss reads the names of the files of the repo (no
 * content) and gives each IDE a score with its reason. Moss Home and the
 * switcher show the IDE that fits best; you can always choose another one.
 */
import type { IdeId } from './ides.ts';

export interface LangShare {
  lang: string;
  /** 0..1 of the code files. */
  share: number;
  files: number;
  color: string;
}

export interface IdeFit {
  id: IdeId;
  /** 0..1. */
  score: number;
  /** For example "package.json, 46 TypeScript files". */
  why: string;
}

export interface RepoFit {
  langs: LangShare[];
  ides: IdeFit[];
  best: IdeId;
}

const LANGS: ReadonlyArray<{ lang: string; color: string; exts: readonly string[] }> = [
  { lang: 'TypeScript', color: '#5AA9FF', exts: ['ts', 'tsx', 'mts', 'cts'] },
  { lang: 'JavaScript', color: '#F5C451', exts: ['js', 'jsx', 'mjs', 'cjs'] },
  { lang: 'Python', color: '#4FD1A0', exts: ['py', 'pyi'] },
  { lang: 'Notebooks', color: '#B9A4FF', exts: ['ipynb'] },
  { lang: 'Java', color: '#E8A15A', exts: ['java'] },
  { lang: 'Kotlin', color: '#C792EA', exts: ['kt', 'kts'] },
  { lang: 'Go', color: '#38BDF8', exts: ['go'] },
  { lang: 'Rust', color: '#FF8A5C', exts: ['rs'] },
  { lang: 'Swift', color: '#FF7A59', exts: ['swift'] },
  { lang: 'SQL', color: '#FB7FA5', exts: ['sql'] },
  { lang: 'C and C++', color: '#8D88A2', exts: ['c', 'cc', 'cpp', 'h', 'hpp'] },
  { lang: 'R', color: '#7FB0FF', exts: ['r'] },
];

const EXT_LANG = new Map<string, (typeof LANGS)[number]>();
for (const l of LANGS) for (const e of l.exts) EXT_LANG.set(e, l);

const extOf = (p: string) => {
  const name = p.split('/').pop() ?? p;
  const i = name.lastIndexOf('.');
  return i > 0 ? name.slice(i + 1).toLowerCase() : '';
};

/** The fit of each IDE for a repo, from the paths of its files. */
export function repoFit(paths: readonly string[]): RepoFit {
  const counts = new Map<string, number>();
  let code = 0;
  const has = (re: RegExp) => paths.some((p) => re.test(p));
  for (const p of paths) {
    if (/(^|\/)(node_modules|dist|build|target|\.venv|venv|vendor)\//.test(p)) continue;
    const l = EXT_LANG.get(extOf(p));
    if (!l) continue;
    counts.set(l.lang, (counts.get(l.lang) ?? 0) + 1);
    code++;
  }
  const n = (lang: string) => counts.get(lang) ?? 0;
  const langs: LangShare[] = LANGS.filter((l) => n(l.lang) > 0)
    .map((l) => ({
      lang: l.lang,
      files: n(l.lang),
      share: code ? n(l.lang) / code : 0,
      color: l.color,
    }))
    .sort((a, b) => b.files - a.files);

  const share = (lang: string) => (code ? n(lang) / code : 0);
  const jvm = n('Java') + n('Kotlin');
  const gradle = has(/(^|\/)build\.gradle(\.kts)?$/) || has(/(^|\/)pom\.xml$/);
  const notebooks = n('Notebooks');
  const python = n('Python');
  const data = has(/(^|\/)(data|notebooks|datasets)\//) || notebooks > 0;
  const web = n('TypeScript') + n('JavaScript');
  const pkg = has(/(^|\/)package\.json$/);

  const ides: IdeFit[] = [
    {
      id: 'soul',
      // Soul fits any language: it starts high and loses only to a clear special case.
      score:
        0.55 +
        0.45 * Math.min(1, share('TypeScript') + share('JavaScript') + share('Go') + share('Rust')),
      why: [
        pkg ? 'package.json' : null,
        web ? `${web} TypeScript and JavaScript files` : `${code} code files`,
      ]
        .filter(Boolean)
        .join(', '),
    },
    {
      id: 'atman',
      score: python ? Math.min(1, share('Python') * (data ? 1.4 : 0.9)) : 0,
      why: python ? `${python} Python files${data ? ', data folders' : ''}` : 'no Python files',
    },
    {
      id: 'zeal',
      score: notebooks ? Math.min(1, 0.4 + share('Notebooks') * 3) : 0,
      why: notebooks
        ? `${notebooks} ${notebooks === 1 ? 'notebook' : 'notebooks'} · .ipynb`
        : 'no notebooks',
    },
    {
      id: 'gusto',
      score: jvm ? Math.min(1, share('Java') + share('Kotlin') + (gradle ? 0.35 : 0)) : 0,
      why: jvm ? `${gradle ? 'a Gradle or Maven build, ' : ''}${jvm} Java files` : 'no Java files',
    },
  ];
  const best = [...ides].sort((a, b) => b.score - a.score)[0]?.id ?? 'soul';
  return { langs, ides, best };
}
