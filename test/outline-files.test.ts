/**
 * The outline of a file for Blueprint (src/moss/blueprint/outline.ts): the
 * kind of a name, and the rows, chips and facts of JSON, YAML, TOML,
 * Markdown, SQL, CSS, Dockerfile, .http, CSV, notebooks, images, PDF and the
 * symbol fallback. The tests also feed it broken and oversized input.
 */
import { describe, expect, it } from 'vitest';
import {
  type FileOutline,
  imageInfo,
  type OutlineRow,
  outlineKindOf,
  outlineOf,
  symbolOutline,
} from '../src/moss/blueprint/outline.ts';

const outline = (path: string, text: string, extra: Record<string, unknown> = {}): FileOutline => {
  const o = outlineOf({ path, text, ...extra });
  if (!o) throw new Error(`no outline for ${path}`);
  return o;
};

const rowsOf = (o: FileOutline): OutlineRow[] => o.sections.flatMap((s) => s.rows);
const find = (o: FileOutline, label: string): OutlineRow | undefined =>
  rowsOf(o).find((r) => r.label === label);
const chipTexts = (o: FileOutline): string[] => o.chips.map((c) => c.text);

/** Every row has a unique id and a parent that exists, and no detail is longer than 40 characters. */
function expectSound(o: FileOutline): void {
  const ids = new Set<string>();
  for (const s of o.sections) for (const r of s.rows) ids.add(r.id);
  expect(ids.size).toBe(rowsOf(o).length);
  for (const r of rowsOf(o)) {
    if (r.parent !== null) expect(ids.has(r.parent)).toBe(true);
    expect((r.detail ?? '').length).toBeLessThanOrEqual(40);
  }
}

const bytes = (...parts: Array<number | string | number[]>): Uint8Array => {
  const out: number[] = [];
  for (const p of parts) {
    if (typeof p === 'number') out.push(p);
    else if (typeof p === 'string') for (const ch of p) out.push(ch.charCodeAt(0));
    else out.push(...p);
  }
  return Uint8Array.from(out);
};
const be32 = (n: number): number[] => [
  (n >>> 24) & 255,
  (n >>> 16) & 255,
  (n >>> 8) & 255,
  n & 255,
];
const be16 = (n: number): number[] => [(n >>> 8) & 255, n & 255];
const le16 = (n: number): number[] => [n & 255, (n >>> 8) & 255];
const le32 = (n: number): number[] => [
  n & 255,
  (n >>> 8) & 255,
  (n >>> 16) & 255,
  (n >>> 24) & 255,
];
const le24 = (n: number): number[] => [n & 255, (n >>> 8) & 255, (n >>> 16) & 255];

const png = (w: number, h: number, colorType = 6): Uint8Array =>
  bytes(
    [0x89],
    'PNG',
    [0x0d, 0x0a, 0x1a, 0x0a],
    be32(13),
    'IHDR',
    be32(w),
    be32(h),
    8,
    colorType,
    0,
    0,
    0,
  );
const jpeg = (w: number, h: number): Uint8Array =>
  bytes(
    [0xff, 0xd8, 0xff, 0xe0],
    be16(16),
    'JFIF',
    [0, 1, 1, 0, 0, 1, 0, 1, 0, 0],
    [0xff, 0xdb],
    be16(4),
    [0, 0],
    [0xff, 0xc0],
    be16(17),
    8,
    be16(h),
    be16(w),
    [3, 1, 0x22, 0, 2, 0x11, 1, 3, 0x11, 1],
  );

describe('outlineKindOf', () => {
  it('knows the text formats by name', () => {
    expect(outlineKindOf('package.json')).toBe('json');
    expect(outlineKindOf('.vscode/settings.jsonc')).toBe('json');
    expect(outlineKindOf('ci/build.yml')).toBe('yaml');
    expect(outlineKindOf('a.YAML')).toBe('yaml');
    expect(outlineKindOf('Cargo.toml')).toBe('toml');
    expect(outlineKindOf('README.md')).toBe('markdown');
    expect(outlineKindOf('db/schema.sql')).toBe('sql');
    expect(outlineKindOf('a.css')).toBe('css');
    expect(outlineKindOf('a.scss')).toBe('css');
    expect(outlineKindOf('a.less')).toBe('css');
    expect(outlineKindOf('requests/login.http')).toBe('http');
    expect(outlineKindOf('api.rest')).toBe('http');
    expect(outlineKindOf('data.csv')).toBe('csv');
    expect(outlineKindOf('data.tsv')).toBe('csv');
    expect(outlineKindOf('analysis.ipynb')).toBe('notebook');
  });

  it('knows a Dockerfile by its name', () => {
    expect(outlineKindOf('Dockerfile')).toBe('dockerfile');
    expect(outlineKindOf('app/Dockerfile.dev')).toBe('dockerfile');
    expect(outlineKindOf('Containerfile')).toBe('dockerfile');
    expect(outlineKindOf('web.dockerfile')).toBe('dockerfile');
    expect(outlineKindOf('dockerfile')).toBe('dockerfile');
  });

  it('knows the binary kinds and the code', () => {
    for (const n of ['a.png', 'a.JPG', 'a.jpeg', 'a.gif', 'a.webp', 'a.bmp', 'a.ico', 'a.svg'])
      expect(outlineKindOf(n)).toBe('image');
    expect(outlineKindOf('doc.pdf')).toBe('pdf');
    for (const n of [
      'a.ts',
      'a.py',
      'a.go',
      'a.rs',
      'A.java',
      'a.kt',
      'a.swift',
      'a.rb',
      'a.php',
      'a.c',
      'a.cpp',
      'a.cs',
      'a.sh',
    ])
      expect(outlineKindOf(n)).toBe('symbols');
  });

  it('gives null to a file that is not outlined', () => {
    expect(outlineKindOf('a.bin')).toBeNull();
    expect(outlineKindOf('LICENSE')).toBeNull();
    expect(outlineKindOf('.env')).toBeNull();
    expect(outlineOf({ path: 'a.bin', text: 'x' })).toBeNull();
  });
});

