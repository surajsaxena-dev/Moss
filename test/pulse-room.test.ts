/**
 * The pure parts of the room of Pulse: the changes of a request text (a
 * header, the body, the query, a try), the lines of "Changes to write", the
 * way of a send (a request after its scripts, redirects, cookies), the names
 * of a paste, and the tries.
 */
import { describe, expect, it, vi } from 'vitest';

vi.mock('@engine', async () => ({
  Turns: (await import('../src/engine/turns.ts')).Turns,
  kernel: { call: vi.fn(), onEvent: () => () => {}, onState: () => () => {}, state: 'online' },
  KernelCallError: class extends Error {},
  onTaskStop: () => () => {},
}));

const { parseRequest } = await import('../src/moss/pulse/format.ts');
const {
  applyOps,
  changeLines,
  lineOps,
  lineText,
  opsFromTry,
  queryMap,
  queryOps,
  removeCheck,
  setBody,
  setHeader,
  setRequestLine,
  shownLine,
  tidyUrl,
} = await import('../src/moss/pulse/room/edits.ts');
const {
  cookieHeader,
  clearCookies,
  headersForHop,
  keepCookies,
  patchedRequest,
  redirectOf,
  retryable,
  testsAsChecks,
} = await import('../src/moss/pulse/pipeline.ts');
const { fileOfTitle, titleFromPath } = await import('../src/moss/pulse/room/names.ts');
const { collectionsOf, newCollectionPlan } = await import('../src/moss/pulse/collections.ts');
const { keepTry, triesDiff, triesStats } = await import('../src/moss/pulse/tries.ts');

const FILE = [
  '# List payments',
  'GET {{baseUrl}}{{basePath}}/payments?status=succeeded&limit=5',
  'Accept: application/json',
  'Authorization: Bearer {{secret:shop.token}}',
  '',
  '> status == 200',
  '',
].join('\n');

