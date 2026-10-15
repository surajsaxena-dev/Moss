/**
 * The test lanes, the commit guard, the env doctor and the crash links of
 * Moss: the pure functions of devtools.ts and crashlinks.ts.
 */
import { describe, expect, it } from 'vitest';
import { ansiSpans } from '../src/moss/ansi.ts';
import { makeResolver } from '../src/moss/crash.ts';
import {
  type CrashLink,
  crashLinks,
  crashRuns,
  failurePlace,
  lastLine,
} from '../src/moss/crashlinks.ts';
import {
  canUnstage,
  type EnvReport,
  envWords,
  failureLine,
  flakyWords,
  formatMs,
  type GuardFinding,
  groupFindings,
  groupKey,
  groupName,
  groupOfLane,
  guardTitle,
  guardVerdict,
  guardWords,
  headWords,
  isFlaky,
  type Lane,
  laneCounts,
  laneDotsWords,
  lanesOfGroup,
  laneTone,
  orderLanes,
  type RunnerGroup,
  reachWords,
  runningWords,
  shellWord,
  sortFindings,
  type TestState,
  unstageCommand,
} from '../src/moss/devtools.ts';

/** A lane from a string of runs: "p" passed, "f" failed, "e" error, "s" skipped; the newest last. */
function lane(name: string, runs: string, extra: Partial<Lane> = {}): Lane {
  const states: Record<string, TestState> = {
    p: 'passed',
    f: 'failed',
    e: 'error',
    s: 'skipped',
  };
  return {
    key: `suite > ${name}`,
    name,
    suite: 'suite',
    file: 'test/a.test.ts',
    line: 0,
    runs: [...runs].map((c, i) => ({ state: states[c] as TestState, ms: 10, at: i })),
    message: runs.endsWith('f') || runs.endsWith('e') ? 'Error: no' : null,
    ...extra,
  };
}

