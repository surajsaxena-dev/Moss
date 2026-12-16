/**
 * The assistant panels: the reducer of "assist.event", the hunks of a
 * change, Duet, Relay reviews, receipts and the failures of a proof run.
 */
import { describe, expect, it } from 'vitest';
import { extraNote, toolsOn } from '../src/moss/ai/Composer.tsx';
import {
  type AssistEvent,
  type Change,
  compareChanges,
  effortBars,
  failuresOf,
  fmtTokens,
  hunkLines,
  keptEdits,
  lineInDiff,
  lineOfEdit,
  mergeHunks,
  receiptShares,
  reduceEvent,
  reviewOf,
  runningTurn,
  type SessionInfo,
  type Thread,
  usageView,
  wordDiff,
} from '../src/moss/ai/model.ts';

const session: SessionInfo = {
  id: 'as_abc123',
  provider: 'claude',
  profileId: 'default',
  repoId: 'r1',
  title: 'New session',
  model: null,
  effort: null,
  commands: false,
  budget: { maxUsd: null, maxTokens: null },
  state: 'idle',
  usage: { inputTokens: 0, cachedTokens: 0, outputTokens: 0, costUsd: null, turns: 0 },
  parent: null,
  createdAt: '2026-10-25T10:00:00Z',
  updatedAt: '2026-10-25T10:00:00Z',
};

const change = (over: Partial<Change> = {}): Change => ({
  id: 'sg_one111',
  path: 'src/a.ts',
  summary: 'Fix it',
  isNew: false,
  baseSha: 'x',
  edits: [
    { old: 'a()', new: 'b()' },
    { old: 'c()', new: 'd()' },
  ],
  diff: '',
  added: 2,
  removed: 2,
  createdAt: '2026-10-25T10:00:00Z',
  state: 'waiting',
  ...over,
});

let seq = 0;
const ev = (kind: string, data: Record<string, unknown> = {}): AssistEvent => ({
  sessionId: 'as_abc123',
  turnId: 'at_t1',
  seq: ++seq,
  kind,
  ...data,
});

function run(events: AssistEvent[]): Thread {
  return events.reduce(reduceEvent, { session, turns: [] } as Thread);
}

describe('the reducer of assist.event', () => {
  it('builds a turn from its events', () => {
    seq = 0;
    const t = run([
      ev('turn', { prompt: 'Why?', at: '2026-10-25T10:00:00Z' }),
      ev('thinking', { delta: 'Look at ' }),
      ev('thinking', { delta: 'CI.' }),
      ev('step', { stepId: 's1', tool: 'Read', target: 'ci.yml', state: 'running' }),
      ev('step', { stepId: 's1', tool: 'Read', target: 'ci.yml', state: 'done' }),
      ev('text', { delta: 'Node ' }),
      ev('text', { delta: '20.' }),
      ev('change', { change: change() }),
    ]);
    expect(t.session.state).toBe('running');
    const turn = runningTurn(t);
    expect(turn?.prompt).toBe('Why?');
    expect(turn?.thinking).toBe('Look at CI.');
    expect(turn?.text).toBe('Node 20.');
    expect(turn?.steps).toEqual([{ id: 's1', tool: 'Read', target: 'ci.yml', state: 'done' }]);
    expect(turn?.changes).toHaveLength(1);
  });

  it('ends a turn, adds its usage to the session, and drops old or foreign events', () => {
    seq = 0;
    const usage = { inputTokens: 100, cachedTokens: 900, outputTokens: 20, costUsd: 0.01 };
    const first = ev('turn', { prompt: 'Hi', at: '' });
    const text = ev('text', { delta: 'Yes' });
    let t = run([first, text, ev('done', { state: 'done', usage })]);
    expect(runningTurn(t)).toBeNull();
    expect(t.session.state).toBe('idle');
    expect(t.session.usage.turns).toBe(1);
    expect(t.session.usage.cachedTokens).toBe(900);
    expect(reduceEvent(t, text)).toBe(t);
    t = reduceEvent(t, { ...ev('text', { delta: 'x' }), sessionId: 'as_other1' });
    expect(t.turns[0]?.text).toBe('Yes');
  });

  it('holds the ask of a skill or of a tool of a server until it is answered', () => {
    seq = 0;
    let t = run([
      ev('turn', { prompt: 'Look it up', at: '' }),
      ev('tool', {
        requestId: 'rq_tool11',
        source: 'mcp',
        name: 'web',
        tool: 'search',
        input: '{"q":"x"}',
      }),
    ]);
    expect(t.turns[0]?.waiting).toEqual({
      kind: 'tool',
      requestId: 'rq_tool11',
      source: 'mcp',
      name: 'web',
      tool: 'search',
      input: '{"q":"x"}',
    });
    t = reduceEvent(t, ev('answered', { requestId: 'rq_tool11', allow: false }));
    expect(t.turns[0]?.waiting).toBeNull();
    t = reduceEvent(
      t,
      ev('tool', {
        requestId: 'rq_tool22',
        source: 'skill',
        name: 'review',
        tool: null,
        input: '',
      }),
    );
    expect(t.turns[0]?.waiting).toMatchObject({ kind: 'tool', source: 'skill', tool: null });
  });

  it('holds an approval or a question until it is answered', () => {
    seq = 0;
    let t = run([
      ev('turn', { prompt: 'Run it', at: '' }),
      ev('approval', {
        requestId: 'rq_aaa111',
        command: 'pnpm test',
        description: null,
        cwd: '/r',
      }),
    ]);
    expect(t.turns[0]?.waiting).toMatchObject({ kind: 'approval', command: 'pnpm test' });
    t = reduceEvent(t, ev('answered', { requestId: 'rq_other1', allow: true }));
    expect(t.turns[0]?.waiting).not.toBeNull();
    t = reduceEvent(t, ev('answered', { requestId: 'rq_aaa111', allow: true }));
    expect(t.turns[0]?.waiting).toBeNull();
    t = reduceEvent(
      t,
      ev('question', {
        requestId: 'rq_q11111',
        questions: [{ question: 'Which?', header: 'Node', options: [], multiSelect: false }],
      }),
    );
    expect(t.turns[0]?.waiting?.kind).toBe('question');
    t = reduceEvent(
      t,
      ev('error', {
        state: 'limited',
        error: { code: 'limit', message: 'Limit' },
        resetsAt: '2026-10-25T16:00:00Z',
      }),
    );
    expect(t.turns[0]).toMatchObject({
      state: 'limited',
      waiting: null,
      resetsAt: '2026-10-25T16:00:00Z',
    });
  });

  it('replaces a change that comes again with the same id', () => {
    seq = 0;
    const t = run([
      ev('turn', { prompt: '', at: '' }),
      ev('change', { change: change() }),
      ev('change', { change: change({ summary: 'Better' }) }),
    ]);
    expect(t.turns[0]?.changes.map((c) => c.summary)).toEqual(['Better']);
  });
});

