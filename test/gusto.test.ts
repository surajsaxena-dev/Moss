/**
 * The pure model of the code tools of Gusto and Soul (gustomodel.ts): the
 * members of a type from the symbols of a language server, the words of a
 * signature, the tests of a method, the reach of a change, Search
 * Everywhere, the preview of a quick fix and the run configurations.
 */
import { describe, expect, it } from 'vitest';
import { isRepoPath, placesOf } from '../src/moss/convert.ts';
import {
  buildTasks,
  diffPreview,
  editParts,
  editPreview,
  everywhereSections,
  familyOf,
  fixActions,
  isTestFile,
  javaLaneSummary,
  laneIndex,
  lensLine,
  lensTargets,
  lineDiagnostics,
  lineRefersTo,
  membersOf,
  moduleMembers,
  nameScore,
  packageOf,
  plainTestName,
  plainType,
  rankBy,
  reachOf,
  reachWords,
  referrerQuery,
  referrersFromHits,
  referrerWord,
  runConfigs,
  scanTests,
  secondsWords,
  shortLabel,
  signatureWords,
  symbolTree,
  testFilesFor,
  testMark,
  testMatches,
  testsOfMethod,
  testWords,
  touchedLines,
  typeAt,
  typeWords,
  usageWords,
  type WorkspaceSymbolItem,
  workspaceSymbols,
} from '../src/moss/gustomodel.ts';

const r = (sl: number, sc: number, el: number, ec: number) => ({
  start: { line: sl, character: sc },
  end: { line: el, character: ec },
});

/** A documentSymbol answer of jdtls for OrderService.java. */
const JDTLS = [
  { name: 'com.shop.orders', kind: 4, range: r(0, 0, 0, 24), selectionRange: r(0, 8, 0, 23) },
  {
    name: 'OrderService',
    detail: '',
    kind: 5,
    range: r(8, 0, 40, 1),
    selectionRange: r(9, 19, 9, 31),
    children: [
      {
        name: 'repo',
        detail: ' : OrderRepository',
        kind: 8,
        range: r(10, 2, 10, 40),
        selectionRange: r(10, 34, 10, 38),
      },
      {
        name: 'OrderService(OrderRepository, EmailQueue)',
        detail: '',
        kind: 9,
        range: r(13, 2, 16, 3),
        selectionRange: r(13, 9, 13, 21),
      },
      {
        name: 'createOrder(String, List<String>)',
        detail: ' : Order',
        kind: 6,
        range: r(18, 2, 24, 3),
        selectionRange: r(19, 15, 19, 26),
      },
      {
        name: 'cancel(String)',
        detail: ' : boolean',
        kind: 6,
        range: r(26, 2, 28, 3),
        selectionRange: r(26, 17, 26, 23),
      },
      {
        name: 'main(String[])',
        detail: ' : void',
        kind: 6,
        range: r(30, 2, 34, 3),
        selectionRange: r(30, 21, 30, 25),
      },
    ],
  },
];