describe('the lanes', () => {
  it('knows a flaky test: it passed and failed in its last runs', () => {
    expect(isFlaky(lane('a', 'pppp'))).toBe(false);
    expect(isFlaky(lane('a', 'ffff'))).toBe(false);
    expect(isFlaky(lane('a', 'ppfp'))).toBe(true);
    // An error counts as a failure.
    expect(isFlaky(lane('a', 'pep'))).toBe(true);
    // Skipped runs do not make a test flaky.
    expect(isFlaky(lane('a', 'psps'))).toBe(false);
    expect(isFlaky(lane('a', ''))).toBe(false);
  });

  it('gives each lane its tone from its last run', () => {
    expect(laneTone(lane('a', 'pppf'))).toBe('failed');
    expect(laneTone(lane('a', 'ppe'))).toBe('failed');
    expect(laneTone(lane('a', 'pfpp'))).toBe('flaky');
    expect(laneTone(lane('a', 'pps'))).toBe('skipped');
    expect(laneTone(lane('a', 'ppp'))).toBe('passed');
    expect(laneTone(lane('a', ''))).toBe('passed');
  });

  it('orders the lanes: failed first, then flaky, then the others by name', () => {
    const order = orderLanes([
      lane('zeta', 'ppp'),
      lane('beta', 'pfp'),
      lane('alpha', 'pps'),
      lane('omega', 'ppf'),
      lane('delta', 'ppe'),
      lane('gamma', 'fpp'),
      lane('epsilon', 'ppp'),
    ]).map((l) => l.name);
    expect(order).toEqual(['delta', 'omega', 'beta', 'gamma', 'alpha', 'epsilon', 'zeta']);
  });

  it('orders two tests of one name by their suites', () => {
    const a = lane('adds', 'pp', { suite: 'pricing', key: 'pricing > adds' });
    const b = lane('adds', 'pp', { suite: 'cart', key: 'cart > adds' });
    expect(orderLanes([a, b]).map((l) => l.suite)).toEqual(['cart', 'pricing']);
  });

  it('counts the lanes for the head', () => {
    const c = laneCounts([
      lane('a', 'pppppppf'),
      lane('b', 'pfpppppp'),
      lane('c', 'pps'),
      { ...lane('d', 'pp'), runs: [{ state: 'passed', ms: 2380, at: 1 }] },
    ]);
    expect(c).toEqual({ tests: 4, failed: 1, flaky: 1, skipped: 1, ms: 2410, runs: 8 });
  });

  it('writes the head as the sketch does', () => {
    const counts = { tests: 22, failed: 1, flaky: 0, skipped: 0, ms: 2400, runs: 8 };
    expect(headWords('Gradle', counts)).toBe(
      'Gradle · 22 tests · 1 failed · 2.4 s · the last 8 runs',
    );
    expect(headWords('', { ...counts, failed: 0, flaky: 2, skipped: 1, runs: 1, ms: 12 })).toBe(
      '22 tests · all passed · 2 flaky · 1 skipped · 12 ms · one run',
    );
    expect(headWords('pytest', { ...counts, tests: 1, failed: 0, runs: 3 })).toBe(
      'pytest · 1 test · all passed · 2.4 s · the last 3 runs',
    );
    expect(headWords('Vitest', { ...counts, tests: 0 })).toBe('Vitest · 0 tests');
  });

  it('writes times for people', () => {
    expect(formatMs(0)).toBe('0 ms');
    expect(formatMs(Number.NaN)).toBe('0 ms');
    expect(formatMs(0.4)).toBe('<1 ms');
    expect(formatMs(12.4)).toBe('12 ms');
    expect(formatMs(2400)).toBe('2.4 s');
    expect(formatMs(14_400)).toBe('14 s');
    expect(formatMs(125_000)).toBe('2 min 5 s');
    expect(formatMs(120_000)).toBe('2 min');
  });

  it('writes the badge of a flaky test and the words of its dots', () => {
    expect(flakyWords(lane('a', 'ppfppppf'.replace(/f$/, 'p')))).toBe('flaky · 1 of 8');
    expect(flakyWords(lane('a', 'ppfpppfp'))).toBe('flaky · 2 of 8');
    expect(laneDotsWords(lane('a', 'ppfpppfp').runs)).toBe(
      'The last 8 runs: 6 passed, 2 failed. The newest passed.',
    );
    expect(laneDotsWords(lane('a', 'f').runs)).toBe(
      'One run: 0 passed, 1 failed. The newest failed.',
    );
    expect(laneDotsWords(lane('a', 'ps').runs)).toBe(
      'The last 2 runs: 1 passed, 1 skipped. The newest was skipped.',
    );
    expect(laneDotsWords([])).toBe('No runs yet.');
  });

  it('writes the progress line of a run', () => {
    expect(runningWords({ runner: 'node-test', dir: '', tests: 3 })).toBe(
      'Running · node --test · 3 files',
    );
    expect(runningWords({ runner: 'maven', dir: 'server', tests: 'all' })).toBe(
      'Running · Maven · server · all tests',
    );
    expect(runningWords({ runner: 'pytest', dir: '', tests: 1 })).toBe('Running · pytest · 1 file');
  });
});

