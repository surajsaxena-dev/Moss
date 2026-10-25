/**
 * The service end to end, through the router: a D1 on the SQLite of Node and a
 * fake Resend. Sign-in, refresh, block, the admin API and its lockout, and reports.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { eventQueryOf, listEvents, verifyChain } from '../src/events.ts';
import { HOUR, MINUTE, verifyLicense } from '../src/token.ts';
import { addAccount, makeWorld, signIn, type World } from './fake.ts';

afterEach(() => {
  vi.unstubAllGlobals();
});

async function allEvents(world: World) {
  const { items } = await listEvents(world.db, eventQueryOf(new URLSearchParams('limit=100')));
  return items.reverse();
}

const typesOf = async (world: World) => (await allEvents(world)).map((e) => e.type);

describe('sign-in', () => {
  it('runs start, confirm, poll and refresh, and the chain holds', async () => {
    const world = makeWorld();
    const id = addAccount(world, 'ana@example.com', 'pro');

    const started = await world.call('POST', '/v1/signin/start', {
      body: { email: ' Ana@Example.com ', appId: 'moss' },
    });
    expect(started.status).toBe(200);
    expect(started.body).toEqual({
      request: expect.stringMatching(/^req_[A-Za-z0-9_-]{22}$/),
      pollSecret: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/),
      expiresIn: 900,
    });
    await world.settle();
    expect(world.mails).toHaveLength(1);
    const mail = world.mails[0];
    expect(mail?.to).toEqual(['ana@example.com']);
    expect(mail?.from).toBe('Moss <license@example.com>');
    expect(mail?.subject).toBe('Sign in to Moss');
    const link = new URL(/https:\/\/\S+/.exec(mail?.text ?? '')?.[0] ?? '');
    expect(link.origin + link.pathname).toBe('https://license.example.com/v1/signin/confirm');

    const body = { request: started.body.request, pollSecret: started.body.pollSecret };
    expect((await world.call('POST', '/v1/signin/poll', { body })).status).toBe(202);

    // The link shows a button. Opening it (as a mail scanner does) signs nobody in.
    const page = await world.call('GET', link.pathname + link.search);
    expect(page.status).toBe(200);
    expect(page.headers.get('content-type')).toMatch(/text\/html/);
    expect(page.headers.get('content-security-policy')).toMatch(/default-src 'none'/);
    expect(page.text).toContain('<form method="post">');
    expect((await world.call('POST', '/v1/signin/poll', { body })).body).toEqual({ pending: true });

    const confirmed = await world.call('POST', link.pathname + link.search);
    expect(confirmed.status).toBe(200);
    expect(confirmed.text).toContain('You are signed in');
    // The link works once.
    expect((await world.call('POST', link.pathname + link.search)).status).toBe(410);
    expect((await world.call('GET', link.pathname + link.search)).status).toBe(410);

    const polled = await world.call('POST', '/v1/signin/poll', { body });
    expect(polled.status).toBe(200);
    expect(polled.body.account).toEqual({ id, email: 'ana@example.com', plan: 'pro' });
    expect(polled.body.session).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const verdict = await verifyLicense(
      polled.body.license,
      world.key.publicKey,
      'moss',
      world.now,
      id,
    );
    expect(verdict).toMatchObject({
      ok: true,
      license: { account: id, plan: 'pro', status: 'active' },
    });
    // The poll gives the session once.
    const again = await world.call('POST', '/v1/signin/poll', { body });
    expect(again.status).toBe(410);
    expect(again.body.error.code).toBe('E_EXPIRED');

    const later = world.now + 3 * HOUR;
    const refreshed = await world.call('POST', '/v1/license/refresh', {
      token: polled.body.session,
      body: { appId: 'moss' },
      now: later,
    });
    expect(refreshed.status).toBe(200);
    expect(
      await verifyLicense(refreshed.body.license, world.key.publicKey, 'moss', later, id),
    ).toMatchObject({
      ok: true,
    });

    // D1 holds only hashes: no session, poll secret or link token in plain text.
    const dump = JSON.stringify([
      world.db.sql.prepare('SELECT * FROM sessions').all(),
      world.db.sql.prepare('SELECT * FROM signin_requests').all(),
      world.db.sql.prepare('SELECT * FROM events').all(),
    ]);
    expect(dump).not.toContain(polled.body.session);
    expect(dump).not.toContain(started.body.pollSecret);
    expect(dump).not.toContain(link.searchParams.get('t'));
    expect(dump).not.toContain(world.key.seed);

    expect(await typesOf(world)).toEqual(['signin', 'license.issue', 'license.refresh']);
    expect(await verifyChain(await allEvents(world))).toEqual({ ok: true });
    const account = world.db.sql.prepare('SELECT * FROM accounts WHERE id = ?').get(id);
    expect(account).toMatchObject({
      last_seen: new Date(later).toISOString(),
      license_expires_at: '2026-11-09T12:00:00Z',
    });
  });

  it('answers the same for an unknown email when sign-up is by invite, and sends nothing', async () => {
    const world = makeWorld();
    const started = await world.call('POST', '/v1/signin/start', {
      body: { email: 'eve@example.com', appId: 'moss' },
    });
    expect(started.status).toBe(200);
    expect(Object.keys(started.body)).toEqual(['request', 'pollSecret', 'expiresIn']);
    await world.settle();
    expect(world.mails).toHaveLength(0);
    const body = { request: started.body.request, pollSecret: started.body.pollSecret };
    expect((await world.call('POST', '/v1/signin/poll', { body })).status).toBe(202);
    const late = await world.call('POST', '/v1/signin/poll', {
      body,
      now: world.now + 16 * MINUTE,
    });
    expect(late.status).toBe(410);
    expect(world.db.sql.prepare('SELECT COUNT(*) AS n FROM accounts').get()).toEqual({ n: 0 });
  });

  it('makes the account at the confirm when sign-up is open', async () => {
    const world = makeWorld({ signup: 'open' });
    const done = await signIn(world, 'new@example.com');
    expect(done.account).toMatchObject({ email: 'new@example.com', plan: 'pro' });
  });

  it('refuses a link after 15 minutes, a wrong token, and a wrong poll secret', async () => {
    const world = makeWorld();
    addAccount(world, 'ana@example.com', 'pro');
    const started = await world.call('POST', '/v1/signin/start', {
      body: { email: 'ana@example.com', appId: 'moss' },
    });
    await world.settle();
    const link = new URL(/https:\/\/\S+/.exec(world.mails[0]?.text ?? '')?.[0] ?? '');
    const wrong = `${link.pathname}?r=${link.searchParams.get('r')}&t=${'A'.repeat(43)}`;
    expect((await world.call('POST', wrong)).status).toBe(410);
    expect(
      (await world.call('POST', link.pathname + link.search, { now: world.now + 16 * MINUTE }))
        .status,
    ).toBe(410);
    const badSecret = await world.call('POST', '/v1/signin/poll', {
      body: { request: started.body.request, pollSecret: 'B'.repeat(43) },
    });
    expect(badSecret.status).toBe(410);
  });

  it('limits starts to 5 per email per hour', async () => {
    const world = makeWorld();
    for (let i = 0; i < 5; i++) {
      const r = await world.call('POST', '/v1/signin/start', {
        body: { email: 'ana@example.com', appId: 'moss' },
      });
      expect(r.status).toBe(200);
    }
    const sixth = await world.call('POST', '/v1/signin/start', {
      body: { email: 'ANA@example.com', appId: 'moss' },
    });
    expect(sixth.status).toBe(429);
    expect(sixth.body.error.code).toBe('E_RATE');
    const nextHour = await world.call('POST', '/v1/signin/start', {
      body: { email: 'ana@example.com', appId: 'moss' },
      now: world.now + HOUR + 1,
    });
    expect(nextHour.status).toBe(200);
    // The rate table holds no plain email.
    expect(JSON.stringify(world.db.sql.prepare('SELECT * FROM rate').all())).not.toContain('ana');
  });

  it('still answers 200 when Resend fails', async () => {
    const world = makeWorld({ mailFails: true });
    addAccount(world, 'ana@example.com', 'pro');
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    const r = await world.call('POST', '/v1/signin/start', {
      body: { email: 'ana@example.com', appId: 'moss' },
    });
    await world.settle();
    expect(r.status).toBe(200);
    expect(errors).toHaveBeenCalledWith('resend: status 500');
    errors.mockRestore();
  });
});

describe('sessions and licenses', () => {
  it('gives a blocked account a signed license with status blocked', async () => {
    const world = makeWorld();
    const id = addAccount(world, 'bo@example.com', 'team');
    const { session } = await signIn(world, 'bo@example.com');
    world.db.sql.prepare("UPDATE accounts SET status = 'blocked' WHERE id = ?").run(id);
    const r = await world.call('POST', '/v1/license/refresh', {
      token: session,
      body: { appId: 'moss' },
    });
    expect(r.status).toBe(200);
    expect(
      await verifyLicense(r.body.license, world.key.publicKey, 'moss', world.now, id),
    ).toMatchObject({
      ok: false,
      code: 'E_BLOCKED',
      license: { status: 'blocked', plan: 'team' },
    });
  });

  it('refuses an unknown, expired or signed-out session with 401 E_SESSION', async () => {
    const world = makeWorld();
    addAccount(world, 'ana@example.com', 'pro');
    const { session } = await signIn(world, 'ana@example.com');
    const unknown = await world.call('POST', '/v1/license/refresh', {
      token: 'C'.repeat(43),
      body: { appId: 'moss' },
    });
    expect(unknown.status).toBe(401);
    expect(unknown.body.error.code).toBe('E_SESSION');
    const old = await world.call('POST', '/v1/license/refresh', {
      token: session,
      body: { appId: 'moss' },
      now: world.now + 91 * 24 * HOUR,
    });
    expect(old.status).toBe(401);
    expect((await world.call('POST', '/v1/signout', { token: session })).status).toBe(204);
    expect(
      (await world.call('POST', '/v1/license/refresh', { token: session, body: { appId: 'moss' } }))
        .status,
    ).toBe(401);
  });

  it('writes license.expired when a refresh comes after the last license ran out', async () => {
    const world = makeWorld();
    addAccount(world, 'ana@example.com', 'pro');
    const { session } = await signIn(world, 'ana@example.com');
    await world.call('POST', '/v1/license/refresh', {
      token: session,
      body: { appId: 'moss' },
      now: world.now + 20 * 24 * HOUR,
    });
    expect(await typesOf(world)).toEqual([
      'signin',
      'license.issue',
      'license.expired',
      'license.refresh',
    ]);
  });
});

describe('reports', () => {
  it('writes integrity.fail and alerts the publisher with the account id only', async () => {
    const world = makeWorld();
    const id = addAccount(world, 'ana@example.com', 'pro');
    const { session } = await signIn(world, 'ana@example.com');
    const r = await world.call('POST', '/v1/report', {
      token: session,
      body: { appId: 'moss', type: 'integrity', detail: 'file app/main.js hash mismatch' },
    });
    expect(r.status).toBe(204);
    await world.settle();
    const alert = world.mails.find((m) => m.to[0] === 'publisher@example.com');
    expect(alert?.subject).toBe('Moss license alert: integrity.fail');
    expect(alert?.text).toContain(`Account: ${id}`);
    expect(alert?.text).not.toContain('ana@example.com');
    expect(alert?.text).not.toContain('203.0.113.7');
    const events = await allEvents(world);
    expect(events.map((e) => e.type)).toEqual([
      'signin',
      'license.issue',
      'integrity.fail',
      'alert.sent',
    ]);
    expect(events[2]?.meta).toEqual({ appId: 'moss', detail: 'file app/main.js hash mismatch' });
  });

  it('takes an anonymous signature report, and refuses free text in detail', async () => {
    const world = makeWorld();
    expect(
      (await world.call('POST', '/v1/report', { body: { appId: 'moss', type: 'signature' } }))
        .status,
    ).toBe(204);
    await world.settle();
    expect(world.mails).toHaveLength(0);
    expect(await typesOf(world)).toEqual(['license.signature']);
    const bad = await world.call('POST', '/v1/report', {
      body: { appId: 'moss', type: 'signature', detail: 'mail me at a@b.com' },
    });
    expect(bad.status).toBe(400);
  });
});

describe('the admin API', () => {
  async function adminWorld() {
    const world = makeWorld();
    const adminId = addAccount(world, 'publisher@example.com', 'admin');
    const userId = addAccount(world, 'ana@example.com', 'pro');
    const admin = (await signIn(world, 'publisher@example.com')).session;
    const user = (await signIn(world, 'ana@example.com')).session;
    world.mails.length = 0;
    return { world, adminId, userId, admin, user };
  }

  it('lists, invites, blocks and unblocks, and shows the overview and the events', async () => {
    const { world, userId, admin, adminId } = await adminWorld();
    const list = await world.call('GET', '/v1/admin/accounts?limit=1', { token: admin });
    expect(list.status).toBe(200);
    expect(list.body.items).toHaveLength(1);
    expect(list.body.items[0]).toEqual({
      id: userId,
      email: 'ana@example.com',
      plan: 'pro',
      status: 'active',
      createdAt: expect.any(String),
      lastSeen: expect.any(String),
      licenseExpiresAt: '2026-11-09T09:00:00Z',
    });
    const page2 = await world.call('GET', `/v1/admin/accounts?limit=1&cursor=${list.body.next}`, {
      token: admin,
    });
    expect(page2.body.items.map((a: { id: string }) => a.id)).toEqual([adminId]);
    expect(page2.body.next).toBeNull();
    const found = await world.call('GET', '/v1/admin/accounts?q=ana%25', { token: admin });
    expect(found.body.items).toHaveLength(0);

    const invited = await world.call('POST', '/v1/admin/accounts', {
      token: admin,
      body: { email: 'cy@example.com', plan: 'team' },
    });
    expect(invited.status).toBe(201);
    expect(invited.body.account).toMatchObject({
      email: 'cy@example.com',
      plan: 'team',
      status: 'active',
    });
    const twice = await world.call('POST', '/v1/admin/accounts', {
      token: admin,
      body: { email: 'cy@example.com', plan: 'pro' },
    });
    expect(twice.status).toBe(409);
    expect(twice.body.error.code).toBe('E_EXISTS');

    const blocked = await world.call('POST', `/v1/admin/accounts/${userId}/block`, {
      token: admin,
      body: { reason: 'refund' },
    });
    expect(blocked.status).toBe(200);
    expect(blocked.body.account.status).toBe('blocked');
    expect(
      (await world.call('GET', '/v1/admin/accounts?status=blocked', { token: admin })).body.items,
    ).toHaveLength(1);

    const overview = await world.call('GET', '/v1/admin/overview', { token: admin });
    expect(overview.body).toEqual({
      accounts: 3,
      active: 2,
      blocked: 1,
      expiringSoon: 0,
      flags7d: 0,
    });

    const unblocked = await world.call('POST', `/v1/admin/accounts/${userId}/unblock`, {
      token: admin,
      body: { reason: 'paid' },
    });
    expect(unblocked.body.account.status).toBe('active');

    const events = await world.call('GET', `/v1/admin/events?account=${userId}`, { token: admin });
    expect(events.body.items.map((e: { type: string }) => e.type)).toEqual([
      'admin.unblock',
      'admin.block',
      'license.issue',
      'signin',
    ]);
    expect(events.body.items[1].meta).toEqual({ reason: 'refund', by: adminId });
    expect(events.body.head.seq).toBeGreaterThan(0);
    expect(await verifyChain(await allEvents(world))).toEqual({ ok: true });
  });

  it('never blocks an admin account (409 E_ADMIN)', async () => {
    const { world, admin, adminId } = await adminWorld();
    const r = await world.call('POST', `/v1/admin/accounts/${adminId}/block`, {
      token: admin,
      body: { reason: 'test' },
    });
    expect(r.status).toBe(409);
    expect(r.body.error.code).toBe('E_ADMIN');
    // The schema refuses it too.
    expect(() =>
      world.db.sql.prepare("UPDATE accounts SET status = 'blocked' WHERE id = ?").run(adminId),
    ).toThrow(/CHECK/);
    // An invite cannot make an admin.
    const invite = await world.call('POST', '/v1/admin/accounts', {
      token: admin,
      body: { email: 'x@example.com', plan: 'admin' },
    });
    expect(invite.status).toBe(400);
  });

  it('keeps a non-admin session out of each admin route', async () => {
    const { world, user, userId } = await adminWorld();
    for (const [method, path] of [
      ['GET', '/v1/admin/overview'],
      ['GET', '/v1/admin/accounts'],
      ['GET', '/v1/admin/events'],
    ] as const) {
      const r = await world.call(method, path, { token: user, ip: `198.51.100.${path.length}` });
      expect(r.status).toBe(403);
      expect(r.body.error.code).toBe('E_FORBIDDEN');
    }
    const r = await world.call('POST', `/v1/admin/accounts/${userId}/unblock`, {
      token: user,
      body: { reason: 'me' },
      ip: '198.51.100.99',
    });
    expect(r.status).toBe(403);
    expect((await world.call('GET', '/v1/admin/accounts')).status).toBe(401);
  });

  it('locks a key after 5 failed tries: 429, one lockout event, one alert', async () => {
    const { world, admin } = await adminWorld();
    const statuses: number[] = [];
    for (let i = 0; i < 5; i++) {
      statuses.push(
        (await world.call('GET', '/v1/admin/overview', { token: 'D'.repeat(43), ip: '192.0.2.1' }))
          .status,
      );
    }
    expect(statuses).toEqual([401, 401, 401, 401, 429]);
    // Locked: even a good admin session from this key gets 429, for 15 minutes.
    const locked = await world.call('GET', '/v1/admin/overview', { token: admin, ip: '192.0.2.1' });
    expect(locked.status).toBe(429);
    expect(locked.body.error.code).toBe('E_RATE');
    expect(Number(locked.headers.get('retry-after'))).toBeGreaterThan(0);
    expect((await world.call('GET', '/v1/admin/overview', { ip: '192.0.2.1' })).status).toBe(429);
    await world.settle();
    const types = await typesOf(world);
    expect(types.filter((t) => t === 'admin.authfail')).toHaveLength(5);
    expect(types.filter((t) => t === 'admin.lockout')).toHaveLength(1);
    expect(
      world.mails.filter((m) => m.subject === 'Moss license alert: admin.lockout'),
    ).toHaveLength(1);
    expect(types.at(-1)).toBe('alert.sent');
    // Another key is not locked.
    expect(
      (await world.call('GET', '/v1/admin/overview', { token: admin, ip: '192.0.2.2' })).status,
    ).toBe(200);
    // After 15 minutes the key works again.
    const after = await world.call('GET', '/v1/admin/overview', {
      token: admin,
      ip: '192.0.2.1',
      now: world.now + 16 * MINUTE,
    });
    expect(after.status).toBe(200);
    // The rate table holds no plain IP.
    expect(JSON.stringify(world.db.sql.prepare('SELECT * FROM rate').all())).not.toContain(
      '192.0.2',
    );
    expect(await verifyChain(await allEvents(world))).toEqual({ ok: true });
  });
});

describe('the router', () => {
  it('gives 404 and 405 as JSON errors', async () => {
    const world = makeWorld();
    const missing = await world.call('GET', '/v2/nothing');
    expect(missing.status).toBe(404);
    expect(missing.body).toEqual({ error: { code: 'E_NOT_FOUND', message: expect.any(String) } });
    const method = await world.call('GET', '/v1/signin/start');
    expect(method.status).toBe(405);
    expect(method.headers.get('allow')).toBe('POST');
  });

  it('stops with E_SERVER when the config is bad', async () => {
    const world = makeWorld();
    world.env.PUBLIC_URL = 'http://evil.example.com';
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    const r = await world.call('POST', '/v1/signin/start', {
      body: { email: 'a@example.com', appId: 'moss' },
    });
    expect(r.status).toBe(500);
    expect(r.body.error.code).toBe('E_SERVER');
    errors.mockRestore();
  });
});
