/**
 * The words of an assistant: Markdown as elements (never as HTML), and JSON that is indented and
 * colored with no change to any value. A script in a reply never reaches the page.
 */
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeAll, describe, expect, it } from 'vitest';
import { formatJson, isJsonDocument, jsonText } from '../src/moss/ai/json.ts';
import { loadMarkdown, Reply, linkOf as replyLink } from '../src/moss/ai/markdown.tsx';
import { planSteps, planTitle } from '../src/moss/ai/plan.ts';

const html = (text: string, repoId: string | null = null) =>
  renderToStaticMarkup(createElement(Reply, { text, repoId }));

beforeAll(async () => {
  await loadMarkdown();
});

/** The text without the white space that is outside strings: what "no value changed" means. */
function bare(text: string): string {
  let out = '';
  let inString = false;
  for (let i = 0; i < text.length; i++) {
    const c = text.charAt(i);
    if (inString) {
      out += c;
      if (c === '\\') out += text.charAt(++i);
      else if (c === '"') inString = false;
    } else if (c === '"') {
      inString = true;
      out += c;
    } else if (!/\s/.test(c)) out += c;
  }
  return out;
}

describe('JSON in a reply', () => {
  it('indents it', () => {
    const t = formatJson('{"a":1,"b":[1,2,3],"c":{"d":null,"e":[]},"f":"x"}');
    expect(t && jsonText(t)).toBe(
      [
        '{',
        '  "a": 1,',
        '  "b": [1, 2, 3],',
        '  "c": {',
        '    "d": null,',
        '    "e": []',
        '  },',
        '  "f": "x"',
        '}',
      ].join('\n'),
    );
  });

  it('changes no value: only the white space between tokens', () => {
    const src =
      '{"big":12345678901234567890,"e":1E+3,"z":-0.0,"small":1.50,"s":"\\u00e9\\n\\"q\\"  two  spaces","dup":1,"dup":2,"list":[true,false,null,{"x":[1,[2,[3]]]}]}';
    const t = formatJson(src);
    expect(t).not.toBeNull();
    const out = jsonText(t ?? []);
    // The same tokens in the same order, each with its own text.
    expect(bare(out)).toBe(bare(src));
    // A number keeps its form: no rounding, no "1000", no "1.5", no "0".
    for (const keep of ['12345678901234567890', '1E+3', '-0.0', '1.50', '"dup":1,"dup":2'])
      expect(bare(out)).toContain(keep);
    // A string keeps its escapes and its white space.
    expect(out).toContain('"\\u00e9\\n\\"q\\"  two  spaces"');
  });

  it('parses to the same value as the original', () => {
    const src = '{"a":[1,2,{"b":"c"}],"d":{"e":null,"f":[true,false]},"g":"h\\ni"}';
    const out = jsonText(formatJson(src) ?? []);
    expect(JSON.parse(out)).toEqual(JSON.parse(src));
  });

  it('keeps a wide list of plain values one value on each line, and a short one on one line', () => {
    const wide = `[${Array.from({ length: 30 }, (_, i) => `"item-${i}"`).join(',')}]`;
    const out = jsonText(formatJson(wide) ?? []);
    expect(out.split('\n').length).toBe(32);
    expect(jsonText(formatJson('[1,2,3]') ?? [])).toBe('[1, 2, 3]');
    expect(jsonText(formatJson('[{"a":1},{"b":2}]') ?? [])).toBe(
      ['[', '  {', '    "a": 1', '  },', '  {', '    "b": 2', '  }', ']'].join('\n'),
    );
  });

  it('colors each kind of token, and tells a key from a string', () => {
    const t = formatJson('{"k":"v","n":-1.5e2,"t":true,"z":null}') ?? [];
    const kinds = (kind: string) => t.filter((x) => x.kind === kind).map((x) => x.text);
    expect(kinds('key')).toEqual(['"k"', '"n"', '"t"', '"z"']);
    expect(kinds('string')).toEqual(['"v"']);
    expect(kinds('number')).toEqual(['-1.5e2']);
    expect(kinds('literal')).toEqual(['true', 'null']);
  });

  it('is not JSON: single quotes, a trailing comma, a comment, a word, two values', () => {
    for (const bad of [
      "{'a':1}",
      '[1,]',
      '{"a":1} // note',
      'NaN',
      '{a:1}',
      '{"a":1}{"b":2}',
      '',
      '   ',
      '{"a" 1}',
      '[1 2]',
      '"open\nstring"',
    ])
      expect(formatJson(bad)).toBeNull();
  });

  it('indents a reply that is still coming, as far as it goes', () => {
    const t = formatJson('{"a":[1,2,{"b":"tex', true);
    expect(t).not.toBeNull();
    expect(bare(jsonText(t ?? []))).toBe('{"a":[1,2,{"b":"tex');
    expect(formatJson('{"a":[1,2,{"b":"tex')).toBeNull();
    expect(formatJson('{"a":12.', true)).not.toBeNull();
  });

  it('knows a document from a lone value or a sentence', () => {
    expect(isJsonDocument(' {"a":1} ')).toBe(true);
    expect(isJsonDocument('[1,2]')).toBe(true);
    expect(isJsonDocument('42')).toBe(false);
    expect(isJsonDocument('"x"')).toBe(false);
    expect(isJsonDocument('Here is {"a":1}')).toBe(false);
  });

  it('shows a whole reply of JSON as a colored block', () => {
    const out = html('{"name":"moss","tags":["a","b"],"count":3}');
    expect(out).toContain('ai-code');
    expect(out).toContain('class="ai-j-key"');
    expect(out).toContain('class="ai-j-number"');
    expect(out).toContain('<header><span>JSON</span>');
    expect(out).toContain('&quot;name&quot;');
  });

  it('shows a json block of a reply indented, and other code as it is', () => {
    const out = html(
      'Here:\n\n```json\n{"a":1,"b":[1,2]}\n```\n\nAnd:\n\n```ts\nconst a = {"x":1};\n```',
    );
    expect(out).toContain('ai-j-key');
    expect(out.match(/ai-j-key/g)).toHaveLength(2);
    expect(out).toContain('const a = {&quot;x&quot;:1};');
    // A block with no language that holds a JSON document is indented too.
    expect(html('```\n{"a":1}\n```')).toContain('ai-j-key');
    // A block of JSON with comments is not touched.
    expect(html('```json\n{"a":1} // note\n```')).not.toContain('ai-j-key');
  });
});