describe('JSON', () => {
  const doc = `{
  "name": "moss",
  "version": "0.4.0",
  "private": true,
  "port": 8080,
  "server": { "host": "localhost", "tls": { "cert": "a.pem" } },
  "tags": ["a", "b", "c"],
  "nothing": null
}`;

  it('builds a key tree with types, counts and short values', () => {
    const o = outline('package.json', doc);
    expect(o.label).toBe('JSON · object');
    expect(o.source).toBe('file');
    expect(chipTexts(o)).toEqual(['7 keys', '3 levels']);
    expect(find(o, 'name')).toMatchObject({ glyph: 'str', detail: '"moss"', depth: 0, line: 2 });
    expect(find(o, 'port')).toMatchObject({ glyph: 'num', detail: '8080' });
    expect(find(o, 'private')).toMatchObject({ glyph: 'bool', detail: 'true' });
    expect(find(o, 'nothing')).toMatchObject({ glyph: 'null' });
    expect(find(o, 'server')).toMatchObject({ glyph: 'obj', count: 2, open: true });
    expect(find(o, 'tls')).toMatchObject({ id: 'server.tls', parent: 'server', depth: 1 });
    expect(find(o, 'cert')).toMatchObject({ id: 'server.tls.cert', depth: 2 });
    expect(find(o, 'tags')).toMatchObject({ glyph: 'arr', count: 3 });
    expect(find(o, '[1]')).toMatchObject({ id: 'tags[1]', parent: 'tags', detail: '"b"' });
    expectSound(o);
  });

  it('reads comments and trailing commas', () => {
    const o = outline(
      'tsconfig.json',
      `// compiler options
{
  /* strict */
  "strict": true, // on
  "paths": { "@/*": ["src/*",], },
}
`,
    );
    expect(o.label).toBe('JSONC · object');
    expect(o.source).toBe('file');
    expect(chipTexts(o)).not.toContain('Does not parse (line 6)');
    expect(o.chips.some((c) => c.tone === 'warn')).toBe(false);
    expect(find(o, 'strict')).toMatchObject({ glyph: 'bool', line: 4 });
    expect(find(o, '@/*')).toMatchObject({ glyph: 'arr', count: 1 });
  });

  it('gives the keys found so far when the text breaks, and never throws', () => {
    const o = outline('a.json', '{\n  "a": 1,\n  "b": { "c": 2,\n  "d": oops }\n}');
    expect(o.source).toBe('pattern');
    expect(o.chips.some((c) => c.tone === 'warn' && c.text.startsWith('Does not parse'))).toBe(
      true,
    );
    expect(find(o, 'a')).toBeDefined();
    expect(find(o, 'c')).toBeDefined();
    expect(() => outlineOf({ path: 'a.json', text: '{{{{[[[' })).not.toThrow();
    expect(() => outlineOf({ path: 'a.json', text: '"\\' })).not.toThrow();
    expect(outline('a.json', '').chips).toEqual([{ text: 'Empty' }]);
  });

  it('says so when the text was cut, with no parse error on top', () => {
    const o = outline('a.json', '{ "a": 1, "list": [1, 2, 3', { truncated: true });
    expect(chipTexts(o)).toContain('Only the start was read');
    expect(o.chips.some((c) => c.text.startsWith('Does not parse'))).toBe(false);
    expect(o.source).toBe('pattern');
    expect(find(o, 'a')).toBeDefined();
  });

  it('shows 20 items of an array and a "+N more" row', () => {
    const o = outline('a.json', JSON.stringify({ list: Array.from({ length: 50 }, (_, i) => i) }));
    const items = rowsOf(o).filter((r) => r.parent === 'list');
    expect(items).toHaveLength(21);
    expect(items[20]).toMatchObject({ glyph: 'more', label: '+30 more' });
    expect(find(o, 'list')?.count).toBe(50);
  });

  it('cuts the depth at 8 levels and the rows at 2,000', () => {
    let deep: unknown = 'x';
    for (let i = 0; i < 12; i++) deep = { k: deep };
    const d = outline('a.json', JSON.stringify(deep));
    expect(Math.max(...rowsOf(d).map((r) => r.depth))).toBe(7);

    const wide: Record<string, number> = {};
    for (let i = 0; i < 5000; i++) wide[`k${i}`] = i;
    const w = outline('wide.json', JSON.stringify(wide));
    const rows = rowsOf(w);
    expect(rows.length).toBeLessThanOrEqual(2000);
    expect(rows[rows.length - 1]?.glyph).toBe('more');
    expect(chipTexts(w)).toContain('5000 keys');
    expectSound(w);
  });

  it('does not show the value of a secret key', () => {
    const o = outline('a.json', '{ "apiKey": "sk-123456", "password": "hunter2", "name": "x" }');
    expect(find(o, 'apiKey')?.detail).toBe('••••');
    expect(find(o, 'password')?.detail).toBe('••••');
    expect(find(o, 'name')?.detail).toBe('"x"');
  });

  it('survives a very deep nesting', () => {
    const o = outline('a.json', '['.repeat(100000));
    expect(o.source).toBe('pattern');
  });
});

describe('YAML', () => {
  it('reads mappings, sequences and scalars', () => {
    const o = outline(
      'compose.yml',
      `# stack
name: demo
version: 3
debug: false
services:
  web:
    image: nginx:1.25
    ports:
      - "80:80"
      - 443
    env: {A: 1, B: 2}
  db:
    image: postgres
list:
- a
- b: 1
  c: 2
`,
    );
    expect(o.label).toBe('YAML · mapping');
    expect(chipTexts(o)[0]).toBe('5 keys');
    expect(find(o, 'version')).toMatchObject({ glyph: 'num', detail: '3' });
    expect(find(o, 'debug')).toMatchObject({ glyph: 'bool' });
    expect(find(o, 'web')).toMatchObject({
      id: 'services.web',
      parent: 'services',
      count: 3,
      glyph: 'obj',
    });
    expect(find(o, 'image')).toMatchObject({ detail: '"nginx:1.25"' });
    expect(find(o, 'ports')).toMatchObject({ glyph: 'arr', count: 2 });
    expect(find(o, 'env')).toMatchObject({ glyph: 'obj', count: 2 });
    expect(find(o, 'list')).toMatchObject({ glyph: 'arr', count: 2 });
    const second = rowsOf(o).find((r) => r.id === 'list[1]');
    expect(second).toMatchObject({ glyph: 'obj', count: 2 });
    expect(rowsOf(o).find((r) => r.id === 'list[1].c')).toMatchObject({ detail: '2' });
    expectSound(o);
  });

  it('splits documents and skips block scalars and comments', () => {
    const o = outline(
      'k8s.yaml',
      `---
kind: ConfigMap
data:
  script: |
    not: a key
    - not an item
  after: 1 # comment
---
kind: Service
`,
    );
    expect(chipTexts(o)).toContain('2 documents');
    expect(o.sections).toHaveLength(2);
    expect(o.sections[0]?.rows.map((r) => r.id)).toContain('d1:data.after');
    expect(find(o, 'script')).toMatchObject({ detail: 'text block' });
    expect(rowsOf(o).some((r) => r.label === 'not')).toBe(false);
    expectSound(o);
  });

  it('reads a top-level sequence and never throws on rubbish', () => {
    const o = outline('a.yaml', '- one\n- two: 2\n');
    expect(o.label).toBe('YAML · sequence');
    expect(find(o, '[0]')).toMatchObject({ glyph: 'str' });
    expect(() => outlineOf({ path: 'a.yml', text: '\t\t: : :\n- - - -\n[[[{{{' })).not.toThrow();
    expect(outline('a.yml', '').chips).toEqual([{ text: 'Empty' }]);
  });
});

