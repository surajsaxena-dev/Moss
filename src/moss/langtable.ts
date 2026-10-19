/**
 * The languages that the language servers of Rumi know: one table, the same
 * as the table of the kernel (kernel/src/lsp/languages.ts). A language has
 * its file extensions, a few file names, and the language id of the protocol.
 * A test of the end-to-end suite compares this table with the one that the
 * kernel answers with, so the two cannot drift apart.
 *
 * Moss uses it to tell the language of a file (the editor, Blueprint, the
 * Languages sheet) and to count the files of each language in a repo.
 */
export interface LanguageRow {
  id: string;
  /** The name for people: "C and C++". */
  label: string;
  /** Lower case extension with its dot, and the language id of the protocol. */
  files: Readonly<Record<string, string>>;
  /** Exact file names in lower case. A name that ends with a dot also matches the names that start with it. */
  names?: Readonly<Record<string, string>>;
}

export const LANGUAGE_ROWS: readonly LanguageRow[] = [
  {
    id: 'typescript',
    label: 'TypeScript and JavaScript',
    files: {
      '.ts': 'typescript',
      '.mts': 'typescript',
      '.cts': 'typescript',
      '.tsx': 'typescriptreact',
      '.js': 'javascript',
      '.mjs': 'javascript',
      '.cjs': 'javascript',
      '.jsx': 'javascriptreact',
    },
  },
  { id: 'python', label: 'Python', files: { '.py': 'python', '.pyi': 'python' } },
  { id: 'swift', label: 'Swift', files: { '.swift': 'swift' } },
  { id: 'go', label: 'Go', files: { '.go': 'go' } },
  { id: 'rust', label: 'Rust', files: { '.rs': 'rust' } },
  { id: 'java', label: 'Java', files: { '.java': 'java' } },
  { id: 'r', label: 'R', files: { '.r': 'r' } },
  { id: 'kotlin', label: 'Kotlin', files: { '.kt': 'kotlin', '.kts': 'kotlin' } },
  {
    id: 'cpp',
    label: 'C and C++',
    files: {
      '.c': 'c',
      '.h': 'c',
      '.cc': 'cpp',
      '.cpp': 'cpp',
      '.cxx': 'cpp',
      '.c++': 'cpp',
      '.hh': 'cpp',
      '.hpp': 'cpp',
      '.hxx': 'cpp',
      '.h++': 'cpp',
      '.m': 'objective-c',
      '.mm': 'objective-cpp',
    },
  },
  { id: 'csharp', label: 'C#', files: { '.cs': 'csharp' } },
  {
    id: 'ruby',
    label: 'Ruby',
    files: { '.rb': 'ruby', '.rake': 'ruby', '.gemspec': 'ruby' },
    names: { gemfile: 'ruby', rakefile: 'ruby', podfile: 'ruby', fastfile: 'ruby' },
  },
  { id: 'php', label: 'PHP', files: { '.php': 'php' } },
  { id: 'scala', label: 'Scala', files: { '.scala': 'scala', '.sc': 'scala', '.sbt': 'scala' } },
  { id: 'dart', label: 'Dart', files: { '.dart': 'dart' } },
  { id: 'elixir', label: 'Elixir', files: { '.ex': 'elixir', '.exs': 'elixir' } },
  { id: 'zig', label: 'Zig', files: { '.zig': 'zig' } },
  { id: 'haskell', label: 'Haskell', files: { '.hs': 'haskell', '.lhs': 'haskell' } },
  { id: 'lua', label: 'Lua', files: { '.lua': 'lua' } },
  { id: 'yaml', label: 'YAML', files: { '.yml': 'yaml', '.yaml': 'yaml' } },
  { id: 'json', label: 'JSON', files: { '.json': 'json', '.jsonc': 'jsonc' } },
  { id: 'html', label: 'HTML', files: { '.html': 'html', '.htm': 'html' } },
  { id: 'css', label: 'CSS', files: { '.css': 'css', '.scss': 'scss', '.less': 'less' } },
  {
    id: 'shell',
    label: 'Shell',
    files: { '.sh': 'shellscript', '.bash': 'shellscript', '.zsh': 'shellscript' },
    names: { '.bashrc': 'shellscript', '.zshrc': 'shellscript', '.profile': 'shellscript' },
  },
  {
    id: 'dockerfile',
    label: 'Dockerfile',
    files: { '.dockerfile': 'dockerfile' },
    names: { dockerfile: 'dockerfile', containerfile: 'dockerfile', 'dockerfile.': 'dockerfile' },
  },
  {
    id: 'xml',
    label: 'XML',
    files: {
      '.xml': 'xml',
      '.xsd': 'xml',
      '.xsl': 'xsl',
      '.xslt': 'xsl',
      '.svg': 'xml',
      '.plist': 'xml',
    },
  },
  { id: 'toml', label: 'TOML', files: { '.toml': 'toml' } },
  {
    id: 'terraform',
    label: 'Terraform',
    files: { '.tf': 'terraform', '.tfvars': 'terraform-vars' },
  },
  { id: 'markdown', label: 'Markdown', files: { '.md': 'markdown', '.markdown': 'markdown' } },
  { id: 'vue', label: 'Vue', files: { '.vue': 'vue' } },
  { id: 'svelte', label: 'Svelte', files: { '.svelte': 'svelte' } },
];

const basename = (path: string): string => path.slice(path.lastIndexOf('/') + 1);

const BY_EXT = new Map<string, { language: string; languageId: string }>();
const BY_NAME = new Map<string, { language: string; languageId: string }>();
const BY_PREFIX: Array<{ prefix: string; language: string; languageId: string }> = [];

for (const row of LANGUAGE_ROWS) {
  for (const [ext, languageId] of Object.entries(row.files))
    BY_EXT.set(ext, { language: row.id, languageId });
  for (const [name, languageId] of Object.entries(row.names ?? {})) {
    if (name.endsWith('.')) BY_PREFIX.push({ prefix: name, language: row.id, languageId });
    else BY_NAME.set(name, { language: row.id, languageId });
  }
}

/** The language of a file, by its name and then by its extension, and the language id of the protocol. */
export function languageInfoOf(path: string): { language: string; languageId: string } | null {
  const name = basename(path).toLowerCase();
  const byName = BY_NAME.get(name);
  if (byName) return byName;
  for (const p of BY_PREFIX) if (name.startsWith(p.prefix)) return p;
  const dot = name.lastIndexOf('.');
  return dot > 0 ? (BY_EXT.get(name.slice(dot)) ?? null) : null;
}

/** The id of the language of a file, or null. */
export function languageIdOf(path: string): string | null {
  return languageInfoOf(path)?.language ?? null;
}

const LABELS = new Map(LANGUAGE_ROWS.map((r) => [r.id, r.label]));

/** The name of a language for people. */
export function languageLabel(id: string): string {
  return LABELS.get(id) ?? id;
}

/** Count the files of each language in a list of paths. */
export function countLanguages(paths: readonly string[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const p of paths) {
    const id = languageIdOf(p);
    if (id) counts.set(id, (counts.get(id) ?? 0) + 1);
  }
  return counts;
}
