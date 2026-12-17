/**
 * What is like an answer, and what may go to a search of the web
 * (src/moss/pulse/similar.ts): a masked secret, an address with a key and an
 * address of a private network never go out.
 */
import { describe, expect, it } from 'vitest';
import {
  answersOfRepo,
  keepAnswer,
  memoryStore,
  setAnswerStore,
} from '../src/moss/pulse/answers.ts';
import { type JsonNode, parseJson } from '../src/moss/pulse/json.ts';
import {
  errorWords,
  fieldsOf,
  isPictureUrl,
  LIKE,
  likeness,
  pictureForWeb,
  pictureSearchUrl,
  picturesOf,
  searchUrl,
  valueForWeb,
  webText,
} from '../src/moss/pulse/similar.ts';

const json = (v: unknown) => parseJson(JSON.stringify(v)) as JsonNode;

const ORDERS = json({
  data: [
    { id: 'o1', amount: 12, status: 'paid', note: null },
    { id: 'o2', amount: 5, status: 'open', note: 'gift' },
  ],
  total: 2,
});

describe('answers that are alike', () => {
  it('reads the fields with their types, and a null takes the type of the next value', () => {
    expect([...fieldsOf(ORDERS)]).toEqual([
      ['data', 'arr'],
      ['data[].id', 'text'],
      ['data[].amount', 'num'],
      ['data[].status', 'text'],
      ['data[].note', 'text'],
      ['total', 'num'],
    ]);
  });

  it('gives 1 for the same fields with other values, and names the fields that differ', () => {
    const other = json({ data: [{ id: 'x', amount: 1, status: 'new', note: 'a' }], total: 1 });
    expect(likeness(ORDERS, other)).toEqual({ score: 1, gone: [], added: [] });
    const more = json({ data: [{ id: 'x', amount: 1, status: 'new', tax: 2 }], total: 1 });
    const like = likeness(ORDERS, more);
    expect(like.score).toBeGreaterThan(LIKE);
    expect(like.gone).toEqual(['data[].note']);
    expect(like.added).toEqual(['data[].tax']);
  });

  it('finds that one order is like a list of orders, also in a list with another name', () => {
    expect(likeness(ORDERS, json({ id: 'o1', amount: 12, status: 'paid', note: 'x' })).score).toBe(
      1,
    );
    expect(
      likeness(ORDERS, json([{ id: 'o1', amount: 12, status: 'paid', note: 'x' }])).score,
    ).toBe(1);
  });

  it('counts another type as half, and one shared field as nothing', () => {
    expect(likeness(json({ a: 1, b: 'x' }), json({ a: 1, b: 2 })).score).toBe(0.75);
    expect(likeness(json({ id: 1 }), json({ id: 2 })).score).toBe(0);
    expect(likeness(ORDERS, json({ name: 'Ada', mail: 'a@b.c' })).score).toBe(0);
    expect(likeness(json([]), json([])).score).toBe(0);
  });

  it('reads the kept answers of one project only', async () => {
    setAnswerStore(memoryStore());
    const answer = {
      at: Date.now(),
      place: 'local',
      method: 'GET',
      url: 'https://a.dev/x',
      host: 'a.dev',
      status: 200,
      statusText: 'OK',
      httpVersion: '1.1',
      headers: [],
      body: '{}',
      bytes: 2,
      truncated: false,
      timings: { total: 1 } as never,
      checks: [],
    };
    await keepAnswer('r_one', 'a/x.http', answer);
    await keepAnswer('r_one', 'a/x.http', { ...answer, place: 'qa' });
    await keepAnswer('r_two', 'b/y.http', answer);
    await keepAnswer('r_one', 'a/old.http', { ...answer, at: Date.now() - 40 * 86_400_000 });
    const found = await answersOfRepo('r_one');
    expect(found.map((f) => [f.path, f.answers[0]?.place])).toEqual([
      ['a/x.http', 'local'],
      ['a/x.http', 'qa'],
    ]);
  });
});

