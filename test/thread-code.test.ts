/**
 * The pure model of the workbench of Threadwork (thread/codemodel.ts): the
 * path in the top bar, the function around a line of a file, the picks and
 * the chips of Reach, the bars of Blueprint, the function that Reach shows,
 * and the captions of the panels. And the words of the lens of Threadwork
 * (gustomodel.ts).
 */
import { describe, expect, it } from 'vitest';
import {
  laneIndex,
  lensPillWords,
  type Reach,
  reachOf,
  testLaneOf,
} from '../src/moss/gustomodel.ts';
import {
  barWeights,
  crumbOf,
  enclosingAt,
  focusKey,
  functionAt,
  gustoPanelCaption,
  memberMark,
  programName,
  reachPicks,
  reachTally,
  sideCaption,
  sideKey,
} from '../src/moss/thread/codemodel.ts';

describe('the path in the top bar', () => {
  it('shows the repo, the folders and the file', () => {
    expect(crumbOf('shop', null)).toEqual(['shop']);
    expect(crumbOf('shop', 'README.md')).toEqual(['shop', 'README.md']);
    expect(crumbOf('shop', 'api/session.ts')).toEqual(['shop', 'api', 'session.ts']);
    expect(crumbOf('shop', 'web/src/session.ts')).toEqual(['shop', 'web', 'src', 'session.ts']);
  });

  it('keeps the module and the file of a deep path', () => {
    expect(crumbOf('shop', 'billing/src/main/java/shop/billing/InvoiceService.java')).toEqual([
      'billing',
      '…',
      'InvoiceService.java',
    ]);
  });

  it('shows each part once', () => {
    expect(crumbOf('api', 'api/api.ts')).toEqual(['api', '…', 'api.ts']);
    const parts = crumbOf('shop', 'shop/x/shop');
    expect(new Set(parts).size).toBe(parts.length);
  });
});

describe('the function around a line', () => {
  const ts = [
    "import { verifyToken } from './session';", // 0
    '', // 1
    'export async function addItem(token: string, cart: Item[]) {', // 2
    '  await verifyToken(token);', // 3
    "  const note = 'a { brace in a string';", // 4
    '  return cart;', // 5
    '}', // 6
    '', // 7
    'export const checkout = async (token: string) => {', // 8
    '  // a } brace in a comment', // 9
    '  return verifyToken(token);', // 10
    '};', // 11
    '', // 12
    'class Cart {', // 13
    '  total(items: Item[]): number {', // 14
    '    return verifyToken(items[0]);', // 15
    '  }', // 16
    '}', // 17
    "it('verifies', async () => {", // 18
    '  await verifyToken(t);', // 19
    '});', // 20
  ].join('\n');

  it('reads functions, arrow functions and methods of TypeScript', () => {
    expect(enclosingAt(ts, 'api/cart.ts', 3)).toEqual({ owner: null, name: 'addItem' });
    expect(enclosingAt(ts, 'api/cart.ts', 5)).toEqual({ owner: null, name: 'addItem' });
    expect(enclosingAt(ts, 'api/cart.ts', 10)).toEqual({ owner: null, name: 'checkout' });
    expect(enclosingAt(ts, 'api/cart.ts', 15)).toEqual({ owner: 'Cart', name: 'total' });
  });

  it('gives no name outside a function, or in a callback of a call', () => {
    expect(enclosingAt(ts, 'api/cart.ts', 0)).toEqual({ owner: null, name: null });
    expect(enclosingAt(ts, 'api/cart.ts', 19)).toEqual({ owner: null, name: null });
    expect(enclosingAt(ts, 'api/cart.ts', 99)).toBeNull();
  });

  it('reads the methods and the constructors of Java', () => {
    const java = [
      'package shop.billing;', // 0
      '', // 1
      'public class BillingController {', // 2
      '  private final InvoiceService invoices;', // 3
      '  public BillingController(InvoiceService invoices) {', // 4
      '    this.invoices = invoices;', // 5
      '  }', // 6
      '  @PostMapping("/checkout")', // 7
      '  public Invoice checkout(Order order) throws IOException {', // 8
      '    if (order == null) {', // 9
      '      throw new IllegalStateException("no order");', // 10
      '    }', // 11
      '    return invoices.create(order);', // 12
      '  }', // 13
      '}', // 14
    ].join('\n');
    expect(enclosingAt(java, 'a/BillingController.java', 12)).toEqual({
      owner: 'BillingController',
      name: 'checkout',
    });
    expect(enclosingAt(java, 'a/BillingController.java', 10)).toEqual({
      owner: 'BillingController',
      name: 'checkout',
    });
    expect(enclosingAt(java, 'a/BillingController.java', 5)).toEqual({
      owner: 'BillingController',
      name: 'BillingController',
    });
    expect(enclosingAt(java, 'a/BillingController.java', 3)).toEqual({
      owner: 'BillingController',
      name: null,
    });
  });

  it('reads Python by its indent', () => {
    const py = [
      'class Report:', // 0
      '    def total(self):', // 1
      '        rows = load()', // 2
      '        return sum(rows)', // 3
      '', // 4
      'def main():', // 5
      '    print(Report().total())', // 6
    ].join('\n');
    expect(enclosingAt(py, 'a/report.py', 3)).toEqual({ owner: 'Report', name: 'total' });
    expect(enclosingAt(py, 'a/report.py', 6)).toEqual({ owner: null, name: 'main' });
    expect(enclosingAt(py, 'a/report.py', 0)).toEqual({ owner: null, name: null });
  });

  it('reads Go, and no other language', () => {
    const go = [
      'package api',
      '',
      'func (s *Server) Start(port int) error {',
      '\treturn listen(port)',
      '}',
    ];
    expect(enclosingAt(go.join('\n'), 'api/server.go', 3)).toEqual({ owner: null, name: 'Start' });
    expect(enclosingAt('a: 1', 'deploy/values.yaml', 0)).toBeNull();
  });
});

