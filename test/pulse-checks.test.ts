/**
 * The new forms of the checks of Pulse (src/moss/pulse/checks.ts): [*] for
 * each item of a list, `is` for the type of a value, and `contains` for a
 * part of a string, an item of a list, or a part of a header.
 */
import { describe, expect, it } from 'vitest';
import {
  CHECK_FORMS,
  EACH,
  lineOfCheck,
  parseCheck,
  parsePath,
  runChecks,
} from '../src/moss/pulse/checks.ts';
import { parseJson } from '../src/moss/pulse/json.ts';

const PAYMENTS = `{
  "data": [
    { "id": "pi_1", "status": "succeeded", "amount": 1000, "tags": ["tea", "gift"], "lines": [{ "qty": 1 }] },
    { "id": "pi_2", "status": "succeeded", "amount": 2400, "tags": ["cup"], "lines": [{ "qty": 2 }, { "qty": 1 }] },
    { "id": "pi_3", "status": "failed", "amount": 500, "tags": [], "lines": [] }
  ],
  "has_more": false,
  "next": null,
  "url": "/v1/payments",
  "meta": { "count": 3 }
}`;

const answer = (body: string, headers: Array<[string, string]> = []) => ({
  status: 200,
  headers,
  json: parseJson(body),
  text: body,
  totalMs: 120,
});

const one = (text: string, body = PAYMENTS, headers: Array<[string, string]> = []) =>
  runChecks([{ text, line: 9 }], new Map(), answer(body, headers))[0];

describe('the checks of each item of a list', () => {
  it('reads [*] in a path', () => {
    expect(parsePath('data[*].status')).toEqual(['data', EACH, 'status']);
    expect(parsePath('[*].id')).toEqual([EACH, 'id']);
    expect(parseCheck('body.data[*].status == "succeeded"', new Map())).toEqual({
      ok: true,
      check: {
        kind: 'body',
        path: ['data', EACH, 'status'],
        label: 'body.data[*].status',
        value: '"succeeded"',
      },
    });
  });

  it('passes when each item passes, and names the first item that fails', () => {
    expect(one('body.data[*].id exists')).toMatchObject({ ok: true, got: 'all 3 items' });
    expect(one('body.data[*].amount is number')).toMatchObject({ ok: true, got: 'all 3 items' });
    expect(one('body.data[*].status == "succeeded"')).toMatchObject({
      ok: false,
      got: '"failed" at [2]',
      want: '"succeeded"',
    });
    expect(one('body.data[*].refund exists')).toMatchObject({
      ok: false,
      got: 'missing at [0]',
      want: 'a value',
    });
    expect(one('body[*].ok == true', '[{ "ok": true }, { "ok": true }]')).toMatchObject({
      ok: true,
      got: 'all 2 items',
    });
  });

  it('fails on a list with no items, and on a value that is not a list', () => {
    expect(one('body.data[*].id exists', '{ "data": [] }')).toMatchObject({
      ok: false,
      got: 'no items',
    });
    expect(one('body.data[*].status == "x"', '{ "data": [] }')).toMatchObject({
      ok: false,
      got: 'no items',
      want: '"x"',
    });
    expect(one('body.meta[*].count exists')).toMatchObject({ ok: false, got: 'not a list' });
    expect(one('body.gone[*].x exists')).toMatchObject({ ok: false, got: 'missing' });
    // A list in a list: the third item has no lines.
    expect(one('body.data[*].lines[*].qty is number')).toMatchObject({
      ok: false,
      got: 'no items at [2]',
    });
    expect(
      one(
        'body.data[*].lines[*].qty is number',
        '{ "data": [{ "lines": [{ "qty": 1 }, { "qty": "2" }] }] }',
      ),
    ).toMatchObject({ ok: false, got: 'string at [0][1]', want: 'number' });
  });
});