describe('Markdown in a reply', () => {
  it('builds headings, lists, tables, emphasis and code as elements', () => {
    const out = html(
      '# Title\n\nSome **bold** and *soft* and `code`.\n\n- one\n- two\n\n1. first\n2. second\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\n> quote',
    );
    expect(out).toContain('<h3 class="ai-md-h">Title</h3>');
    expect(out).toContain('<strong>bold</strong>');
    expect(out).toContain('<em>soft</em>');
    expect(out).toContain('<code>code</code>');
    expect(out).toContain('<ul class="ai-md-list">');
    expect(out).toContain('<ol start="1" class="ai-md-list">');
    expect(out).toContain('<th>a</th>');
    expect(out).toContain('<td>2</td>');
    expect(out).toContain('<blockquote class="ai-md-quote">');
  });

  it('shows plain text until the parser is there, and a caret while it comes', () => {
    expect(html('Hello')).toContain('Hello');
    expect(renderToStaticMarkup(createElement(Reply, { text: 'Hi', live: true }))).toContain(
      'ai-caret',
    );
  });

  it('never lets a script in', () => {
    const attacks = [
      '<script>alert(1)</script>',
      'Before <script>window.hacked = 1</script> after',
      '<img src=x onerror=alert(1)>',
      '<div onclick="alert(1)">click</div>',
      '<iframe src="https://evil.example"></iframe>',
      '<style>body{display:none}</style>',
      '<form action="https://evil.example"><input name=x></form>',
      '<svg onload=alert(1)></svg>',
      '<a href="javascript:alert(1)">link</a>',
      '[link](javascript:alert(1))',
      '[link](  JaVaScRiPt:alert(1))',
      '[link](data:text/html;base64,PHNjcmlwdD4=)',
      '![x](javascript:alert(1))',
      '<details open ontoggle=alert(1)><summary>x</summary></details>',
      '```html\n<script>alert(1)</script>\n```',
    ];
    for (const a of attacks) {
      const out = html(a, 'r_1');
      expect(out, a).not.toMatch(/<script/i);
      expect(out, a).not.toMatch(/<iframe|<style|<form|<svg|<input name/i);
      expect(out, a).not.toMatch(/\son\w+=/i);
      expect(out, a).not.toMatch(/(href|src)="\s*(javascript|data):/i);
      expect(out, a).not.toMatch(/hacked/);
    }
    // Code that shows a script shows it as text.
    expect(html('```html\n<script>alert(1)</script>\n```')).toContain(
      '&lt;script&gt;alert(1)&lt;/script&gt;',
    );
    // The words around a script stay.
    expect(html('Before <script>window.hacked = 1</script> after')).toContain('Before');
  });

  it('keeps the text of a link that it does not open', () => {
    expect(html('[link](javascript:alert(1))')).toContain('link');
    expect(html('[link](javascript:alert(1))')).not.toContain('<a ');
    expect(html('[mail](mailto:a@b.co)')).not.toContain('<a ');
  });

  it('opens a web link through the desktop, with no opener', () => {
    const out = html('[docs](https://example.com/a?b=1)');
    expect(out).toContain('href="https://example.com/a?b=1"');
    expect(out).toContain('target="_blank"');
    expect(out).toContain('rel="noreferrer noopener"');
  });

  it('opens a file of the repo in Moss, and only when the reply is in a repo', () => {
    expect(html('[a](src/a.ts:12)', 'r_1')).toContain(
      '<button type="button" class="ai-md-link" title="src/a.ts">',
    );
    expect(html('[a](src/a.ts:12)')).not.toContain('<button');
    expect(replyLink('src/a.ts:12')).toEqual({ kind: 'file', path: 'src/a.ts', line: '12' });
    expect(replyLink('./src/a.ts#L7')).toEqual({ kind: 'file', path: 'src/a.ts', line: '7' });
    expect(replyLink('src/a.ts')).toEqual({ kind: 'file', path: 'src/a.ts', line: null });
    // Out of the repo, or not a path: text.
    expect(replyLink('../secret')).toEqual({ kind: 'text' });
    expect(replyLink('src/../../secret')).toEqual({ kind: 'text' });
    expect(replyLink('#top')).toEqual({ kind: 'text' });
    expect(replyLink('file:///etc/passwd')).toEqual({ kind: 'text' });
    expect(replyLink('https://example.com')).toEqual({ kind: 'web', href: 'https://example.com' });
  });

  it('never loads an image: it shows as its text', () => {
    const out = html(
      '![a chart](https://evil.example/pixel.png)\n\n<img src="https://evil.example/p.png" alt="p">',
    );
    expect(out).not.toContain('<img');
    expect(out).toContain('Image: a chart');
  });

  it('shows a block that is still open', () => {
    expect(() => html('```ts\nconst a = 1;')).not.toThrow();
    expect(html('```json\n{"a":[1,')).toContain('ai-code');
  });
});

describe('the plan of a Plan turn', () => {
  it('lists the steps of its list', () => {
    const plan =
      '## Plan\n\nI will:\n\n1. Read the CI workflow and the failing job\n2. **Pin** Node 22 in the `matrix`\n3. Cache the pnpm store\n4. Run the tests once\n\nNothing else changes.';
    expect(planSteps(plan)).toEqual([
      'Read the CI workflow and the failing job',
      'Pin Node 22 in the matrix',
      'Cache the pnpm store',
      'Run the tests once',
    ]);
    expect(planTitle(4)).toBe('Plan · 4 steps');
    expect(planTitle(1)).toBe('Plan · 1 step');
    expect(planTitle(0)).toBe('Plan');
  });

  it('reads bullets, skips code, and takes the first list of two or more', () => {
    expect(planSteps('Note:\n- only one\n\nThen:\n- a\n- b')).toEqual(['a', 'b']);
    expect(planSteps('```\n1. not a step\n2. not a step\n```\n\n1. real\n2. steps')).toEqual([
      'real',
      'steps',
    ]);
    expect(planSteps('Just words, no list.')).toEqual([]);
    expect(planSteps('- [ ] write the test\n- [x] fix the bug')).toEqual([
      'write the test',
      'fix the bug',
    ]);
  });
});
