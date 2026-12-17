/**
 * A pasted curl command in Pulse (src/moss/pulse/curl.ts): the words of bash
 * and of cmd, the flags of curl and the notes for the ones that Pulse leaves
 * out, the secrets of a paste and their move to the vault, the values of a
 * place in the address, and the writers (curl, fetch, Python, a .http file).
 */
import { describe, expect, it } from 'vitest';
import {
  type CurlRequest,
  type CurlResult,
  curlToHttp,
  fromRoot,
  movesAfter,
  type PlainRequest,
  parseCurl,
  prefixOfHost,
  type SecretMove,
  secretText,
  suggestSecretName,
  toCurl,
  toFetch,
  tokenize,
  toPython,
  useVault,
  withBody,
  withPlace,
  withSecret,
} from '../src/moss/pulse/curl.ts';
import { buildRequest, parseRequest } from '../src/moss/pulse/format.ts';

/** The request of a paste that Pulse reads. */
function read(text: string): Extract<CurlResult, { ok: true }> {
  const r = parseCurl(text);
  if (!r.ok) throw new Error(r.problem);
  return r;
}

const CHROME_BASH = `curl 'https://api.payments.dev/v1/payment_links?limit=3' \\
  -H 'accept: application/json' \\
  -H 'accept-language: en-US,en;q=0.9' \\
  -H 'authorization: Bearer sk_test_51Habc' \\
  -H 'content-type: application/json' \\
  -b '_ga=GA1.1.1; session_id=s3cr3t-value; theme=dark' \\
  -H 'origin: https://dashboard.payments.dev' \\
  -H 'priority: u=1, i' \\
  -H 'sec-ch-ua: "Chromium";v="131", "Not_A Brand";v="24"' \\
  -H 'x-csrf-token: f00dcafe' \\
  --data-raw $'{"name":"it\\'s tea","note":"caf\\u00e9 \\u0021"}'`;

const CHROME_CMD = [
  'curl ^"https://api.payments.dev/v1/items?limit=3^&sort=desc^" ^',
  '  -H ^"accept: application/json^" ^',
  '  -H ^"authorization: Bearer abc123def^" ^',
  '  -H ^"content-type: application/json^" ^',
  '  --data-raw ^"^{^\\^"name^\\^":^\\^"Green tea^\\^",^\\^"pct^\\^":^\\^"100^%^\\^",^\\^"off^\\^":^\\^"50^%^off^\\^",^\\^"path^\\^":^\\^"C:^\\^\\^\\^\\x^\\^"^}^"',
].join('\r\n');

const FIREFOX = `curl 'https://shop.example.dev/api/cart' -X POST -H 'User-Agent: Mozilla/5.0 (Macintosh; rv:131.0)' -H 'Accept: application/json' -H 'Accept-Encoding: gzip, deflate, br, zstd' -H 'Content-Type: application/json' -H 'Origin: https://shop.example.dev' -H 'Connection: keep-alive' -H 'Cookie: sid=9a8b7c6d5e; lang=en' --data-raw '{"sku":"TEA-114","qty":2}'`;

const DOCS = `curl --location 'https://api.payments.dev/v1/payment-links' \\
--header 'Content-Type: application/json' \\
--header 'X-Api-Key: pk_9f8e7d6c5b' \\
--data '{
    "amount": 1000,
    "currency": "eur"
}'`;

describe('the words of a command line', () => {
  it('reads the quotes of bash', () => {
    expect(tokenize(`curl 'it'\\''s' "say \\"hi\\" \\$HOME \\\\ \\n" 'a'"b"c ''`)).toEqual([
      'curl',
      "it's",
      'say "hi" $HOME \\ \\n',
      'abc',
      '',
    ]);
    expect(tokenize(`$'line\\nnext\\t\\x41\\u00e9\\U0001F375 \\'q\\' \\\\'`)).toEqual([
      "line\nnext\tAé🍵 'q' \\",
    ]);
    // \\x bytes are UTF-8.
    expect(tokenize(`$'caf\\xc3\\xa9'`)).toEqual(['café']);
    // A backslash at the end of a line joins the lines, with \\n or \\r\\n.
    expect(tokenize('curl \\\n  -s \\\r\n  https://a.dev')).toEqual([
      'curl',
      '-s',
      'https://a.dev',
    ]);
    expect(tokenize('a\\ b')).toEqual(['a b']);
  });

  it('ignores a prompt, and stops at a pipe, a list or a redirect', () => {
    expect(tokenize('$ curl https://a.dev/x')).toEqual(['curl', 'https://a.dev/x']);
    expect(tokenize("curl 'https://a.dev/x' | jq .")).toEqual(['curl', 'https://a.dev/x']);
    expect(tokenize('curl https://a.dev/x && echo done')).toEqual(['curl', 'https://a.dev/x']);
    expect(tokenize('curl https://a.dev/x > out.json')).toEqual(['curl', 'https://a.dev/x']);
    // In a word, & is text: an address with no quotes keeps its query.
    expect(tokenize('curl https://a.dev/x?a=1&b=2')).toEqual(['curl', 'https://a.dev/x?a=1&b=2']);
    expect(tokenize("curl -H '|' https://a.dev # a note")).toEqual([
      'curl',
      '-H',
      '|',
      'https://a.dev',
    ]);
  });

  it('reads the cmd form of browsers: ^ at the end of a line, ^", ^\\^" and ^%', () => {
    const words = tokenize(CHROME_CMD);
    expect(words.slice(0, 2)).toEqual([
      'curl',
      'https://api.payments.dev/v1/items?limit=3&sort=desc',
    ]);
    expect(words.at(-1)).toBe('{"name":"Green tea","pct":"100%","off":"50%off","path":"C:\\\\x"}');
    // ^ before two line breaks is a line break of the text.
    expect(tokenize('curl --data-raw ^"a^\n\nb^" ^"https://a.dev^"')).toEqual([
      'curl',
      '--data-raw',
      'a\nb',
      'https://a.dev',
    ]);
  });
});

