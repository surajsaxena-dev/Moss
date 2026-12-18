/**
 * Fewer tokens for each question (src/moss/ai/thrift.ts) and connecting an MCP server
 * (src/moss/ai/mcp.ts). Both pure.
 */
import { describe, expect, it } from 'vitest';
import { mcpNameOk, mcpProblem, parseCommandLine, withServer } from '../src/moss/ai/mcp.ts';
import { NO_USAGE } from '../src/moss/ai/model.ts';
import { fmtUsdFine, priceOf, savingsOf, thrift, tokensOf } from '../src/moss/ai/thrift.ts';

describe('thrift', () => {
  it('leaves a clean question as it is, and saves nothing', () => {
    const r = thrift('Why does the build fail?', ['pom.xml']);
    expect(r.text).toBe('Why does the build fail?');
    expect(r.files).toEqual(['pom.xml']);
    expect(r.report).toEqual({ before: 6, after: 6, ways: [] });
  });

  it('takes out colors, blank space and repeated lines, and says what each saved', () => {
    const text = `Look:\n\n\n\n${'\u001b[33mWARN\u001b[0m retry   \n'.repeat(5)}done`;
    const r = thrift(text);
    expect(r.text).toBe('Look:\n\nWARN retry\n… (the line above repeats 4 more times)\ndone');
    expect(r.report.ways.map((w) => w.id)).toEqual(['escapes', 'spaces', 'repeats']);
    expect(r.report.ways.every((w) => w.saved > 0)).toBe(true);
    expect(r.report.before - r.report.after).toBe(r.report.ways.reduce((n, w) => n + w.saved, 0));
  });

  it('keeps the head and tail of long output, never of code', () => {
    const lines = Array.from({ length: 500 }, (_, i) => `line ${i}`).join('\n');
    const log = thrift(`\`\`\`log\n${lines}\n\`\`\``);
    expect(log.text).toContain('line 0\n');
    expect(log.text).toContain('line 499');
    expect(log.text).toContain('… 260 lines of output left out …');
    expect(log.text).not.toContain('line 200\n');
    expect(log.report.ways.map((w) => w.id)).toContain('long');
    const code = thrift(`\`\`\`java\n${lines}\n\`\`\``);
    expect(code.text).toContain('line 200\n');
  });

  it('attaches a file named twice once', () => {
    expect(thrift('x', ['a.ts', './a.ts', 'b.ts', 'a.ts', '']).files).toEqual(['a.ts', 'b.ts']);
  });

  it('counts tokens as four characters', () => {
    expect(tokensOf('')).toBe(0);
    expect(tokensOf('abcd')).toBe(1);
    expect(tokensOf('abcde')).toBe(2);
  });
});

describe('the prices', () => {
  it('knows the Claude models, and nothing else', () => {
    expect(priceOf('claude', 'claude-opus-5-5')).toEqual({ input: 4, cached: 0.2, output: 20 });
    expect(priceOf('claude', 'claude-sonnet-5-5')).toEqual({ input: 2, cached: 0.1, output: 10 });
    expect(priceOf('claude', 'claude-fable-5-2')).toEqual({ input: 8, cached: 0.2, output: 40 });
    expect(priceOf('claude', 'claude-opus-4-8')?.input).toBe(5);
    expect(priceOf('claude', 'claude-haiku-4-5')?.input).toBe(1);
    expect(priceOf('claude', 'default')).toBeNull();
    expect(priceOf('claude', null)).toBeNull();
    expect(priceOf('chatgpt', 'gpt-5')).toBeNull();
  });

  it('prices the trims at fresh input and the cache at the difference, old cost struck, new cost', () => {
    const report = { before: 3000, after: 1000, ways: [{ id: 'long' as const, saved: 2000 }] };
    const usage = { inputTokens: 1000, cachedTokens: 10_000, outputTokens: 500, costUsd: null };
    const s = savingsOf(report, usage, priceOf('claude', 'claude-opus-5-5'));
    // 1000 × $4 + 10 000 × $0.20 + 500 × $20, per million.
    expect(s?.usdAfter).toBeCloseTo(0.016, 6);
    // + 2000 × $4 (trimmed) + 10 000 × ($4 − $0.20) (cache).
    expect(s?.usdBefore).toBeCloseTo(0.016 + 0.008 + 0.038, 6);
    expect(s?.promptBefore).toBe(3000);
    expect(s?.promptAfter).toBe(1000);
    expect(s?.ways.map((w) => w.label)).toEqual([
      'Kept the head and tail of long output',
      'Read from the cache at the lower price',
    ]);
  });

  it('takes the cost that the program reports, and scales a price from it that never overstates', () => {
    const report = { before: 200, after: 100, ways: [{ id: 'spaces' as const, saved: 100 }] };
    const usage = { inputTokens: 1000, cachedTokens: 0, outputTokens: 0, costUsd: 0.01 };
    const s = savingsOf(report, usage, null);
    expect(s?.usdAfter).toBe(0.01);
    // $0.01 over 1000 input tokens at a weight of 1.25: $8 a million, so 100 trimmed tokens are $0.0008.
    expect(s?.usdBefore).toBeCloseTo(0.0108, 6);
  });

  it('shows nothing when nothing was saved, and tokens only with no price', () => {
    expect(savingsOf({ before: 5, after: 5, ways: [] }, NO_USAGE, null)).toBeNull();
    const s = savingsOf(
      { before: 10, after: 5, ways: [{ id: 'spaces', saved: 5 }] },
      NO_USAGE,
      null,
    );
    expect(s).toMatchObject({ usdBefore: null, usdAfter: null, promptBefore: 10, promptAfter: 5 });
  });

  it('writes small amounts with enough digits', () => {
    expect(fmtUsdFine(0)).toBe('$0');
    expect(fmtUsdFine(0.00001)).toBe('< $0.0001');
    expect(fmtUsdFine(0.0185)).toBe('$0.0185');
    expect(fmtUsdFine(1.237)).toBe('$1.24');
  });
});