describe('the hunks of a change', () => {
  it('keeps every hunk unless you skip it', () => {
    const c = change();
    expect(keptEdits(c, new Set())).toEqual(c.edits);
    expect(keptEdits(c, new Set([0]))).toEqual([{ old: 'c()', new: 'd()' }]);
    expect(keptEdits(c, new Set([0, 1]))).toEqual([]);
  });

  it('shows a hunk as old and new lines, and finds its line', () => {
    expect(hunkLines({ old: 'a\nb\n', new: 'c\n' })).toEqual([
      ['-', 'a'],
      ['-', 'b'],
      ['+', 'c'],
    ]);
    expect(lineOfEdit('x\ny\na()\n', { old: 'a()', new: '' })).toBe(3);
    expect(lineOfEdit('a()\na()\n', { old: 'a()', new: '' })).toBeNull();
    const diff = '--- a/f\n+++ b/f\n@@ -10,3 +10,3 @@\n keep\n-  return out\n+  return all\n';
    expect(lineInDiff(diff, { old: '  return out', new: '' })).toBe(11);
  });

  it('shows a change of one line in words', () => {
    expect(wordDiff("return out.join('');", 'return joinLines(out);')).toEqual([
      ['=', 'return '],
      ['-', "out.join('')"],
      ['+', 'joinLines(out)'],
      ['=', ';'],
    ]);
  });
});

describe('Duet', () => {
  it('finds the same hunks, the clashes and the hunks of one side', () => {
    const a = [{ path: 'ci.yml', edits: [{ old: 'node: 20', new: 'node: 22' }] }];
    const b = [
      {
        path: 'ci.yml',
        edits: [
          { old: 'node: 20 ', new: 'node: 22' },
          { old: 'cache:', new: 'cache: pnpm' },
        ],
      },
    ];
    const c = compareChanges(a, b);
    expect(c.same).toEqual([{ path: 'ci.yml', edit: { old: 'node: 20', new: 'node: 22' } }]);
    expect(c.onlyA).toEqual([]);
    expect(c.onlyB).toEqual([{ path: 'ci.yml', edit: { old: 'cache:', new: 'cache: pnpm' } }]);
    expect(mergeHunks(c)).toHaveLength(2);
    const clash = compareChanges(a, [
      { path: 'ci.yml', edits: [{ old: 'node: 20', new: 'node: 24' }] },
    ]);
    expect(clash.clash).toHaveLength(1);
    expect(mergeHunks(clash)).toEqual([]);
  });
});