describe('a pasted curl command', () => {
  it('reads a copy of a browser for bash', () => {
    const { request, notes } = read(CHROME_BASH);
    expect(request.method).toBe('POST');
    expect(request.url).toBe('https://api.payments.dev/v1/payment_links?limit=3');
    expect(request.headers).toContainEqual(['authorization', 'Bearer sk_test_51Habc']);
    expect(request.headers).toContainEqual([
      'Cookie',
      '_ga=GA1.1.1; session_id=s3cr3t-value; theme=dark',
    ]);
    expect(request.headers).toContainEqual([
      'sec-ch-ua',
      '"Chromium";v="131", "Not_A Brand";v="24"',
    ]);
    expect(request.headers).toHaveLength(9);
    expect(request.body).toBe('{"name":"it\'s tea","note":"café !"}');
    expect(request.bodyKind).toBe('json');
    expect(request.settings).toEqual({});
    expect(notes).toEqual([]);
  });

  it('reads a copy of a browser for cmd', () => {
    const { request, secrets } = read(CHROME_CMD);
    expect(request).toEqual({
      method: 'POST',
      url: 'https://api.payments.dev/v1/items?limit=3&sort=desc',
      headers: [
        ['accept', 'application/json'],
        ['authorization', 'Bearer abc123def'],
        ['content-type', 'application/json'],
      ],
      body: '{"name":"Green tea","pct":"100%","off":"50%off","path":"C:\\\\x"}',
      bodyKind: 'json',
      settings: {},
    });
    expect(secrets.map((s) => [s.name, s.value])).toEqual([['authorization', 'abc123def']]);
  });

  it('reads a copy of another browser, on one line', () => {
    const { request, notes } = read(`${FIREFOX} --compressed`);
    expect(request.method).toBe('POST');
    expect(request.url).toBe('https://shop.example.dev/api/cart');
    expect(request.headers.map(([n]) => n)).toEqual([
      'User-Agent',
      'Accept',
      'Accept-Encoding',
      'Content-Type',
      'Origin',
      'Connection',
      'Cookie',
    ]);
    expect(request.body).toBe('{"sku":"TEA-114","qty":2}');
    expect(notes).toEqual([]);
  });

  it('reads a paste of the docs: --location, --header, --data on lines of their own', () => {
    const { request, secrets } = read(DOCS);
    expect(request.method).toBe('POST');
    expect(request.settings).toEqual({ followRedirects: true });
    expect(request.headers).toEqual([
      ['Content-Type', 'application/json'],
      ['X-Api-Key', 'pk_9f8e7d6c5b'],
    ]);
    expect(request.body).toBe('{\n    "amount": 1000,\n    "currency": "eur"\n}');
    expect(request.bodyKind).toBe('json');
    expect(secrets).toEqual([
      { where: 'header', name: 'X-Api-Key', value: 'pk_9f8e7d6c5b', suggest: 'payments.api-key' },
    ]);
  });

  it('reads the method, the address and the short flags in each form', () => {
    expect(read('https://a.dev/x').request.method).toBe('GET');
    expect(read('curl -XDELETE https://a.dev/x/1').request.method).toBe('DELETE');
    expect(read('curl --request patch https://a.dev/x/1 -d a=1').request.method).toBe('PATCH');
    expect(read('curl -I https://a.dev/').request.method).toBe('HEAD');
    expect(read('curl -sSL --max-time 2.5 https://a.dev/').request.settings).toEqual({
      followRedirects: true,
      timeoutMs: 2500,
    });
    expect(read("curl -H'X-A: 1' -d'b=2' https://a.dev/").request).toMatchObject({
      method: 'POST',
      headers: [['X-A', '1']],
      body: 'b=2',
      bodyKind: 'form',
    });
    expect(
      read('curl --url https://a.dev/x -A pulse/1 -e https://from.dev/').request,
    ).toMatchObject({
      url: 'https://a.dev/x',
      headers: [
        ['User-Agent', 'pulse/1'],
        ['Referer', 'https://from.dev/'],
      ],
    });
    expect(read('curl api.shop.dev/orders').request.url).toBe('http://api.shop.dev/orders');
    expect(read("curl '{{base}}/orders'").request.url).toBe('{{base}}/orders');
    // "Name;" sends an empty header; "Name:" sends none.
    expect(read("curl -H 'X-Empty;' -H 'Accept:' https://a.dev/").request.headers).toEqual([
      ['X-Empty', ''],
    ]);
  });

  it('joins the data with & and reads -G, --data-urlencode and --json', () => {
    expect(read("curl https://a.dev/ -d a=1 --data 'b=2' --data-raw '@c'").request.body).toBe(
      'a=1&b=2&@c',
    );
    const g = read('curl -G https://a.dev/search?x=1 -d q=green+tea -d limit=5').request;
    expect(g).toMatchObject({
      method: 'GET',
      url: 'https://a.dev/search?x=1&q=green+tea&limit=5',
      body: null,
      bodyKind: 'none',
    });
    expect(read('curl -G https://a.dev/s#top -d q=1').request.url).toBe('https://a.dev/s?q=1#top');
    const u = read(
      "curl https://a.dev/f --data-urlencode 'q=green tea & cups!' --data-urlencode '=a b' --data-urlencode 'plain (text)' --data-urlencode 'name@notes.txt'",
    );
    expect(u.request.body).toBe('q=green%20tea%20%26%20cups%21&a%20b&plain%20%28text%29');
    expect(u.notes).toEqual([
      {
        flag: '--data-urlencode',
        text: 'Pulse sends a file as the whole body or as a part of a form. Write its text here.',
      },
    ]);
    const j = read(`curl --json '{"a":1}' https://a.dev/`).request;
    expect(j).toMatchObject({
      method: 'POST',
      body: '{"a":1}',
      bodyKind: 'json',
      headers: [
        ['Content-Type', 'application/json'],
        ['Accept', 'application/json'],
      ],
    });
    // A header of the paste wins.
    expect(read(`curl --json '[1]' -H 'Accept: text/csv' https://a.dev/`).request.headers).toEqual([
      ['Accept', 'text/csv'],
      ['Content-Type', 'application/json'],
    ]);
  });

  it('keeps the path of a file that is the body, and notes the files that it cannot send', () => {
    const r = read('curl https://a.dev/ -d @./body.json -H @headers.txt -b cookies.txt');
    expect(r.request).toMatchObject({
      method: 'POST',
      body: '< body.json',
      bodyKind: 'file',
      headers: [['Content-Type', 'application/json']],
    });
    expect(r.notes).toEqual([
      { flag: '-H', text: 'Pulse cannot read a file of headers. Write each header with -H.' },
      {
        flag: '-b',
        text: 'Pulse cannot read a cookie file. Write the cookies in a Cookie header.',
      },
    ]);
    const bin = read('curl https://a.dev/ --data-binary "@$HOME/My Files/a.bin"').request;
    expect(bin.body).toBe('< ~/My Files/a.bin');
    expect(bin.headers).toEqual([['Content-Type', 'application/x-www-form-urlencoded']]);
    expect(read('curl --json @/tmp/a.json https://a.dev/').request).toMatchObject({
      body: '< /tmp/a.json',
      headers: [
        ['Content-Type', 'application/json'],
        ['Accept', 'application/json'],
      ],
    });
    // -T sends a PUT, and a folder gets the name of the file.
    const put = read('curl -T "out/a b.zip" https://a.dev/files/?x=1').request;
    expect(put).toMatchObject({ method: 'PUT', body: '< out/a b.zip', headers: [] });
    expect(put.url).toBe('https://a.dev/files/a%20b.zip?x=1');
    // A file next to a text is no body that Pulse can send: it says so.
    const two = read('curl https://a.dev/ -d a=1 -d @more.txt');
    expect(two.request.body).toBe('a=1');
    expect(two.notes).toEqual([
      {
        flag: '-d',
        text: 'Pulse sends a file as the whole body or as a part of a form. Write its text here.',
      },
    ]);
    expect(read('curl https://a.dev/ -d @-').request.body).toBe('');
  });

  it('writes the file of a body from the folder of the request, and back from the root', () => {
    const r = read('curl https://a.dev/ --data-binary @data/a.json').request;
    const text = curlToHttp(r, { title: 'File', path: 'requests/shop/file.http' });
    expect(text).toBe(
      '# File\nPOST https://a.dev/\nContent-Type: application/json\n\n< ../../data/a.json\n',
    );
    const doc = parseRequest(text);
    expect(doc.problems).toEqual([]);
    const plain = { method: 'POST', url: 'https://a.dev/', headers: [], body: doc.body };
    expect(toCurl(fromRoot('requests/shop/file.http', plain))).toBe(
      "curl 'https://a.dev/' \\\n  --data-binary '@data/a.json'",
    );
    const home = { ...plain, body: '< ~/a "b".json' };
    expect(toCurl(home)).toBe(
      'curl \'https://a.dev/\' \\\n  --data-binary "@$HOME/a \\"b\\".json"',
    );
    expect(read(toCurl(home)).request.body).toBe(home.body);
    expect(toFetch(home)).toContain('await openAsBlob(process.env.HOME + "/a \\"b\\".json")');
    expect(toPython(home)).toContain('open(os.path.expanduser("~/a \\"b\\".json"), "rb")');
  });

  it('reads -u as a Basic Authorization, and its password as a secret', () => {
    const r = read('curl -u ada:pa55word https://api.payments.dev/me');
    expect(r.request.headers).toEqual([['Authorization', 'Basic YWRhOnBhNTV3b3Jk']]);
    expect(r.secrets).toEqual([
      { where: 'user', name: 'password', value: 'YWRhOnBhNTV3b3Jk', suggest: 'payments.password' },
    ]);
    expect(read('curl -u zoë:pässword https://a.dev/').request.headers[0]?.[1]).toBe(
      'Basic em/Dqzpww6Rzc3dvcmQ=',
    );
    const bare = read('curl -u ada https://a.dev/');
    expect(bare.request.headers).toEqual([['Authorization', 'Basic YWRhOg==']]);
    expect(bare.notes).toEqual([
      { flag: '-u', text: 'The flag -u has no password. Add it to the Authorization header.' },
    ]);
    // An Authorization header of the paste wins over -u, as in curl.
    expect(
      read("curl -u ada:pw -H 'Authorization: Bearer t0ken42' https://a.dev/").request.headers,
    ).toEqual([['Authorization', 'Bearer t0ken42']]);
    expect(read('curl --oauth2-bearer t0ken42 https://a.dev/').request.headers).toEqual([
      ['Authorization', 'Bearer t0ken42'],
    ]);
  });

  it('reads -F as the parts of a multipart body, with files and their types', () => {
    const r = read(
      `curl -F 'title=Spring sale' -F 'logo=@./images/logo.png;type=image/png' -F 'doc=@"my;file.pdf"' -F 'note=hi;type=text/plain' --form-string 'raw=@not-a-file' -F 'text=<notes.txt' https://a.dev/upload`,
    );
    expect(r.request).toEqual({
      method: 'POST',
      url: 'https://a.dev/upload',
      headers: [['Content-Type', 'multipart/form-data']],
      body: null,
      bodyKind: 'multipart',
      parts: [
        { name: 'title', value: 'Spring sale' },
        { name: 'logo', file: 'images/logo.png', type: 'image/png' },
        { name: 'doc', file: 'my;file.pdf' },
        { name: 'note', value: 'hi', type: 'text/plain' },
        { name: 'raw', value: '@not-a-file' },
        { name: 'text', value: '' },
      ],
      settings: {},
    });
    expect(r.notes).toEqual([
      {
        flag: '-F',
        text: 'Pulse sends a file as the whole body or as a part of a form. Write its text here.',
      },
    ]);
  });

  it('reads a multipart body that a browser copied as text', () => {
    const body =
      '------WebKitFormBoundaryAbc\r\nContent-Disposition: form-data; name="title"\r\n\r\nSpring sale\r\n------WebKitFormBoundaryAbc\r\nContent-Disposition: form-data; name="logo"; filename="logo.png"\r\nContent-Type: image/png\r\n\r\n\r\n------WebKitFormBoundaryAbc--\r\n';
    const r = read(
      `curl 'https://a.dev/up' -H 'content-type: multipart/form-data; boundary=----WebKitFormBoundaryAbc' --data-raw $'${body.replace(/\r/g, '\\r').replace(/\n/g, '\\n')}'`,
    );
    expect(r.request).toMatchObject({
      method: 'POST',
      headers: [['content-type', 'multipart/form-data']],
      body: null,
      bodyKind: 'multipart',
      parts: [
        { name: 'title', value: 'Spring sale' },
        { name: 'logo', file: 'logo.png', type: 'image/png' },
      ],
    });
    expect(r.notes).toEqual([
      {
        flag: '--data-raw',
        text: 'The paste has no file for the part logo. Write the path of logo.png in the body.',
      },
    ]);
  });

  it('notes the flags that Pulse leaves out, and leaves out the quiet ones with no note', () => {
    const r = read(
      'curl -k -v -s -S -i --compressed --http1.1 --http2 --proxy http://p.dev:8080 -o out.json --tcp-nodelay -q https://a.dev/',
    );
    expect(r.request.url).toBe('https://a.dev/');
    expect(r.notes).toEqual([
      {
        flag: '-k',
        text: 'The flag --insecure was left out. Pulse always checks the certificate of a server.',
      },
      { flag: '--proxy', text: 'The flag --proxy was left out.' },
      { flag: '-o', text: 'The flag -o was left out.' },
      { flag: '--tcp-nodelay', text: 'The flag --tcp-nodelay was left out.' },
      { flag: '-q', text: 'The flag -q was left out.' },
    ]);
    expect(read('curl --insecure https://a.dev/').notes[0]?.flag).toBe('--insecure');
    expect(read('curl https://a.dev/ https://b.dev/').notes).toEqual([
      { flag: '--url', text: 'Pulse keeps the first address. It left out https://b.dev/.' },
    ]);
    expect(read('curl https://a.dev/ -H').notes).toEqual([
      { flag: '-H', text: 'The flag -H has no value.' },
    ]);
  });

  it('says what stops a paste', () => {
    expect(parseCurl('')).toEqual({
      ok: false,
      problem: 'Paste a curl command, for example curl https://example.com/',
    });
    expect(parseCurl("curl 'https://a.dev/ -H x")).toEqual({
      ok: false,
      problem: 'A quote in the command is not closed. Paste the whole command.',
    });
    expect(parseCurl('curl -H "Accept: */*"')).toEqual({
      ok: false,
      problem: 'The command has no address. Write the URL after curl.',
    });
    expect(parseCurl('wget https://a.dev/')).toEqual({
      ok: false,
      problem: 'Pulse reads curl commands. Start the paste with curl.',
    });
  });
});