describe('symbols and members', () => {
  it('reads a tree of jdtls and finds the type at a line', () => {
    const tree = symbolTree(JDTLS);
    expect(tree).toHaveLength(2);
    expect(typeAt(tree, 20)?.name).toBe('OrderService');
    // A line out of all types: none (Blueprint shows the module, or the first type of Java).
    expect(typeAt(tree, 2)).toBeNull();
    expect(packageOf(tree, '')).toBe('com.shop.orders');
    expect(packageOf([], 'package a.b.c;\nclass X {}')).toBe('a.b.c');
  });

  it('maps the symbols to fields, constructors and methods with their words', () => {
    const type = typeAt(symbolTree(JDTLS), 20);
    if (!type) throw new Error('no type');
    const members = membersOf(type);
    expect(members.map((m) => [m.kind, m.label, m.type])).toEqual([
      ['field', 'repo', 'OrderRepository'],
      ['constructor', 'OrderService(…)', null],
      ['method', 'createOrder(String, List)', 'Order'],
      ['method', 'cancel(String)', 'boolean'],
      ['method', 'main(String[])', 'void'],
    ]);
    expect(members[1]?.full).toBe('OrderService(OrderRepository, EmailQueue)');
    expect(members[2]?.key).toBe('OrderService#method:createOrder(String, List)');
    expect(members[2]?.line).toBe(19);
  });

  it('builds a tree from a flat list of SymbolInformation', () => {
    const flat = [
      { name: 'Cart', kind: 5, location: { path: 'a.ts', range: r(0, 0, 20, 1) } },
      { name: 'add', kind: 6, location: { path: 'a.ts', range: r(2, 2, 5, 3) } },
      { name: 'total', kind: 6, location: { path: 'a.ts', range: r(7, 2, 9, 3) } },
      { name: 'helper', kind: 12, location: { path: 'a.ts', range: r(22, 0, 25, 1) } },
    ];
    const tree = symbolTree(flat);
    expect(tree.map((s) => s.name)).toEqual(['Cart', 'helper']);
    expect(tree[0]?.children.map((s) => s.name)).toEqual(['add', 'total']);
  });

  it('gives the words of signatures of other servers', () => {
    // TypeScript and Python: "name: type", a return type after ":" or "->".
    expect(signatureWords('createOrder', '(id: string, items?: string[]): Order', true)).toEqual({
      name: 'createOrder',
      params: ['string', 'string[]'],
      label: 'createOrder(string, string[])',
      type: 'Order',
    });
    expect(
      signatureWords('create_order', '(self, order_id: str, items: list[str] = []) -> Order', true)
        .label,
    ).toBe('create_order(str, list)');
    // gopls: a receiver in the name, the signature in the detail.
    const go = signatureWords(
      '(*Service).Create',
      'func(ctx context.Context, items []string) *Order',
      true,
    );
    expect(go.label).toBe('Create(context.Context, []string)');
    expect(go.type).toBe('*Order');
    // No parameters from the server: the name alone.
    expect(signatureWords('total', '', true).label).toBe('total');
    // Fields.
    expect(signatureWords('repo : OrderRepository', '', false)).toMatchObject({
      name: 'repo',
      type: 'OrderRepository',
    });
    expect(signatureWords('ID', 'string', false).type).toBe('string');
    expect(plainType('Map<String, List<Integer>>')).toBe('Map');
    expect(plainType('final String id')).toBe('String');
    expect(plainType('String... args')).toBe('String...');
  });

  it('makes a long signature short', () => {
    const w = signatureWords('save(OrderRepository, EmailQueue, Clock)', '', true);
    expect(shortLabel(w)).toBe('save(…)');
    expect(shortLabel(signatureWords('cancel(String)', '', true))).toBe('cancel(String)');
  });

  it('gives the words of a type', () => {
    expect(typeWords('public final class ', 5)).toBe('final class');
    expect(typeWords('@Entity\npublic abstract class ', 5)).toBe('abstract class');
    expect(typeWords('public interface ', 11)).toBe('interface');
    expect(typeWords('public record ', 23)).toBe('record');
    expect(typeWords('type ', 23)).toBe('struct');
    expect(typeWords('', 10)).toBe('enum');
  });

  it('finds the members of a module and the targets of the lenses', () => {
    const tree = symbolTree([
      {
        name: 'Cart',
        kind: 5,
        range: r(0, 0, 9, 1),
        selectionRange: r(0, 13, 0, 17),
        children: [
          { name: 'items', kind: 7, range: r(1, 2, 1, 20), selectionRange: r(1, 2, 1, 7) },
          { name: 'constructor', kind: 9, range: r(2, 2, 4, 3), selectionRange: r(2, 2, 2, 13) },
          { name: 'add', kind: 6, range: r(5, 2, 8, 3), selectionRange: r(5, 2, 5, 5) },
        ],
      },
      { name: 'total', kind: 12, range: r(11, 0, 14, 1), selectionRange: r(11, 16, 11, 21) },
      { name: 'TAX', kind: 14, range: r(16, 0, 16, 20), selectionRange: r(16, 13, 16, 16) },
    ]);
    expect(moduleMembers(tree).map((m) => [m.kind, m.name])).toEqual([
      ['type', 'Cart'],
      ['function', 'total'],
      ['variable', 'TAX'],
    ]);
    // The names of an import line are not members.
    const lines = [
      'class Cart {',
      '',
      '',
      '',
      '',
      '',
      '',
      '',
      '',
      '}',
      '',
      'export function total() {',
      '',
      '',
      '}',
      '',
      "import { TAX } from './tax';",
    ];
    expect(moduleMembers(tree, (n) => lines[n] ?? '').map((m) => m.name)).toEqual([
      'Cart',
      'total',
    ]);
    expect(lensTargets(tree).map((t) => [t.type, t.member.name])).toEqual([
      ['Cart', 'add'],
      [null, 'total'],
    ]);
  });

  it('puts the methods of a Go type with their receiver into the type', () => {
    const tree = symbolTree([
      {
        name: 'Service',
        kind: 23,
        range: r(2, 0, 5, 1),
        selectionRange: r(2, 5, 2, 12),
        children: [
          {
            name: 'repo',
            detail: '*Repo',
            kind: 8,
            range: r(3, 1, 3, 10),
            selectionRange: r(3, 1, 3, 5),
          },
        ],
      },
      {
        name: '(*Service).Create',
        detail: 'func(id string) error',
        kind: 6,
        range: r(7, 0, 10, 1),
        selectionRange: r(7, 19, 7, 25),
      },
      {
        name: 'New',
        detail: 'func() *Service',
        kind: 12,
        range: r(12, 0, 14, 1),
        selectionRange: r(12, 5, 12, 8),
      },
    ]);
    const service = typeAt(tree, 8);
    expect(service?.name).toBe('Service');
    expect(membersOf(service as NonNullable<typeof service>, tree).map((m) => m.label)).toEqual([
      'repo',
      'Create(string)',
    ]);
    expect(lensTargets(tree).map((t) => t.member.name)).toEqual(['Create', 'New']);
  });

  it('puts a lens under the doc comment and over the annotations', () => {
    const lines = [
      '  /**',
      '   * Creates an order.',
      '   */',
      '  @Transactional',
      '  public Order createOrder(String id) {',
    ];
    expect(lensLine(lines, 0, 4)).toBe(3);
    expect(lensLine(['  # A comment', '  @app.get("/")', '  def index():'], 0, 2)).toBe(1);
    expect(lensLine(['  public void run() {'], 0, 0)).toBe(0);
  });
});

