/**
 * Pulse, the runner of web requests of Moss (src/moss/pulse/): the format of
 * its files, the checks, the answers as JSON and what changed since the last
 * run, the phases of the time, and the runs with a mock kernel of Rumi (the
 * group "net", with a consent for each repo): an answer, the dialog of a new
 * host, a "no", an older Rumi, the plan of a set and its run, and the hosts
 * that the person allowed for each repo.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { JsonNode } from '../src/moss/pulse/json.ts';

// ---- A mock kernel of Rumi: a few hosts that answer, and the consents of the group "net" ----------

const fake = vi.hoisted(() => {
  class KernelCallError extends Error {
    readonly code: string;
    readonly details: Record<string, unknown> | undefined;
    constructor(code: string, message: string, details?: Record<string, unknown>) {
      super(message);
      this.code = code;
      this.details = details;
    }
  }
  return {
    KernelCallError,
    /** The files of the repo. */
    files: {} as Record<string, string>,
    /** The calls of the kernel, in order. */
    calls: [] as Array<[string, Record<string, unknown>]>,
    /** The consents: "<repoId> <origin>" → secrets (Rumi keys a consent on the app, the repo and the host). */
    hosts: new Map<string, string[]>(),
    /** The answer of the dialog of the system for net.allow. */
    dialog: 'yes' as 'yes' | 'no',
    /** "old": the kernel has no group "net". */
    rumi: 'new' as 'new' | 'old',
    /** The answers of the hosts, by method and address. */
    answers: new Map<
      string,
      { status: number; body: string; headers?: Array<[string, string]>; total?: number }
    >(),
    listeners: [] as Array<(e: { event: string; seq: number; data: unknown }) => void>,
  };
});

vi.mock('@rumi/app-sdk', () => ({
  KernelCallError: fake.KernelCallError,
  kernel: {
    state: 'online',
    onState: () => () => {},
    onEvent: (fn: (e: { event: string; seq: number; data: unknown }) => void) => {
      fake.listeners.push(fn);
      return () => {};
    },
    call: async (name: string, args: Record<string, unknown> = {}) => {
      fake.calls.push([name, args]);
      if (fake.rumi === 'old' && name.startsWith('net.'))
        throw new fake.KernelCallError('E_UNKNOWN_CALL', `The kernel has no syscall "${name}".`);
      const list = (repoId?: unknown) =>
        [...fake.hosts.entries()]
          .map(([key, secrets]) => {
            const [repo, host] = key.split(' ') as [string, string];
            return {
              app: 'moss',
              host,
              label: new URL(host).host,
              secrets,
              allowedAt: '2026-10-02T10:00:00.000Z',
              repoId: repo,
              repoName: repo === 'r_1' ? 'shop-api' : 'docs-site',
            };
          })
          .filter((h) => repoId === undefined || h.repoId === repoId);
      // The new API: each call of a consent or a send names its repo.
      const needRepo = () => {
        if (typeof args.repoId !== 'string')
          throw new fake.KernelCallError('E_INVALID', 'The arguments are not valid.', {
            issues: [{ path: 'repoId', message: 'Required' }],
          });
        return args.repoId;
      };
      if (name === 'net.hosts') return { hosts: list(args.repoId) };
      if (name === 'net.allow') {
        const repoId = needRepo();
        if (fake.dialog === 'no')
          throw new fake.KernelCallError('E_CONFIRM_DENIED', 'You did not confirm the action.');
        const host = String(args.host);
        const key = `${repoId} ${host}`;
        const secrets = [
          ...new Set([...(fake.hosts.get(key) ?? []), ...(args.secrets as string[])]),
        ];
        fake.hosts.set(key, secrets);
        return {
          consent: list(repoId).find((h) => h.host === host),
          changed: true,
        };
      }
      if (name === 'net.revoke') {
        const host = String(args.host);
        if (typeof args.repoId === 'string')
          return { revoked: fake.hosts.delete(`${args.repoId} ${host}`) };
        let had = false;
        for (const k of [...fake.hosts.keys()])
          if (k.endsWith(` ${host}`)) had = fake.hosts.delete(k) || had;
        return { revoked: had };
      }
      if (name === 'net.send') {
        const repoId = needRepo();
        const url = new URL(String(args.url));
        const allowed = fake.hosts.get(`${repoId} ${url.origin}`);
        if (!allowed)
          throw new fake.KernelCallError('E_DENIED', `Allow web requests to ${url.host} first.`, {
            consent: 'needed',
            host: url.origin,
            repoId,
          });
        const text = [
          String(args.url),
          ...((args.headers as Array<[string, string]>) ?? []).map(([, v]) => v),
        ].join(' ');
        const secrets = [...text.matchAll(/\{\{secret:([a-z0-9._-]+)\}\}/g)].map(
          (m) => m[1] as string,
        );
        const missing = secrets.filter((s) => !allowed.includes(s));
        if (missing.length > 0)
          throw new fake.KernelCallError('E_DENIED', 'Allow the use of a secret first.', {
            consent: 'needed',
            host: url.origin,
            secrets: missing,
            repoId,
          });
        const a = fake.answers.get(`${args.method} ${args.url}`);
        if (!a) throw new fake.KernelCallError('E_UNAVAILABLE', 'The host refused the connection.');
        const total = a.total ?? 181;
        return {
          status: a.status,
          statusText: a.status === 200 ? 'OK' : a.status === 201 ? 'Created' : 'Not Found',
          httpVersion: '1.1',
          headers: a.headers ?? [['Content-Type', 'application/json']],
          body: a.body,
          bytes: a.body.length,
          truncated: false,
          timings: { lookup: 12, connect: 43, secure: 89, firstByte: total - 4, total },
          remoteAddress: '127.0.0.1',
        };
      }
      throw new fake.KernelCallError('E_UNKNOWN_CALL', `The kernel has no syscall "${name}".`);
    },
  },
}));

// The reads of the repo: the files above, as the editor or the disk would give them.
vi.mock('../src/moss/pulse/repo.ts', async () => {
  const f = await import('../src/moss/pulse/format.ts');
  const paths = () => Object.keys(fake.files);
  return {
    textOf: async (_repo: string, path: string) => fake.files[path] ?? '',
    placePaths: async () => paths().filter(f.isPlacePath),
    pulseFiles: async () => paths().sort(),
    forgetRepoFiles: () => {},
    isPulsePath: (p: string) => f.isRequestPath(p) || f.isPlacePath(p),
    requestPaths: async () => paths().filter(f.isRequestPath),
    valuesFor: async (_repo: string, path: string, place: string | null) => {
      if (!place) return { values: new Map(), files: [] };
      const files = f.placeFilesFor(path, paths(), place);
      return {
        values: f.mergeValues(files.map((p) => f.parseValues(fake.files[p] ?? ''))),
        files,
      };
    },
    readRequests: async (_repo: string, list: readonly string[]) =>
      list.map((path) => {
        const doc = f.parseRequest(fake.files[path] ?? '');
        return { path, title: f.titleOf(doc, path), doc };
      }),
    setsOf: (list: readonly string[]) => {
      const by = new Map<string, string[]>();
      for (const p of list.filter(f.isRequestPath).sort())
        by.set(f.dirOf(p), [...(by.get(f.dirOf(p)) ?? []), p]);
      return [...by].map(([dir, files]) => ({ dir, name: f.baseOf(dir) || 'requests', files }));
    },
    setOfPath: (sets: ReadonlyArray<{ files: string[] }>, path: string) =>
      sets.find((s) => s.files.includes(path)) ?? null,
  };
});