describe('TOML', () => {
  const text = `title = "TOML"
# comment
[owner]
name = "Tom"
born = 1979-05-27

[database]
ports = [ 8000, 8001 ]
connection = { max = 5000 }

[servers.alpha]
ip = "10.0.0.1"

[[products]]
name = "Hammer"

[[products]]
name = "Nail"
tags = [
  "a",
  "b",
]
`;

  it('reads tables, arrays of tables, keys and values', () => {
    const o = outline('Cargo.toml', text);
    expect(o.label).toBe('TOML');
    expect(find(o, 'title')).toMatchObject({ glyph: 'str', detail: '"TOML"' });
    expect(find(o, 'owner')).toMatchObject({ glyph: 'obj', count: 2 });
    expect(find(o, 'ports')).toMatchObject({ glyph: 'arr', count: 2 });
    expect(find(o, 'connection')).toMatchObject({ glyph: 'obj', count: 1 });
    expect(rowsOf(o).find((r) => r.id === 'servers.alpha.ip')).toMatchObject({ depth: 2 });
    expect(find(o, 'products')).toMatchObject({ glyph: 'arr', count: 2 });
    expect(rowsOf(o).find((r) => r.id === 'products[1].name')).toMatchObject({ detail: '"Nail"' });
    expect(rowsOf(o).find((r) => r.id === 'products[1].tags')).toMatchObject({
      glyph: 'arr',
      count: 2,
    });
    expectSound(o);
  });

  it('skips multi-line strings and reads dotted keys', () => {
    const o = outline('a.toml', 'a.b.c = 1\ntext = """\n[not.a.table]\nx = 1\n"""\nafter = true\n');
    expect(rowsOf(o).find((r) => r.id === 'a.b.c')).toBeDefined();
    expect(rowsOf(o).some((r) => r.label === 'not')).toBe(false);
    expect(find(o, 'after')).toMatchObject({ glyph: 'bool' });
  });

  it('does not throw on a broken file', () => {
    expect(() => outlineOf({ path: 'a.toml', text: '[[\n[\n= =\n"x\n[a.]' })).not.toThrow();
  });
});

describe('Markdown', () => {
  const md = `---
title: Notes
---
# Title

Some words here.

## Setup
See [the guide](docs/guide.md), [missing](docs/gone.md) and [site](https://example.com/x?a=1).
An image: ![logo](img/logo.png) and [top](#title).

\`\`\`ts
# not a heading
const a = 1;
\`\`\`

### Deep
## Next
Setext
======
\`\`\`
plain
\`\`\`
`;
  const known = new Set(['docs/guide.md', 'img/logo.png', 'README.md']);

  it('lists headings with depth and parent, and skips fenced code', () => {
    const o = outline('README.md', md, { known });
    const headings = o.sections.find((s) => s.id === 'headings')?.rows ?? [];
    expect(headings.map((h) => h.label)).toEqual(['Title', 'Setup', 'Deep', 'Next', 'Setext']);
    expect(headings.map((h) => h.glyph)).toEqual(['h1', 'h2', 'h3', 'h2', 'h1']);
    expect(headings.map((h) => h.depth)).toEqual([0, 1, 2, 1, 0]);
    expect(headings[2]?.parent).toBe(headings[1]?.id);
    expect(headings[0]).toMatchObject({ count: 2, open: true, line: 4 });
    expect(rowsOf(o).some((r) => r.label === 'not a heading')).toBe(false);
    expectSound(o);
  });

  it('marks a link to a missing file with a warning', () => {
    const o = outline('README.md', md, { known });
    const links = o.sections.find((s) => s.id === 'links')?.rows ?? [];
    expect(links.map((l) => l.glyph)).toEqual([
      'link-file',
      'link-missing',
      'link-web',
      'link-file',
    ]);
    const missing = links.find((l) => l.glyph === 'link-missing');
    expect(missing).toMatchObject({ tone: 'warn', target: 'docs/gone.md', label: 'missing' });
    expect(links[0]).toMatchObject({ target: 'docs/guide.md' });
    expect(links[2]).toMatchObject({ detail: 'example.com/x' });
    expect(o.chips).toContainEqual({ text: '1 not found', tone: 'warn' });
  });

  it('resolves relative links against the folder of the file and accepts a folder', () => {
    const o = outline('docs/a.md', '[up](../README.md) [dir](sub/) [x](./b.md)', {
      known: new Set(['README.md', 'docs/sub/c.md', 'docs/b.md']),
    });
    const links = rowsOf(o);
    expect(links.map((l) => l.target)).toEqual(['README.md', 'docs/sub', 'docs/b.md']);
    expect(links.every((l) => l.glyph === 'link-file')).toBe(true);
    const noKnown = outline('docs/a.md', '[x](nowhere.md)');
    expect(rowsOf(noKnown)[0]?.glyph).toBe('link-file');
  });

  it('lists code blocks with language and length, and counts words', () => {
    const o = outline('README.md', md, { known });
    const blocks = o.sections.find((s) => s.id === 'code')?.rows ?? [];
    expect(blocks).toHaveLength(2);
    expect(blocks[0]).toMatchObject({ glyph: 'code', label: 'ts', detail: '2 lines' });
    expect(blocks[1]).toMatchObject({ label: 'code', detail: '1 line' });
    expect(chipTexts(o).some((t) => /^\d+ words$/.test(t))).toBe(true);
    expect(chipTexts(o)).toContain('2 code blocks');
  });

  it('does not throw on an open fence', () => {
    const o = outline('a.md', '# A\n```js\nlet x\n');
    expect(find(o, 'js')).toMatchObject({ detail: '1 line' });
  });
});

