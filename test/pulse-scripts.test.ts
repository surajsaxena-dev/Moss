/**
 * The parts of a request file beyond the request (src/moss/pulse/format.ts):
 * the settings above the request line, the scripts before and after, a
 * multipart body, the problems of each, and the writers that change a file
 * line by line. The forms of the files from before read as they did.
 */
import { describe, expect, it } from 'vitest';
import {
  addChecks,
  bodyFileOf,
  buildRequest,
  fileFrom,
  multipartParts,
  parseRequest,
  parseValues,
  pathFrom,
  sentFile,
  setQueryParam,
  setScript,
  setSetting,
  settingsLines,
  withQueryParam,
} from '../src/moss/pulse/format.ts';

const GET_ONE = `# Get one order
GET {{base}}/orders/{{id}}
Accept: application/json
Authorization: Bearer {{secret:shop.token}}

> status == 200
> body.id == {{id}}
> time < 500 ms
`;

const DRAFT = `# Start a draft order\nPOST {{base}}/orders/drafts\nContent-Type: application/json\n\n{ "customer": 311 }\n\n> status == 201\n> body.status == "draft"\n`;

const FULL = `# Create a payment link
# @timeout 10 s
# @redirects off
# @cookies off
# @retry 1
# @encode off
< {%
request.variables.set('id', crypto.randomUUID());
%}
POST {{base}}/payment-links
Content-Type: multipart/form-data

title = Spring sale
logo < ./images/logo.png; type=image/png

> status == 201
> {%
client.global.set('link', response.body.id);
%}
> body.id exists
`;

const problems = (text: string) => parseRequest(text).problems.map((p) => p.text);

