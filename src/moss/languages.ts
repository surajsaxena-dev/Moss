/**
 * The syntax of each kind of file in Moss. Each language loads when
 * the first file of its kind opens, so the editor starts small.
 */
import { StreamLanguage, type StreamParser } from '@codemirror/language';
import type { Extension } from '@codemirror/state';

type Loader = () => Promise<Extension>;

const legacy =
  (load: () => Promise<StreamParser<unknown>>): Loader =>
  async () =>
    StreamLanguage.define(await load());

const js =
  (typescript: boolean, jsx: boolean): Loader =>
  async () =>
    (await import('@codemirror/lang-javascript')).javascript({ typescript, jsx });

const BY_EXT: Record<string, Loader> = {
  ts: js(true, false),
  mts: js(true, false),
  cts: js(true, false),
  tsx: js(true, true),
  js: js(false, false),
  mjs: js(false, false),
  cjs: js(false, false),
  jsx: js(false, true),
  json: async () => (await import('@codemirror/lang-json')).json(),
  jsonc: async () => (await import('@codemirror/lang-json')).json(),
  md: async () => (await import('@codemirror/lang-markdown')).markdown(),
  mdx: async () => (await import('@codemirror/lang-markdown')).markdown(),
  html: async () => (await import('@codemirror/lang-html')).html(),
  htm: async () => (await import('@codemirror/lang-html')).html(),
  vue: async () => (await import('@codemirror/lang-html')).html(),
  css: async () => (await import('@codemirror/lang-css')).css(),
  scss: async () => (await import('@codemirror/lang-css')).css(),
  py: async () => (await import('@codemirror/lang-python')).python(),
  pyi: async () => (await import('@codemirror/lang-python')).python(),
  go: async () => (await import('@codemirror/lang-go')).go(),
  rs: async () => (await import('@codemirror/lang-rust')).rust(),
  java: async () => (await import('@codemirror/lang-java')).java(),
  c: async () => (await import('@codemirror/lang-cpp')).cpp(),
  h: async () => (await import('@codemirror/lang-cpp')).cpp(),
  cc: async () => (await import('@codemirror/lang-cpp')).cpp(),
  cpp: async () => (await import('@codemirror/lang-cpp')).cpp(),
  hpp: async () => (await import('@codemirror/lang-cpp')).cpp(),
  php: async () => (await import('@codemirror/lang-php')).php(),
  sql: async () => (await import('@codemirror/lang-sql')).sql(),
  xml: async () => (await import('@codemirror/lang-xml')).xml(),
  svg: async () => (await import('@codemirror/lang-xml')).xml(),
  plist: async () => (await import('@codemirror/lang-xml')).xml(),
  yml: async () => (await import('@codemirror/lang-yaml')).yaml(),
  yaml: async () => (await import('@codemirror/lang-yaml')).yaml(),
  swift: legacy(async () => (await import('@codemirror/legacy-modes/mode/swift')).swift),
  r: legacy(async () => (await import('@codemirror/legacy-modes/mode/r')).r),
  sh: legacy(async () => (await import('@codemirror/legacy-modes/mode/shell')).shell),
  bash: legacy(async () => (await import('@codemirror/legacy-modes/mode/shell')).shell),
  zsh: legacy(async () => (await import('@codemirror/legacy-modes/mode/shell')).shell),
  rb: legacy(async () => (await import('@codemirror/legacy-modes/mode/ruby')).ruby),
  toml: legacy(async () => (await import('@codemirror/legacy-modes/mode/toml')).toml),
  lua: legacy(async () => (await import('@codemirror/legacy-modes/mode/lua')).lua),
  kt: legacy(async () => (await import('@codemirror/legacy-modes/mode/clike')).kotlin),
  kts: legacy(async () => (await import('@codemirror/legacy-modes/mode/clike')).kotlin),
  scala: legacy(async () => (await import('@codemirror/legacy-modes/mode/clike')).scala),
  cs: legacy(async () => (await import('@codemirror/legacy-modes/mode/clike')).csharp),
  dart: legacy(async () => (await import('@codemirror/legacy-modes/mode/clike')).dart),
  m: legacy(async () => (await import('@codemirror/legacy-modes/mode/clike')).objectiveC),
  mm: legacy(async () => (await import('@codemirror/legacy-modes/mode/clike')).objectiveCpp),
  gradle: legacy(async () => (await import('@codemirror/legacy-modes/mode/groovy')).groovy),
  groovy: legacy(async () => (await import('@codemirror/legacy-modes/mode/groovy')).groovy),
  pl: legacy(async () => (await import('@codemirror/legacy-modes/mode/perl')).perl),
  proto: legacy(async () => (await import('@codemirror/legacy-modes/mode/protobuf')).protobuf),
  diff: legacy(async () => (await import('@codemirror/legacy-modes/mode/diff')).diff),
  patch: legacy(async () => (await import('@codemirror/legacy-modes/mode/diff')).diff),
  properties: legacy(
    async () => (await import('@codemirror/legacy-modes/mode/properties')).properties,
  ),
  ini: legacy(async () => (await import('@codemirror/legacy-modes/mode/properties')).properties),
  hs: legacy(async () => (await import('@codemirror/legacy-modes/mode/haskell')).haskell),
  jl: legacy(async () => (await import('@codemirror/legacy-modes/mode/julia')).julia),
  ps1: legacy(async () => (await import('@codemirror/legacy-modes/mode/powershell')).powerShell),
};

const BY_NAME: Record<string, Loader> = {
  dockerfile: legacy(
    async () => (await import('@codemirror/legacy-modes/mode/dockerfile')).dockerFile,
  ),
  makefile: legacy(async () => (await import('@codemirror/legacy-modes/mode/shell')).shell),
  'cmakelists.txt': legacy(async () => (await import('@codemirror/legacy-modes/mode/cmake')).cmake),
  gemfile: legacy(async () => (await import('@codemirror/legacy-modes/mode/ruby')).ruby),
  podfile: legacy(async () => (await import('@codemirror/legacy-modes/mode/ruby')).ruby),
};

/** The key of the syntax of a path: its file name or its extension. */
export function syntaxKey(path: string): string | null {
  const name = (path.split('/').pop() ?? '').toLowerCase();
  if (BY_NAME[name]) return name;
  const dot = name.lastIndexOf('.');
  const ext = dot > 0 ? name.slice(dot + 1) : '';
  return BY_EXT[ext] ? ext : null;
}

const loaded = new Map<string, Promise<Extension>>();

export function languageOf(path: string): Promise<Extension | null> {
  const key = syntaxKey(path);
  if (!key) return Promise.resolve(null);
  const load = BY_NAME[key] ?? BY_EXT[key];
  if (!load) return Promise.resolve(null);
  let p = loaded.get(key);
  if (!p) {
    p = load();
    loaded.set(key, p);
  }
  return p;
}