describe('the secrets of a paste', () => {
  it('finds each kind: Authorization, keys and tokens, session cookies, the query', () => {
    const { secrets } = read(
      `curl 'https://api.payments.dev/v1/x?limit=3&access_token=at_77aa&sig=s1gn4ture&key=AIzaSy00' \\
        -H 'Authorization: Token tk_live_1234' \\
        -H 'X-Auth-Token: xat_5678' \\
        -H 'apikey: ak_9999' \\
        -H 'X-Session-Id: sess_abcd' \\
        -H 'X-Request-Id: 42abc' \\
        -H 'Cookie: _ga=GA1; connect.sid=s%3Aabc; remember_me=r3m; XSRF-TOKEN=x5rf; theme=dark'`,
    );
    expect(secrets.map((s) => [s.where, s.name, s.value, s.suggest])).toEqual([
      ['header', 'Authorization', 'tk_live_1234', 'payments.token'],
      ['header', 'X-Auth-Token', 'xat_5678', 'payments.auth-token'],
      ['header', 'apikey', 'ak_9999', 'payments.api-key'],
      ['header', 'X-Session-Id', 'sess_abcd', 'payments.session-id'],
      ['cookie', 'connect.sid', 's%3Aabc', 'payments.session'],
      ['cookie', 'remember_me', 'r3m', 'payments.remember-me'],
      ['query', 'access_token', 'at_77aa', 'payments.access-token'],
      ['query', 'sig', 's1gn4ture', 'payments.signature'],
      ['query', 'key', 'AIzaSy00', 'payments.api-key-2'],
    ]);
  });

  it('takes the value of an Authorization without its scheme, and a value with none as it is', () => {
    const of = (v: string) =>
      read(`curl -H 'Authorization: ${v}' https://a.dev/`).secrets[0]?.value;
    expect(of('Bearer eyJhbGciOi.x.y')).toBe('eyJhbGciOi.x.y');
    expect(of('Basic YWRhOnB3')).toBe('YWRhOnB3');
    expect(of('raw-key-123')).toBe('raw-key-123');
  });

  it('leaves the values that are names already, and the tokens of forms', () => {
    const { secrets } = read(
      `curl 'https://a.dev/x?token={{token}}&api_key=$API_KEY' -H 'Authorization: Bearer {{secret:a.token}}' -H 'X-Api-Key: <YOUR_KEY>' -H 'X-CSRF-Token: c5rf' -b 'session={{secret:a.session}}'`,
    );
    expect(secrets).toEqual([]);
  });

  it('suggests names that the vault can hold', () => {
    expect(suggestSecretName('header', 'Authorization', 'payments')).toBe('payments.token');
    expect(suggestSecretName('cookie', 'session_id', 'payments')).toBe('payments.session');
    expect(suggestSecretName('header', 'X-Api-Key', 'payments')).toBe('payments.api-key');
    expect(suggestSecretName('query', 'access_token')).toBe('access-token');
    expect(suggestSecretName('user', 'password', 'Payments API')).toBe('payments-api.password');
    expect(suggestSecretName('header', '__Weird__Name!!', '--')).toBe('weird-name');
    const long = suggestSecretName('header', `x-${'k'.repeat(80)}`, 'p'.repeat(40));
    expect(long.length).toBeLessThanOrEqual(64);
    for (const name of [long, suggestSecretName('cookie', '___', '')])
      expect(name).toMatch(/^[a-z0-9][a-z0-9._-]{0,63}$/);
    expect(prefixOfHost('https://api.payments.dev/v1')).toBe('payments');
    expect(prefixOfHost('https://shop.co.uk/')).toBe('shop');
    expect(prefixOfHost('http://localhost:8080/')).toBe('');
    expect(prefixOfHost('http://127.0.0.1/')).toBe('');
  });

  it('moves the values to the vault, and keeps the scheme, the other cookies and the query', () => {
    const r = read(
      `curl 'https://api.payments.dev/v1/x?limit=3&api_key=pk_1&b=2' -H 'authorization: Bearer sk_test_1' -b 'a=1; session_id=s3cr3t; theme=dark' -u ada:pw`,
    );
    const moved = useVault(
      r.request,
      r.secrets.map((secret) => ({ secret, name: secret.suggest })),
    );
    expect(moved.url).toBe(
      'https://api.payments.dev/v1/x?limit=3&api_key={{secret:payments.api-key}}&b=2',
    );
    expect(moved.headers).toEqual([
      ['authorization', 'Bearer {{secret:payments.token}}'],
      ['Cookie', 'a=1; session_id={{secret:payments.session}}; theme=dark'],
    ]);
    // The paste is as it was.
    expect(r.request.headers[0]).toEqual(['authorization', 'Bearer sk_test_1']);
    const basic = read('curl -u ada:pa55word https://a.dev/');
    const [secret] = basic.secrets;
    if (!secret) throw new Error('no secret');
    expect(useVault(basic.request, [{ secret, name: 'a.basic' }]).headers).toEqual([
      ['Authorization', 'Basic {{secret:a.basic}}'],
    ]);
    // A name that the vault cannot hold changes nothing.
    expect(useVault(basic.request, [{ secret, name: 'Not A Name' }]).headers).toEqual(
      basic.request.headers,
    );
  });
});