describe('tests of a method', () => {
  it('matches a test by the name of the method', () => {
    expect(testMatches('createOrder', 'createsOrderWithId')).toBe(true);
    expect(testMatches('createOrder', 'testCreateOrder')).toBe(true);
    expect(testMatches('create_order', 'test_create_order_twice')).toBe(true);
    expect(testMatches('CreateOrder', 'TestCreateOrder')).toBe(true);
    expect(testMatches('createOrder', 'createOrder > returns the order')).toBe(true);
    expect(testMatches('cancel', 'cancelsTheOrder')).toBe(true);
    expect(testMatches('listOrders', 'listsOrders')).toBe(true);
    expect(testMatches('createOrder', 'sendsCreatedEmail')).toBe(false);
    // Very short names match nothing.
    expect(testMatches('id', 'idIsUnique')).toBe(false);
  });

  it('finds the tests of a method and their states from the lanes', () => {
    const classes = [
      {
        className: 'com.shop.orders.OrderServiceTest',
        file: 'src/test/java/com/shop/orders/OrderServiceTest.java',
        methods: [
          { name: 'createsOrderWithId', line: 12 },
          { name: 'createOrderKeepsItems', line: 20 },
          { name: 'cancelRemovesOrder', line: 30 },
        ],
      },
    ];
    const tests = testsOfMethod('createOrder', classes);
    expect(tests.map((t) => t.name)).toEqual(['createsOrderWithId', 'createOrderKeepsItems']);
    const index = laneIndex({
      a: {
        name: 'createsOrderWithId()',
        suite: 'com.shop.orders.OrderServiceTest',
        runs: [{ state: 'failed' }, { state: 'passed' }],
      },
      b: {
        name: 'createOrderKeepsItems()',
        suite: 'com.shop.orders.OrderServiceTest',
        runs: [{ state: 'failed' }],
      },
    });
    const marks = tests.map((t) => testMark(index, t));
    expect(marks).toEqual(['passed', 'failed']);
    expect(testWords(marks)).toEqual({ text: '2 tests · 1 ✕', tone: 'err' });
    expect(testWords(['passed', 'passed'])).toEqual({ text: '2 tests ✓', tone: 'ok' });
    expect(testWords([])).toEqual({ text: 'no tests', tone: 'none' });
    expect(plainTestName('createsOrder(String)[2]')).toBe('createsOrder');
  });

  it('reads the state of a JavaScript test by its file and its describe blocks', () => {
    const index = laneIndex({
      x: {
        name: 'createOrder > returns the order',
        suite: 'createOrder',
        file: 'api/orders.test.ts',
        runs: [{ state: 'passed' }],
      },
    });
    const test = {
      className: 'api/orders.test.ts',
      file: 'api/orders.test.ts',
      name: 'createOrder > returns the order',
      line: 4,
    };
    expect(testMark(index, test)).toBe('passed');
    expect(testMark(index, { ...test, name: 'other' })).toBe('unknown');
  });

  it('finds the test files of a file by their names', () => {
    const files = [
      'api/orders.ts',
      'api/orders.test.ts',
      'web/orders.test.tsx',
      'api/__tests__/payments.ts',
      'api/payments.ts',
      'shop/orders.py',
      'tests/test_orders.py',
      'svc/orders.go',
      'svc/orders_test.go',
      'svc/cart.go',
      'svc/cart_extra_test.go',
      'src/main/java/a/OrderService.java',
      'src/test/java/a/OrderServiceTest.java',
    ];
    expect(testFilesFor('api/orders.ts', files)).toEqual([
      'api/orders.test.ts',
      'web/orders.test.tsx',
    ]);
    expect(testFilesFor('api/payments.ts', files)).toEqual(['api/__tests__/payments.ts']);
    expect(testFilesFor('shop/orders.py', files)).toEqual(['tests/test_orders.py']);
    expect(testFilesFor('svc/orders.go', files)).toEqual(['svc/orders_test.go']);
    // A Go file with no test file of its own name: the tests of its folder.
    expect(testFilesFor('svc/cart.go', files)).toEqual([
      'svc/cart_extra_test.go',
      'svc/orders_test.go',
    ]);
    expect(testFilesFor('src/main/java/a/OrderService.java', files)).toEqual([
      'src/test/java/a/OrderServiceTest.java',
    ]);
    expect(testFilesFor('api/orders.test.ts', files)).toEqual([]);
    expect(isTestFile('api/orders.spec.js')).toBe(true);
    expect(isTestFile('api/orders.ts')).toBe(false);
    expect(familyOf('a/B.kt')).toBe('java');
  });

  it('reads the names of the tests in a test file', () => {
    const js = [
      "import { describe, it } from 'vitest';",
      "describe('createOrder', () => {",
      "  it('returns the order', () => {",
      '    expect(1).toBe(1);',
      '  });',
      "  it.skip('sends an email', () => {});",
      '});',
      "test('total is zero', () => {});",
    ].join('\n');
    expect(scanTests('a.test.ts', js)).toEqual([
      { name: 'createOrder > returns the order', line: 3 },
      { name: 'createOrder > sends an email', line: 6 },
      { name: 'total is zero', line: 8 },
    ]);
    expect(
      scanTests('test_a.py', 'def helper():\n  pass\n\ndef test_create_order():\n  pass'),
    ).toEqual([{ name: 'test_create_order', line: 4 }]);
    expect(scanTests('a_test.go', 'func TestCreate(t *testing.T) {}\nfunc helper() {}')).toEqual([
      { name: 'TestCreate', line: 1 },
    ]);
    expect(
      scanTests('ATest.java', '  @Test\n  void createsOrder() {}\n  void helper() {}\n'),
    ).toEqual([{ name: 'createsOrder', line: 2 }]);
  });
});