describe('the picks of Reach', () => {
  const reach: Reach = {
    direct: ['api/cart.ts', 'tests/session.test.ts', 'api/orders.ts'],
    indirect: ['tests/cart.test.ts', 'web/checkout.ts'],
    tests: [
      {
        className: 'tests/session.test.ts',
        file: 'tests/session.test.ts',
        name: 'auth > verifies a token',
        line: 6,
      },
      {
        className: 'tests/session.test.ts',
        file: 'tests/session.test.ts',
        name: 'auth > refuses',
        line: 10,
      },
      { className: 'tests/cart.test.ts', file: 'tests/cart.test.ts', name: 'cart > adds', line: 5 },
    ],
    via: { 'tests/cart.test.ts': 'api/cart.ts', 'web/checkout.ts': 'api/orders.ts' },
  };
  const refs = [
    { path: 'api/session.ts', line: 16 },
    { path: 'api/cart.ts', line: 7 },
    { path: 'tests/session.test.ts', line: 7 },
    { path: 'tests/session.test.ts', line: 10 },
    { path: 'api/orders.ts', line: 3 },
    { path: 'api/orders.ts', line: 9 },
    { path: 'api/orders.ts', line: 12 },
    { path: null, line: 1 },
  ];
  const names: Record<string, string> = {
    'api/cart.ts:7': 'addItem',
    'api/orders.ts:3': 'checkout',
  };

  it('puts the files of the references first, the most calls first, then the next level, then the tests', () => {
    const { picks, more } = reachPicks({
      file: 'api/session.ts',
      refs,
      reach,
      enclosing: (path, line) => ({ owner: null, name: names[`${path}:${line}`] ?? null }),
    });
    expect(more).toBe(0);
    expect(picks.map((p) => p.path)).toEqual([
      'api/orders.ts',
      'api/cart.ts',
      'web/checkout.ts',
      'tests/session.test.ts',
      'tests/cart.test.ts',
    ]);
    expect(picks[0]).toMatchObject({ detail: 'checkout · 3 calls', calls: 3, weight: 1, line: 4 });
    expect(picks[1]).toMatchObject({ detail: 'addItem · 1 call', calls: 1, line: 8 });
    expect(picks[1]?.weight).toBeCloseTo(1 / 3);
    expect(picks[2]).toMatchObject({ detail: 'uses orders.ts', weight: null, test: false });
    expect(picks[3]).toMatchObject({ detail: 'test · 2 cases', test: true, line: 8 });
    expect(picks[3]?.weight).toBeCloseTo(2 / 3);
    expect(picks[4]).toMatchObject({ detail: 'test · 1 case', weight: null, line: 5 });
  });

  it('keeps the calls when the text of a file did not come, and counts the picks past the most', () => {
    const { picks, more } = reachPicks({
      file: 'api/session.ts',
      refs,
      reach,
      enclosing: () => null,
      max: 2,
    });
    expect(picks.map((p) => p.detail)).toEqual(['3 calls', '1 call']);
    expect(more).toBe(3);
  });

  it('names a Java caller by its class and its method', () => {
    const java: Reach = {
      direct: ['a/BillingController.java', 'a/InvoiceServiceTest.java'],
      indirect: ['a/App.java'],
      tests: [
        {
          className: 'InvoiceServiceTest',
          file: 'a/InvoiceServiceTest.java',
          name: 'creates',
          line: 9,
        },
        {
          className: 'InvoiceServiceTest',
          file: 'a/InvoiceServiceTest.java',
          name: 'totals',
          line: 14,
        },
      ],
      via: { 'a/App.java': 'a/BillingController.java' },
    };
    const { picks } = reachPicks({
      file: 'a/InvoiceService.java',
      refs: [
        { path: 'a/BillingController.java', line: 12 },
        { path: 'a/InvoiceServiceTest.java', line: 10 },
      ],
      reach: java,
      enclosing: () => ({ owner: 'BillingController', name: 'checkout' }),
    });
    expect(picks.map((p) => [p.label, p.detail])).toEqual([
      ['BillingController.checkout', 'caller'],
      ['App', 'uses BillingController'],
      ['InvoiceServiceTest', '2 tests'],
    ]);
  });
});