describe('the changes of a request text', () => {
  it('sets, adds and removes a header, and keeps the other lines', () => {
    const a = setHeader(FILE, 'accept', 'text/csv');
    expect(a).toContain('Accept: text/csv');
    const b = setHeader(FILE, 'X-Id', '7');
    expect(parseRequest(b).headers.map((h) => h.name)).toEqual(['Accept', 'Authorization', 'X-Id']);
    const c = setHeader(FILE, 'Accept', null);
    expect(c).not.toContain('Accept:');
    expect(parseRequest(c).checks.map((x) => x.text)).toEqual(['status == 200']);
    expect(setHeader(FILE, 'Nope', null)).toBe(FILE);
  });

  it('sets the body after one empty line, changes it, and removes it', () => {
    const a = setBody(FILE, '{"a":1}');
    expect(parseRequest(a).body).toBe('{"a":1}');
    expect(parseRequest(a).checks.length).toBe(1);
    const b = setBody(a, '{\n  "a": 2\n}');
    expect(parseRequest(b).body).toBe('{\n  "a": 2\n}');
    const c = setBody(b, null);
    expect(parseRequest(c).body).toBeNull();
    expect(c).toBe(FILE);
  });

  it('changes the method and the address, and keeps a line break of Windows', () => {
    expect(setRequestLine(FILE, 'POST', null)).toContain('POST {{baseUrl}}{{basePath}}/payments?');
    const crlf = FILE.replace(/\n/g, '\r\n');
    expect(setRequestLine(crlf, null, '{{baseUrl}}/x')).toContain('GET {{baseUrl}}/x\r\n');
  });

  it('gives a file with no request line its line, above the checks', () => {
    expect(setRequestLine('# New\n\n> status == 200\n', 'POST', '{{baseUrl}}/x')).toBe(
      '# New\n\nPOST {{baseUrl}}/x\n> status == 200\n',
    );
    expect(setRequestLine('# New\nitems\n', null, 'https://a.dev/')).toBe(
      '# New\nGET https://a.dev/\n',
    );
    expect(setRequestLine('# New\n', 'POST', null)).toBe('# New\n');
  });

  it('keeps a typed line over the one of the file, until the file changes', () => {
    const doc = parseRequest(FILE);
    const line = { method: 'POST', url: ' {{ baseUrl }}/a b?q=1 ', was: lineText(doc) };
    expect(tidyUrl(line.url)).toBe('{{baseUrl}}/a%20b?q=1');
    expect(shownLine(doc, line)).toEqual({ method: 'POST', url: line.url });
    const text = applyOps(FILE, lineOps(doc, line));
    expect(text).toContain('POST {{baseUrl}}/a%20b?q=1\nAccept: application/json');
    // The same line, an empty address and a file that changed: nothing to do.
    expect(lineOps(doc, { method: 'GET', url: doc.url ?? '', was: lineText(doc) })).toEqual([]);
    expect(lineOps(doc, { method: 'GET', url: '  ', was: lineText(doc) })).toEqual([]);
    expect(lineOps(parseRequest(text), line)).toEqual([]);
    expect(shownLine(parseRequest(text), line).url).toBe('{{baseUrl}}/a%20b?q=1');
  });

  it('applies the changes of a query and removes a check', () => {
    const t = applyOps(FILE, [
      ...queryOps('?limit=10&page=2'),
      { kind: 'query', name: 'status', value: null },
    ]);
    expect(parseRequest(t).url).toBe('{{baseUrl}}{{basePath}}/payments?limit=10&page=2');
    expect(queryMap('https://x.dev/a?b=1&c=two%20words&b=3')).toEqual(
      new Map([
        ['b', '1'],
        ['c', 'two words'],
      ]),
    );
    expect(parseRequest(removeCheck(FILE, 'status == 200')).checks).toEqual([]);
  });

  it('turns a try into the changes of the file, and refuses a try to another path', () => {
    const now = {
      method: 'GET',
      url: 'https://api.shop.dev/v2/payments?status=succeeded&limit=5',
      headers: [['Accept', 'application/json']] as Array<[string, string]>,
      body: null,
    };
    const t = { ...now, url: 'https://api.shop.dev/v2/payments?limit=100&expand=customer' };
    const ops = opsFromTry(now, t);
    expect(ops).toEqual([
      { kind: 'query', name: 'limit', value: '100' },
      { kind: 'query', name: 'expand', value: 'customer' },
      { kind: 'query', name: 'status', value: null },
    ]);
    expect(parseRequest(applyOps(FILE, ops ?? [])).url).toBe(
      '{{baseUrl}}{{basePath}}/payments?limit=100&expand=customer',
    );
    expect(opsFromTry(now, { ...now, url: 'https://api.shop.dev/v2/refunds' })).toBeNull();
    // Rumi sets Host and Content-Length: a try never writes them back.
    expect(opsFromTry(now, { ...now, headers: [...now.headers, ['Content-Length', '0']] })).toEqual(
      [],
    );
  });

  it('shows the lines of a change with one line around it', () => {
    const lines = changeLines(FILE, setHeader(FILE, 'Accept', 'text/csv'));
    expect(lines).toEqual([
      ['=', 'GET {{baseUrl}}{{basePath}}/payments?status=succeeded&limit=5'],
      ['-', 'Accept: application/json'],
      ['+', 'Accept: text/csv'],
      ['=', 'Authorization: Bearer {{secret:shop.token}}'],
    ]);
  });
});