describe('the line of a failure', () => {
  it('reads the failures of node --test', () => {
    const assertion = [
      'Error [ERR_TEST_FAILURE]: Expected values to be strictly equal:',
      '',
      '1099 !== 1098',
      '',
      '    at async Promise.all (index 0) {',
      "  code: 'ERR_TEST_FAILURE',",
    ].join('\n');
    expect(failureLine(assertion)).toBe('Expected values to be strictly equal: 1099 !== 1098');
    const thrown =
      "[Error [ERR_TEST_FAILURE]: Unknown code: WINTER] {\n  code: 'ERR_TEST_FAILURE',";
    expect(failureLine(thrown)).toBe('Unknown code: WINTER');
  });

  it('reads the error lines of pytest', () => {
    const text = [
      'def test_share_of_nothing():',
      '>       assert share([]) == []',
      '',
      'report.py:3: in share',
      'E       ZeroDivisionError: division by zero',
    ].join('\n');
    expect(failureLine(text)).toBe('ZeroDivisionError: division by zero');
    expect(failureLine('E       AssertionError: assert 1 == 2\nE        +  where 1 = f()')).toBe(
      'assert 1 == 2',
    );
  });

  it('reads JUnit, vitest and go test', () => {
    expect(
      failureLine(
        'org.opentest4j.AssertionFailedError: expected: <200> but was: <402>\n\tat x.PaymentsTest.charges(PaymentsTest.java:41)',
      ),
    ).toBe('expected: <200> but was: <402>');
    expect(
      failureLine(
        'AssertionError: expected 2399 to be 2400 // Object.is equality\n ❯ test/a.test.ts:7:20',
      ),
    ).toBe('expected 2399 to be 2400 // Object.is equality');
    expect(
      failureLine(
        '=== RUN   TestTotal\n    pricing_test.go:12: got 1, want 2\n--- FAIL: TestTotal',
      ),
    ).toBe('got 1, want 2');
    // A specific error keeps its name.
    expect(failureLine('TypeError: total is not a function')).toBe(
      'TypeError: total is not a function',
    );
  });

  it('cuts a long line and knows an empty message', () => {
    expect(failureLine(null)).toBe('');
    expect(failureLine('\n\n')).toBe('');
    const long = failureLine(`Error: ${'x'.repeat(400)}`, 40);
    expect(long).toHaveLength(40);
    expect(long.endsWith('…')).toBe(true);
  });
});

describe('the runners of the lanes', () => {
  const groups: RunnerGroup[] = [
    { runner: 'node-test', dir: '', tests: ['test/a.test.ts', 'test/b.test.ts'] },
    { runner: 'pytest', dir: '', tests: ['tests/test_report.py'] },
    { runner: 'maven', dir: 'server', tests: ['server/src/test/java/x/PayTest.java'] },
  ];

  it('names a runner and its folder', () => {
    expect(groupKey(groups[0] as RunnerGroup)).toBe('node-test:');
    expect(groupName(groups[0] as RunnerGroup)).toBe('node --test');
    expect(groupName(groups[2] as RunnerGroup)).toBe('Maven · server');
  });

  it('gives each lane to its runner: the runner of its run, then its file', () => {
    const byRun = lane('a', 'p', { runner: 'maven', dir: 'server', file: null });
    expect(groupOfLane(byRun, groups)?.runner).toBe('maven');
    const byFile = lane('b', 'p', { file: 'tests/test_report.py' });
    expect(groupOfLane(byFile, groups)?.runner).toBe('pytest');
    expect(groupOfLane(lane('c', 'p', { file: null }), groups)).toBeNull();
  });

  it('shows the lanes of one runner; a lane of no runner shows with the first', () => {
    const lanes: Record<string, Lane> = {
      a: lane('a', 'p', { key: 'a' }),
      b: lane('b', 'p', { key: 'b', file: 'tests/test_report.py' }),
      c: lane('c', 'p', { key: 'c', file: 'gone.test.ts' }),
      d: lane('d', 'p', { key: 'd', runner: 'pytest', dir: '', file: null }),
    };
    const names = (g: RunnerGroup) =>
      lanesOfGroup(lanes, g, groups)
        .map((l) => l.name)
        .sort();
    expect(names(groups[0] as RunnerGroup)).toEqual(['a', 'c']);
    expect(names(groups[1] as RunnerGroup)).toEqual(['b', 'd']);
    expect(names(groups[2] as RunnerGroup)).toEqual([]);
    expect(lanesOfGroup(undefined, groups[0] as RunnerGroup, groups)).toEqual([]);
    expect(lanesOfGroup(lanes, null, groups)).toEqual([]);
  });
});