describe('the type of a value', () => {
  it('tells string, number, boolean, array, object and null', () => {
    expect(one('body.url is string')).toMatchObject({ ok: true, got: 'string' });
    expect(one('body.meta.count is number')).toMatchObject({ ok: true });
    expect(one('body.has_more is boolean')).toMatchObject({ ok: true, got: 'boolean' });
    expect(one('body.data is array')).toMatchObject({ ok: true, got: 'array' });
    expect(one('body.meta is object')).toMatchObject({ ok: true });
    expect(one('body.next is null')).toMatchObject({ ok: true, got: 'null' });
    expect(one('body is object')).toMatchObject({ ok: true });
    expect(one('body.url is number')).toMatchObject({ ok: false, got: 'string', want: 'number' });
    expect(one('body.refund is string')).toMatchObject({ ok: false, got: 'missing' });
    expect(one('body.url is String')).toMatchObject({ ok: true });
    expect(one('body.url is date')?.problem).toBe(
      'Pulse knows these types: string, number, boolean, array, object, null.',
    );
    expect(one('body.x is string', 'plain text')).toMatchObject({ ok: false, got: 'not JSON' });
  });
});

describe('a part of a value', () => {
  it('finds a part of a string, an item of a list, and a part of the whole body', () => {
    expect(one('body.url contains "payments"')).toMatchObject({ ok: true, got: '"/v1/payments"' });
    expect(one('body.url contains /v2')).toMatchObject({
      ok: false,
      got: '"/v1/payments"',
      want: '/v2',
    });
    expect(one('body.data[0].tags contains "gift"')).toMatchObject({ ok: true });
    expect(one('body.data[0].tags contains "cup"')).toMatchObject({ ok: false });
    expect(one('body.data[*].tags contains "tea"')).toMatchObject({
      ok: false,
      got: '[ 1 items ] at [1]',
    });
    expect(one('body.data[*].id contains "pi_"')).toMatchObject({ ok: true, got: 'all 3 items' });
    expect(one('body.data[1].amount contains 24')).toMatchObject({ ok: true });
    expect(one('body.meta contains "count"')).toMatchObject({ ok: false, got: '{ 1 keys }' });
    // The whole body as text: JSON or not.
    expect(one('body contains "has_more"')).toMatchObject({ ok: true });
    expect(one('body contains "Welcome"', '<h1>Welcome back</h1>')).toMatchObject({ ok: true });
    expect(one('body contains "Goodbye"', '<h1>Welcome back</h1>')).toMatchObject({
      ok: false,
      want: '"Goodbye"',
    });
  });

  it('finds a part of a header', () => {
    const headers: Array<[string, string]> = [['Content-Type', 'application/json; charset=utf-8']];
    expect(one('header.content-type contains json', PAYMENTS, headers)).toMatchObject({
      ok: true,
      got: 'application/json; charset=utf-8',
    });
    expect(one('header.content-type contains "charset=utf-8"', PAYMENTS, headers)).toMatchObject({
      ok: true,
    });
    expect(one('header.content-type contains xml', PAYMENTS, headers)).toMatchObject({
      ok: false,
      want: 'xml',
    });
    expect(one('header.etag contains x', PAYMENTS, headers)).toMatchObject({
      ok: false,
      got: 'no such header',
    });
    // The form with == wins: "contains" in a value of == is text.
    expect(parseCheck('header.x == a contains b', new Map())).toMatchObject({
      ok: true,
      check: { kind: 'header', value: 'a contains b' },
    });
  });
});

describe('the words and the lines of the checks', () => {
  it('names the new forms for a check that Pulse does not know', () => {
    for (const form of [
      'body.id is number',
      'body.name contains "tea"',
      'body.items[*].sku exists',
      'header.name contains text',
    ])
      expect(CHECK_FORMS).toContain(form);
    expect(one('body.count > 0')?.problem).toBe(`Pulse knows these checks: ${CHECK_FORMS}.`);
    expect(one('body.x contains {{secret:k}}')?.problem).toBe('A check cannot read a secret.');
  });

  it('ties each new form to the line of the answer that it reads', () => {
    expect(lineOfCheck('body.url is string')).toBe('$.url');
    expect(lineOfCheck('body.url contains "v1"')).toBe('$.url');
    expect(lineOfCheck('body.data[*].status == "succeeded"')).toBe('$.data');
    expect(lineOfCheck('body[*].id exists')).toBe('$');
    expect(lineOfCheck('body.data[0].id exists')).toBe('$.data.0.id');
    expect(lineOfCheck('header.x contains y')).toBeNull();
  });
});