describe('SQL', () => {
  const sql = `-- schema
/* a comment with CREATE TABLE ghost (id int) */
CREATE TABLE users (
  id bigint PRIMARY KEY,
  email varchar(255) NOT NULL UNIQUE,
  note text DEFAULT 'CREATE TABLE fake (x int);'
);

CREATE TABLE IF NOT EXISTS public.orders (
  id bigint,
  user_id bigint NOT NULL REFERENCES users (id),
  item_id integer,
  total numeric(10, 2) DEFAULT 0,
  PRIMARY KEY (id),
  CONSTRAINT fk_item FOREIGN KEY (item_id) REFERENCES items(id)
);

CREATE TABLE items (id int);
ALTER TABLE items ADD COLUMN name text NOT NULL;
ALTER TABLE items ADD CONSTRAINT items_pk PRIMARY KEY (id);

CREATE VIEW big_orders AS SELECT * FROM orders WHERE total > 100;
CREATE MATERIALIZED VIEW stats AS SELECT 1;
CREATE UNIQUE INDEX idx_email ON users (email);
CREATE INDEX ON orders USING btree (user_id);
`;

  it('lists tables with columns, keys, types and required', () => {
    const o = outline('schema.sql', sql);
    expect(o.label).toBe('SQL');
    expect(chipTexts(o)).toEqual(['3 tables', '2 views', '2 indexes', '2 foreign keys']);
    expect(find(o, 'ghost')).toBeUndefined();
    expect(find(o, 'fake')).toBeUndefined();
    expect(find(o, 'users')).toMatchObject({ glyph: 'table', count: 3, depth: 0 });
    expect(rowsOf(o).find((r) => r.id === 't:users.id')).toMatchObject({
      glyph: 'pk',
      detail: 'bigint',
    });
    expect(rowsOf(o).find((r) => r.id === 't:users.email')).toMatchObject({
      glyph: 'column',
      detail: 'varchar(255) · required',
    });
    expect(rowsOf(o).find((r) => r.id === 't:users.note')?.detail).toBe('text');
    expectSound(o);
  });

  it('knows a foreign key and a table-level primary key', () => {
    const o = outline('schema.sql', sql);
    expect(find(o, 'public.orders')).toMatchObject({ count: 4, detail: '→ users, items' });
    const userId = rowsOf(o).find((r) => r.label === 'user_id');
    expect(userId).toMatchObject({ glyph: 'fk', parent: 't:public.orders' });
    expect(userId?.detail).toBe('bigint · → users.id · required');
    expect(rowsOf(o).find((r) => r.id === 't:public.orders.id')).toMatchObject({ glyph: 'pk' });
    expect(rowsOf(o).find((r) => r.id === 't:public.orders.item_id')).toMatchObject({
      glyph: 'fk',
      detail: 'integer · → items.id',
    });
    expect(rowsOf(o).find((r) => r.id === 't:public.orders.total')?.detail).toBe('numeric(10,2)');
  });

  it('reads views, indexes and ALTER TABLE', () => {
    const o = outline('schema.sql', sql);
    expect(find(o, 'big_orders')).toMatchObject({ glyph: 'view' });
    expect(find(o, 'stats')).toMatchObject({ glyph: 'view', detail: 'materialized' });
    expect(find(o, 'idx_email')).toMatchObject({
      glyph: 'index',
      detail: 'unique · users (email)',
    });
    expect(find(o, 'on orders')).toMatchObject({ glyph: 'index' });
    expect(rowsOf(o).find((r) => r.id === 't:items.name')).toMatchObject({
      detail: 'text · required',
    });
    expect(rowsOf(o).find((r) => r.id === 't:items.id')).toMatchObject({ glyph: 'pk' });
    expect(rowsOf(o).find((r) => r.id === 't:items.id')?.line).toBe(18);
  });

  it('does not throw on broken SQL', () => {
    const o = outline('a.sql', "CREATE TABLE t (a int, 'unterminated");
    expect(find(o, 't')).toBeDefined();
    expect(() => outlineOf({ path: 'a.sql', text: 'CREATE TABLE (((((' })).not.toThrow();
    expect(outline('a.sql', 'select 1;').chips).toEqual([{ text: 'No tables, views or indexes' }]);
  });
});

describe('CSS', () => {
  const css = `@import url("x.css");
:root {
  --brand: #06c;
  --gap: 8px;
}
$radius: 4px !default;
/* .ghost { color: red } */
.btn, .link:hover {
  color: var(--brand);
  background: url(data:image/png;base64,AAAA);
  &:hover { color: red; }
}
@media (min-width: 600px) {
  .btn { padding: 1px; margin: 0; }
  .card .title { font-weight: bold }
}
@font-face {
  font-family: "Inter";
  src: url(inter.woff2);
}
@keyframes spin { from { opacity: 0 } to { opacity: 1 } }
`;

  it('lists selectors, variables, media and font-face', () => {
    const o = outline('app.scss', css);
    expect(o.label).toBe('SCSS');
    const vars = o.sections.find((s) => s.id === 'variables')?.rows ?? [];
    expect(vars.map((v) => v.label)).toEqual(['--brand', '--gap', '$radius']);
    expect(vars[0]).toMatchObject({ glyph: 'variable', detail: '#06c', line: 3 });
    expect(vars[2]?.detail).toBe('4px');
    expect(find(o, '.ghost')).toBeUndefined();
    expect(find(o, '.btn, .link:hover')).toMatchObject({ glyph: 'selector', count: 2, depth: 0 });
    const media = find(o, '@media (min-width: 600px)');
    expect(media).toMatchObject({ glyph: 'media', count: 2, open: true });
    expect(find(o, '.card .title')).toMatchObject({ depth: 1, parent: media?.id, count: 1 });
    expect(find(o, '@font-face')).toMatchObject({ detail: '"Inter"' });
    expect(find(o, '@keyframes spin')).toMatchObject({ glyph: 'media' });
    expect(chipTexts(o)).toEqual(['4 selectors', '3 variables', '3 at-rules']);
    expectSound(o);
  });

  it('reads plain CSS and Less variables', () => {
    const less = outline('a.less', '@color: red;\n.a { color: @color; }\n');
    expect(less.label).toBe('Less');
    expect(find(less, '@color')).toMatchObject({ glyph: 'variable', detail: 'red' });
    expect(find(less, '.a')).toMatchObject({ count: 1 });
    const plain = outline('a.css', 'a{color:red}b{color:blue;margin:0}');
    expect(plain.label).toBe('CSS');
    expect(find(plain, 'b')?.count).toBe(2);
  });

  it('does not throw on unbalanced braces', () => {
    const o = outline('a.css', '.a { color: red; } } } .b { .c { ');
    expect(find(o, '.a')).toBeDefined();
    expect(() => outlineOf({ path: 'a.scss', text: '#{ @media {{{ (((' })).not.toThrow();
  });
});