describe('the chips of Reach', () => {
  it('counts the code files, the tests, and the tests that failed or are flaky in the lanes', () => {
    const reach: Reach = {
      direct: ['api/cart.ts', 'tests/session.test.ts'],
      indirect: ['web/checkout.ts', 'api/session.ts'],
      tests: [
        { className: 's', file: 'tests/session.test.ts', name: 'verifies a token', line: 2 },
        { className: 's', file: 'tests/session.test.ts', name: 'refuses', line: 5 },
        { className: 's', file: 'tests/session.test.ts', name: 'never ran', line: 8 },
      ],
    };
    const run = (state: string) => ({ state, ms: 3, at: 1 });
    const index = laneIndex({
      a: {
        name: 'verifies a token',
        suite: 'tests/session.test.ts',
        file: 'tests/session.test.ts',
        runs: [run('passed'), run('failed'), run('passed')],
      },
      b: {
        name: 'refuses',
        suite: 'tests/session.test.ts',
        file: 'tests/session.test.ts',
        runs: [run('passed'), run('failed')],
      },
    });
    expect(reachTally(reach, 'api/session.ts', index)).toEqual({
      files: 2,
      tests: 3,
      ran: 2,
      failed: 1,
      flaky: 1,
    });
    expect(testLaneOf(index, reach.tests[2] as Reach['tests'][number])).toBeUndefined();
  });
});

describe('the bars and the focus', () => {
  it('gives each count a share of the largest, and keeps a count that did not come', () => {
    expect(barWeights([2, 4, 0, null])).toEqual([0.5, 1, 0, null]);
    expect(barWeights([0, 0])).toEqual([0, 0]);
  });

  it('finds the smallest function around a line', () => {
    const list = [
      { key: 'outer', startLine: 0, endLine: 20 },
      { key: 'inner', startLine: 4, endLine: 8 },
    ];
    expect(functionAt(list, 6)?.key).toBe('inner');
    expect(functionAt(list, 12)?.key).toBe('outer');
    expect(functionAt(list, 30)).toBeNull();
  });

  it('shows the lens clicked after the caret moved, else the function at the caret', () => {
    const keys = new Set(['a', 'b', 'c']);
    expect(
      focusKey({ keys, caret: { key: 'a', at: 10 }, picked: { key: 'b', at: 20 }, last: null }),
    ).toBe('b');
    expect(
      focusKey({ keys, caret: { key: 'a', at: 30 }, picked: { key: 'b', at: 20 }, last: null }),
    ).toBe('a');
    expect(
      focusKey({ keys, caret: { key: null, at: 30 }, picked: { key: 'b', at: 20 }, last: 'c' }),
    ).toBe('b');
    expect(focusKey({ keys, caret: { key: null, at: 30 }, picked: null, last: 'c' })).toBe('c');
    expect(
      focusKey({
        keys,
        caret: { key: null, at: 30 },
        picked: { key: 'gone', at: 40 },
        last: 'gone',
      }),
    ).toBeNull();
  });
});

