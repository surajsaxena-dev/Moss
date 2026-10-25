/**
 * The audit events of the service, in a hash chain.
 *
 * hash = sha256hex(prev + "\n" + canonicalJson({ seq, ts, account, type, meta }))
 *
 * The first event has a prev of 64 zeros. Each later event has the hash of the
 * event before it as its prev. So a change to an old event breaks each hash after it.
 * meta holds names and numbers only: never a secret, a token, an IP or an email body.
 */
import type { Db } from './db.ts';
import { ACCOUNT_ID, bad, cursorOf, limitOf, oneOf, shaped } from './http.ts';
import { sha256Hex } from './token.ts';

export const EVENT_TYPES = [
  'signin',
  'license.issue',
  'license.refresh',
  'license.expired',
  'license.signature',
  'integrity.fail',
  'admin.authfail',
  'admin.lockout',
  'admin.block',
  'admin.unblock',
  'admin.invite',
  'alert.sent',
] as const;
export type EventType = (typeof EVENT_TYPES)[number];

export const GENESIS = '0'.repeat(64);

export type Meta = Record<string, string | number | boolean | null>;

export interface EventItem {
  seq: number;
  ts: string;
  account: string | null;
  type: EventType;
  meta: Meta;
  prev: string;
  hash: string;
}

/** JSON with the keys of each object in sorted order and no spaces. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value === 'boolean' || typeof value === 'string') {
    return JSON.stringify(value);
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new Error('canonicalJson: a number must be finite.');
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (typeof value === 'object') {
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record)
      .filter((k) => record[k] !== undefined)
      .sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(record[k])}`).join(',')}}`;
  }
  throw new Error(`canonicalJson: no JSON form for a ${typeof value}.`);
}

export function eventHash(
  prev: string,
  event: { seq: number; ts: string; account: string | null; type: string; meta: Meta },
): Promise<string> {
  const { seq, ts, account, type, meta } = event;
  return sha256Hex(`${prev}\n${canonicalJson({ seq, ts, account, type, meta })}`);
}

/** Check meta: flat, at most 12 keys, short names and finite numbers. */
export function checkMeta(meta: Meta): Meta {
  const keys = Object.keys(meta);
  if (keys.length > 12) throw new Error('Event meta has too many keys.');
  for (const key of keys) {
    const v = meta[key];
    if (!/^[A-Za-z][A-Za-z0-9]{0,31}$/.test(key)) throw new Error('Event meta has a bad key.');
    if (typeof v === 'string' && v.length > 200) throw new Error('Event meta has a long value.');
    if (typeof v === 'number' && !Number.isFinite(v))
      throw new Error('Event meta has a bad number.');
  }
  return meta;
}

/** How many times a write tries again when another write took the same seq. */
const TRIES = 5;

/** Add an event at the head of the chain. */
export async function writeEvent(
  db: Db,
  event: { type: EventType; account?: string | null; meta?: Meta },
  now: number,
): Promise<EventItem> {
  const meta = checkMeta(event.meta ?? {});
  const account = event.account ?? null;
  const ts = new Date(now).toISOString();
  for (let i = 0; i < TRIES; i++) {
    const head = await db
      .prepare('SELECT seq, hash FROM events ORDER BY seq DESC LIMIT 1')
      .first<{ seq: number; hash: string }>();
    const seq = (head?.seq ?? 0) + 1;
    const prev = head?.hash ?? GENESIS;
    const hash = await eventHash(prev, { seq, ts, account, type: event.type, meta });
    try {
      await db
        .prepare(
          'INSERT INTO events (seq, ts, account, type, meta, prev, hash) VALUES (?, ?, ?, ?, ?, ?, ?)',
        )
        .bind(seq, ts, account, event.type, JSON.stringify(meta), prev, hash)
        .run();
      return { seq, ts, account, type: event.type, meta, prev, hash };
    } catch (e) {
      // Another write took this seq first: read the new head and try again.
      if (!/UNIQUE|constraint/i.test(String(e))) throw e;
    }
  }
  throw new Error('The event log is busy. Try again.');
}

interface EventRow {
  seq: number;
  ts: string;
  account: string | null;
  type: EventType;
  meta: string;
  prev: string;
  hash: string;
}

function itemOf(row: EventRow): EventItem {
  return { ...row, seq: Number(row.seq), meta: JSON.parse(row.meta) as Meta };
}

/** The query of GET /v1/admin/events, checked. */
export function eventQueryOf(params: URLSearchParams) {
  const type = params.get('type');
  const account = params.get('account');
  for (const key of params.keys()) {
    if (!['type', 'account', 'cursor', 'limit'].includes(key))
      throw bad(`Unknown query: ${key.slice(0, 40)}.`);
  }
  return {
    type: type ? oneOf(type, EVENT_TYPES, 'type') : null,
    account: account ? shaped(account, ACCOUNT_ID, 'account') : null,
    cursor: cursorOf(params.get('cursor')),
    limit: limitOf(params.get('limit')),
  };
}

/** A page of events, newest first, and the head of the chain. */
export async function listEvents(
  db: Db,
  query: ReturnType<typeof eventQueryOf>,
): Promise<{
  items: EventItem[];
  next: string | null;
  head: { seq: number; hash: string } | null;
}> {
  const where: string[] = [];
  const values: unknown[] = [];
  if (query.type) {
    where.push('type = ?');
    values.push(query.type);
  }
  if (query.account) {
    where.push('account = ?');
    values.push(query.account);
  }
  if (query.cursor !== null) {
    where.push('seq < ?');
    values.push(query.cursor);
  }
  const sql = `SELECT seq, ts, account, type, meta, prev, hash FROM events${
    where.length ? ` WHERE ${where.join(' AND ')}` : ''
  } ORDER BY seq DESC LIMIT ?`;
  const { results } = await db
    .prepare(sql)
    .bind(...values, query.limit + 1)
    .all<EventRow>();
  const items = results.slice(0, query.limit).map(itemOf);
  const last = items[items.length - 1];
  const head = await db
    .prepare('SELECT seq, hash FROM events ORDER BY seq DESC LIMIT 1')
    .first<{ seq: number; hash: string }>();
  return {
    items,
    next: results.length > query.limit && last ? String(last.seq) : null,
    head: head ? { seq: Number(head.seq), hash: head.hash } : null,
  };
}

/**
 * Check a run of events, in seq order. The first event must link to `prev`
 * (the genesis by default). It names the first event that does not match.
 */
export async function verifyChain(
  items: readonly EventItem[],
  prev: string = GENESIS,
): Promise<{ ok: true } | { ok: false; seq: number; reason: string }> {
  let expectedPrev = prev;
  let expectedSeq = items[0]?.seq ?? 1;
  for (const item of items) {
    if (item.seq !== expectedSeq) return { ok: false, seq: item.seq, reason: 'a gap in seq' };
    if (item.prev !== expectedPrev) return { ok: false, seq: item.seq, reason: 'a broken link' };
    if ((await eventHash(item.prev, item)) !== item.hash) {
      return { ok: false, seq: item.seq, reason: 'a changed event' };
    }
    expectedPrev = item.hash;
    expectedSeq = item.seq + 1;
  }
  return { ok: true };
}