describe('Dockerfile', () => {
  const docker = `# syntax=docker/dockerfile:1
ARG NODE=20
FROM node:\${NODE} AS build
ENV API_TOKEN=supersecretvalue123 NODE_ENV="pro duction"
ENV LEGACY legacy-secret-value
ARG BUILD_KEY=hunter2
COPY package.json ./
COPY src/ /app/src/
COPY --from=base /x /y
RUN echo hi \\
  && echo "ENV FAKE=1"
EXPOSE 8080 9090/udp
FROM nginx:alpine
EXPOSE 80
CMD ["nginx", "-g", "daemon off;"]
`;

  it('lists stages, ports and the names of variables', () => {
    const o = outline('Dockerfile', docker);
    expect(o.label).toBe('Dockerfile');
    expect(chipTexts(o)).toEqual(['2 stages', '3 ports', '5 variables']);
    const build = find(o, 'build');
    expect(build).toMatchObject({
      glyph: 'stage',
      detail: `node:${'$'}{NODE}`,
      open: true,
      line: 3,
    });
    expect(find(o, 'Stage 2')).toMatchObject({ detail: 'nginx:alpine' });
    expect(find(o, '8080')).toMatchObject({ glyph: 'port', detail: 'tcp', parent: build?.id });
    expect(find(o, '9090')).toMatchObject({ detail: 'udp' });
    expect(find(o, 'API_TOKEN')).toMatchObject({ glyph: 'env', parent: build?.id });
    expect(find(o, 'LEGACY')).toMatchObject({ glyph: 'env' });
    expect(find(o, 'BUILD_KEY')).toMatchObject({ detail: 'build argument' });
    expect(find(o, 'NODE')).toMatchObject({ parent: null });
    expect(find(o, 'FAKE')).toBeUndefined();
    expect(find(o, 'CMD')).toMatchObject({ glyph: 'script', detail: 'nginx -g daemon off;' });
    expectSound(o);
  });

  it('never shows the value of an ENV or ARG', () => {
    const o = outline('Dockerfile', docker);
    const everything = JSON.stringify(o);
    for (const secret of ['supersecretvalue123', 'legacy-secret-value', 'hunter2', 'pro duction'])
      expect(everything).not.toContain(secret);
  });

  it('lists the sources of COPY with a target and a missing source', () => {
    const o = outline('app/Dockerfile.dev', docker, { known: new Set(['app/package.json']) });
    expect(find(o, 'package.json')).toMatchObject({
      glyph: 'link-file',
      target: 'app/package.json',
    });
    expect(find(o, 'src/')).toMatchObject({
      glyph: 'link-missing',
      tone: 'warn',
      detail: '→ /app/src/',
    });
    expect(find(o, '/x')).toBeUndefined();
  });

  it('warns about a missing FROM and does not throw', () => {
    expect(outline('Dockerfile', 'RUN ls\n').chips).toContainEqual({
      text: 'No FROM line',
      tone: 'warn',
    });
    expect(() =>
      outlineOf({ path: 'Dockerfile', text: 'FROM\nENV\nCOPY\nEXPOSE\nRUN <<EOF\nx' }),
    ).not.toThrow();
  });
});

describe('.http', () => {
  const http = `@host = https://api.example.com

### Login
# @name login
POST {{host}}/auth/login?debug=1 HTTP/1.1
Content-Type: application/json
Authorization: Bearer secret-token-value

{ "user": "a" }

> {%
  client.global.set("token", response.body.token);
%}
> status == 200

###
GET {{host}}/users
Accept: application/json

< {% request.variables.set("x", 1) %}
> response.status == 200
> ./check.js
`;

  it('lists requests, headers, checks and scripts', () => {
    const o = outline('api.http', http);
    expect(o.label).toBe('HTTP requests');
    expect(chipTexts(o)).toEqual(['2 requests', '2 checks', '3 scripts']);
    const login = find(o, 'login');
    expect(login).toMatchObject({
      glyph: 'request',
      detail: 'POST {{host}}/auth/login?…',
      open: true,
      line: 5,
    });
    const kids = rowsOf(o).filter((r) => r.parent === login?.id);
    expect(kids.map((k) => k.glyph)).toEqual(['header', 'header', 'script', 'check']);
    expect(login?.count).toBe(4);
    expect(kids[2]).toMatchObject({ label: 'After the response', detail: '3 lines' });
    expect(kids[3]).toMatchObject({ label: 'status == 200' });
    const users = find(o, 'GET {{host}}/users');
    expect(users).toMatchObject({ glyph: 'request' });
    expect(
      rowsOf(o)
        .filter((r) => r.parent === users?.id)
        .map((r) => r.label),
    ).toEqual(['Accept', 'Before the request', 'response.status == 200', './check.js']);
    expectSound(o);
  });

  it('does not show the value of a header or a query', () => {
    expect(JSON.stringify(outline('api.http', http))).not.toContain('secret-token-value');
    expect(JSON.stringify(outline('api.http', http))).not.toContain('debug=1');
  });

  it('reads a bare URL and survives rubbish', () => {
    const o = outline('a.rest', 'https://x.test/ping\n');
    expect(find(o, 'GET https://x.test/ping')).toBeDefined();
    expect(() => outlineOf({ path: 'a.http', text: '< {%\nnever closed' })).not.toThrow();
    expect(outline('a.http', 'hello\n').chips).toEqual([{ text: 'No requests found' }]);
  });
});

describe('CSV', () => {
  const csv = [
    'id,name,score,joined,active,zip',
    '1,Ann,3.5,2024-01-02,true,007',
    '2,"Bob, Jr.",4,2024-02-03,false,010',
    '3,"He said ""hi""",,2024-03-04,true,011',
  ].join('\n');

  it('names the columns and infers the types', () => {
    const o = outline('data.csv', csv);
    expect(o.label).toBe('CSV');
    expect(chipTexts(o)).toEqual(['6 columns', '3 rows read']);
    const types = Object.fromEntries(rowsOf(o).map((r) => [r.label, r.detail]));
    expect(types).toEqual({
      id: 'integer',
      name: 'text',
      score: 'number · 1 blank',
      joined: 'date',
      active: 'boolean',
      zip: 'text',
    });
    expectSound(o);
  });

  it('reads a semicolon file and a TSV', () => {
    const semi = outline('a.csv', 'a;b\n1;2\n3;4\n');
    expect(semi.label).toBe('CSV · semicolon');
    expect(rowsOf(semi).map((r) => r.detail)).toEqual(['integer', 'integer']);
    const tsv = outline('a.tsv', 'a\tb\nx\t1\n');
    expect(tsv.label).toBe('TSV');
    expect(rowsOf(tsv).map((r) => r.detail)).toEqual(['text', 'integer']);
  });

  it('infers from 200 rows and says "at least" for a cut file', () => {
    const lines = ['n,v'];
    for (let i = 0; i < 300; i++) lines.push(`${i},${i < 250 ? i : 'x'}`);
    const o = outline('big.csv', lines.join('\n'), { truncated: true });
    expect(chipTexts(o)).toContain('at least 300 rows read');
    expect(rowsOf(o).map((r) => r.detail)).toEqual(['integer', 'integer']);
  });

  it('warns about rows of another width and handles empty input', () => {
    const o = outline('a.csv', 'a,b\n1\n2,3,4\n');
    expect(o.chips).toContainEqual({ text: 'Rows differ in width', tone: 'warn' });
    expect(outline('a.csv', '').chips).toEqual([{ text: 'Empty' }]);
    expect(() => outlineOf({ path: 'a.csv', text: '"unterminated,\n\n\n' })).not.toThrow();
  });
});