describe('connecting an MCP server', () => {
  it('takes the names that the kernel takes', () => {
    expect(mcpNameOk('github')).toBe(true);
    expect(mcpNameOk('my_server-2')).toBe(true);
    expect(mcpNameOk('-x')).toBe(false);
    expect(mcpNameOk('a b')).toBe(false);
    expect(mcpNameOk('a'.repeat(65))).toBe(false);
  });

  it('splits a command line, with quoted words kept together', () => {
    expect(
      parseCommandLine('npx -y @modelcontextprotocol/server-filesystem "/Users/me/My Docs"'),
    ).toEqual({
      command: 'npx',
      args: ['-y', '@modelcontextprotocol/server-filesystem', '/Users/me/My Docs'],
    });
    expect(parseCommandLine("uvx 'a b' c")).toEqual({ command: 'uvx', args: ['a b', 'c'] });
    expect(parseCommandLine('   ')).toBeNull();
  });

  it('says what the form still needs', () => {
    expect(mcpProblem('ok', { kind: 'command', command: 'npx', args: [] })).toBeNull();
    expect(mcpProblem('ok', { kind: 'command', command: ' ', args: [] })).toMatch(/command/);
    expect(mcpProblem('ok', { kind: 'url', url: 'ftp://x' })).toMatch(/https:\/\//);
    expect(mcpProblem('bad name', { kind: 'url', url: 'https://x.dev/mcp' })).toMatch(/name/);
  });

  it('adds a server to .mcp.json and keeps everything else', () => {
    const first = withServer(null, 'files', {
      kind: 'command',
      command: 'npx',
      args: ['-y', 'srv'],
    });
    expect(JSON.parse(first)).toEqual({
      mcpServers: { files: { command: 'npx', args: ['-y', 'srv'] } },
    });
    expect(first.endsWith('\n')).toBe(true);
    const old = JSON.stringify({ other: 1, mcpServers: { files: { command: 'npx', args: [] } } });
    const next = withServer(old, 'docs', { kind: 'url', url: ' https://docs.dev/mcp ' });
    expect(JSON.parse(next)).toEqual({
      other: 1,
      mcpServers: {
        files: { command: 'npx', args: [] },
        docs: { type: 'http', url: 'https://docs.dev/mcp' },
      },
    });
  });

  it('refuses a name that is there, and a file that is not a JSON object', () => {
    const old = JSON.stringify({ mcpServers: { files: {} } });
    expect(() => withServer(old, 'files', { kind: 'url', url: 'https://x.dev' })).toThrow(
      /there already/,
    );
    expect(() => withServer('[1]', 'a', { kind: 'url', url: 'https://x.dev' })).toThrow(
      /not a JSON object/,
    );
    expect(() =>
      withServer('{"mcpServers": []}', 'a', { kind: 'url', url: 'https://x.dev' }),
    ).toThrow(/not an object/);
  });
});