// Where Pulse is in front: the plan of a set shows in the request page here.
vi.mock('../src/moss/pulse/front.ts', () => ({
  noteRun: () => {},
  surfaceNow: () => 'page',
}));

const format = await import('../src/moss/pulse/format.ts');
const checks = await import('../src/moss/pulse/checks.ts');
const json = await import('../src/moss/pulse/json.ts');
const timing = await import('../src/moss/pulse/timing.ts');
const net = await import('../src/moss/pulse/net.ts');
const answers = await import('../src/moss/pulse/answers.ts');
const run = await import('../src/moss/pulse/run.ts');
const plan = await import('../src/moss/pulse/plan.ts');
const sets = await import('../src/moss/pulse/sets.ts');

/** Allow a host (and its secrets) for a repo, as a yes in the dialog of Rumi would. */
const allow = (repoId: string, origin: string, secrets: string[] = []) =>
  fake.hosts.set(`${repoId} ${origin}`, secrets);

const GET_ONE = `# Get one order
GET {{base}}/orders/{{id}}
Accept: application/json
Authorization: Bearer {{secret:shop.token}}

> status == 200
> body.id == {{id}}
> time < 500 ms
`;

const ORDER = `{
  "id": 1042,
  "status": "paid",
  "customer": { "id": 311, "name": "Ada", "city": "Lyon" },
  "items": [
    { "sku": "TEA-114", "name": "Green tea, 250 g", "qty": 2, "price": 12.40 },
    { "sku": "CUP-020", "name": "Stone cup", "qty": 1, "price": 18.00 }
  ],
  "total": 42.80,
  "currency": "EUR"
}`;

function shopFiles(): Record<string, string> {
  return {
    'requests/local.values': '# local\nbase = http://localhost:8080\nid = 1042\n',
    'requests/staging.values': '# staging\nbase = https://api.shop.dev\nid = 1042\n',
    'requests/orders/get-one.http': GET_ONE,
    'requests/orders/total.http':
      '# The total of an order\nGET {{base}}/orders/{{id}}/total\nAccept: application/json\n\n> status == 200\n> body.total == 42.80\n',
    'requests/orders/list.http':
      '# List the open orders\nGET {{base}}/orders?status=open\n\n> status in 200..299\n> body.length == 2\n',
  };
}

beforeEach(() => {
  fake.files = shopFiles();
  fake.calls.length = 0;
  fake.hosts = new Map();
  fake.dialog = 'yes';
  fake.rumi = 'new';
  fake.answers = new Map([
    ['GET http://localhost:8080/orders/1042', { status: 200, body: ORDER }],
    [
      'GET http://localhost:8080/orders/1042/total',
      { status: 200, body: '{ "order": 1042, "total": 42.80 }', total: 19 },
    ],
    [
      'GET http://localhost:8080/orders?status=open',
      { status: 200, body: '[{ "id": 1042 }, { "id": 1043 }]', total: 38 },
    ],
  ]);
  answers.setAnswerStore(answers.memoryStore());
  net.useHosts.setState({ hosts: null, support: 'unknown', ending: null });
  plan.usePlan.setState({ plan: null, shown: 0, busy: false });
  run.usePulse.setState({ runs: {}, sets: {}, places: {}, place: {} });
  sets.useRequests.setState({ repos: {}, loading: {} });
});

describe('the files of Pulse', () => {
  it('reads a request: the title, the method and the address, the headers, the body and the checks', () => {
    const doc = format.parseRequest(
      `# Start a draft order\nPOST {{base}}/orders/drafts\nContent-Type: application/json\n\n{ "customer": 311 }\n\n> status == 201\n> body.status == "draft"\n`,
    );
    expect(doc.title).toBe('Start a draft order');
    expect(doc.titleLine).toBe(1);
    expect(doc.method).toBe('POST');
    expect(doc.url).toBe('{{base}}/orders/drafts');
    expect(doc.requestLine).toBe(2);
    expect(doc.headers).toEqual([{ name: 'Content-Type', value: 'application/json', line: 3 }]);
    expect(doc.body).toBe('{ "customer": 311 }');
    expect(doc.bodyLines).toEqual([5, 5]);
    expect(doc.checks).toEqual([
      { text: 'status == 201', line: 7 },
      { text: 'body.status == "draft"', line: 8 },
    ]);
    expect(doc.answerAt).toBe(7);
    expect(doc.problems).toEqual([]);
  });

  it('says what is wrong in a file, with its line', () => {
    expect(format.parseRequest('# Only a title\n').problems[0]?.text).toMatch(
      /method and the address/,
    );
    expect(format.parseRequest('GET https://a.dev/\nnot a header\n').problems[0]).toEqual({
      line: 2,
      text: 'Line 2 is not a header. Write a header as Name: value.',
    });
    // An address with no method is a GET.
    expect(format.parseRequest('https://a.dev/x\n').method).toBe('GET');
  });

  it('reads the places: name = value lines, the nearest file wins, "local" first', () => {
    const v = format.parseValues('# staging\nbase = https://api.shop.dev\n\nid = 1042\n');
    expect([...v.values]).toEqual([
      ['base', 'https://api.shop.dev'],
      ['id', '1042'],
    ]);
    expect(v.rows.map((r) => r.line)).toEqual([2, 4]);
    expect(
      format.placesIn(['requests/staging.values', 'a.ts', 'requests/local.values', 'b/ci.values']),
    ).toEqual(['local', 'ci', 'staging']);
    const all = [
      'local.values',
      'requests/local.values',
      'requests/orders/local.values',
      'requests/orders/x.http',
    ];
    expect(format.placeFilesFor('requests/orders/x.http', all, 'local')).toEqual([
      'requests/orders/local.values',
      'requests/local.values',
      'local.values',
    ]);
    const merged = format.mergeValues([
      format.parseValues('id = 7'),
      format.parseValues('id = 1042\nbase = http://localhost:8080'),
    ]);
    expect(merged.get('id')).toBe('7');
    expect(merged.get('base')).toBe('http://localhost:8080');
  });

  it('builds the request with the values of the place; the secrets stay names', () => {
    const doc = format.parseRequest(GET_ONE);
    const values = format.parseValues('base = https://api.shop.dev\nid = 1042').values;
    const built = format.buildRequest(doc, values, 'staging');
    expect(built).toEqual({
      ok: true,
      request: {
        method: 'GET',
        url: 'https://api.shop.dev/orders/1042',
        headers: [
          ['Accept', 'application/json'],
          ['Authorization', 'Bearer {{secret:shop.token}}'],
        ],
        body: null,
        origin: 'https://api.shop.dev',
        host: 'api.shop.dev',
        secrets: ['shop.token'],
      },
    });
  });

  it('stops a request with a value that is missing, with a clear line', () => {
    const doc = format.parseRequest(GET_ONE);
    const built = format.buildRequest(doc, new Map([['base', 'http://localhost:8080']]), 'local');
    expect(built).toEqual({ ok: false, problem: 'No value for id in local.values' });
  });

  it('refuses a value that holds {{ … }}: a secret goes in the request itself', () => {
    const doc = format.parseRequest(GET_ONE);
    const values = new Map([
      ['base', 'http://localhost:8080'],
      ['id', '{{secret:shop.token}}'],
    ]);
    expect(format.buildRequest(doc, values, 'local')).toEqual({
      ok: false,
      problem: 'A value cannot hold {{ … }}. Write {{secret:name}} in the request itself.',
    });
    // A value that the request does not use is no problem.
    const unused = new Map([...values, ['id', '7'], ['other', '{{x}}']]);
    expect(format.buildRequest(doc, unused, 'local').ok).toBe(true);
  });

  it('refuses a user part and hidden characters in the address', () => {
    const build = (url: string) =>
      format.buildRequest(format.parseRequest(`GET ${url}\n`), new Map(), null);
    for (const url of [
      'https://ada@api.shop.dev/x',
      'https://ada:pw@api.shop.dev/x',
      'https://{{secret:shop.token}}@api.shop.dev/x',
      'https://api.shop.dev@evil.dev/x',
    ])
      expect(build(url)).toEqual({
        ok: false,
        problem: 'Put the user in an Authorization header.',
      });
    for (const ch of ['\u202e', '\u200b', '\u2066', '\ufeff', '\u0085'])
      expect(build(`https://api.shop.dev/a${ch}b`)).toEqual({
        ok: false,
        problem: 'The address has a hidden character (a control, a zero-width or a bidi mark).',
      });
    // A hidden character from a value counts too.
    const doc = format.parseRequest('GET {{base}}/x\n');
    expect(
      format.buildRequest(doc, new Map([['base', 'https://api.shop.dev\u202e']]), 'local').ok,
    ).toBe(false);
    expect(build('https://api.shop.dev/x?q=1').ok).toBe(true);
  });

  it('shows the host that an address goes to, as the URL parser reads it', async () => {
    const { hostOfAddress } = await import('../src/moss/pulse/parts.tsx');
    const values = new Map([['base', 'https://api.shop.dev']]);
    expect(hostOfAddress('{{base}}/orders/{{id}}', new Map([...values, ['id', '7']]))).toBe(
      'api.shop.dev',
    );
    expect(hostOfAddress('{{base}}/orders/{{id}}', values)).toBeNull();
    expect(hostOfAddress('https://bücher.example/x', new Map())).toBe('xn--bcher-kva.example');
    expect(hostOfAddress('ftp://h.dev/', new Map())).toBeNull();
  });

  it('splits an address into its text, its values and its secrets', () => {
    expect(
      format.partsOf('{{base}}/orders/{{id}}?t={{secret:shop.token}}', new Map([['base', 'B']])),
    ).toEqual([
      { kind: 'value', name: 'base', value: 'B' },
      { kind: 'text', text: '/orders/' },
      { kind: 'value', name: 'id', value: null },
      { kind: 'text', text: '?t=' },
      { kind: 'secret', name: 'shop.token' },
    ]);
  });
});