describe('the settings and the scripts of a request', () => {
  it('reads the settings, both scripts and a multipart body', () => {
    const doc = parseRequest(FULL);
    expect(doc.problems).toEqual([]);
    expect(doc.title).toBe('Create a payment link');
    expect(doc.titleLine).toBe(1);
    expect(doc.settings).toEqual({
      timeoutMs: 10_000,
      redirects: 0,
      cookies: false,
      retry: 1,
      encode: false,
    });
    expect(doc.settingLines).toEqual([2, 3, 4, 5, 6]);
    expect(doc.pre).toEqual({
      kind: 'inline',
      code: "request.variables.set('id', crypto.randomUUID());",
      lines: [7, 9],
    });
    expect(doc.method).toBe('POST');
    expect(doc.requestLine).toBe(10);
    expect(doc.headers).toEqual([{ name: 'Content-Type', value: 'multipart/form-data', line: 11 }]);
    expect(doc.bodyLines).toEqual([13, 14]);
    expect(doc.parts).toEqual([
      { name: 'title', value: 'Spring sale', line: 13 },
      { name: 'logo', file: './images/logo.png', type: 'image/png', line: 14 },
    ]);
    // The lines of the block are not checks: the checks stand before and after it.
    expect(doc.checks).toEqual([
      { text: 'status == 201', line: 16 },
      { text: 'body.id exists', line: 20 },
    ]);
    expect(doc.post).toEqual({
      kind: 'inline',
      code: "client.global.set('link', response.body.id);",
      lines: [17, 19],
    });
    expect(doc.answerAt).toBe(16);
  });

  it('reads a link to a script file, and a block on one line', () => {
    const doc = parseRequest(
      '# Sign\n< ./scripts/sign.pre.js\nGET https://a.dev/x\n\n> ../shared/after.js\n> status == 200\n',
    );
    expect(doc.problems).toEqual([]);
    expect(doc.pre).toEqual({ kind: 'file', path: './scripts/sign.pre.js', line: 2 });
    expect(doc.post).toEqual({ kind: 'file', path: '../shared/after.js', line: 5 });
    expect(doc.checks).toEqual([{ text: 'status == 200', line: 6 }]);
    const one = parseRequest('< {% request.x(1) %}\nGET https://a.dev/\n\n> {% client.y() %}\n');
    expect(one.pre).toEqual({ kind: 'inline', code: 'request.x(1)', lines: [1, 1] });
    expect(one.post).toEqual({ kind: 'inline', code: 'client.y()', lines: [4, 4] });
    expect(one.checks).toEqual([]);
    // With no check, the answer opens after the last line, as before.
    expect(one.answerAt).toBe(5);
    // Code on the lines of "{%" and "%}" counts, and the lines of a block keep their indent.
    const wide = parseRequest(
      'GET https://a.dev/\n\n> {% const a = 1;\n  if (a) client.log(a);\nclient.done() %}\n',
    );
    expect(wide.post).toEqual({
      kind: 'inline',
      code: 'const a = 1;\n  if (a) client.log(a);\nclient.done()',
      lines: [3, 5],
    });
  });

  it('keeps the lines of a block out of the headers, the body and the checks', () => {
    const doc = parseRequest(
      '< {%\n# not a title\nGET https://evil.dev/\n> status == 500\n%}\n# The title\nGET https://a.dev/\n\n> {%\nNot: a header\n> body.x exists\n%}\n',
    );
    expect(doc.problems).toEqual([]);
    expect(doc.title).toBe('The title');
    expect(doc.url).toBe('https://a.dev/');
    expect(doc.requestLine).toBe(7);
    expect(doc.headers).toEqual([]);
    expect(doc.checks).toEqual([]);
    expect(doc.pre?.kind === 'inline' && doc.pre.code).toBe(
      '# not a title\nGET https://evil.dev/\n> status == 500',
    );
  });

  it('says what is wrong with a setting, in plain words', () => {
    const at = (line: string) => problems(`# T\n${line}\nGET https://a.dev/\n`);
    expect(at('# @timeout 10')).toEqual([
      'Line 2: write the timeout as 10 s or 500 ms, up to 120 s.',
    ]);
    expect(at('# @timeout 121 s')).toHaveLength(1);
    expect(parseRequest('# @timeout 1500 ms\nGET https://a.dev/\n').settings).toEqual({
      timeoutMs: 1500,
    });
    expect(parseRequest('# @timeout 2.5s\nGET https://a.dev/\n').settings.timeoutMs).toBe(2500);
    expect(at('# @redirects many')).toEqual([
      'Line 2: write @redirects as a number from 0 to 20, or off.',
    ]);
    expect(at('# @redirects 21')).toHaveLength(1);
    expect(at('# @retry 4')).toEqual(['Line 2: write @retry as a number from 0 to 3.']);
    expect(at('# @cookies no')).toEqual(['Line 2: write @cookies on or @cookies off.']);
    expect(at('# @encode')).toEqual(['Line 2: write @encode on or @encode off.']);
    // A typo is a problem; a note with an "@" is a note.
    expect(at('# @timout 10 s')).toEqual([
      'Line 2: Pulse knows these settings: @timeout, @redirects, @cookies, @retry, @encode, @token.',
    ]);
    expect(at('# @redirect 5')).toHaveLength(1);
    expect(at('# @todo ask the team')).toEqual([]);
    expect(parseRequest('# @mentions of a user\nGET https://a.dev/\n').title).toBe(
      '@mentions of a user',
    );
    // Twice: the first wins.
    const twice = parseRequest('# @retry 1\n# @retry 2\nGET https://a.dev/\n');
    expect(twice.problems.map((p) => p.text)).toEqual(['Line 2: @retry is already set on line 1.']);
    expect(twice.settings.retry).toBe(1);
    expect(twice.settingLines).toEqual([1, 2]);
    // Below the request line a setting does nothing: the file says where it goes.
    expect(
      problems('GET https://a.dev/\n# @timeout 5 s\nAccept: */*\n\n> status == 200\n# @retry 1\n'),
    ).toEqual([
      'Line 2: put @timeout above the request line.',
      'Line 6: put @retry above the request line.',
    ]);
    // A setting is never the title.
    expect(parseRequest('# @timeout 5 s\nGET https://a.dev/\n').title).toBeNull();
  });

  it('reads @token: the login request and the body path of its token', () => {
    const doc = parseRequest(
      '# Me\n# @token ./login.http body.access_token\nGET {{base}}/me\nAuthorization: Bearer {{token}}\n',
      'api/users/me.http',
    );
    expect(doc.problems).toEqual([]);
    expect(doc.settings).toEqual({ token: { path: './login.http', from: 'body.access_token' } });
    expect(doc.settingLines).toEqual([2]);
    for (const from of ['body', 'body.data.token', 'body.items[0].x', 'body[1].t'])
      expect(
        parseRequest(`# @token ../auth/login.http ${from}\nGET https://a.dev/\n`).settings.token,
      ).toEqual({
        path: '../auth/login.http',
        from,
      });
    expect(pathFrom('api/users/me.http', './login.http')).toBe('api/users/login.http');
    expect(pathFrom('api/users/me.http', '../../auth/./login.http')).toBe('auth/login.http');
    expect(pathFrom('me.http', '../login.http')).toBeNull();
    // The way back: a file of the repo, as the request names it.
    expect(fileFrom('api/users/me.http', 'api/users/a.json')).toBe('./a.json');
    expect(fileFrom('api/users/me.http', 'api/data/a.json')).toBe('../data/a.json');
    expect(fileFrom('me.http', 'data/a.json')).toBe('./data/a.json');
    expect(fileFrom('api/users/me.http', '~/a.json')).toBe('~/a.json');
    expect(sentFile('api/users/me.http', '../data/a.json')).toBe('api/data/a.json');
    expect(sentFile('api/users/me.http', '~/a.json')).toBe('~/a.json');
    expect(bodyFileOf('< ./a b.json\n')).toBe('./a b.json');
    for (const text of ['<xml/>', '< a\nb', '{"a":1}', null]) expect(bodyFileOf(text)).toBeNull();
  });

  it('says what is wrong with @token', () => {
    const at = (value: string, path?: string) =>
      parseRequest(`# @token ${value}\nGET https://a.dev/\n`, path).problems.map((p) => p.text);
    expect(at('./login.http')).toEqual([
      'Line 1: write @token as the login request and a body path, for example @token ./login.http body.access_token.',
    ]);
    expect(at('./login.http body.a extra')).toHaveLength(1);
    expect(at('login.http body.a')).toEqual([
      'Line 1: write the login request of @token as ./login.http or ../login.http.',
    ]);
    expect(at('/abs/login.http body.a')).toHaveLength(1);
    expect(at('./login.js body.a')).toHaveLength(1);
    expect(at('./me.http body.a', 'api/me.http')).toEqual([
      'Line 1: @token names this request. Name the login request.',
    ]);
    expect(at('../api/me.http body.a', 'api/me.http')).toHaveLength(1);
    // Without the path of the file, the same line reads well.
    expect(at('./me.http body.a')).toEqual([]);
    expect(at('../../login.http body.a', 'api/me.http')).toEqual([
      'Line 1: the login request of @token is outside the repo.',
    ]);
    expect(at('./login.http body.items[*].token')).toEqual([
      'Line 1: a token is one value: write body.items[0].token, not [*].',
    ]);
    for (const from of ['access_token', 'body.', 'body..a', 'header.x', 'body.a b'])
      expect(at(`./login.http ${from}`).length).toBeGreaterThan(0);
    expect(at('./login.http access_token')).toEqual([
      'Line 1: write the body path of @token as body or body.access_token.',
    ]);
    expect(at('./login.http body.a').length).toBe(0);
    // A typo of the name is a problem too.
    expect(
      parseRequest('# @tokn ./login.http body.a\nGET https://a.dev/\n').problems.map((p) => p.text),
    ).toEqual([
      'Line 1: Pulse knows these settings: @timeout, @redirects, @cookies, @retry, @encode, @token.',
    ]);
  });

  it('says what is wrong with a script', () => {
    // A block with no end takes the rest of the file: one problem, not two.
    expect(problems('# T\n< {%\nconst a = 1;\nGET https://a.dev/\n')).toEqual([
      'Line 2: close the script with %}.',
    ]);
    expect(problems('GET https://a.dev/\n\n> status == 200\n> {%\nclient.log(1)\n')).toEqual([
      'Line 4: close the script with %}.',
    ]);
    expect(problems('< ./a.js\n< ./b.js\nGET https://a.dev/\n')).toEqual([
      'Line 2: a request runs one script before it.',
    ]);
    expect(problems('GET https://a.dev/\n\n> ./a.js\n> {% b() %}\n')).toEqual([
      'Line 4: a request runs one script after it.',
    ]);
    expect(problems('< sign.js\nGET https://a.dev/\n')).toEqual([
      'Line 1: write a script as < {% … %} or < ./file.js.',
    ]);
  });

  it('says what is wrong with a part of a multipart body', () => {
    const doc = parseRequest(
      'POST https://a.dev/up\nContent-Type: multipart/form-data; boundary=x\n\n# a note\nok = 1\n\njust text\n',
    );
    expect(doc.parts).toEqual([{ name: 'ok', value: '1', line: 5 }]);
    expect(doc.problems.map((p) => p.text)).toEqual([
      'Line 7: write a part as name = value or name < ./file.',
    ]);
    // Another body is no multipart body.
    expect(parseRequest(DRAFT).parts).toBeNull();
    expect(parseRequest('POST https://a.dev/\nContent-Type: multipart/form-data\n').parts).toEqual(
      [],
    );
  });

  it('reads the files from before as it did: each check form and the place of the answer', () => {
    const draft = parseRequest(DRAFT);
    expect(draft).toEqual({
      title: 'Start a draft order',
      titleLine: 1,
      method: 'POST',
      url: '{{base}}/orders/drafts',
      requestLine: 2,
      headers: [{ name: 'Content-Type', value: 'application/json', line: 3 }],
      body: '{ "customer": 311 }',
      bodyLines: [5, 5],
      checks: [
        { text: 'status == 201', line: 7 },
        { text: 'body.status == "draft"', line: 8 },
      ],
      problems: [],
      answerAt: 7,
      lines: 8,
      settings: {},
      settingLines: [],
      pre: null,
      post: null,
      parts: null,
    });
    const one = parseRequest(GET_ONE);
    expect(one.checks.map((c) => c.text)).toEqual([
      'status == 200',
      'body.id == {{id}}',
      'time < 500 ms',
    ]);
    expect(one.answerAt).toBe(6);
    const forms = parseRequest(
      '# Each form\n# a note\nGET https://a.dev/x\n# a comment\nAccept: */*\n\n> status in 200..299\n\n# between\n> body.items[0].sku exists\n> header.content-type == application/json\n',
    );
    expect(forms.problems).toEqual([]);
    expect(forms.checks.map((c) => c.line)).toEqual([7, 10, 11]);
    expect(forms.answerAt).toBe(7);
    expect(parseRequest('GET https://a.dev/x\n').answerAt).toBe(2);
    expect(parseRequest('GET https://a.dev/\nnot a header\n').problems[0]).toEqual({
      line: 2,
      text: 'Line 2 is not a header. Write a header as Name: value.',
    });
    expect(parseRequest('GET https://a.dev/\n\nbody\n> ok\nplain\n').problems[0]?.text).toBe(
      'Line 5: after the checks, each line starts with >.',
    );
  });

  it('builds a multipart request: the parts with the values of the place, no text body', () => {
    const doc = parseRequest(
      'POST {{base}}/up\nContent-Type: multipart/form-data\n\ntitle = {{title}}\nkey = {{secret:shop.key}}\nlogo < ./{{dir}}/logo.png; type=image/png\n',
    );
    const values = parseValues('base = https://a.dev\ntitle = Spring\ndir = img').values;
    const built = buildRequest(doc, values, 'local');
    expect(built).toEqual({
      ok: true,
      request: {
        method: 'POST',
        url: 'https://a.dev/up',
        headers: [['Content-Type', 'multipart/form-data']],
        body: null,
        parts: [
          { name: 'title', value: 'Spring' },
          { name: 'key', value: '{{secret:shop.key}}' },
          { name: 'logo', file: './img/logo.png', type: 'image/png' },
        ],
        origin: 'https://a.dev',
        host: 'a.dev',
        secrets: ['shop.key'],
      },
    });
    expect(multipartParts(doc)).toEqual([
      { name: 'title', value: '{{title}}', line: 4 },
      { name: 'key', value: '{{secret:shop.key}}', line: 5 },
      { name: 'logo', file: './{{dir}}/logo.png', type: 'image/png', line: 6 },
    ]);
    expect(multipartParts(parseRequest(GET_ONE))).toEqual([]);
    // A value of a part that is missing stops the request too.
    expect(buildRequest(doc, new Map([['base', 'https://a.dev']]), 'local')).toEqual({
      ok: false,
      problem: 'No value for title in local.values',
    });
    // Another body stays text, with no parts.
    const draft = buildRequest(parseRequest(DRAFT), new Map([['base', 'https://a.dev']]), 'local');
    expect(draft.ok && draft.request.body).toBe('{ "customer": 311 }');
    expect(draft.ok && 'parts' in draft.request).toBe(false);
  });
});