describe('the impact chip', () => {
  const impact = {
    changed: ['api/pricing.ts'],
    tests: ['test/a.test.ts', 'test/b.test.ts'],
    why: {},
    total: 4,
  };

  it('counts the tests of the lanes in the files that the change reaches', () => {
    const lanes = [
      lane('a', 'p'),
      lane('b', 'p'),
      lane('c', 'p', { file: 'test/b.test.ts' }),
      lane('d', 'p', { file: 'test/other.test.ts' }),
    ];
    expect(reachWords(impact, lanes)).toBe('Your change reaches 3 tests');
    expect(reachWords(impact, [lane('a', 'p')])).toBe('Your change reaches 1 test');
  });

  it('counts the files before the first run, and says when nothing changed', () => {
    expect(reachWords(impact, [])).toBe('Your change reaches 2 test files');
    expect(reachWords({ ...impact, tests: ['test/a.test.ts'] }, [])).toBe(
      'Your change reaches 1 test file',
    );
    expect(reachWords({ ...impact, tests: [] }, [])).toBe('Your change reaches no test');
    expect(reachWords({ ...impact, changed: [] }, [])).toBeNull();
    expect(reachWords(null, [])).toBeNull();
  });
});

describe('the commit guard', () => {
  const f = (
    kind: GuardFinding['kind'],
    severity: GuardFinding['severity'],
    file = 'a.ts',
    line = 1,
  ): GuardFinding => ({ kind, severity, file, line, detail: `${kind} on line ${line}.` });

  it('puts the blocks first, then the warnings, each kind in its order', () => {
    const sorted = sortFindings([
      f('failing-test', 'warn', '', 0),
      f('debug-print', 'warn', 'b.ts', 9),
      f('large-file', 'warn', 'big.csv', 0),
      f('conflict-marker', 'block'),
      f('focused-test', 'warn'),
      f('large-file', 'block', 'video.mov', 0),
      f('secret-file', 'block', '.env', 0),
      f('debug-print', 'warn', 'b.ts', 3),
      f('secret', 'block', 'z.ts', 4),
      f('secret', 'block', 'c.ts', 7),
    ]).map((x) => `${x.kind}:${x.file}:${x.line}`);
    expect(sorted).toEqual([
      'secret:c.ts:7',
      'secret:z.ts:4',
      'secret-file:.env:0',
      'large-file:video.mov:0',
      'conflict-marker:a.ts:1',
      'debug-print:b.ts:3',
      'debug-print:b.ts:9',
      'focused-test:a.ts:1',
      'large-file:big.csv:0',
      'failing-test::0',
    ]);
  });

  it('decides: a block stops the commit, warnings ask, nothing goes on', () => {
    expect(guardVerdict(null)).toBe('clean');
    expect(guardVerdict({ findings: [], ok: true })).toBe('clean');
    expect(guardVerdict({ findings: [f('debug-print', 'warn')], ok: true })).toBe('warn');
    expect(
      guardVerdict({ findings: [f('debug-print', 'warn'), f('secret', 'block')], ok: false }),
    ).toBe('block');
    // A block that the list did not keep (the list is full) still blocks.
    expect(guardVerdict({ findings: [f('debug-print', 'warn')], ok: false })).toBe('block');
  });

  it('unstages a large file; a secret file gets a command for you', () => {
    expect(canUnstage(f('large-file', 'block', 'video.mov', 0))).toBe(true);
    expect(canUnstage(f('large-file', 'warn', 'big.csv', 0))).toBe(true);
    // The kernel never touches the path of a secret file.
    expect(canUnstage(f('secret-file', 'block', '.env', 0))).toBe(true);
    expect(canUnstage(f('secret', 'block'))).toBe(false);
    expect(canUnstage(f('failing-test', 'warn', '', 0))).toBe(false);
    expect(unstageCommand(f('secret-file', 'block', 'deploy/.env.production', 0))).toBe(
      'git restore --staged -- deploy/.env.production',
    );
    expect(unstageCommand(f('secret-file', 'block', "my keys/it's.pem", 0))).toBe(
      "git restore --staged -- 'my keys/it'\\''s.pem'",
    );
    expect(unstageCommand(f('large-file', 'block', 'video.mov', 0))).toBeNull();
  });

  it('writes a path as one word for a shell', () => {
    expect(shellWord('api/pricing.ts')).toBe('api/pricing.ts');
    expect(shellWord('a b')).toBe("'a b'");
    expect(shellWord('$(rm -rf ~)')).toBe("'$(rm -rf ~)'");
    expect(shellWord("it's")).toBe("'it'\\''s'");
  });

  it('joins the findings of one kind in one file', () => {
    const groups = groupFindings(
      sortFindings([
        f('conflict-marker', 'block', 'notes.md', 7),
        f('conflict-marker', 'block', 'notes.md', 3),
        f('conflict-marker', 'block', 'other.md', 2),
        f('conflict-marker', 'block', 'notes.md', 5),
        f('secret', 'block', 'pay.ts', 1),
        f('failing-test', 'warn', '', 0),
        f('failing-test', 'warn', '', 0),
      ]),
    );
    expect(groups.map((g) => [g.kind, g.file, g.lines])).toEqual([
      ['secret', 'pay.ts', [1]],
      ['conflict-marker', 'notes.md', [3, 5, 7]],
      ['conflict-marker', 'other.md', [2]],
      ['failing-test', '', [0]],
      ['failing-test', '', [0]],
    ]);
    expect(groups[1]?.detail).toBe('conflict-marker on line 3.');
  });

  it('writes the title and the counts of the sheet', () => {
    const list = [f('secret', 'block'), f('secret-file', 'block'), f('debug-print', 'warn')];
    expect(guardTitle(list)).toBe('The commit guard found 3 things');
    expect(guardTitle([f('secret', 'block')])).toBe('The commit guard found one thing');
    expect(guardTitle([])).toBe('The commit guard found nothing');
    expect(guardWords(list, 4)).toBe('2 block the commit · 1 warning · 4 staged files');
    expect(guardWords([f('secret', 'block')], 1)).toBe('1 blocks the commit · 1 staged file');
    expect(guardWords([f('focused-test', 'warn'), f('debug-print', 'warn')], 2)).toBe(
      '2 warnings · 2 staged files',
    );
    expect(guardWords([], 0)).toBe('nothing staged');
  });
});