describe('the checks', () => {
  const answer = {
    status: 200,
    headers: [['Content-Type', 'application/json; charset=utf-8']] as Array<[string, string]>,
    json: json.parseJson(ORDER),
    text: ORDER,
    totalMs: 181,
  };
  const one = (text: string, values = new Map<string, string>()) =>
    checks.runChecks([{ text, line: 6 }], values, answer)[0];

  it('runs each form, with what the answer had', () => {
    expect(one('status == 200')).toMatchObject({ ok: true, got: '200' });
    expect(one('status in 200..299')).toMatchObject({ ok: true, got: '200' });
    expect(one('status == 201')).toMatchObject({ ok: false, got: '200', want: '201' });
    expect(one('body.id == {{id}}', new Map([['id', '1042']]))).toMatchObject({
      ok: true,
      got: '1042',
    });
    expect(one('body.total == 42.80')).toMatchObject({ ok: true, got: '42.80' });
    expect(one('body.total == 47.70')).toMatchObject({ ok: false, got: '42.80', want: '47.70' });
    expect(one('body.status == "paid"')).toMatchObject({ ok: true, got: '"paid"' });
    expect(one('body.status == paid')).toMatchObject({ ok: true });
    expect(one('body.items[1].sku == "CUP-020"')).toMatchObject({ ok: true });
    expect(one('body.items.length == 2')).toMatchObject({ ok: true, got: '2' });
    expect(one('body.customer exists')).toMatchObject({ ok: true, got: '{ 3 keys }' });
    expect(one('body.refund exists')).toMatchObject({ ok: false, got: 'missing' });
    expect(one('header.content-type == application/json; charset=utf-8')).toMatchObject({
      ok: true,
    });
    expect(one('header.etag == x')).toMatchObject({ ok: false, got: 'no such header' });
    expect(one('time < 500 ms')).toMatchObject({ ok: true, got: '181 ms' });
    expect(one('time < 100 ms')).toMatchObject({ ok: false, got: '181 ms', want: 'under 100 ms' });
  });

  it('tells a check that it does not know, and never reads a secret', () => {
    expect(one('body.count > 0')?.problem).toMatch(/^Pulse knows these checks/);
    expect(one('header.x == {{secret:shop.token}}')?.problem).toBe('A check cannot read a secret.');
    expect(one('body.id == {{id}}')?.problem).toBe('No value for id');
    const results = checks.runChecks(
      [
        { text: 'status == 200', line: 1 },
        { text: 'time < 100 ms', line: 2 },
      ],
      new Map(),
      answer,
    );
    expect(checks.passedOf(results)).toEqual({ passed: 1, of: 2 });
  });
});

