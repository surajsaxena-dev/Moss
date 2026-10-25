/**
 * The hash chain of the audit events: the hash rule of the protocol, and the
 * check that finds a changed, removed or added event.
 */
import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  canonicalJson,
  type EventItem,
  eventQueryOf,
  GENESIS,
  listEvents,
  verifyChain,
  writeEvent,
} from '../src/events.ts';
import { fakeDb, T0 } from './fake.ts';

async function chainOf(n: number) {
  const db = fakeDb();
  for (let i = 0; i < n; i++) {
    await writeEvent(
      db,
      {
        type: 'signin',
        account: `acc_${String(i).padStart(24, '0')}`,
        meta: { appId: 'moss', n: i },
      },
      T0 + i,
    );
  }
  const { items } = await listEvents(db, eventQueryOf(new URLSearchParams('limit=100')));
  return { db, items: items.reverse() };
}

describe('canonical JSON', () => {
  it('sorts the keys at each depth and adds no spaces', () => {
    expect(canonicalJson({ b: 1, a: { d: [1, 'x', null], c: true } })).toBe(
      '{"a":{"c":true,"d":[1,"x",null]},"b":1}',
    );
  });
  it('refuses a number that is not finite', () => {
    expect(() => canonicalJson({ a: Number.NaN })).toThrow();
  });
});

describe('the event chain', () => {
  it('starts at 64 zeros and hashes prev + "\\n" + canonical JSON', async () => {
    const db = fakeDb();
    const first = await writeEvent(
      db,
      { type: 'admin.invite', account: null, meta: { plan: 'pro' } },
      T0,
    );
    expect(first.seq).toBe(1);
    expect(first.prev).toBe(GENESIS);
    const expected = createHash('sha256')
      .update(
        `${GENESIS}\n{"account":null,"meta":{"plan":"pro"},"seq":1,"ts":"2026-10-26T09:00:00.000Z","type":"admin.invite"}`,
      )
      .digest('hex');
    expect(first.hash).toBe(expected);
    const second = await writeEvent(db, { type: 'signin' }, T0 + 1);
    expect(second).toMatchObject({ seq: 2, prev: first.hash });
  });

  it('checks a whole chain', async () => {
    const { items } = await chainOf(6);
    expect(await verifyChain(items)).toEqual({ ok: true });
    // A run from the middle checks against the hash before it.
    expect(await verifyChain(items.slice(3), items[2]?.hash)).toEqual({ ok: true });
  });

  it('finds a changed event in the database', async () => {
    const { db, items } = await chainOf(5);
    db.sql.prepare(`UPDATE events SET meta = '{"appId":"moss","n":99}' WHERE seq = 3`).run();
    const { items: after } = await listEvents(db, eventQueryOf(new URLSearchParams('limit=100')));
    expect(await verifyChain(after.reverse())).toEqual({
      ok: false,
      seq: 3,
      reason: 'a changed event',
    });
    expect(items).toHaveLength(5);
  });

  it('finds a removed event, a changed link and a changed type', async () => {
    const { items } = await chainOf(5);
    const removed = items.filter((e) => e.seq !== 2);
    expect(await verifyChain(removed)).toMatchObject({ ok: false, seq: 3 });
    const relinked = items.map((e): EventItem => (e.seq === 4 ? { ...e, prev: GENESIS } : e));
    expect(await verifyChain(relinked)).toEqual({ ok: false, seq: 4, reason: 'a broken link' });
    const retyped = items.map((e): EventItem => (e.seq === 5 ? { ...e, type: 'admin.block' } : e));
    expect(await verifyChain(retyped)).toEqual({ ok: false, seq: 5, reason: 'a changed event' });
  });

  it('refuses meta that is not names and numbers', async () => {
    const db = fakeDb();
    await expect(writeEvent(db, { type: 'signin', meta: { 'bad key': 1 } }, T0)).rejects.toThrow();
    await expect(
      writeEvent(db, { type: 'signin', meta: { a: 'x'.repeat(201) } }, T0),
    ).rejects.toThrow();
    await expect(
      writeEvent(db, { type: 'signin', meta: { a: Number.POSITIVE_INFINITY } }, T0),
    ).rejects.toThrow();
  });

  it('pages newest first, with a cursor and the head', async () => {
    const { db, items } = await chainOf(7);
    const page1 = await listEvents(db, eventQueryOf(new URLSearchParams('limit=3')));
    expect(page1.items.map((e) => e.seq)).toEqual([7, 6, 5]);
    expect(page1.next).toBe('5');
    expect(page1.head).toEqual({ seq: 7, hash: items[6]?.hash });
    const page3 = await listEvents(db, eventQueryOf(new URLSearchParams('limit=3&cursor=2')));
    expect(page3.items.map((e) => e.seq)).toEqual([1]);
    expect(page3.next).toBeNull();
  });
});