describe('reach', () => {
  it('names the word that other files use for a file', () => {
    expect(referrerWord('src/main/java/a/OrderController.java')).toBe('OrderController');
    expect(referrerWord('api/orders.ts')).toBe('orders');
    expect(referrerWord('api/cart/index.ts')).toBe('cart');
    expect(referrerWord('shop/orders.py')).toBe('orders');
    expect(referrerWord('svc/orders/service.go')).toBe('orders');
    expect(referrerQuery(['OrderController', 'orders', 'orders'])).toBe(
      '\\b(?:OrderController|orders)\\b',
    );
    expect(referrerQuery([])).toBeNull();
  });

  it('tells which lines refer to a file', () => {
    expect(
      lineRefersTo(
        'a/OrderController.java',
        'OrderController',
        'a/App.java',
        '  new OrderController(service);',
      ),
    ).toBe(true);
    expect(
      lineRefersTo(
        'api/orders.ts',
        'orders',
        'api/server.ts',
        "import { createOrder } from './orders';",
      ),
    ).toBe(true);
    expect(lineRefersTo('api/orders.ts', 'orders', 'api/server.ts', 'const orders = [];')).toBe(
      false,
    );
    expect(lineRefersTo('api/orders.ts', 'orders', 'shop/x.py', 'from api import orders')).toBe(
      false,
    );
    expect(
      lineRefersTo('shop/orders.py', 'orders', 'shop/app.py', 'from shop.orders import create'),
    ).toBe(true);
    expect(
      lineRefersTo('svc/orders/a.go', 'orders', 'cmd/main.go', '\t"example.com/shop/svc/orders"'),
    ).toBe(true);
  });

  it('counts the reach of a method with a fake map of references', () => {
    const hits = [
      { path: 'a/AppRoutes.java', text: '    routes.add(new OrderController(service));' },
      { path: 'a/OrderControllerTest.java', text: '  OrderController controller;' },
      { path: 'a/Admin.java', text: '  CheckoutFlow flow;' },
      { path: 'web/x.ts', text: 'OrderController' },
    ];
    const targets = [
      { file: 'a/OrderController.java', word: 'OrderController' },
      { file: 'a/CheckoutFlow.java', word: 'CheckoutFlow' },
    ];
    const referrers = referrersFromHits(hits, targets);
    expect(referrers).toEqual({
      'a/OrderController.java': ['a/AppRoutes.java', 'a/OrderControllerTest.java'],
      'a/CheckoutFlow.java': ['a/Admin.java'],
    });
    const testClasses = [
      {
        className: 'a.OrderServiceTest',
        file: 'a/OrderServiceTest.java',
        methods: [
          { name: 'createsOrder', line: 5 },
          { name: 'cancels', line: 9 },
        ],
      },
      {
        className: 'a.OrderControllerTest',
        file: 'a/OrderControllerTest.java',
        methods: [{ name: 'posts', line: 7 }],
      },
    ];
    const reach = reachOf({
      file: 'a/OrderService.java',
      refFiles: [
        'a/OrderController.java',
        'a/OrderController.java',
        'a/CheckoutFlow.java',
        'a/OrderServiceTest.java',
        'a/OrderService.java',
      ],
      referrers: { ...referrers, 'a/OrderServiceTest.java': ['a/Never.java'] },
      testClasses,
    });
    expect(reach.direct).toEqual([
      'a/OrderController.java',
      'a/CheckoutFlow.java',
      'a/OrderServiceTest.java',
    ]);
    // A test file is an end: nothing that refers to it counts.
    expect(reach.indirect).toEqual([
      'a/AppRoutes.java',
      'a/OrderControllerTest.java',
      'a/Admin.java',
    ]);
    expect(reach.tests.map((t) => t.name)).toEqual(['createsOrder', 'cancels', 'posts']);
    expect(reachWords(reach)).toBe('reaches 6 files · 3 tests');
    expect(reachWords({ direct: [], indirect: [], tests: [] })).toBe('reaches no other file');
    expect(usageWords(1)).toBe('1 usage');
    expect(usageWords(0)).toBe('no usages');
  });
});