describe('the answers as JSON', () => {
  it('keeps each value as it came, and folds an answer as the page shows it', () => {
    const root = json.parseJson(ORDER);
    expect(root).not.toBeNull();
    if (!root) return;
    expect(json.nodeAt(root, ['items', 0, 'price'])).toEqual({
      t: 'num',
      raw: '12.40',
      value: 12.4,
    });
    const lines = json.jsonLines(root);
    const text = lines.map((l) => `${'  '.repeat(l.depth)}${l.tokens.map((t) => t.text).join('')}`);
    expect(text).toEqual([
      '{',
      '  "id": 1042,',
      '  "status": "paid",',
      '  "customer": { 3 keys },',
      '  "items": [',
      '    { "sku": "TEA-114", "name": "Green tea, 250 g", "qty": 2, "price": 12.40 },',
      '    { "sku": "CUP-020", "name": "Stone cup", "qty": 1, "price": 18.00 }',
      '  ],',
      '  "total": 42.80,',
      '  "currency": "EUR"',
      '}',
    ]);
    expect(lines[3]?.caret).toBe('closed');
    expect(lines[4]?.caret).toBe('open');
    // The room keeps its pages short: the lists of the first level fold too.
    expect(
      json
        .jsonLines(root, { compact: true })
        .find((l) => l.id === '$.items')
        ?.tokens.at(-2)?.text,
    ).toBe('[ 2 items ]');
    // A fold that the person opened stays open.
    const open = json.jsonLines(root, { folds: new Map([['$.customer', true]]) });
    expect(open.find((l) => l.id === '$.customer')?.caret).toBe('open');
    expect(json.parseJson('{ "a": 1 ')).toBeNull();
  });

  it('tells what changed since the last answer: new, changed and gone', () => {
    const before = json.parseJson(
      '{ "order": 1042, "subtotal": 42.80, "total": 42.80, "note": "x", "currency": "EUR" }',
    );
    const now = json.parseJson(
      '{ "order": 1042, "subtotal": 42.80, "shipping": 4.90, "total": 47.70, "currency": "EUR" }',
    );
    if (!before || !now) throw new Error('JSON');
    const d = json.jsonDiff(before, now);
    expect(d.counts).toEqual({ added: 1, changed: 1, gone: 1 });
    expect([...d.add]).toEqual(['$.shipping']);
    expect([...d.chg]).toEqual([['$.total', '42.80']]);
    const lines = json.jsonLines(now, { diff: d });
    expect(lines.find((l) => l.id === '$.shipping')).toMatchObject({ mark: 'add' });
    expect(lines.find((l) => l.id === '$.shipping')?.tokens.at(-1)).toEqual({
      k: 'tag',
      text: 'new',
    });
    const total = lines.find((l) => l.id === '$.total');
    expect(total?.mark).toBe('chg');
    expect(total?.tokens.filter((t) => t.k === 'was' || t.k === 'now')).toEqual([
      { k: 'was', text: '42.80' },
      { k: 'now', text: '47.70' },
    ]);
    expect(lines.find((l) => l.mark === 'gone')?.tokens[0]).toEqual({
      k: 'was',
      text: '"note": "x"',
    });
    // The same values with another spelling are the same answer.
    const same = json.jsonDiff(
      json.parseJson('{"a": 1.0}') as never,
      json.parseJson('{"a": 1}') as never,
    );
    expect(json.noChange(same)).toBe(true);
    // The containers above a change stay open; the others do not.
    const deep = json.jsonDiff(
      json.parseJson('{ "a": { "b": { "c": 1 } }, "ab": { "x": 1 } }') as never,
      json.parseJson('{ "a": { "b": { "c": 2 } }, "ab": { "x": 1 } }') as never,
    );
    expect([...deep.touched].sort()).toEqual(['$', '$.a', '$.a.b', '$.a.b.c']);
  });

  it('compares large answers fast: 40 000 keys, and 10 000 changed objects', () => {
    const keys = (n: number, d: number) =>
      JSON.stringify(Object.fromEntries(Array.from({ length: n }, (_, i) => [`k${i}`, i + d])));
    const objects = (n: number, d: number) =>
      JSON.stringify({
        items: Array.from({ length: n }, (_, i) => ({ id: i + d, v: 'x'.repeat(100) })),
      });
    for (const [a, b, changed] of [
      [keys(40_000, 0), keys(40_000, 1), 40_000],
      [objects(10_000, 0), objects(10_000, 1), 10_000],
    ] as const) {
      const before = json.parseJson(a) as JsonNode;
      const now = json.parseJson(b) as JsonNode;
      const t = performance.now();
      const d = json.jsonDiff(before, now);
      const lines = json.jsonLines(now, { diff: d });
      const ms = performance.now() - t;
      expect(d.counts.changed).toBe(changed);
      expect(lines.length).toBeGreaterThan(changed);
      expect(ms).toBeLessThan(300);
    }
  });

  it('does not compare two answers above the budget: "Too large to compare"', () => {
    const answer = (body: string, at: number) => ({
      at,
      place: 'local',
      method: 'GET',
      url: 'http://localhost:8080/x',
      host: 'localhost:8080',
      status: 200,
      statusText: 'OK',
      httpVersion: '1.1',
      headers: [] as Array<[string, string]>,
      body,
      bytes: body.length,
      truncated: false,
      timings: { lookup: null, connect: 1, secure: null, firstByte: 2, total: 3 },
      checks: [],
    });
    const many = (d: number) => JSON.stringify(Array.from({ length: 25_000 }, (_, i) => i + d));
    expect(run.computeChange(answer(many(1), 2), answer(many(0), 1))).toEqual({
      kind: 'big',
      at: 1,
    });
    const huge = (d: number) => JSON.stringify({ s: 'x'.repeat(600_000), d });
    expect(run.computeChange(answer(huge(1), 2), answer(huge(0), 1)).kind).toBe('big');
    expect(run.computeChange(answer('{"a":2}', 2), answer('{"a":1}', 1)).kind).toBe('json');
    // One shot is compared once: the page asks again with the same shot.
    const shot = { n: 9001, answer: answer('{"a":2}', 2), prev: answer('{"a":1}', 1), fresh: true };
    expect(run.changeOf(shot)).toBe(run.changeOf({ ...shot, fresh: false }));
  });
});

describe('the phases of the time', () => {
  it('reads the timings of Rumi (each from the start) as phases', () => {
    const p = timing.phasesOf({ lookup: 12, connect: 43, secure: 89, firstByte: 177, total: 181 });
    expect(p.out.map((x) => [x.key, x.ms])).toEqual([
      ['lookup', 12],
      ['connect', 31],
      ['secure', 46],
      ['first', 88],
    ]);
    expect(p.done.ms).toBe(4);
    expect(p.total).toBe(181);
    // An address needs no name lookup; http has no secure link.
    const local = timing.phasesOf({
      lookup: null,
      connect: 1.2,
      secure: null,
      firstByte: 17,
      total: 18,
    });
    expect(local.out.map((x) => x.name)).toEqual(['Connect', 'First byte']);
    expect(timing.msLabel(0.44)).toBe('0.4 ms');
    expect(timing.msLabel(15.8)).toBe('16 ms');
  });

  it('draws each phase to scale, with a floor so each name can be read', () => {
    const w = timing.spans([12, 31, 46, 88], 600, 14);
    expect(w.reduce((a, b) => a + b, 0)).toBeCloseTo(600);
    expect(w[3] as number).toBeCloseTo((600 * 88) / 177);
    const tiny = timing.spans([1, 1, 400], 300, 14);
    expect(tiny[0]).toBe(14);
    expect(tiny[2]).toBeCloseTo(300 - 28);
    const xs = [7, 48, 153, 309, 607];
    const widths = [66, 52, 85, 74];
    const labels = timing.labelXs(xs, widths);
    for (let i = 1; i < labels.length; i++)
      expect(labels[i] as number).toBeGreaterThanOrEqual(
        (labels[i - 1] as number) + (widths[i - 1] as number) + 14,
      );
    expect(timing.sizeLabel(412)).toBe('412 B');
    expect(timing.sizeLabel(2140)).toBe('2.1 KB');
    expect(timing.sizeLabel(18_400)).toBe('18 KB');
  });
});

describe('the words of the group "net"', () => {
  it('tells each problem in calm, true words', () => {
    const E = fake.KernelCallError;
    expect(
      net.problemOf(
        new E('E_DENIED', 'x', { consent: 'needed', host: 'https://api.shop.dev', repoId: 'r_1' }),
      ),
    ).toEqual({
      kind: 'consent',
      host: 'https://api.shop.dev',
      secrets: [],
      repoId: 'r_1',
    });
    expect(net.problemText(net.problemOf(new E('E_CONFIRM_DENIED', 'x')))).toBe(
      'You said no. Nothing was sent.',
    );
    expect(net.problemText(net.problemOf(new E('E_UNKNOWN_CALL', 'x')))).toBe(
      'The kernel of Moss cannot send web requests yet. Update it.',
    );
    expect(
      net.problemOf(
        new E('E_DENIED', 'This principal does not have the capability for this syscall.'),
      ).kind,
    ).toBe('blocked');
    expect(
      net.problemText(net.problemOf(new E('E_TIMEOUT', 'The host did not answer in 30 s.'))),
    ).toBe('The host did not answer in 30 s.');
    expect(net.WORDS.ask).toBe('Moss asks you first');
    expect(net.WORDS.waiting).toBe('Waiting for your answer in the dialog');
  });
});