describe('the env doctor', () => {
  const check = (tool: string, state: EnvReport['checks'][number]['state']) => ({
    requirement: { tool, range: null, file: 'package.json', line: 0, why: 'why' },
    found: null,
    state,
    detail: '',
    fix: null,
  });

  it('counts the checks by state', () => {
    const report: EnvReport = {
      checks: [
        check('node', 'ok'),
        check('pnpm', 'ok'),
        check('python', 'wrong-version'),
        check('go', 'missing'),
      ],
      notes: [],
    };
    expect(envWords(report)).toBe('4 tools · 2 ready · 1 missing · 1 wrong version');
    expect(envWords({ checks: [check('node', 'unknown')], notes: [] })).toBe('1 tool · 1 unknown');
    expect(envWords({ checks: [], notes: [] })).toBe('The repo asks for no tool that Moss knows.');
  });
});

describe('crash links', () => {
  const files = ['api/pricing.ts', 'test/pricing.test.ts', 'report.py', 'tests/test_report.py'];
  const resolve = makeResolver(files);
  const view = (text: string, tail?: number) => {
    const spans = ansiSpans(text);
    const plain = spans.map((s) => s.text).join('');
    const links = crashLinks(plain, resolve, tail);
    return { plain, links, runs: crashRuns(spans, links) };
  };

  it('links the places of the files of the repo, and only those', () => {
    const text = [
      'Error: Unknown code: WINTER',
      '    at discount (file:///private/tmp/shop/api/pricing.ts:14:9)',
      '    at TestContext.<anonymous> (/private/tmp/shop/test/pricing.test.ts:15:18)',
      '    at Test.run (node:internal/test_runner/test:1118:25)',
      '    at elsewhere (/private/tmp/other/lib/util.ts:3:1)',
    ].join('\n');
    const { plain, links } = view(text);
    expect(links.map((l) => [l.path, l.line, l.column])).toEqual([
      ['api/pricing.ts', 14, 9],
      ['test/pricing.test.ts', 15, 18],
    ]);
    expect(plain.slice(links[0]?.start, links[0]?.end)).toBe(
      'file:///private/tmp/shop/api/pricing.ts:14:9',
    );
  });

  it('keeps the colors of the text inside and around a link', () => {
    const text = 'see \u001b[31mapi/pricing.ts:3\u001b[0m:4 and \u001b[1mmore\u001b[0m';
    const { runs } = view(text);
    expect(runs.map((r) => [r.link?.path ?? null, r.pieces.map((p) => [p.text, p.fg])])).toEqual([
      [null, [['see ', null]]],
      [
        'api/pricing.ts',
        [
          ['api/pricing.ts:3', 1],
          [':4', null],
        ],
      ],
      [
        null,
        [
          [' and ', null],
          ['more', null],
        ],
      ],
    ]);
    expect(runs[2]?.pieces[1]?.bold).toBe(true);
    // The runs give back the whole text.
    expect(runs.flatMap((r) => r.pieces.map((p) => p.text)).join('')).toBe(
      'see api/pricing.ts:3:4 and more',
    );
  });

  it('links a Python traceback', () => {
    const text =
      'Traceback (most recent call last):\n  File "/srv/shop/tests/test_report.py", line 8, in test_share\n  File "/srv/shop/report.py", line 3, in share\nZeroDivisionError: division by zero';
    expect(view(text).links.map((l) => `${l.path}:${l.line}`)).toEqual([
      'tests/test_report.py:8',
      'report.py:3',
    ]);
  });

  it('gives no links before the file list loads, and plain text stays whole', () => {
    expect(crashRuns(ansiSpans('a\u001b[32mb\u001b[0mc'), [])).toEqual([
      {
        link: null,
        pieces: [
          { text: 'a', fg: null, bg: null, bold: false },
          { text: 'b', fg: 2, bg: null, bold: false },
          { text: 'c', fg: null, bg: null, bold: false },
        ],
      },
    ]);
    expect(crashRuns([], [])).toEqual([]);
  });

  it('links only the end of a long text, from the start of a line', () => {
    const head = 'api/pricing.ts:1\n'.repeat(10);
    const text = `${head}x\napi/pricing.ts:2:5\n`;
    const { links } = view(text, 25);
    expect(links.map((l) => l.line)).toEqual([2]);
    const all = view(text).links;
    expect(all).toHaveLength(11);
  });

  it('stays fast for 1 MB of output', () => {
    const many = Array.from({ length: 20_000 }, (_, i) => `src/m${i % 50}/f${i}.ts`);
    const big = makeResolver([...many, ...files]);
    const block =
      '\u001b[32m✔ adds the tax\u001b[0m (0.4ms) and some words of the output\n'.repeat(40) +
      '    at discount (/private/tmp/shop/api/pricing.ts:14:9)\n';
    let text = '';
    while (text.length < 1_000_000) text += block;
    const t0 = performance.now();
    const spans = ansiSpans(text);
    const plain = spans.map((s) => s.text).join('');
    const links = crashLinks(plain, big);
    const runs = crashRuns(spans, links);
    const ms = performance.now() - t0;
    expect(links.length).toBeGreaterThan(50);
    expect(runs.length).toBe(links.length * 2 + 1);
    expect(ms).toBeLessThan(1500);
  });

  it('finds the line where a test failed in its own file', () => {
    const message =
      'Error [ERR_TEST_FAILURE]: no\n    at helper (/srv/shop/api/pricing.ts:14:9)\n    at TestContext.<anonymous> (file:///srv/shop/test/pricing.test.ts:11:12)';
    const failure = { file: 'test/pricing.test.ts', line: 0, message };
    expect(failurePlace(failure, resolve)).toEqual({ line: 11, column: 12 });
    expect(failurePlace(failure, null)).toEqual({ line: 0, column: 1 });
    expect(failurePlace({ ...failure, line: 4, message: 'no place' }, resolve)).toEqual({
      line: 4,
      column: 1,
    });
  });

  it('shows the last line of an output with words', () => {
    expect(lastLine('one\n\u001b[32mok 3 - adds\u001b[0m\n\n')).toBe('ok 3 - adds');
    expect(lastLine('')).toBe('');
    expect(lastLine(`${'y'.repeat(300)}\n`, 20)).toHaveLength(20);
    const link: CrashLink = { start: 0, end: 1, path: 'a', line: 1, column: 1 };
    expect(link.path).toBe('a');
  });
});