describe('Find Anything', () => {
  const sym = (name: string, kind: number, path = 'src/a.java'): WorkspaceSymbolItem => ({
    name,
    kind,
    container: 'com.shop',
    path,
    line: 3,
    column: 1,
  });

  it('ranks a name: the exact name, the start, the capitals, then a fuzzy match', () => {
    const exact = nameScore('order', 'Order') ?? 0;
    const start = nameScore('order', 'OrderService') ?? 0;
    const humps = nameScore('os', 'OrderService') ?? 0;
    const inside = nameScore('order', 'PurchaseOrderLog') ?? 0;
    expect(exact).toBeGreaterThan(start);
    expect(start).toBeGreaterThan(inside);
    expect(humps).toBeGreaterThan(nameScore('os', 'Postman') ?? 0);
    expect(nameScore('zz', 'OrderService')).toBeNull();
    expect(rankBy('os', ['Postman', 'OrderService', 'Hosts'], (x) => x, 3)[0]).toBe('OrderService');
  });

  it('reads the symbols of a workspace/symbol answer in the repo', () => {
    const list = workspaceSymbols([
      {
        name: 'OrderService',
        kind: 5,
        containerName: 'com.shop',
        location: { path: 'a/OrderService.java', external: null, range: r(9, 13, 9, 25) },
      },
      { name: 'String', kind: 5, location: { path: null, external: 'String.class' } },
    ]);
    expect(list).toEqual([
      {
        name: 'OrderService',
        kind: 5,
        container: 'com.shop',
        path: 'a/OrderService.java',
        line: 10,
        column: 14,
      },
    ]);
  });

  it('builds the sections of each tab', () => {
    const input = {
      symbols: [sym('OrderService', 5), sym('createOrder', 6), sym('OrderStatus', 10)],
      files: ['src/OrderService.java', 'README.md', 'src/order.ts'],
      actions: [
        { id: 'save', title: 'File: Save', keys: '⌘S' },
        { id: 'run', title: 'Run: Run OrderService.main' },
      ],
    };
    const all = everywhereSections('all', 'order', input);
    expect(all.map((s) => s.id)).toEqual(['classes', 'files', 'symbols', 'actions']);
    // Two starts of a name: the shorter name first.
    expect(all[0]?.items.map((i) => (i.kind === 'class' ? i.symbol.name : ''))).toEqual([
      'OrderStatus',
      'OrderService',
    ]);
    // In All, the symbols do not show the classes again.
    expect(all[2]?.items.map((i) => (i.kind === 'symbol' ? i.symbol.name : ''))).toEqual([
      'createOrder',
    ]);
    const classes = everywhereSections('classes', 'os', input);
    expect(classes).toHaveLength(1);
    // The capitals find both classes; the method is not a class.
    expect(classes[0]?.items.map((i) => (i.kind === 'class' ? i.symbol.name : ''))).toEqual([
      'OrderStatus',
      'OrderService',
    ]);
    // An empty field: no classes (no request), the files, no actions in All.
    const empty = everywhereSections('all', '', input);
    expect(empty.map((s) => s.id)).toEqual(['files']);
    expect(everywhereSections('actions', '', input)[0]?.items).toHaveLength(2);
    // The limit of a section in All, and "more".
    const many = everywhereSections(
      'all',
      'f',
      { ...input, files: Array.from({ length: 9 }, (_, i) => `f${i}.ts`) },
      { all: 3, one: 60 },
    );
    expect(many.find((s) => s.id === 'files')?.items).toHaveLength(3);
    expect(many.find((s) => s.id === 'files')?.more).toBe(true);
    // "Order.save": the engine kept the symbols of Order, the name ranks by "save".
    const scoped = everywhereSections('symbols', 'OrderService.save', {
      ...input,
      symbols: [sym('save', 6), sym('saveAll', 6)],
    });
    expect(scoped[0]?.items.map((i) => (i.kind === 'symbol' ? i.symbol.name : ''))).toEqual([
      'save',
      'saveAll',
    ]);
  });
});