describe('a send', () => {
  it('sends to an allowed host: the answer, its timings and its checks', async () => {
    allow('r_1', 'http://localhost:8080', ['shop.token']);
    await net.loadHosts();
    const shot = await run.sendRequest('r_1', 'requests/orders/get-one.http');
    expect(shot?.fresh).toBe(true);
    expect(shot?.prev).toBeNull();
    expect(shot?.answer).toMatchObject({
      status: 200,
      place: 'local',
      host: 'localhost:8080',
      url: 'http://localhost:8080/orders/1042',
    });
    expect(shot?.answer.checks.map((c) => [c.ok, c.got])).toEqual([
      [true, '200'],
      [true, '1042'],
      [true, '181 ms'],
    ]);
    const send = fake.calls.find(([n]) => n === 'net.send');
    // The secret stays a name in what Moss sends: Rumi puts in its value.
    expect(send?.[1]).toEqual({
      repoId: 'r_1',
      method: 'GET',
      url: 'http://localhost:8080/orders/1042',
      headers: [
        ['Accept', 'application/json'],
        ['Authorization', 'Bearer {{secret:shop.token}}'],
      ],
    });
    expect(run.runOf('r_1', 'requests/orders/get-one.http').phase).toBe('done');
    expect(fake.calls.some(([n]) => n === 'net.allow')).toBe(false);
    // The answer stays on this computer: the next send compares with it.
    const again = await run.sendRequest('r_1', 'requests/orders/get-one.http');
    expect(again?.prev?.status).toBe(200);
    expect(again && run.changeOf(again)).toMatchObject({ kind: 'same' });
  });

  it('asks Rumi for a new host first, then sends once', async () => {
    await net.loadHosts();
    const phases: string[] = [];
    const off = run.usePulse.subscribe((s) => {
      const p = s.runs['r_1:requests/orders/get-one.http']?.phase;
      if (p && phases.at(-1) !== p) phases.push(p);
    });
    const shot = await run.sendRequest('r_1', 'requests/orders/get-one.http');
    off();
    expect(shot?.answer.status).toBe(200);
    expect(phases).toEqual(['idle', 'waiting', 'sending', 'done']);
    expect(
      fake.calls
        .filter(([n]) => n.startsWith('net.'))
        .map(([n, a]) => (n === 'net.allow' ? `${n} ${JSON.stringify(a)}` : n)),
    ).toEqual([
      'net.hosts',
      'net.allow {"host":"http://localhost:8080","secrets":["shop.token"],"repoId":"r_1"}',
      'net.send',
    ]);
    expect(net.useHosts.getState().hosts?.map((h) => h.label)).toEqual(['localhost:8080']);
  });

  it('asks when Rumi says that a consent is needed, and sends again only once', async () => {
    // The hosts are not known yet: the first send tells.
    const shot = await run.sendRequest('r_1', 'requests/orders/total.http');
    expect(shot?.answer.status).toBe(200);
    expect(fake.calls.map(([n]) => n)).toEqual(['net.send', 'net.allow', 'net.send']);
  });

  it('sends nothing after a "no" in the dialog', async () => {
    await net.loadHosts();
    fake.dialog = 'no';
    const shot = await run.sendRequest('r_1', 'requests/orders/get-one.http');
    expect(shot).toBeNull();
    expect(run.runOf('r_1', 'requests/orders/get-one.http')).toMatchObject({
      phase: 'no',
      text: 'You said no. Nothing was sent.',
    });
    expect(fake.calls.some(([n]) => n === 'net.send')).toBe(false);
  });

  it('tells an older Rumi with calm words', async () => {
    fake.rumi = 'old';
    await net.loadHosts();
    expect(net.useHosts.getState().support).toBe('old');
    const shot = await run.sendRequest('r_1', 'requests/orders/get-one.http');
    expect(shot).toBeNull();
    expect(run.runOf('r_1', 'requests/orders/get-one.http')).toMatchObject({
      phase: 'failed',
      text: 'The kernel of Moss cannot send web requests yet. Update it.',
    });
  });

  it('stops before the kernel when a value is missing', async () => {
    fake.files['requests/local.values'] = 'base = http://localhost:8080\n';
    const shot = await run.sendRequest('r_1', 'requests/orders/get-one.http');
    expect(shot).toBeNull();
    expect(run.runOf('r_1', 'requests/orders/get-one.http')).toMatchObject({
      phase: 'failed',
      text: 'No value for id in local.values',
    });
    expect(fake.calls.some(([n]) => n === 'net.send')).toBe(false);
  });

  it('uses the place in front, and keeps the answers of each place apart', async () => {
    allow('r_1', 'http://localhost:8080', ['shop.token']);
    allow('r_1', 'https://api.shop.dev', ['shop.token']);
    fake.answers.set('GET https://api.shop.dev/orders/1042', {
      status: 200,
      body: ORDER,
      total: 90,
    });
    await net.loadHosts();
    await run.loadPlaces('r_1');
    expect(run.usePulse.getState().places.r_1).toEqual(['local', 'staging']);
    run.setPlace('r_1', 'staging');
    const shot = await run.sendRequest('r_1', 'requests/orders/get-one.http');
    expect(shot?.answer.url).toBe('https://api.shop.dev/orders/1042');
    expect(shot?.prev).toBeNull();
    expect(await answers.keptAnswers('r_1', 'requests/orders/get-one.http', 'local')).toEqual([]);
    expect(
      (await answers.keptAnswers('r_1', 'requests/orders/get-one.http', 'staging')).length,
    ).toBe(1);
  });

  it('shows what changed since the last run', async () => {
    allow('r_1', 'http://localhost:8080', []);
    await net.loadHosts();
    await run.sendRequest('r_1', 'requests/orders/total.http');
    fake.answers.set('GET http://localhost:8080/orders/1042/total', {
      status: 200,
      body: '{ "order": 1042, "shipping": 4.90, "total": 47.70 }',
    });
    const shot = await run.sendRequest('r_1', 'requests/orders/total.http');
    expect(shot?.answer.checks.map((c) => c.ok)).toEqual([true, false]);
    expect(shot?.answer.checks[1]).toMatchObject({ got: '47.70', want: '42.80' });
    const change = shot ? run.changeOf(shot) : null;
    expect(change?.kind).toBe('json');
    if (change?.kind === 'json')
      expect(change.marks.counts).toEqual({ added: 1, changed: 1, gone: 0 });
  });
});