describe('a paste that you change', () => {
  const paste = read(
    `curl 'https://api.payments.dev/v1/x?api_key=pk_1abc&b=2' -H 'authorization: Bearer sk_test_1' -H 'x-id: 7' --data '{"a":1}'`,
  );
  const start: SecretMove[] = paste.secrets.map((secret) => ({
    secret,
    name: secret.suggest,
    keep: true,
    stored: false,
  }));
  const known = new Map(start.map((m) => [m.name, m.secret.value]));
  const names = (moves: SecretMove[]) => moves.map((m) => m.name);

  it('keeps the name and the state of each secret that is still there', () => {
    const mine = start.map((m) => ({ ...m, name: `my.${m.secret.where}`, stored: true }));
    const next = { ...paste.request, method: 'PUT', url: `${paste.request.url}&c=3` };
    expect(movesAfter(next, mine)).toEqual(mine);
    // A secret that you took out goes, and the other one stays as it was.
    const bare = { ...paste.request, url: 'https://api.payments.dev/v1/x' };
    expect(names(movesAfter(bare, mine))).toEqual(['my.header']);
  });

  it('gives a new value the name of the old one, or the next name when the vault has the old one', () => {
    const [token] = start;
    if (!token) throw new Error('no secret');
    const next = withSecret(paste.request, token.secret, 'sk_test_$&2');
    expect(next.headers[0]).toEqual(['authorization', 'Bearer sk_test_$&2']);
    expect(movesAfter(next, start)[0]).toMatchObject({ name: 'payments.token', stored: false });
    const stored = start.map((m) => ({ ...m, stored: true }));
    expect(movesAfter(next, stored)[0]).toMatchObject({ name: 'payments.token-2', stored: false });
    expect(movesAfter(next, stored)[0]?.secret.value).toBe('sk_test_$&2');
  });

  it('keeps a value secret under another name of its header or of its parameter', () => {
    const next: CurlRequest = {
      ...paste.request,
      url: 'https://api.payments.dev/v1/x?plain=pk_1abc&b=2',
      headers: [
        ['x-other', 'Bearer sk_test_1'],
        ['x-id', '7'],
      ],
    };
    const moves = movesAfter(next, start, known);
    expect(names(moves).sort()).toEqual(['payments.api-key', 'payments.token']);
    const file = curlToHttp(useVault(next, moves), { title: 'X' });
    expect(file).not.toContain('sk_test_1');
    expect(file).not.toContain('pk_1abc');
  });

  it('finds a secret that you type, and never gives one name to two values', () => {
    const next: CurlRequest = {
      ...paste.request,
      headers: [...paste.request.headers, ['x-auth-token', 'another-one-9']],
    };
    const all = movesAfter(next, start, known);
    expect(all.length).toBe(3);
    expect(new Set(names(all)).size).toBe(3);
  });

  it('reads the new value of a secret as its token, and the kind of a new body', () => {
    const basic = read('curl -u ada:old https://a.dev/').secrets[0];
    const token = paste.secrets.find((s) => s.where === 'header');
    if (!basic || !token) throw new Error('no secret');
    expect(secretText(token, ' Bearer abc.def ')).toBe('abc.def');
    expect(secretText(basic, 'ada:new')).toBe(btoa('ada:new'));
    const none = { ...paste.request, headers: [] as Array<[string, string]> };
    expect(withBody(none, '{"a":2}').bodyKind).toBe('json');
    expect(withBody(none, 'a=1').bodyKind).toBe('text');
    expect(withBody(none, '')).toMatchObject({ body: null, bodyKind: 'none' });
  });
});