describe('quick fixes', () => {
  it('reads code actions and commands, with the edit of jdtls in a command', () => {
    const edit = { changes: { 'src/A.java': [{ range: r(4, 0, 5, 0), newText: '' }] } };
    const actions = fixActions([
      { title: 'Organize imports', command: 'java.action.organizeImports', arguments: [] },
      { title: 'Remove unused import', command: 'java.apply.workspaceEdit', arguments: [edit] },
      { title: 'Extract to method', kind: 'refactor.extract', data: { id: 1 } },
      { title: 'Add final modifier', kind: 'quickfix', isPreferred: true, edit },
      { title: 'Not now', kind: 'quickfix', disabled: { reason: 'Select an expression.' } },
    ]);
    expect(actions.map((a) => a.title)).toEqual([
      'Add final modifier',
      'Organize imports',
      'Remove unused import',
      'Not now',
      'Extract to method',
    ]);
    expect(actions[1]).toMatchObject({ edit: null, command: 'java.action.organizeImports' });
    expect(actions[2]?.edit).toEqual(edit);
    expect(actions[3]?.disabled).toBe('Select an expression.');
    expect(actions[4]).toMatchObject({ resolvable: true, edit: null, command: null });
  });

  it('splits a workspace edit into the file in front, other files and what Rumi does not apply', () => {
    const parts = editParts(
      {
        documentChanges: [
          {
            textDocument: { path: 'a/A.java', version: 3 },
            edits: [{ range: r(1, 0, 1, 0), newText: 'x' }],
          },
          {
            textDocument: { path: 'a/B.java', version: 1 },
            edits: [{ range: r(4, 0, 6, 0), newText: 'y\n' }],
          },
          { textDocument: { path: null, external: 'Lib.java' }, edits: [] },
          { kind: 'create', path: 'a/C.java' },
        ],
      },
      'a/A.java',
    );
    expect(parts.front).toHaveLength(1);
    expect(parts.others.map((o) => o.path)).toEqual(['a/B.java']);
    expect(parts.outside).toBe(1);
    expect(parts.fileOps).toBe(1);
    expect(touchedLines(parts.others[0]?.edits ?? [])).toBe(2);
    expect(editParts({ changes: { 'a/A.java': [] } }, 'a/A.java').others).toEqual([]);
    // A path that is not a path of the repo counts as a file outside the repo.
    const bad = editParts(
      {
        changes: {
          '../../etc/hosts': [{ range: r(0, 0, 0, 0), newText: 'x' }],
          '/abs/A.java': [{ range: r(0, 0, 0, 0), newText: 'x' }],
          'a/./B.java': [{ range: r(0, 0, 0, 0), newText: 'x' }],
        },
      },
      'a/A.java',
    );
    expect(bad.others).toEqual([]);
    expect(bad.outside).toBe(3);
  });

  it('opens only paths of the repo from an answer', () => {
    expect(isRepoPath('src/a/B.java')).toBe(true);
    for (const p of ['', '/etc/hosts', '../a', 'a/../b', 'a//b', './a', 'a\\b', 'a\nb', 7, null])
      expect(isRepoPath(p), String(p)).toBe(false);
    expect(
      placesOf([
        { path: '../../etc/passwd', external: null, range: r(0, 0, 0, 1) },
        { path: 'src/A.java', external: null, range: r(4, 2, 4, 3) },
      ]).map((p) => p.path),
    ).toEqual([null, 'src/A.java']);
  });

  it('shows the preview of a change: the old lines struck and the new lines marked', () => {
    const before = [
      'package a;',
      '',
      'import java.util.List;',
      'import java.util.Map;',
      '',
      'class A {}',
    ].join('\n');
    const p = editPreview(before, [{ range: r(3, 0, 4, 0), newText: '' }]);
    expect(p.removed).toBe(1);
    expect(p.added).toBe(0);
    expect(p.hunks).toEqual([
      [
        { kind: 'same', text: 'import java.util.List;', line: 3 },
        { kind: 'old', text: 'import java.util.Map;', line: 4 },
        { kind: 'same', text: '', line: 5 },
      ],
    ]);
    const q = diffPreview('a\nb\nc\nd\ne\nf\ng', 'a\nB\nc\nd\ne\nF\ng', 0);
    expect(q.hunks.map((h) => h.map((l) => `${l.kind}:${l.text}`))).toEqual([
      ['old:b', 'new:B'],
      ['old:f', 'new:F'],
    ]);
    const big = diffPreview('x', Array.from({ length: 60 }, (_, i) => `l${i}`).join('\n'), 1, 10);
    expect(big.more).toBe(true);
  });

  it('gives the problems of a line', () => {
    const list = [
      { range: r(3, 0, 3, 5), message: 'a' },
      { range: r(2, 0, 4, 1), message: 'b' },
      { range: r(7, 0, 7, 1), message: 'c' },
    ];
    expect(lineDiagnostics(list, 3).map((d) => d.message)).toEqual(['a', 'b']);
  });
});