describe('a run of a set', () => {
  it('runs the requests in the order of their file names, with a sum of the checks and the time', async () => {
    allow('r_1', 'http://localhost:8080', ['shop.token']);
    await net.loadHosts();
    const files = [
      'requests/orders/get-one.http',
      'requests/orders/list.http',
      'requests/orders/total.http',
    ];
    fake.answers.set('GET http://localhost:8080/orders/1042/total', {
      status: 200,
      body: '{ "total": 47.70 }',
      total: 19,
    });
    const r = await run.runSet('r_1', 'requests/orders', files);
    expect(r?.running).toBe(false);
    expect(r?.items.map((i) => [i.title, i.state, `${i.passed}/${i.of}`])).toEqual([
      ['Get one order', 'ok', '3/3'],
      ['List the open orders', 'ok', '2/2'],
      ['The total of an order', 'bad', '1/2'],
    ]);
    expect(r?.passed).toBe(6);
    expect(r?.of).toBe(7);
    expect(r?.ms).toBe(181 + 38 + 19);
    expect(fake.calls.filter(([n]) => n === 'net.send').map(([, a]) => a.url)).toEqual([
      'http://localhost:8080/orders/1042',
      'http://localhost:8080/orders?status=open',
      'http://localhost:8080/orders/1042/total',
    ]);
  });

  it('stops at the first "no" in a dialog of Rumi: the requests after it send nothing', async () => {
    await net.loadHosts();
    fake.dialog = 'no';
    const files = ['requests/orders/get-one.http', 'requests/orders/list.http'];
    const r = await run.runSet('r_1', 'requests/orders', files);
    expect(r?.items.map((i) => i.state)).toEqual(['no', 'skip']);
    expect(r?.stopped).toBe('The set stopped: you said no to localhost:8080.');
    expect(r?.items[1]?.text).toBe('Not sent: the set stopped.');
    expect(fake.calls.filter(([n]) => n === 'net.allow')).toHaveLength(1);
    expect(fake.calls.some(([n]) => n === 'net.send')).toBe(false);
  });

  it('stops at the first failure of a request that names a secret', async () => {
    allow('r_1', 'http://localhost:8080', ['shop.token']);
    await net.loadHosts();
    // get-one names the secret, and its host does not answer.
    fake.answers.delete('GET http://localhost:8080/orders/1042');
    const files = [
      'requests/orders/get-one.http',
      'requests/orders/list.http',
      'requests/orders/total.http',
    ];
    const r = await run.runSet('r_1', 'requests/orders', files);
    expect(r?.items.map((i) => i.state)).toEqual(['failed', 'skip', 'skip']);
    expect(r?.items[0]?.text).toBe('The host refused the connection.');
    expect(r?.stopped).toBe('The set stopped: “Get one order” names a secret, and it failed.');
    expect(fake.calls.filter(([n]) => n === 'net.send')).toHaveLength(1);
  });

  it('goes on after the failure of a request with no secret', async () => {
    allow('r_1', 'http://localhost:8080', ['shop.token']);
    await net.loadHosts();
    fake.answers.delete('GET http://localhost:8080/orders?status=open');
    const r = await run.runSet('r_1', 'requests/orders', [
      'requests/orders/list.http',
      'requests/orders/total.http',
    ]);
    expect(r?.items.map((i) => i.state)).toEqual(['failed', 'ok']);
    expect(r?.stopped).toBeNull();
  });

  it('keeps the place that the set started with, and the place stays while it runs', async () => {
    allow('r_1', 'http://localhost:8080', ['shop.token']);
    await net.loadHosts();
    await run.loadPlaces('r_1');
    expect(run.placeOf('r_1')).toBe('local');
    const going = run.runSet('r_1', 'requests/orders', [
      'requests/orders/get-one.http',
      'requests/orders/total.http',
    ]);
    // A click on "staging" while the set runs changes nothing.
    await Promise.resolve();
    expect(run.setRunning('r_1')).toBe(true);
    run.setPlace('r_1', 'staging');
    expect(run.placeOf('r_1')).toBe('local');
    const r = await going;
    expect(r?.place).toBe('local');
    expect(fake.calls.filter(([n]) => n === 'net.send').map(([, a]) => a.url)).toEqual([
      'http://localhost:8080/orders/1042',
      'http://localhost:8080/orders/1042/total',
    ]);
    // The place of a set run goes to each send, whatever is in front.
    allow('r_1', 'https://api.shop.dev', ['shop.token']);
    await net.loadHosts();
    fake.answers.set('GET https://api.shop.dev/orders/1042/total', { status: 200, body: '{}' });
    const s2 = await run.runSet('r_1', 'requests/orders', ['requests/orders/total.http'], {
      place: 'staging',
    });
    expect(s2?.items[0]?.shot?.answer.url).toBe('https://api.shop.dev/orders/1042/total');
  });

  it('picks no place by itself when the repo has no "local" place', async () => {
    expect(run.pickPlace(['ci', 'staging'], null, null)).toBeNull();
    expect(run.pickPlace(['ci', 'local'], null, null)).toBe('local');
    expect(run.pickPlace(['ci', 'staging'], null, 'ci')).toBe('ci');
    expect(run.pickPlace(['ci'], 'gone', null)).toBeNull();
    delete fake.files['requests/local.values'];
    fake.files['requests/ci.values'] = 'base = http://ci.shop.dev\nid = 1\n';
    await run.loadPlaces('r_1');
    expect(run.placeOf('r_1')).toBeNull();
    const shot = await run.sendRequest('r_1', 'requests/orders/get-one.http');
    expect(shot).toBeNull();
    expect(run.runOf('r_1', 'requests/orders/get-one.http').text).toBe(
      'Pick a place for the values: ci or staging.',
    );
    expect(fake.calls.some(([n]) => n === 'net.send')).toBe(false);
  });
});