describe('notebooks', () => {
  const nb = JSON.stringify(
    {
      nbformat: 4,
      metadata: {
        kernelspec: { language: 'python', display_name: 'Python 3 (ipykernel)' },
        language_info: { name: 'python' },
      },
      cells: [
        { cell_type: 'markdown', source: ['# Analysis\n', 'text'] },
        {
          cell_type: 'code',
          execution_count: 3,
          source: ['import pandas as pd\n', 'df = 1'],
          outputs: [{ output_type: 'stream' }],
        },
        { cell_type: 'code', execution_count: null, source: '', outputs: [] },
        {
          cell_type: 'code',
          execution_count: 4,
          source: 'boom()',
          outputs: [{ output_type: 'error' }],
        },
        { cell_type: 'raw', source: 'raw text' },
      ],
    },
    null,
    1,
  );

  it('lists the cells with their first line and outputs', () => {
    const o = outline('a.ipynb', nb);
    expect(o.label).toBe('Notebook · Python');
    expect(chipTexts(o)).toEqual([
      '5 cells',
      '3 code',
      '2 text',
      '2 outputs',
      '1 cell with an error',
    ]);
    const rows = rowsOf(o);
    expect(rows[0]).toMatchObject({ glyph: 'cell-text', label: 'Analysis', detail: 'heading' });
    expect(rows[1]).toMatchObject({
      glyph: 'cell-code',
      label: 'import pandas as pd',
      detail: 'run 3',
      count: 1,
    });
    expect(rows[2]).toMatchObject({ label: '(empty)', detail: 'not run' });
    expect(rows[3]).toMatchObject({ tone: 'warn', count: 1 });
    expect(rows[4]).toMatchObject({ glyph: 'cell-text', detail: 'raw' });
    expect(rows.every((r) => typeof r.line === 'number')).toBe(true);
    expect(rows[1]?.line).toBeGreaterThan(rows[0]?.line as number);
    expectSound(o);
    expect(JSON.stringify(o)).not.toMatch(/jupyter|ipykernel/i);
  });

  it('degrades for text that is not a notebook', () => {
    const bad = outline('a.ipynb', '{ "cells": [');
    expect(bad.label).toBe('Notebook');
    expect(bad.source).toBe('pattern');
    expect(bad.chips[0]).toMatchObject({ tone: 'warn' });
    expect(() => outlineOf({ path: 'a.ipynb', text: '[]' })).not.toThrow();
    expect(outline('a.ipynb', '{"cells": [null, 1, {}]}').sections[0]?.rows).toHaveLength(3);
  });
});

describe('images', () => {
  it('reads PNG, JPEG, GIF, WebP, BMP and ICO headers', () => {
    expect(imageInfo(png(512, 256, 6))).toEqual({
      type: 'PNG',
      width: 512,
      height: 256,
      alpha: true,
    });
    expect(imageInfo(png(10, 20, 2))).toMatchObject({ alpha: false });
    expect(imageInfo(jpeg(1920, 1080))).toMatchObject({ type: 'JPEG', width: 1920, height: 1080 });
    expect(imageInfo(bytes('GIF89a', le16(300), le16(200), [0, 0, 0]))).toEqual({
      type: 'GIF',
      width: 300,
      height: 200,
    });
    expect(imageInfo(bytes('GIF87a', le16(1), le16(2), [0, 0, 0]))).toMatchObject({
      width: 1,
      height: 2,
    });
    const riff = (chunk: string, body: number[]): Uint8Array =>
      bytes('RIFF', le32(body.length + 12), 'WEBP', chunk, le32(body.length), body);
    expect(
      imageInfo(riff('VP8X', [0x10, 0, 0, 0, ...le24(799), ...le24(599), 0, 0, 0, 0])),
    ).toEqual({
      type: 'WebP',
      width: 800,
      height: 600,
      alpha: true,
    });
    const vp8l = 799 | (599 << 14) | (1 << 28);
    expect(imageInfo(riff('VP8L', [0x2f, ...le32(vp8l), 0, 0, 0, 0]))).toEqual({
      type: 'WebP',
      width: 800,
      height: 600,
      alpha: true,
    });
    expect(
      imageInfo(riff('VP8 ', [0, 0, 0, 0x9d, 0x01, 0x2a, ...le16(640), ...le16(480), 0, 0])),
    ).toMatchObject({
      type: 'WebP',
      width: 640,
      height: 480,
    });
    const bmp = bytes(
      'BM',
      le32(0),
      le32(0),
      le32(54),
      le32(40),
      le32(64),
      le32(48),
      le16(1),
      le16(24),
      le32(0),
    );
    expect(imageInfo(bmp)).toMatchObject({ type: 'BMP', width: 64, height: 48 });
    const ico = bytes(
      [0, 0, 1, 0],
      le16(2),
      [16, 16, 0, 0, 1, 0, 32, 0],
      le32(0),
      le32(0),
      [0, 0, 0, 0, 1, 0, 32, 0],
      le32(0),
      le32(0),
    );
    // A width of 0 in an entry means 256.
    expect(imageInfo(ico)).toMatchObject({ type: 'ICO', width: 256, height: 256 });
  });

  it('reads an SVG from its text', () => {
    const empty = new Uint8Array(0);
    expect(
      imageInfo(empty, '<svg xmlns="http://www.w3.org/2000/svg" width="120" height="80"></svg>'),
    ).toMatchObject({
      type: 'SVG',
      width: 120,
      height: 80,
    });
    expect(
      imageInfo(empty, '<?xml version="1.0"?><svg viewBox="0 0 24 24"><path/></svg>'),
    ).toMatchObject({
      width: 24,
      height: 24,
    });
    expect(imageInfo(empty, '<svg width="2in" viewBox="0 0 10 5"></svg>')).toMatchObject({
      width: 192,
      height: 96,
    });
    expect(imageInfo(empty, '<svg width="100%"></svg>')).toBeNull();
    expect(imageInfo(empty, 'not an svg')).toBeNull();
  });

  it('returns null for garbage and for a cut header', () => {
    expect(imageInfo(new Uint8Array(0))).toBeNull();
    expect(imageInfo(bytes(1, 2, 3, 4, 5, 6, 7, 8))).toBeNull();
    expect(imageInfo(png(1, 1).subarray(0, 12))).toBeNull();
    expect(imageInfo(jpeg(10, 10).subarray(0, 12))).toBeNull();
  });

  it('gives facts and chips for a file', () => {
    const o = outlineOf({ path: 'logo.png', bytes: png(512, 512), size: 12_345 });
    expect(o?.label).toBe('PNG image');
    expect(o?.sections).toEqual([]);
    expect(o?.facts).toEqual([
      ['Size', '512 × 512 px'],
      ['Shape', 'Square, 1 : 1'],
      ['Type', 'PNG, with transparency'],
      ['Weight', '12.1 KB'],
    ]);
    expect(o?.chips.map((c) => c.text)).toEqual(['PNG', '512 × 512', '12.1 KB']);
    const wide = outlineOf({ path: 'a.jpg', bytes: jpeg(1920, 1080), size: 2_500_000 });
    expect(wide?.facts).toContainEqual(['Shape', 'Landscape, 16 : 9']);
    expect(wide?.facts).toContainEqual(['Weight', '2.4 MB']);
    const tall = outlineOf({ path: 'a.jpg', bytes: jpeg(1080, 1920) });
    expect(tall?.facts).toContainEqual(['Shape', 'Portrait, 9 : 16']);
    expect(tall?.facts.some(([k]) => k === 'Weight')).toBe(false);
    const odd = outlineOf({ path: 'a.png', bytes: png(1000, 313) });
    expect(odd?.facts.find(([k]) => k === 'Shape')?.[1]).toBe('Landscape, 3.19 : 1');
  });

  it('outlines an SVG from its text and a broken image without throwing', () => {
    const svg = outlineOf({ path: 'a.svg', text: '<svg width="64" height="32"/>', size: 40 });
    expect(svg?.label).toBe('SVG image');
    expect(svg?.facts).toContainEqual(['Size', '64 × 32 px']);
    const bad = outlineOf({ path: 'a.png', bytes: bytes(1, 2, 3), size: 3 });
    expect(bad?.chips).toEqual([{ text: 'Size not found', tone: 'warn' }]);
    expect(outlineOf({ path: 'a.png' })?.kind).toBe('image');
  });
});