describe('run configurations', () => {
  const projects = [
    {
      dir: '',
      build: 'gradle' as const,
      mains: [
        {
          className: 'com.shop.orders.OrderService',
          file: 'src/main/java/com/shop/orders/OrderService.java',
          line: 31,
        },
        { className: 'Tool$Cli', file: 'src/main/java/Tool.java', line: 4 },
      ],
      tasks: [
        { id: 'gradle:build', label: 'Gradle build' },
        { id: 'gradle:test', label: 'Gradle test' },
        {
          id: 'java:main:com.shop.orders.OrderService',
          label: 'Run',
          mainClass: 'com.shop.orders.OrderService',
        },
      ],
    },
    {
      dir: 'tools',
      build: 'none' as const,
      mains: [{ className: 'Hello', file: 'tools/Hello.java', line: 2 }],
      tasks: [],
    },
  ];

  it('makes one configuration for each main class', () => {
    expect(runConfigs(projects).map((c) => [c.label, c.pkg, c.build, c.project])).toEqual([
      ['OrderService.main', 'com.shop.orders', 'Gradle', ''],
      ['Tool.Cli.main', '', 'Gradle', ''],
      ['Hello.main', '', 'javac', 'tools'],
    ]);
    expect(buildTasks(projects).map((t) => t.label)).toEqual(['Gradle build', 'Gradle test']);
  });

  it('tells the time of a build and the state of the Java tests', () => {
    expect(secondsWords(4200)).toBe('4.2 s');
    expect(secondsWords(58_000)).toBe('58 s');
    expect(secondsWords(72_000)).toBe('1 min 12 s');
    expect(
      javaLaneSummary({
        a: { file: null, suite: 'com.shop.orders.OrderServiceTest', runs: [{ state: 'passed' }] },
        b: { file: null, suite: 'com.shop.orders.OrderServiceTest', runs: [{ state: 'failed' }] },
        c: { file: 'web/cart.test.ts', suite: 'cart', runs: [{ state: 'failed' }] },
        d: { file: 'src/test/java/a/BTest.java', suite: 'BTest', runs: [{ state: 'error' }] },
      }),
    ).toEqual({ total: 3, failed: 2 });
  });
});