describe('the values of a place in the address', () => {
  const place = { baseUrl: 'https://api.payments.dev', basePath: '/v1' };
  it('puts {{baseUrl}} and {{basePath}} in the place of their text', () => {
    expect(withPlace('https://api.payments.dev/v1/payment-links?x=1', place)).toBe(
      '{{baseUrl}}{{basePath}}/payment-links?x=1',
    );
    expect(withPlace('https://api.payments.dev/v2/payment-links', place)).toBe(
      '{{baseUrl}}/v2/payment-links',
    );
    expect(withPlace('https://api.payments.dev/v10/x', place)).toBe('{{baseUrl}}/v10/x');
    expect(withPlace('https://API.payments.dev:443/v1', place)).toBe('{{baseUrl}}{{basePath}}');
    expect(withPlace('https://api.payments.dev/x', { baseUrl: 'https://api.payments.dev/' })).toBe(
      '{{baseUrl}}/x',
    );
    expect(
      withPlace('https://api.payments.dev/v1/x', { baseUrl: place.baseUrl, basePath: 'v1/' }),
    ).toBe('{{baseUrl}}{{basePath}}/x');
  });

  it('gives null for another host', () => {
    expect(withPlace('https://evil.dev/v1/x', place)).toBeNull();
    expect(withPlace('http://api.payments.dev/v1/x', place)).toBeNull();
    expect(withPlace('https://api.payments.dev:8443/v1/x', place)).toBeNull();
    expect(withPlace('{{base}}/x', place)).toBeNull();
  });
});