describe('the way of a send', () => {
  const built = {
    method: 'GET',
    url: 'https://api.shop.dev/v2/payments',
    headers: [['Accept', 'application/json']] as Array<[string, string]>,
    body: null,
    origin: 'https://api.shop.dev',
    host: 'api.shop.dev',
    secrets: [],
  };

  it('checks the request after a pre-request script, and reads its new host and secrets', () => {
    const r = patchedRequest(built, {
      method: 'post',
      url: 'https://pay.shop.dev/v3/payments',
      headers: [
        ['Accept', 'application/json'],
        ['Authorization', 'Bearer {{secret:pay.token}}'],
        ['X-Signature', '{{sign:0}}'],
      ],
      body: '{"a":1}',
    });
    expect(r).toMatchObject({
      ok: true,
      request: {
        method: 'POST',
        origin: 'https://pay.shop.dev',
        host: 'pay.shop.dev',
        secrets: ['pay.token'],
      },
    });
    expect(patchedRequest(built, { ...built, method: 'GET ME' })).toMatchObject({ ok: false });
    expect(patchedRequest(built, { ...built, url: 'ftp://x' })).toMatchObject({ ok: false });
    expect(patchedRequest(built, { ...built, url: 'https://u:p@x.dev' })).toMatchObject({
      ok: false,
    });
    expect(patchedRequest(built, { ...built, headers: [['Bad Name', 'x']] })).toMatchObject({
      ok: false,
    });
    expect(patchedRequest(built, { ...built, headers: [['X', 'a\r\nB: c']] })).toMatchObject({
      ok: false,
    });
  });

  it('follows a redirect as a browser does, and drops what another host must not get', () => {
    const answer = (status: number, location?: string) =>
      ({ status, headers: location ? [['Location', location]] : [] }) as never;
    expect(redirectOf(answer(302, '/next'), 'https://a.dev/x', 'GET')).toEqual({
      url: 'https://a.dev/next',
      method: 'GET',
      keepBody: true,
    });
    expect(redirectOf(answer(303, 'https://b.dev/y'), 'https://a.dev/x', 'POST')).toMatchObject({
      method: 'GET',
      keepBody: false,
    });
    expect(redirectOf(answer(307, '/z'), 'https://a.dev/x', 'POST')).toMatchObject({
      method: 'POST',
      keepBody: true,
    });
    expect(redirectOf(answer(302), 'https://a.dev/x', 'GET')).toBeNull();
    expect(redirectOf(answer(200, '/z'), 'https://a.dev/x', 'GET')).toBeNull();
    expect(redirectOf(answer(302, 'javascript:alert(1)'), 'https://a.dev/x', 'GET')).toBeNull();
    const headers: Array<[string, string]> = [
      ['Accept', '*/*'],
      ['Authorization', 'Bearer {{secret:a}}'],
      ['Cookie', 'sid=1'],
      ['X-Key', '{{secret:k}}'],
      ['X-Signature', '{{sign:0}}'],
      ['Content-Type', 'application/json'],
    ];
    expect(headersForHop(headers, false, true).map(([n]) => n)).toEqual(['Accept', 'Content-Type']);
    expect(headersForHop(headers, true, false).map(([n]) => n)).toEqual([
      'Accept',
      'Authorization',
      'Cookie',
      'X-Key',
      'X-Signature',
    ]);
  });

  it('keeps the cookies of a place for a host, in memory, and forgets them', () => {
    keepCookies('r1', 'local', 'https://a.dev', [
      ['Set-Cookie', 'sid=abc; Path=/; HttpOnly'],
      ['set-cookie', 'theme=dark'],
    ]);
    expect(cookieHeader('r1', 'local', 'https://a.dev')).toBe('sid=abc; theme=dark');
    expect(cookieHeader('r1', 'staging', 'https://a.dev')).toBeNull();
    keepCookies('r1', 'local', 'https://a.dev', [['Set-Cookie', 'sid=; Max-Age=0']]);
    expect(cookieHeader('r1', 'local', 'https://a.dev')).toBe('theme=dark');
    expect(clearCookies('r1')).toBe(1);
    expect(cookieHeader('r1', 'local', 'https://a.dev')).toBeNull();
  });

  it('sends again only after a network error, and shows the tests of the scripts as checks', () => {
    expect(retryable('E_NET')).toBe(true);
    expect(retryable('E_TIMEOUT')).toBe(true);
    for (const code of ['E_DENIED', 'E_INVALID', 'E_CONFIRM_DENIED', 'E_LIMIT'])
      expect(retryable(code)).toBe(false);
    expect(
      testsAsChecks({
        values: {},
        tests: [
          { name: 'status is 201', ok: true, ms: 0 },
          { name: 'fast', ok: false, message: 'expected 120 to be below 100', ms: 0 },
        ],
        logs: [],
        saves: [],
        signs: [],
        ms: 1,
      }),
    ).toEqual([
      { line: 0, text: 'status is 201', ok: true, got: 'passed', want: null, problem: null },
      {
        line: 0,
        text: 'fast',
        ok: false,
        got: 'expected 120 to be below 100',
        want: null,
        problem: null,
      },
    ]);
  });
});

describe('the names of a paste', () => {
  it('names a request from its method and its path', () => {
    expect(titleFromPath('POST', 'https://api.shop.dev/v2/payment-links')).toBe(
      'Create payment link',
    );
    expect(titleFromPath('GET', 'https://api.shop.dev/v2/payments?limit=5')).toBe('List payments');
    expect(titleFromPath('GET', 'https://api.shop.dev/items/42')).toBe('Get item');
    expect(titleFromPath('DELETE', 'https://api.shop.dev/categories/pay_9f2c41aa')).toBe(
      'Delete category',
    );
    expect(titleFromPath('GET', '{{baseUrl}}/orders')).toBe('List orders');
    expect(fileOfTitle('Create payment link')).toBe('create-payment-link.http');
    expect(fileOfTitle('!!!')).toBe('request.http');
  });
});