describe('a search of the web', () => {
  it('takes one short line, and never a masked secret', () => {
    expect(webText('  Card\n  declined ')).toBe('Card declined');
    expect(webText('x'.repeat(500))).toHaveLength(200);
    expect(webText('   ')).toBeNull();
    expect(webText('Bearer ••••••')).toBeNull();
    expect(webText('use {{secret:shop.token}}')).toBeNull();
    expect(searchUrl('a & b?')).toBe('https://www.google.com/search?q=a%20%26%20b%3F');
  });

  it('keeps here what looks like a key, also when the vault does not know it', () => {
    expect(valueForWeb('body.status', 'paid')).toBe('paid');
    expect(valueForWeb('body.access_token', 'abc')).toBeNull();
    expect(valueForWeb('body.user.password', 'correct horse')).toBeNull();
    expect(valueForWeb('body.ok', 'no')).toBeNull();
    for (const text of [
      'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0In0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9P',
      'Bad token sk_live_4eC39HqLyjWDarjtT1zdp7dc for this shop',
      '{"key":"4eC39HqLyjWDarjtT1zdp7dcAAAA"}',
      'see https://shop.dev/reset?token=abc',
      'cannot reach http://orders.internal/v1',
    ])
      expect(webText(text), text).toBeNull();
    expect(webText('TypeError: cannot read properties of undefined')).not.toBeNull();
    expect(webText('see https://docs.shop.dev/errors/card-declined-by-the-bank-2')).not.toBeNull();
    expect(webText('incomprehensibilities-of-words only')).not.toBeNull();
  });

  it('sends the address of a picture only when the web can open it and it holds no key', () => {
    const ok = pictureForWeb('https://cdn.shop.dev/design/lamp.png?w=400');
    expect(ok).toEqual({ ok: true, url: 'https://cdn.shop.dev/design/lamp.png?w=400' });
    expect(pictureSearchUrl('https://a.dev/x.png?w=4&h=3')).toBe(
      'https://lens.google.com/uploadbyurl?url=https%3A%2F%2Fa.dev%2Fx.png%3Fw%3D4%26h%3D3',
    );
    for (const url of [
      'http://127.0.0.1:8080/a.png',
      'http://localhost/a.png',
      'http://[::1]/a.png',
      'http://[fd00::1]/a.png',
      'http://10.1.2.3/a.png',
      'http://172.20.0.1/a.png',
      'http://192.168.1.4/a.png',
      'http://images/a.png',
      'http://cdn.shop.internal/a.png',
      'file:///Users/ada/a.png',
      'https://ada:pw@cdn.shop.dev/a.png',
      'https://cdn.shop.dev/a.png?X-Amz-Signature=abc',
      'https://cdn.shop.dev/a.png?access_token=abc',
      'https://cdn.shop.dev/a.png?sig=abc',
      'https://cdn.shop.dev/{{secret:cdn.key}}/a.png',
      'lamp.png',
    ])
      expect(pictureForWeb(url).ok, url).toBe(false);
    expect(pictureForWeb('https://172.40.0.1/a.png').ok).toBe(true);
    expect(pictureForWeb('https://cdn.shop.dev/a.png?design=1').ok).toBe(true);
  });

  it('finds the pictures of an answer once each', () => {
    expect(isPictureUrl('https://a.dev/lamp.PNG?w=3')).toBe(true);
    expect(isPictureUrl('https://a.dev/lamp')).toBe(false);
    expect(isPictureUrl('see https://a.dev/lamp.png')).toBe(false);
    expect(
      picturesOf(
        json({
          a: ['https://a.dev/1.png', 'https://a.dev/1.png'],
          b: { c: 'https://a.dev/2.webp' },
        }),
      ),
    ).toEqual(['https://a.dev/1.png', 'https://a.dev/2.webp']);
  });

  it('reads the words of an error', () => {
    expect(errorWords(json({ error: { code: 'x', message: 'Card declined' } }), '')).toBe(
      'Card declined',
    );
    expect(errorWords(json({ error: 'No such thing.' }), '')).toBe('No such thing.');
    expect(errorWords(json({ errors: [{ detail: 'Bad date' }] }), '')).toBe('Bad date');
    expect(errorWords(json({ errors: ['Bad date'] }), '')).toBe('Bad date');
    expect(errorWords(json({ ok: false }), '{"ok":false}')).toBeNull();
    expect(errorWords(null, 'upstream timed out\nat x')).toBe('upstream timed out');
    expect(errorWords(null, '<html>')).toBeNull();
    expect(errorWords(null, undefined)).toBeNull();
  });
});