describe('the plan of a set', () => {
  it('names where each secret goes: a header, the query, the path, the body', () => {
    expect(
      plan.secretPlaces({
        url: 'https://api.shop.dev/v/{{secret:path.key}}/x?a=1&token={{secret:shop.token}}',
        headers: [
          ['Authorization', 'Bearer {{secret:shop.token}}'],
          ['X-Key', '{{secret:other}}'],
        ],
        body: '{ "key": "{{secret:other}}" }',
      }),
    ).toEqual([
      { name: 'path.key', places: [{ kind: 'path' }] },
      {
        name: 'shop.token',
        places: [
          { kind: 'query', name: 'token' },
          { kind: 'header', name: 'Authorization' },
        ],
      },
      { name: 'other', places: [{ kind: 'header', name: 'X-Key' }, { kind: 'body' }] },
    ]);
    expect(plan.placesText([{ kind: 'header', name: 'Authorization' }, { kind: 'body' }])).toBe(
      'in the header Authorization and the body',
    );
    expect(plan.placesText([{ kind: 'query', name: 'token' }])).toBe('in the query token');
    expect(
      plan.secretPlaces({ url: 'https://u:{{secret:pw}}@h.dev/', headers: [], body: null }),
    ).toEqual([{ name: 'pw', places: [{ kind: 'user' }] }]);
  });

  it('shows each request in order with its method, its host and its secrets; nothing is sent', async () => {
    allow('r_1', 'http://localhost:8080', []);
    await net.loadHosts();
    const p = await plan.openPlan('r_1', 'requests/orders/total.http', 'page');
    expect(p?.dir).toBe('requests/orders');
    expect(p?.place).toBe('local');
    expect(p?.ready).toBe(3);
    expect(
      p?.items.map((i) => [
        i.title,
        i.method,
        i.origin,
        i.rest,
        i.ask,
        i.secrets.map((x) => `${x.name} ${plan.placesText(x.places)}`),
      ]),
    ).toEqual([
      [
        'Get one order',
        'GET',
        'http://localhost:8080',
        '/orders/1042',
        // The host is known, but not with the secret: Rumi asks first.
        true,
        ['shop.token in the header Authorization'],
      ],
      ['List the open orders', 'GET', 'http://localhost:8080', '/orders?status=open', false, []],
      ['The total of an order', 'GET', 'http://localhost:8080', '/orders/1042/total', false, []],
    ]);
    expect(plan.usePlan.getState().plan).toBe(p);
    expect(fake.calls.some(([n]) => n === 'net.send' || n === 'net.allow')).toBe(false);
    // Cancel: nothing is sent.
    plan.cancelPlan();
    expect(plan.usePlan.getState().plan).toBeNull();
    expect(fake.calls.some(([n]) => n === 'net.send')).toBe(false);
  });

  it('sends the set after a yes, with the place of the plan', async () => {
    allow('r_1', 'http://localhost:8080', ['shop.token']);
    await net.loadHosts();
    await plan.openPlan('r_1', 'requests/orders/total.http', 'room');
    expect(await plan.confirmPlan()).toBe('ran');
    expect(plan.usePlan.getState().plan).toBeNull();
    await vi.waitFor(() => expect(run.setRunOf('r_1', 'requests/orders')?.running).toBe(false));
    expect(fake.calls.filter(([n]) => n === 'net.send').map(([, a]) => a.url)).toEqual([
      'http://localhost:8080/orders/1042',
      'http://localhost:8080/orders?status=open',
      'http://localhost:8080/orders/1042/total',
    ]);
  });

  it('shows the new plan and sends nothing when a request changed after the plan', async () => {
    allow('r_1', 'http://localhost:8080', ['shop.token']);
    await net.loadHosts();
    const first = await plan.openPlan('r_1', 'requests/orders/total.http', 'page');
    // The file now sends the secret to another host.
    fake.files['requests/orders/list.http'] =
      '# List the open orders\nGET https://other.dev/orders\nAuthorization: Bearer {{secret:shop.token}}\n';
    expect(await plan.confirmPlan()).toBe('changed');
    const now = plan.usePlan.getState().plan;
    expect(now?.changed).toBe(true);
    expect(now?.n).not.toBe(first?.n);
    expect(now?.items[1]?.origin).toBe('https://other.dev');
    expect(fake.calls.some(([n]) => n === 'net.send')).toBe(false);
    // A request that changes during the run (after the yes) sends nothing either.
    const expect2 = new Map([
      ['requests/orders/list.http', { origin: 'http://localhost:8080', secrets: [] }],
    ]);
    const r = await run.runSet('r_1', 'requests/orders', ['requests/orders/list.http'], {
      expect: expect2,
    });
    expect(r?.items[0]?.text).toBe('This request changed after the plan. Nothing was sent.');
    expect(fake.calls.some(([n]) => n === 'net.send')).toBe(false);
  });

  it('cannot send a plan with no place picked', async () => {
    delete fake.files['requests/local.values'];
    const p = await plan.openPlan('r_1', 'requests/orders/total.http', 'sheet');
    expect(p?.ready).toBe(0);
    expect(p?.items[0]?.problem).toBe('Pick a place for the values: staging.');
    expect(await plan.confirmPlan()).toBe('none');
    expect(fake.calls.some(([n]) => n === 'net.send')).toBe(false);
  });
});

describe('the hosts that the person allowed', () => {
  it('lists them, ends one (Rumi asks first), and reads them again on an event', async () => {
    allow('r_1', 'http://localhost:8080', []);
    allow('r_1', 'https://api.shop.dev', ['shop.token']);
    await net.loadHosts();
    expect(net.useHosts.getState().hosts?.map((h) => [h.label, h.secrets])).toEqual([
      ['localhost:8080', []],
      ['api.shop.dev', ['shop.token']],
    ]);
    expect(await net.endHost('https://api.shop.dev', 'r_1')).toBe('ended');
    expect(net.useHosts.getState().hosts?.map((h) => h.label)).toEqual(['localhost:8080']);
    // The desktop ends a consent in its Settings: an event of the group "net" reads the hosts again.
    fake.hosts.clear();
    net.startHosts();
    for (const fn of fake.listeners)
      fn({
        event: 'net.changed',
        seq: 1,
        data: { app: 'moss', host: 'http://localhost:8080', action: 'ended' },
      });
    await new Promise((r) => setTimeout(r, 0));
    expect(net.useHosts.getState().hosts).toEqual([]);
    expect(
      fake.calls.some(
        ([n, a]) => n === 'bus.subscribe' && JSON.stringify(a) === '{"topics":["net.*"]}',
      ),
    ).toBe(true);
  });

  it('keeps a host in the list when Rumi revoked nothing', async () => {
    allow('r_1', 'http://localhost:8080', []);
    await net.loadHosts();
    // The consent ended in the Settings of the desktop: Rumi has nothing to revoke.
    fake.hosts.clear();
    expect(await net.endHost('http://localhost:8080', 'r_1')).toBe('kept');
    expect(net.useHosts.getState().hosts).toEqual([]);
  });

  it('names the host and each secret that Rumi asks for before a send', async () => {
    const doc = format.parseRequest(GET_ONE);
    const values = format.parseValues('base = https://api.shop.dev\nid = 1042').values;
    const built = format.buildRequest(doc, values, 'staging');
    if (!built.ok) throw new Error(built.problem);
    await net.loadHosts();
    expect(run.holdText('r_1', built.request, 'api.shop.dev')).toBe(
      'api.shop.dev is a new host · secret: shop.token',
    );
    // A known host that may not use the secret yet: the card names the secret, not a new host.
    allow('r_1', 'https://api.shop.dev', []);
    await net.loadHosts();
    expect(run.holdText('r_1', built.request, 'api.shop.dev')).toBe(
      'api.shop.dev · new secret: shop.token',
    );
    expect(run.holdText('r_1', null, 'api.shop.dev')).toBe('api.shop.dev is a new host');
  });

  it('counts a consent only for its repo: a host of repo A does not open repo B', async () => {
    allow('r_2', 'http://localhost:8080', ['shop.token']);
    await net.loadHosts();
    const built = format.buildRequest(
      format.parseRequest(GET_ONE),
      format.parseValues('base = http://localhost:8080\nid = 1042').values,
      'local',
    );
    if (!built.ok) throw new Error(built.problem);
    expect(run.needsConsent('r_2', built.request)).toBe(false);
    expect(run.needsConsent('r_1', built.request)).toBe(true);
    expect(net.allowedHost('r_1', 'http://localhost:8080')).toBeNull();
    expect(net.hostsOf(net.useHosts.getState().hosts, 'r_1')).toEqual([]);
    expect(net.hostsOf(net.useHosts.getState().hosts, 'r_2')?.map((h) => h.repoName)).toEqual([
      'docs-site',
    ]);
    // A send in repo 1 asks Rumi for repo 1, then sends with the repo.
    const shot = await run.sendRequest('r_1', 'requests/orders/get-one.http');
    expect(shot?.answer.status).toBe(200);
    const asked = fake.calls.filter(([n]) => n === 'net.allow').map(([, a]) => a);
    expect(asked).toEqual([
      { host: 'http://localhost:8080', secrets: ['shop.token'], repoId: 'r_1' },
    ]);
    expect(fake.calls.find(([n]) => n === 'net.send')?.[1].repoId).toBe('r_1');
    expect([...fake.hosts.keys()].sort()).toEqual([
      'r_1 http://localhost:8080',
      'r_2 http://localhost:8080',
    ]);
  });

  it('ends the consent of one repo only (End names the repo)', async () => {
    allow('r_1', 'http://localhost:8080', []);
    allow('r_2', 'http://localhost:8080', []);
    await net.loadHosts();
    expect(await net.endHost('http://localhost:8080', 'r_2')).toBe('ended');
    expect(fake.calls.find(([n]) => n === 'net.revoke')?.[1]).toEqual({
      host: 'http://localhost:8080',
      repoId: 'r_2',
    });
    expect([...fake.hosts.keys()]).toEqual(['r_1 http://localhost:8080']);
    expect(net.useHosts.getState().hosts?.map((h) => `${h.repoId} ${h.host}`)).toEqual([
      'r_1 http://localhost:8080',
    ]);
  });

  it('tells a Rumi from before the consents of each repo in calm words', () => {
    const E = fake.KernelCallError;
    const old = new E('E_INVALID', 'The arguments are not valid.', {
      issues: [{ path: '', message: 'Unrecognized key: "repoId"' }],
    });
    expect(net.problemOf(old).kind).toBe('old');
  });

  it('writes the date of a consent for people', () => {
    const now = Date.parse('2026-10-17T14:30:00');
    expect(net.sinceText('2026-10-02T09:00:00', now)).toBe('Oct 2');
    expect(net.sinceText('2026-10-17T14:20:00', now)).toBe('today, 14:20');
  });
});