describe('Relay, receipts and proof runs', () => {
  it('reads a verdict and its notes', () => {
    const r = reviewOf(
      'One thing to change.\n- MUST docs.ts:821 drops the line end\nMAYBE: test CRLF too',
    );
    expect(r.verdict).toBe('One thing to change.');
    expect(r.notes).toEqual([
      { level: 'must', text: 'docs.ts:821 drops the line end' },
      { level: 'maybe', text: 'test CRLF too' },
    ]);
  });

  it('formats tokens and shares, and fills the bars of thinking', () => {
    expect(fmtTokens(12_400)).toBe('12.4k');
    expect(fmtTokens(980)).toBe('980');
    const none = { inputTokens: 0, cachedTokens: 0, outputTokens: 0, costUsd: null };
    expect(receiptShares(none)).toEqual([0, 0, 0]);
    expect(receiptShares({ ...none, inputTokens: 5, cachedTokens: 990, outputTokens: 5 })).toEqual([
      1, 99, 1,
    ]);
    const five = ['low', 'medium', 'high', 'xhigh', 'max'];
    expect([null, ...five].map((e) => effortBars(e, five))).toEqual([2, 1, 2, 3, 4, 5]);
  });

  it('sums the usage of a day and of a profile', () => {
    const row = {
      provider: 'claude' as const,
      turns: 2,
      inputTokens: 10,
      cachedTokens: 90,
      outputTokens: 5,
    };
    const v = usageView(
      [
        { ...row, date: '2026-10-25', profileId: 'default', costUsd: 0.5 },
        {
          ...row,
          date: '2026-10-25',
          profileId: 'pf_work123',
          costUsd: null,
          provider: 'antigravity',
        },
        { ...row, date: '2026-10-24', profileId: 'default', costUsd: 0.25 },
      ],
      '2026-10-25',
      3,
      'default',
    );
    expect(v.today).toEqual({ costUsd: 0.5, tokens: 105, cachedShare: 90, turns: 2 });
    expect(v.days.map((d) => d.date)).toEqual(['2026-10-23', '2026-10-24', '2026-10-25']);
    expect(v.byProvider).toEqual([{ provider: 'claude', tokens: 105, costUsd: 0.5 }]);
    expect(v.byModel).toEqual([{ provider: 'claude', model: null, tokens: 105, costUsd: 0.5 }]);
    expect(usageView([], '2026-10-25', 1, null).today.costUsd).toBeNull();
  });

  it('gives the usage of each model today, most tokens first', () => {
    const row = {
      provider: 'claude' as const,
      date: '2026-10-25',
      profileId: 'default',
      turns: 1,
      inputTokens: 10,
      cachedTokens: 0,
      outputTokens: 0,
    };
    const v = usageView(
      [
        { ...row, model: 'claude-opus-5-5', costUsd: 0.25 },
        { ...row, model: 'claude-sonnet-5-5', inputTokens: 30, costUsd: null },
        { ...row, model: 'claude-opus-5-5', costUsd: 0.5 },
        { ...row, model: 'claude-opus-5-5', date: '2026-10-24', costUsd: 9 },
      ],
      '2026-10-25',
      2,
      null,
    );
    expect(v.byModel).toEqual([
      { provider: 'claude', model: 'claude-sonnet-5-5', tokens: 30, costUsd: null },
      { provider: 'claude', model: 'claude-opus-5-5', tokens: 20, costUsd: 0.75 },
    ]);
  });

  it('finds the failed tests in the output of a run', () => {
    const out = [
      ' FAIL  test/docs.test.ts > keeps the last line end',
      'AssertionError: expected two lines',
      '- Expected  "a\\nb\\n"',
      ' ❯ test/docs.test.ts:42:5',
      ' FAIL  test/docs.test.ts > joins CRLF parts',
      ' Tests  2 failed | 40 passed (42)',
    ].join('\n');
    const f = failuresOf(out);
    expect(f.map((x) => x.name)).toEqual(['keeps the last line end', 'joins CRLF parts']);
    expect(f[0]?.where).toBe('test/docs.test.ts:42');
    expect(f[0]?.detail).toContain('AssertionError');
  });
});

describe('the switches of the skills and the MCP servers', () => {
  it('counts the tools that are on and says what each one reads, runs or reaches', () => {
    expect(toolsOn(undefined)).toBe(0);
    const base = { commands: true, skills: ['review'], mcp: ['web', 'gh'] };
    expect(toolsOn(base as never)).toBe(4);
    expect(toolsOn({ ...base, skills: undefined, mcp: undefined, commands: false } as never)).toBe(
      0,
    );
    expect(extraNote({ files: 0, source: 'user' })).toBe('Skill · text only');
    expect(extraNote({ files: 1, source: 'user' })).toBe('Skill · text and 1 file');
    expect(extraNote({ files: 3, source: 'repo' })).toBe(
      'Skill · text and 3 files · from the repo',
    );
    expect(extraNote({ command: 'npx -y gh-mcp', host: null })).toBe('Runs npx -y gh-mcp');
    expect(extraNote({ command: null, host: 'mcp.example.test' })).toBe('Reaches mcp.example.test');
  });
});
