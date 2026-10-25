/**
 * The checks of each input, at the edge: emails, enums, lengths, ids, page sizes
 * and unknown fields. A bad input is 400 E_INPUT, with no change to the data.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cursorOf, emailOf, limitOf, textOf } from '../src/http.ts';
import { addAccount, makeWorld, signIn } from './fake.ts';

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('the input checks', () => {
  it('takes a sane email, in lowercase', () => {
    expect(emailOf('  Ana.B+moss@Example.CO.uk ')).toBe('ana.b+moss@example.co.uk');
    for (const bad of [
      undefined,
      42,
      '',
      'ana',
      'ana@',
      '@example.com',
      'ana@example',
      'a b@example.com',
      'ana@exa mple.com',
      `${'a'.repeat(65)}@example.com`,
      `a@${'b'.repeat(250)}.com`,
      'ana@exa\nmple.com',
    ]) {
      expect(() => emailOf(bad), String(bad)).toThrow();
    }
  });

  it('takes a limit of 1-100 and a whole-number cursor', () => {
    expect(limitOf(null)).toBe(50);
    expect(limitOf('100')).toBe(100);
    for (const bad of ['0', '101', '-1', '1.5', 'abc', '1e2']) expect(() => limitOf(bad)).toThrow();
    expect(cursorOf('12')).toBe(12);
    for (const bad of ['0', '-3', 'x', '1 OR 1=1']) expect(() => cursorOf(bad)).toThrow();
  });

  it('takes plain text of a set length', () => {
    expect(textOf(' refund ', 'reason', 200, 1)).toBe('refund');
    expect(() => textOf('', 'reason', 200, 1)).toThrow();
    expect(() => textOf('x'.repeat(201), 'reason', 200)).toThrow();
    expect(() => textOf('a\u0000b', 'reason', 200)).toThrow();
  });
});

describe('the routes refuse bad input with 400 E_INPUT', () => {
  it('on sign-in', async () => {
    const world = makeWorld();
    const cases: unknown[] = [
      { email: 'nope', appId: 'moss' },
      { email: 'a@example.com', appId: 'other' },
      { email: 'a@example.com' },
      { email: 'a@example.com', appId: 'moss', extra: true },
      ['a@example.com'],
    ];
    for (const body of cases) {
      const r = await world.call('POST', '/v1/signin/start', { body });
      expect(r.status, JSON.stringify(body)).toBe(400);
      expect(r.body.error.code).toBe('E_INPUT');
    }
    const notJson = await world.env.DB.prepare('SELECT COUNT(*) AS n FROM signin_requests').first<{
      n: number;
    }>();
    expect(notJson?.n).toBe(0);
    const poll = await world.call('POST', '/v1/signin/poll', {
      body: { request: 'req_short', pollSecret: 'x' },
    });
    expect(poll.status).toBe(400);
    const big = await world.call('POST', '/v1/signin/start', {
      body: { email: 'a@example.com', appId: 'moss', pad: 'x'.repeat(5000) },
    });
    expect(big.status).toBe(400);
  });

  it('on the admin API', async () => {
    const world = makeWorld();
    addAccount(world, 'publisher@example.com', 'admin');
    const { session } = await signIn(world, 'publisher@example.com');
    const bad = [
      ['GET', '/v1/admin/accounts?limit=101'],
      ['GET', '/v1/admin/accounts?limit=0'],
      ['GET', '/v1/admin/accounts?status=gone'],
      ['GET', '/v1/admin/accounts?cursor=abc'],
      ['GET', '/v1/admin/accounts?sort=email'],
      ['GET', `/v1/admin/accounts?q=${'x'.repeat(101)}`],
      ['GET', '/v1/admin/events?type=nope'],
      ['GET', '/v1/admin/events?account=bob'],
      ['GET', '/v1/admin/events?limit=500'],
    ] as const;
    for (const [method, path] of bad) {
      const r = await world.call(method, path, { token: session });
      expect(r.status, path).toBe(400);
      expect(r.body.error.code).toBe('E_INPUT');
    }
    const badId = await world.call('POST', '/v1/admin/accounts/acc_XYZ/block', {
      token: session,
      body: { reason: 'x' },
    });
    expect(badId.status).toBe(400);
    const noReason = await world.call(
      'POST',
      '/v1/admin/accounts/acc_0123456789abcdef01234567/block',
      {
        token: session,
        body: {},
      },
    );
    expect(noReason.status).toBe(400);
    const unknown = await world.call(
      'POST',
      '/v1/admin/accounts/acc_0123456789abcdef01234567/block',
      {
        token: session,
        body: { reason: 'x' },
      },
    );
    expect(unknown.status).toBe(404);
    const badPlan = await world.call('POST', '/v1/admin/accounts', {
      token: session,
      body: { email: 'b@example.com', plan: 'gold' },
    });
    expect(badPlan.status).toBe(400);
  });
});