describe('PDF', () => {
  const pdf = (body: string): Uint8Array => bytes(`%PDF-1.7\n${body}\n%%EOF`);

  it('counts the pages by scanning', () => {
    const body = pdf(
      '1 0 obj << /Type /Catalog >> endobj\n2 0 obj << /Type /Page /Parent 9 0 R /MediaBox [0 0 595 842] >> endobj\n3 0 obj << /Type/Page /Parent 9 0 R >> endobj\n4 0 obj << /Type /Page /Parent 9 0 R >> endobj',
    );
    const o = outlineOf({ path: 'a.pdf', bytes: body, size: body.length });
    expect(o?.label).toBe('PDF');
    expect(o?.facts).toEqual([
      ['Pages', '3'],
      ['Page size', 'A4'],
      ['Version', '1.7'],
      ['Weight', `${body.length} B`],
    ]);
    expect(o?.chips.map((c) => c.text)).toEqual(['3 pages', `${body.length} B`]);
  });

  it('prefers the /Count of the root Pages node', () => {
    const o = outlineOf({
      path: 'a.pdf',
      bytes: pdf(
        '5 0 obj << /Type /Pages /Count 2 /Parent 1 0 R /Kids [6 0 R] >> endobj\n1 0 obj << /Type /Pages /Count 12 /Kids [5 0 R] >> endobj\n6 0 obj << /Type /Page >> endobj',
      ),
    });
    expect(o?.facts[0]).toEqual(['Pages', '12']);
  });

  it('says "at least" when only the start was read, and warns about a file that is not a PDF', () => {
    const o = outlineOf({
      path: 'a.pdf',
      bytes: pdf('2 0 obj << /Type /Page >> endobj\n3 0 obj << /Type /Page >> endobj'),
      size: 5_000_000,
    });
    expect(o?.facts[0]).toEqual(['Pages', 'at least 2']);
    const bad = outlineOf({ path: 'a.pdf', bytes: bytes('hello world'), size: 11 });
    expect(bad?.chips).toContainEqual({ text: 'Not a PDF file', tone: 'warn' });
    expect(() => outlineOf({ path: 'a.pdf' })).not.toThrow();
  });
});