describe('the writers of a request file', () => {
  it('puts a script before the request, changes it and removes it', () => {
    const pre = setScript(GET_ONE, 'pre', 'request.sign();\n');
    expect(pre).toBe(GET_ONE.replace('GET {{base}}', '< {%\nrequest.sign();\n%}\nGET {{base}}'));
    expect(parseRequest(pre).pre).toEqual({
      kind: 'inline',
      code: 'request.sign();',
      lines: [2, 4],
    });
    const changed = setScript(pre, 'pre', 'const a = 1;\nrequest.sign(a);');
    expect(changed).toBe(
      GET_ONE.replace('GET {{base}}', '< {%\nconst a = 1;\nrequest.sign(a);\n%}\nGET {{base}}'),
    );
    expect(setScript(changed, 'pre', null)).toBe(GET_ONE);
    expect(setScript(changed, 'pre', '  \n ')).toBe(GET_ONE);
    // A removal with no block changes nothing.
    expect(setScript(GET_ONE, 'pre', null)).toBe(GET_ONE);
    // An empty line around the block goes with it.
    const spaced = '# T\n\n< {%\na()\n%}\n\nGET https://a.dev/\n';
    expect(setScript(spaced, 'pre', null)).toBe('# T\n\nGET https://a.dev/\n');
  });

  it('puts a script after the answer: after the last check, or after the body', () => {
    const post = setScript(GET_ONE, 'post', "client.global.set('id', response.body.id);");
    expect(post).toBe(`${GET_ONE}\n> {%\nclient.global.set('id', response.body.id);\n%}\n`);
    const doc = parseRequest(post);
    expect(doc.checks).toHaveLength(3);
    expect(doc.post?.kind).toBe('inline');
    expect(doc.answerAt).toBe(6);
    expect(setScript(post, 'post', null)).toBe(GET_ONE);
    const noChecks = 'POST https://a.dev/\nContent-Type: application/json\n\n{"a": 1}\n';
    expect(setScript(noChecks, 'post', 'client.log(1)')).toBe(
      `${noChecks}\n> {%\nclient.log(1)\n%}\n`,
    );
    // A link to a file gives way to a block; a removal keeps the link.
    const linked = 'GET https://a.dev/\n\n> ./after.js\n> status == 200\n';
    expect(setScript(linked, 'post', 'b()')).toBe(
      'GET https://a.dev/\n\n> {%\nb()\n%}\n> status == 200\n',
    );
    expect(setScript(linked, 'post', null)).toBe(linked);
  });

  it('keeps the line breaks of a file: \\r\\n stays, and so does a missing last break', () => {
    const crlf = '# T\r\nGET https://a.dev/\r\n\r\n> status == 200';
    expect(setScript(crlf, 'pre', 'a()')).toBe(
      '# T\r\n< {%\r\na()\r\n%}\r\nGET https://a.dev/\r\n\r\n> status == 200',
    );
    expect(setScript(crlf, 'post', 'b()')).toBe(`${crlf}\r\n\r\n> {%\r\nb()\r\n%}`);
    expect(setScript(setScript(crlf, 'post', 'b()'), 'post', null)).toBe(crlf);
    expect(addChecks(crlf, ['time < 300 ms'])).toBe(`${crlf}\r\n> time < 300 ms`);
  });

  it('sets, changes and removes a setting, after the title', () => {
    const one = setSetting(GET_ONE, 'timeout', '10 s');
    expect(one).toBe(GET_ONE.replace('# Get one order\n', '# Get one order\n# @timeout 10 s\n'));
    expect(parseRequest(one).settings).toEqual({ timeoutMs: 10_000 });
    const two = setSetting(one, '@redirects', 'off');
    expect(two).toBe(
      GET_ONE.replace('# Get one order\n', '# Get one order\n# @timeout 10 s\n# @redirects off\n'),
    );
    expect(setSetting(two, 'timeout', '500 ms')).toBe(two.replace('10 s', '500 ms'));
    expect(setSetting(setSetting(two, 'timeout', null), 'redirects', null)).toBe(GET_ONE);
    // A setting that is there twice stays once.
    expect(setSetting('# @retry 1\n# @retry 2\nGET https://a.dev/\n', 'retry', '3')).toBe(
      '# @retry 3\nGET https://a.dev/\n',
    );
    // With no title the setting goes at the top. A name that Pulse does not know changes nothing.
    expect(setSetting('GET https://a.dev/\n', 'cookies', 'off')).toBe(
      '# @cookies off\nGET https://a.dev/\n',
    );
    expect(setSetting(GET_ONE, 'colour', 'blue')).toBe(GET_ONE);
    // @token takes the path and the body path; it is written last of the settings.
    const token = setSetting(one, 'token', './login.http body.access_token');
    expect(token).toBe(
      GET_ONE.replace(
        '# Get one order\n',
        '# Get one order\n# @timeout 10 s\n# @token ./login.http body.access_token\n',
      ),
    );
    expect(parseRequest(token).settings.token).toEqual({
      path: './login.http',
      from: 'body.access_token',
    });
    expect(setSetting(token, 'token', '../auth/login.http body.token')).toContain(
      '# @token ../auth/login.http body.token\n',
    );
    expect(setSetting(token, 'token', null)).toBe(one);
    expect(
      settingsLines({
        token: { path: './login.http', from: 'body.t' },
        timeoutMs: 1500,
        redirects: 0,
        cookies: true,
        retry: 2,
        encode: false,
      }),
    ).toEqual([
      '# @timeout 1500 ms',
      '# @redirects off',
      '# @cookies on',
      '# @retry 2',
      '# @encode off',
      '# @token ./login.http body.t',
    ]);
    expect(setSetting(GET_ONE, 'retry', null)).toBe(GET_ONE);
  });

  it('adds checks after the last one, or after the body, each once', () => {
    expect(addChecks(GET_ONE, ['> body.total exists', 'status == 200', 'body.total exists'])).toBe(
      `${GET_ONE}> body.total exists\n`,
    );
    expect(addChecks(GET_ONE, ['status == 200', ' '])).toBe(GET_ONE);
    const draft = 'POST https://a.dev/\nContent-Type: application/json\n\n{ "a": 1 }\n';
    expect(addChecks(draft, ['status == 201', 'body.a == 1'])).toBe(
      `${draft}\n> status == 201\n> body.a == 1\n`,
    );
    // An empty line after the headers serves as the line before the checks.
    expect(addChecks('GET https://a.dev/\nAccept: */*\n\n', ['status == 200'])).toBe(
      'GET https://a.dev/\nAccept: */*\n\n> status == 200\n',
    );
    // A script after the answer stays after the new checks.
    const withPost = 'GET https://a.dev/\n\n> {%\nb()\n%}\n';
    const added = addChecks(withPost, ['status == 200']);
    expect(added).toBe('GET https://a.dev/\n\n> status == 200\n> {%\nb()\n%}\n');
    expect(parseRequest(added).checks).toEqual([{ text: 'status == 200', line: 3 }]);
    expect(parseRequest(added).post?.kind).toBe('inline');
    // Checks between and after a block: the new one goes after the last.
    expect(addChecks(FULL, ['time < 900 ms'])).toBe(`${FULL}> time < 900 ms\n`);
  });

  it('sets a parameter of the query on the request line only', () => {
    const file = '# List\nGET {{base}}/orders?status=open#top\nAccept: */*\n';
    expect(setQueryParam(file, 'limit', '20')).toBe(
      '# List\nGET {{base}}/orders?status=open&limit=20#top\nAccept: */*\n',
    );
    expect(setQueryParam(file, 'status', 'paid')).toBe(
      '# List\nGET {{base}}/orders?status=paid#top\nAccept: */*\n',
    );
    expect(setQueryParam(file, 'status', null)).toBe(
      '# List\nGET {{base}}/orders#top\nAccept: */*\n',
    );
    expect(setQueryParam(file, 'gone', null)).toBe(file);
    // Plain text is encoded; a value of the place stays.
    expect(setQueryParam(file, 'q', 'green tea & cups')).toContain(
      '?status=open&q=green%20tea%20%26%20cups#top',
    );
    expect(setQueryParam(file, 'id', '{{id}}')).toContain('&id={{id}}#top');
    expect(withQueryParam('https://a.dev/x', 'a b', '1+1=2')).toBe('https://a.dev/x?a%20b=1%2B1=2');
    expect(withQueryParam('https://a.dev/x?a=1&a=2&b=3', 'a', '9')).toBe('https://a.dev/x?a=9&b=3');
    expect(withQueryParam('https://a.dev/x?q=a%20b', 'q', null)).toBe('https://a.dev/x');
    expect(withQueryParam('https://a.dev/x?q=a%20b', 'q', 'c')).toBe('https://a.dev/x?q=c');
    // An address with no method keeps its form.
    expect(setQueryParam('https://a.dev/x\n', 'a', '1')).toBe('https://a.dev/x?a=1\n');
    expect(setQueryParam('# no request\n', 'a', '1')).toBe('# no request\n');
  });
});