describe('the writers', () => {
  const req: PlainRequest = {
    method: 'POST',
    url: '{{baseUrl}}/orders/{{id}}?token={{secret:shop.qt}}',
    headers: [
      ['Content-Type', 'application/json'],
      ['Authorization', 'Bearer {{secret:shop.token}}'],
    ],
    body: `{"note": "it's {{name}}"}`,
  };

  it('writes curl for bash, one flag per line, with the names as they are', () => {
    expect(toCurl(req)).toBe(
      [
        "curl '{{baseUrl}}/orders/{{id}}?token={{secret:shop.qt}}'",
        "-H 'Content-Type: application/json'",
        "-H 'Authorization: Bearer {{secret:shop.token}}'",
        `--data-raw '{"note": "it'\\''s {{name}}"}'`,
      ].join(' \\\n  '),
    );
    expect(toCurl({ method: 'GET', url: 'https://a.dev/', headers: [], body: null })).toBe(
      "curl 'https://a.dev/'",
    );
    expect(toCurl({ method: 'DELETE', url: 'https://a.dev/1', headers: [], body: null })).toBe(
      "curl 'https://a.dev/1' \\\n  -X DELETE",
    );
    expect(toCurl({ method: 'HEAD', url: 'https://a.dev/', headers: [], body: null })).toBe(
      "curl 'https://a.dev/' \\\n  -I",
    );
    expect(
      toCurl({
        method: 'POST',
        url: 'https://a.dev/up',
        headers: [['Content-Type', 'multipart/form-data']],
        body: null,
        parts: [
          { name: 'title', value: 'Spring' },
          { name: 'logo', file: './logo.png', type: 'image/png' },
          { name: 'raw', value: '@text' },
        ],
      }),
    ).toBe(
      "curl 'https://a.dev/up' \\\n  -F 'title=Spring' \\\n  -F 'logo=@./logo.png;type=image/png' \\\n  --form-string 'raw=@text'",
    );
  });

  it('writes fetch and Python, with the names as they are', () => {
    expect(toFetch(req)).toBe(
      [
        'const response = await fetch("{{baseUrl}}/orders/{{id}}?token={{secret:shop.qt}}", {',
        '  method: "POST",',
        '  headers: {',
        '    "Content-Type": "application/json",',
        '    "Authorization": "Bearer {{secret:shop.token}}",',
        '  },',
        `  body: "{\\"note\\": \\"it's {{name}}\\"}",`,
        '});',
      ].join('\n'),
    );
    expect(toFetch({ method: 'GET', url: 'https://a.dev/', headers: [], body: null })).toBe(
      'const response = await fetch("https://a.dev/");',
    );
    expect(toPython(req)).toBe(
      [
        'import requests',
        '',
        'response = requests.post(',
        '    "{{baseUrl}}/orders/{{id}}?token={{secret:shop.qt}}",',
        '    headers={',
        '        "Content-Type": "application/json",',
        '        "Authorization": "Bearer {{secret:shop.token}}",',
        '    },',
        `    data="{\\"note\\": \\"it's {{name}}\\"}",`,
        ')',
      ].join('\n'),
    );
    expect(toPython({ method: 'PURGE', url: 'https://a.dev/', headers: [], body: 'é' })).toBe(
      'import requests\n\nresponse = requests.request(\n    "PURGE",\n    "https://a.dev/",\n    data="é",\n)',
    );
    expect(toPython({ method: 'GET', url: 'https://a.dev/', headers: [], body: '日本' })).toContain(
      'data="日本".encode()',
    );
    const form: PlainRequest = {
      method: 'POST',
      url: 'https://a.dev/up',
      headers: [['Content-Type', 'multipart/form-data']],
      body: null,
      parts: [
        { name: 'title', value: 'Spring' },
        { name: 'logo', file: './images/logo.png', type: 'image/png' },
      ],
    };
    expect(toPython(form)).toContain(
      'files={\n        "logo": ("logo.png", open("./images/logo.png", "rb"), "image/png"),\n    },',
    );
    expect(toPython(form)).not.toContain('multipart');
    expect(toFetch(form)).toContain(
      'form.append("logo", await openAsBlob("./images/logo.png", { type: "image/png" }), "logo.png");',
    );
  });

  it('reads back what it writes: the same method, address, headers and body', () => {
    const cases: PlainRequest[] = [
      req,
      { method: 'GET', url: 'https://a.dev/x?a=1&b=2', headers: [['Accept', '*/*']], body: null },
      {
        method: 'PUT',
        url: 'https://a.dev/x',
        headers: [
          ['Content-Type', 'text/plain'],
          ['X-Empty', ''],
        ],
        body: 'line 1\nit\'s line 2 \\ $HOME `x` "q"\n\ttab',
      },
      { method: 'DELETE', url: 'https://a.dev/x/1', headers: [], body: null },
      { method: 'HEAD', url: 'https://a.dev/', headers: [], body: null },
      {
        method: 'GET',
        url: 'https://a.dev/',
        headers: [['Content-Type', 'application/json']],
        body: '{}',
      },
      {
        method: 'POST',
        url: 'https://a.dev/',
        headers: [['Content-Type', 'text/plain']],
        body: '',
      },
      {
        method: 'PATCH',
        url: 'https://a.dev/@me',
        headers: [['Content-Type', 'text/plain']],
        body: '@file',
      },
    ];
    for (const c of cases) {
      const { request } = read(toCurl(c));
      expect({
        method: request.method,
        url: request.url,
        headers: request.headers,
        body: request.body,
      }).toEqual({
        method: c.method,
        url: c.url,
        headers: c.headers,
        body: c.body,
      });
    }
  });
});