describe('symbols', () => {
  it('finds TypeScript functions, classes, types and constants', () => {
    const rows = symbolOutline(
      'a.ts',
      `import x from 'y';
// function ignored() {}
export const LIMIT = 10;
export interface Props { a: number }
export type Id = string;
export async function load(id: Id): Promise<void> {
  const inner = () => 1;
}
export const handler = async (req: Request) => {
  return 1;
};
export class Store extends Base {
  private count = 0;
  constructor(a: number) {
    if (a) { return; }
  }
  async fetch(): Promise<void> {}
  static make = () => new Store(1);
}
/* function inBlock() {} */
const s = "function inString() {}";
`,
    );
    const names = rows.map((r) => `${r.glyph}:${r.label}`);
    expect(names).toEqual([
      'var:LIMIT',
      'type:Props',
      'type:Id',
      'fn:load',
      'fn:handler',
      'class:Store',
      'fn:constructor',
      'fn:fetch',
      'fn:make',
    ]);
    const store = rows.find((r) => r.label === 'Store');
    expect(rows.find((r) => r.label === 'fetch')).toMatchObject({ parent: store?.id, depth: 1 });
    expect(rows.find((r) => r.label === 'load')).toMatchObject({
      parent: null,
      depth: 0,
      line: 6,
      detail: '(id: Id): Promise<void>',
    });
    expect(store).toMatchObject({ detail: 'extends Base' });
  });

  it('finds Python classes, methods and constants by indentation', () => {
    const rows = symbolOutline(
      'a.py',
      `"""Module doc.
def not_a_function(): pass
"""
MAX = 3

class Box(Base):
    def open(self):
        def helper():
            pass

    async def close(self): ...

def main():
    return 1
`,
    );
    expect(rows.map((r) => `${r.glyph}:${r.label}`)).toEqual([
      'var:MAX',
      'class:Box',
      'fn:open',
      'fn:close',
      'fn:main',
    ]);
    expect(rows.find((r) => r.label === 'open')).toMatchObject({
      depth: 1,
      parent: rows.find((r) => r.label === 'Box')?.id,
    });
    expect(rows.find((r) => r.label === 'main')?.parent).toBeNull();
  });

  it('covers Go, Rust, Java, Kotlin, Swift, Ruby, PHP, C, C++, C# and shell', () => {
    const labels = (path: string, text: string): string[] =>
      symbolOutline(path, text).map((r) => `${r.glyph}:${r.label}`);
    expect(
      labels(
        'a.go',
        'package a\n\ntype Server struct {\n\tport int\n}\ntype Handler interface {}\nfunc (s *Server) Start() error {\n\treturn nil\n}\nfunc main() {}\nconst Max = 1\n',
      ),
    ).toEqual(['class:Server', 'type:Handler', 'fn:Server.Start', 'fn:main', 'var:Max']);
    expect(
      labels(
        'a.rs',
        'pub struct A;\nimpl A {\n    pub fn new() -> A { A }\n    fn hidden(&self) {}\n}\npub trait T {}\nenum E { X }\npub const MAX: u32 = 1;\nfn main() {\n    let x = 1;\n}\n',
      ),
    ).toEqual([
      'class:A',
      'class:impl A',
      'fn:new',
      'fn:hidden',
      'type:T',
      'type:E',
      'var:MAX',
      'fn:main',
    ]);
    expect(
      labels(
        'A.java',
        'package a;\npublic class A {\n  private int x;\n  public A(int x) { this.x = x; }\n  public static void main(String[] args) {\n    if (x > 1) { run(); }\n  }\n  List<String> names() { return null; }\n}\ninterface I { void go(); }\n',
      ),
    ).toEqual(['class:A', 'fn:A', 'fn:main', 'fn:names', 'type:I']);
    expect(
      labels(
        'a.kt',
        'class A {\n  fun go() {}\n}\nobject O\nfun top(x: Int): Int = x\nval LIMIT = 1\n',
      ),
    ).toEqual(['class:A', 'fn:go', 'class:O', 'fn:top', 'var:LIMIT']);
    expect(labels('a.swift', 'struct S {\n  func go() {}\n}\nenum E {}\nfunc top() {}\n')).toEqual([
      'class:S',
      'fn:go',
      'type:E',
      'fn:top',
    ]);
    expect(
      labels('a.rb', 'module M\n  class A\n    def go; end\n    def self.make; end\n  end\nend\n'),
    ).toEqual(['class:M', 'class:A', 'fn:go', 'fn:self.make']);
    expect(
      labels('a.php', '<?php\nclass A {\n  public function go() {}\n}\nfunction top() {}\n'),
    ).toEqual(['class:A', 'fn:go', 'fn:top']);
    expect(
      labels(
        'a.c',
        '#define MAX 3\nstruct point { int x; };\nint add(int a, int b)\n{\n  return a + b;\n}\nstatic void run(void) {\n  call(1);\n}\n',
      ),
    ).toEqual(['var:MAX', 'class:point', 'fn:add', 'fn:run']);
    expect(
      labels(
        'a.cpp',
        'namespace n {\nclass W {\n public:\n  void go();\n  int size() const { return 1; }\n};\nvoid W::go() {}\n}\n',
      ),
    ).toContain('class:W');
    expect(
      labels('a.cs', 'namespace N {\n  public class A {\n    public void Go() {}\n  }\n}\n'),
    ).toEqual(['class:N', 'class:A', 'fn:Go']);
    expect(
      labels(
        'a.sh',
        '#!/bin/sh\nVERSION=1\nbuild() {\n  echo hi\n}\nfunction clean {\n  rm -rf x\n}\n',
      ),
    ).toEqual(['var:VERSION', 'fn:build', 'fn:clean']);
  });

  it('is the outline of a symbols file, as a pattern guess', () => {
    const o = outline('a.py', 'class A:\n    def f(self): pass\n\ndef g(): pass\n');
    expect(o.kind).toBe('symbols');
    expect(o.source).toBe('pattern');
    expect(o.label).toBe('Python · symbols');
    expect(chipTexts(o)).toEqual(['2 functions', '1 class']);
    expectSound(o);
  });

  it('caps the rows at 500 and survives long lines', () => {
    const many = Array.from({ length: 900 }, (_, i) => `function f${i}() {}`).join('\n');
    const o = outline('big.js', many);
    expect(rowsOf(o)).toHaveLength(500);
    expect(o.chips).toContainEqual({ text: 'First 500 shown', tone: 'warn' });
    expect(() => symbolOutline('a.ts', `function a${'('.repeat(200_000)}`)).not.toThrow();
    expect(symbolOutline('a.unknown', 'function a() {}')).toEqual([]);
  });
});

describe('limits', () => {
  it('cuts a text above 1 MB and says so', () => {
    const rows: string[] = [];
    for (let i = 0; i < 80_000; i++) rows.push(`  "key${i}": ${i},`);
    const big = `{\n${rows.join('\n')}\n  "last": 1\n}`;
    expect(big.length).toBeGreaterThan(1_000_000);
    const started = Date.now();
    const o = outline('big.json', big);
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(chipTexts(o)).toContain('Only the start was read');
    expect(rowsOf(o).length).toBeLessThanOrEqual(2000);
    expect(find(o, 'last')).toBeUndefined();
  });

  it('stays fast and sound on 1 MB of each text kind', () => {
    const unit = {
      'a.md': '# Title\n[x](a.md) text `code`\n```js\nx\n```\n',
      'a.sql': 'CREATE TABLE t (a int, b text);\n',
      'a.css': '.a { color: red; --x: 1; }\n',
      'a.yaml': 'a:\n  - b: 1\n    c: [1, 2]\n',
      'a.toml': '[a]\nb = 1\n',
      'a.csv': 'a,b,c\n',
      Dockerfile: 'ENV A=1\n',
      'a.http': 'GET http://x/y\nA: b\n\n',
      'a.rs': 'fn a() {}\n',
    };
    for (const [path, chunk] of Object.entries(unit)) {
      const text = chunk.repeat(Math.ceil(1_200_000 / chunk.length));
      const started = Date.now();
      const o = outline(path, text);
      expect(Date.now() - started, path).toBeLessThan(8_000);
      expect(
        o.chips.some((c) => c.text === 'Only the start was read'),
        path,
      ).toBe(true);
      expect(rowsOf(o).length, path).toBeLessThanOrEqual(2000);
      expectSound(o);
    }
  });

  it('returns a degraded outline for a text kind with no text', () => {
    const o = outlineOf({ path: 'a.json', text: null });
    expect(o?.kind).toBe('json');
    expect(o?.chips[0]).toMatchObject({ tone: 'warn' });
  });

  it('never names another product', () => {
    const all = [
      outline(
        'a.ipynb',
        JSON.stringify({ metadata: { kernelspec: { display_name: 'Jupyter' } }, cells: [] }),
      ),
      outline('Dockerfile', 'FROM a\n'),
      outline('a.json', '{}'),
    ];
    for (const o of all)
      expect(JSON.stringify(o)).not.toMatch(
        /vs ?code|spyder|jupyter|intellij|pycharm|jetbrains|eclipse/i,
      );
  });
});