describe('the answers that Pulse keeps', () => {
  const stored = (at: number, headers: Array<[string, string]> = []) => ({
    at,
    place: 'local',
    method: 'GET',
    url: 'http://localhost:8080/x',
    host: 'localhost:8080',
    status: 200,
    statusText: 'OK',
    httpVersion: '1.1',
    headers,
    body: '{}',
    bytes: 2,
    truncated: false,
    timings: { lookup: null, connect: 1, secure: null, firstByte: 2, total: 3 },
    checks: [],
  });

  it('never keeps a cookie that the host sets', async () => {
    await answers.keepAnswer(
      'r_1',
      'a.http',
      stored(Date.now(), [
        ['Content-Type', 'application/json'],
        ['Set-Cookie', 'session=abc; HttpOnly'],
        ['set-cookie2', 'old=1'],
      ]),
    );
    const [kept] = await answers.keptAnswers('r_1', 'a.http', 'local');
    expect(kept?.headers).toEqual([['Content-Type', 'application/json']]);
  });

  it('lets answers older than 30 days go away', async () => {
    const now = Date.now();
    const day = 86_400_000;
    const store = answers.memoryStore();
    answers.setAnswerStore(store);
    await store.put(answers.answerKey('r_1', 'a.http', 'local'), [
      stored(now - day),
      stored(now - 31 * day),
    ]);
    await store.put(answers.answerKey('r_1', 'b.http', 'local'), [stored(now - 40 * day)]);
    expect((await answers.keptAnswers('r_1', 'a.http', 'local', now)).length).toBe(1);
    expect(await answers.forgetOldAnswers(now)).toBe(1);
    expect(await store.keys()).toEqual([answers.answerKey('r_1', 'a.http', 'local')]);
  });

  it('forgets the answers of one repo', async () => {
    await answers.keepAnswer('r_1', 'a.http', stored(Date.now()));
    await answers.keepAnswer('r_1', 'b.http', stored(Date.now()));
    await answers.keepAnswer('r_2', 'a.http', stored(Date.now()));
    expect(await answers.forgetAnswers('r_1')).toBe(2);
    expect(await answers.keptAnswers('r_1', 'a.http', 'local')).toEqual([]);
    expect((await answers.keptAnswers('r_2', 'a.http', 'local')).length).toBe(1);
  });
});

describe('the history of a request', () => {
  it('shows the lines that each version changed, and the change that is not committed yet', async () => {
    const history = await import('../src/moss/pulse/history.ts');
    const v1 = '# Get one order\nGET http://localhost:8080/orders/1042\n\n> status == 200\n';
    const v2 = '# Get one order\nGET {{base}}/orders/{{id}}\n\n> status == 200\n';
    const now = '# Get one order\nGET {{base}}/orders/{{id}}\n\n> status == 200\n> time < 300 ms\n';
    const entries = history.historyEntries(
      [
        {
          hash: 'b81e04d',
          author: 'Jon',
          date: '2026-10-09T11:40:00Z',
          subject: 'Take the address from the places',
          path: 'a.http',
          text: v2,
        },
        {
          hash: 'e19d6b2',
          author: 'Jon',
          date: '2026-10-02T09:20:00Z',
          subject: 'Add get-one',
          path: 'a.http',
          text: v1,
        },
      ],
      now,
    );
    expect(entries.map((e) => [e.hash, e.subject])).toEqual([
      [null, 'Not committed yet'],
      ['b81e04d', 'Take the address from the places'],
      ['e19d6b2', 'Add get-one'],
    ]);
    expect(entries[0]?.lines).toEqual([{ sign: '+', text: '> time < 300 ms' }]);
    expect(entries[1]?.lines).toEqual([
      { sign: '-', text: 'GET http://localhost:8080/orders/1042' },
      { sign: '+', text: 'GET {{base}}/orders/{{id}}' },
    ]);
    expect(entries[1]?.touched).toEqual(['GET {{base}}/orders/{{id}}']);
    // A file with nothing to commit has no "Not committed yet".
    expect(
      history.historyEntries(
        [{ hash: 'x', author: 'Jon', date: null as never, subject: 's', path: 'a', text: now }],
        now,
      )[0]?.hash,
    ).toBe('x');
  });
});

describe('the small helpers of Pulse', () => {
  it('ties a check to the line of the answer that it reads', () => {
    expect(checks.lineOfCheck('body.total == 42.80')).toBe('$.total');
    expect(checks.lineOfCheck('body.items[0].sku exists')).toBe('$.items.0.sku');
    expect(checks.lineOfCheck('status == 200')).toBeNull();
  });

  it('finds a request by a few words of its title in the sheet', async () => {
    const { findRequests } = await import('../src/moss/pulse/find.ts');
    const list = Object.entries(shopFiles())
      .filter(([p]) => p.endsWith('.http'))
      .map(([path, text]) => {
        const doc = format.parseRequest(text);
        return { path, title: format.titleOf(doc, path), doc };
      });
    expect(findRequests('get one', list)[0]?.title).toBe('Get one order');
    expect(findRequests('total', list)[0]?.path).toBe('requests/orders/total.http');
    expect(findRequests('', list)).toHaveLength(list.length);
  });

  it('names a new request with a free name', () => {
    expect(format.freeName('requests/orders', new Set())).toBe('requests/orders/new-request.http');
    expect(format.freeName('requests', new Set(['requests/new-request.http']))).toBe(
      'requests/new-request-2.http',
    );
    const doc = format.parseRequest(format.newRequestText('A new request'));
    expect(doc.title).toBe('A new request');
    expect(doc.problems).toEqual([]);
  });
});