describe('the captions and the keys', () => {
  it('numbers the side views of Gusto, and calls its files the project', () => {
    expect(sideKey(true, 'files')).toBe('1');
    expect(sideKey(true, 'scm')).toBe('9');
    expect(sideKey(true, 'search')).toBeUndefined();
    expect(sideKey(false, 'search')).toBe('1');
    expect(sideCaption(true, 'files', 'Files')).toBe('Project');
    expect(sideCaption(false, 'files', 'Files')).toBe('Files');
    expect(sideCaption(false, 'scm', 'Source Control')).toBe('Changes');
    expect(sideCaption(false, 'debug', 'Run and Debug')).toBe('Run and Debug');
  });

  it('captions the panel of Gusto by its view', () => {
    expect(gustoPanelCaption('debug', 'InvoiceApp')).toEqual({
      key: '4',
      title: 'Run',
      meta: 'InvoiceApp',
    });
    expect(gustoPanelCaption('debug', null)).toEqual({ key: '4', title: 'Run' });
    expect(gustoPanelCaption('tests', null)).toEqual({ key: '4', title: 'Run', meta: 'Tests' });
    expect(gustoPanelCaption('problems', null)).toEqual({ key: '6', title: 'Problems' });
    expect(gustoPanelCaption('terminal', null)).toEqual({ title: 'Terminal' });
  });

  it('names a program by its class or its file', () => {
    expect(programName('shop.billing.InvoiceApp')).toBe('InvoiceApp');
    expect(programName('tools/demo.js')).toBe('demo.js');
    expect(programName('analysis/weekly.py')).toBe('weekly.py');
  });

  it('marks the members of Blueprint', () => {
    expect(memberMark('method')).toBe('ƒ');
    expect(memberMark('function')).toBe('ƒ');
    expect(memberMark('field')).toBe('◦');
    expect(memberMark('variable')).toBe('◦');
    expect(memberMark('constructor')).toBe('c');
  });
});

describe('the lens of Threadwork', () => {
  const reach = reachOf({
    file: 'api/session.ts',
    refFiles: ['api/cart.ts', 'tests/session.test.ts', 'api/session.ts'],
    referrers: { 'api/cart.ts': ['tests/cart.test.ts'] },
    testClasses: [
      {
        className: 'tests/session.test.ts',
        file: 'tests/session.test.ts',
        methods: [
          { name: 'verifies', line: 2 },
          { name: 'refuses', line: 5 },
        ],
      },
      {
        className: 'tests/cart.test.ts',
        file: 'tests/cart.test.ts',
        methods: [{ name: 'adds', line: 3 }],
      },
    ],
  });

  it('names the file of the first level that a file of the next level uses', () => {
    expect(reach.indirect).toEqual(['tests/cart.test.ts']);
    expect(reach.via).toEqual({ 'tests/cart.test.ts': 'api/cart.ts' });
  });

  it('says the places and the tests, or the usages while the reach loads', () => {
    expect(lensPillWords(null, null, false)).toBe('…');
    expect(lensPillWords(4, null, false)).toBe('4 usages');
    expect(lensPillWords(4, reach, false)).toBe('3 places · 3 tests');
    expect(lensPillWords(1, { direct: [], indirect: [], tests: [] }, false)).toBe('1 usage');
    expect(lensPillWords(0, { direct: [], indirect: [], tests: [] }, false)).toBe('no usages');
  });

  it('says the callers in Java', () => {
    expect(lensPillWords(4, reach, true)).toBe('4 callers · 3 tests');
    expect(lensPillWords(1, reach, true)).toBe('1 caller · 3 tests');
    expect(lensPillWords(0, { direct: [], indirect: [], tests: [] }, true)).toBe('no callers');
  });
});