describe('a new request file from a paste', () => {
  it('writes the title, the settings, the scripts, the request, the headers and the body', () => {
    const r = read(`${DOCS} --max-time 10`);
    const moved = useVault(
      r.request,
      r.secrets.map((secret) => ({ secret, name: secret.suggest })),
    );
    const text = curlToHttp(moved, {
      title: 'Create a payment link',
      url:
        withPlace(moved.url, { baseUrl: 'https://api.payments.dev', basePath: '/v1' }) ?? undefined,
      pre: "request.variables.set('n', 1);",
      post: '  ',
      settings: { retry: 1 },
    });
    expect(text).toBe(
      [
        '# Create a payment link',
        '# @timeout 10 s',
        '# @retry 1',
        '< {%',
        "request.variables.set('n', 1);",
        '%}',
        'POST {{baseUrl}}{{basePath}}/payment-links',
        'Content-Type: application/json',
        'X-Api-Key: {{secret:payments.api-key}}',
        '',
        '{',
        '    "amount": 1000,',
        '    "currency": "eur"',
        '}',
        '',
      ].join('\n'),
    );
    const doc = parseRequest(text);
    expect(doc.problems).toEqual([]);
    expect(doc.settings).toEqual({ timeoutMs: 10_000, retry: 1 });
    expect(doc.pre?.kind).toBe('inline');
    expect(doc.post).toBeNull();
  });

  it('says the Content-Type that curl sends with none, and writes a multipart body', () => {
    const form = curlToHttp(read('curl https://a.dev/ -d a=1').request, { title: 'Form' });
    expect(form).toBe(
      '# Form\nPOST https://a.dev/\nContent-Type: application/x-www-form-urlencoded\n\na=1\n',
    );
    expect(curlToHttp(read(`curl https://a.dev/ -d '{"a":1}'`).request, { title: 'J' })).toContain(
      'Content-Type: application/json\n\n{"a":1}\n',
    );
    const parts = read(
      "curl -F 'title=Spring sale' -F 'logo=@./images/logo.png;type=image/png' https://a.dev/up",
    ).request;
    const text = curlToHttp(parts, { title: 'Upload', post: 'client.log(response.status);' });
    expect(text).toBe(
      [
        '# Upload',
        'POST https://a.dev/up',
        'Content-Type: multipart/form-data',
        '',
        'title = Spring sale',
        'logo < ./images/logo.png; type=image/png',
        '',
        '> {%',
        'client.log(response.status);',
        '%}',
        '',
      ].join('\n'),
    );
    const doc = parseRequest(text);
    expect(doc.problems).toEqual([]);
    expect(doc.parts?.map((p) => p.name)).toEqual(['title', 'logo']);
    const built = buildRequest(doc, new Map(), null);
    expect(built.ok && built.request.parts).toEqual([
      { name: 'title', value: 'Spring sale' },
      { name: 'logo', file: './images/logo.png', type: 'image/png' },
    ]);
  });

  it('keeps a timeout of the paste within what a file can say', () => {
    const r: CurlRequest = {
      ...read('curl https://a.dev/').request,
      settings: { timeoutMs: 300_000 },
    };
    expect(curlToHttp(r, { title: 'Slow' })).toBe('# Slow\n# @timeout 120 s\nGET https://a.dev/\n');
  });
});