describe('the tries', () => {
  const base = {
    at: 0,
    place: 'local',
    method: 'GET',
    url: 'https://a.dev/payments?limit=10&expand=customer',
    headers: [['Accept', 'application/json']] as Array<[string, string]>,
    body: null,
    status: 200,
    ms: 120,
    bytes: 10,
    passed: 1,
    of: 1,
  };

  it('pins the first try, keeps the pin, and drops old tries', () => {
    const now = 40 * 86_400_000;
    let list = keepTry([], { ...base, id: 'a', at: 0 }, now);
    expect(list[0]?.pin).toBe(true);
    list = keepTry(list, { ...base, id: 'b', at: 1 }, now);
    list = keepTry(list, { ...base, id: 'c', at: now - 1000 }, now);
    // "b" is older than 30 days; the pinned original stays.
    expect(list.map((t) => t.id)).toEqual(['a', 'c']);
  });

  it('says what a try changed since the original', () => {
    const t = { ...base, id: 't', url: 'https://a.dev/payments?limit=500' };
    expect(triesDiff({ ...base, id: 'o' }, t)).toEqual(['limit 10 → 500', '− expand']);
    const post = { ...base, id: 'p', method: 'POST', body: '{"amount":0}' };
    expect(triesDiff({ ...base, id: 'o', body: '{"amount":4200}' }, post)).toEqual([
      'POST',
      'amount 4200 → 0',
    ]);
  });

  it('gives the stats of the last sends', () => {
    const list = [120, 80, 200, 0].map((ms, i) => ({
      ...base,
      id: `t${i}`,
      ms,
      status: ms ? 200 : 0,
    }));
    const s = triesStats(list);
    expect(s.n).toBe(3);
    expect(s.times).toEqual([120, 80, 200]);
    expect(s.p50).toBe(120);
  });
});

describe('a new collection', () => {
  const paths = [
    'api/get-item.http',
    'api/list-items.http',
    'api/sign.pre.js',
    'api/local.values',
    'api/old/legacy.http',
    'shop/collection.pulse',
    'shop/v1/version.pulse',
    'shop/v1/a.http',
  ];

  it('turns a loose set into a collection: its requests and scripts move into v1, its places stay', () => {
    const plan = newCollectionPlan(
      { dir: 'api/', name: ' Shop  API ', version: 'v1', basePath: '/v1', move: true },
      paths,
    );
    expect(plan.writes).toEqual([
      { path: 'api/collection.pulse', text: 'name = Shop API\n' },
      { path: 'api/v1/version.pulse', text: 'status = current\nbasePath = /v1\n' },
    ]);
    expect(plan.moves).toEqual([
      { from: 'api/get-item.http', to: 'api/v1/get-item.http' },
      { from: 'api/list-items.http', to: 'api/v1/list-items.http' },
      { from: 'api/sign.pre.js', to: 'api/v1/sign.pre.js' },
    ]);
    // The result reads as a collection with its first version.
    const after = [
      ...paths.filter((p) => !plan.moves.some((m) => m.from === p)),
      ...plan.moves.map((m) => m.to),
      ...plan.writes.map((w) => w.path),
    ];
    const texts = new Map(plan.writes.map((w) => [w.path, w.text]));
    const { collections } = collectionsOf(after, texts);
    const api = collections.find((c) => c.dir === 'api');
    expect(api?.name).toBe('Shop API');
    expect(api?.versions.map((v) => [v.name, v.status, v.basePath, v.requests.length])).toEqual([
      ['v1', 'current', '/v1', 2],
    ]);
  });

  it('makes an empty collection, and refuses a bad name, a folder in a collection and a collection twice', () => {
    expect(
      newCollectionPlan(
        { dir: 'requests/pay', name: 'Pay', version: 'v1', basePath: '', move: false },
        paths,
      ),
    ).toEqual({
      writes: [
        { path: 'requests/pay/collection.pulse', text: 'name = Pay\n' },
        { path: 'requests/pay/v1/version.pulse', text: 'status = current\n' },
      ],
      moves: [],
    });
    const bad = (input: Partial<Parameters<typeof newCollectionPlan>[0]>) => () =>
      newCollectionPlan(
        { dir: 'x', name: 'X', version: 'v1', basePath: '/v1', move: false, ...input },
        paths,
      );
    expect(bad({ name: ' ' })).toThrow('Write a name');
    expect(bad({ dir: '../out' })).toThrow('Write a folder');
    expect(bad({ version: '../v1' })).toThrow('letters, digits');
    expect(bad({ basePath: 'v1' })).toThrow('starts with "/"');
    expect(bad({ dir: 'shop' })).toThrow('a collection already');
    expect(bad({ dir: 'shop/v1/more' })).toThrow('inside the collection shop');
  });
});
