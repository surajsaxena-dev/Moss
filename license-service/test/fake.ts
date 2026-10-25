/**
 * The fakes of the tests: a D1 on the in-memory SQLite of Node (with the real
 * migration), a Resend that keeps each email, and a license key. No Cloudflare
 * runtime is needed.
 */
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { vi } from 'vitest';
import type { Db, Stmt } from '../src/db.ts';
import type { Env } from '../src/env.ts';
import { handle } from '../src/index.ts';

const MIGRATION = readFileSync(join(import.meta.dirname, '../migrations/0001_init.sql'), 'utf8');

/** A D1 (prepare, bind, first, all, run) on an in-memory SQLite, with the schema. */
export function fakeDb(): Db & { sql: DatabaseSync } {
  const sql = new DatabaseSync(':memory:');
  sql.exec(MIGRATION);
  const stmt = (query: string, values: SQLInputValue[]): Stmt => ({
    bind: (...next: unknown[]) => stmt(query, next as SQLInputValue[]),
    first: async <T>() => (sql.prepare(query).get(...values) ?? null) as T | null,
    all: async <T>() => ({ results: sql.prepare(query).all(...values) as T[] }),
    run: async () => ({ meta: { changes: Number(sql.prepare(query).run(...values).changes) } }),
  });
  return { sql, prepare: (query: string) => stmt(query, []) };
}

export interface SentMail {
  from: string;
  to: string[];
  subject: string;
  text: string;
}

/** A license key: the base64 seed and the "ed25519:" public key, as keygen.mjs makes them. */
export function makeKey(): { seed: string; publicKey: string } {
  const { privateKey } = generateKeyPairSync('ed25519');
  const jwk = privateKey.export({ format: 'jwk' });
  return {
    seed: Buffer.from(jwk.d ?? '', 'base64url').toString('base64'),
    publicKey: `ed25519:${Buffer.from(jwk.x ?? '', 'base64url').toString('base64')}`,
  };
}

export interface World {
  env: Env;
  db: ReturnType<typeof fakeDb>;
  key: { seed: string; publicKey: string };
  mails: SentMail[];
  /** Wait for the work that a request left in waitUntil (the emails). */
  settle(): Promise<void>;
  call(
    method: string,
    path: string,
    options?: { body?: unknown; token?: string; ip?: string; now?: number },
    // biome-ignore lint/suspicious/noExplicitAny: a test reads the JSON of each answer freely.
  ): Promise<{ status: number; body: any; text: string; headers: Headers }>;
  now: number;
}

export const T0 = Date.parse('2026-10-26T09:00:00Z');

/** A fresh service: its own DB, key and inbox. Resend says yes unless `mailFails`. */
export function makeWorld(
  options: { signup?: 'invite' | 'open'; mailFails?: boolean } = {},
): World {
  const db = fakeDb();
  const key = makeKey();
  const mails: SentMail[] = [];
  const pending: Promise<unknown>[] = [];
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    if (url !== 'https://api.resend.com/emails') throw new Error(`unexpected fetch: ${url}`);
    if (options.mailFails) return new Response('{}', { status: 500 });
    mails.push(JSON.parse(String(init.body)) as SentMail);
    return new Response('{"id":"m"}', { status: 200 });
  });
  const env: Env = {
    DB: db,
    LICENSE_KEY: { get: async () => key.seed },
    RESEND_API_KEY: 're_test',
    PUBLIC_URL: 'https://license.example.com',
    APP_IDS: 'moss',
    SIGNUP: options.signup ?? 'invite',
    MAIL_FROM: 'Moss <license@example.com>',
    PUBLISHER_EMAIL: 'publisher@example.com',
  };
  const world: World = {
    env,
    db,
    key,
    mails,
    now: T0,
    async settle() {
      while (pending.length) await pending.shift();
    },
    async call(method, path, opts = {}) {
      const headers: Record<string, string> = { 'cf-connecting-ip': opts.ip ?? '203.0.113.7' };
      if (opts.token) headers.authorization = `Bearer ${opts.token}`;
      if (opts.body !== undefined) headers['content-type'] = 'application/json';
      const request = new Request(`https://license.example.com${path}`, {
        method,
        headers,
        body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
      });
      const response = await handle(
        request,
        env,
        { waitUntil: (p) => pending.push(p) },
        opts.now ?? world.now,
      );
      const text = await response.text();
      let body: unknown = null;
      try {
        body = JSON.parse(text);
      } catch {
        body = null;
      }
      return { status: response.status, body, text, headers: response.headers };
    },
  };
  return world;
}

/** Add an account by hand, as the README does for the first admin. */
export function addAccount(
  world: World,
  email: string,
  plan: 'pro' | 'team' | 'admin',
  id = `acc_${randomBytes(12).toString('hex')}`,
): string {
  world.db.sql
    .prepare('INSERT INTO accounts (id, email, plan, status, created_at) VALUES (?, ?, ?, ?, ?)')
    .run(id, email, plan, 'active', new Date(world.now).toISOString());
  return id;
}

/** Sign in from start to poll, the way the app and the person do. */
export async function signIn(
  world: World,
  email: string,
): Promise<{
  session: string;
  license: string;
  account: { id: string; email: string; plan: string };
}> {
  const started = await world.call('POST', '/v1/signin/start', { body: { email, appId: 'moss' } });
  if (started.status !== 200) throw new Error(`start: ${started.status} ${started.text}`);
  await world.settle();
  const mail = world.mails.findLast((m) => m.to[0] === email);
  const link = /https:\/\/\S+/.exec(mail?.text ?? '')?.[0];
  if (!link) throw new Error('no sign-in email');
  const url = new URL(link);
  const confirmed = await world.call('POST', `${url.pathname}${url.search}`);
  if (confirmed.status !== 200) throw new Error(`confirm: ${confirmed.status}`);
  const polled = await world.call('POST', '/v1/signin/poll', {
    body: { request: started.body.request, pollSecret: started.body.pollSecret },
  });
  if (polled.status !== 200) throw new Error(`poll: ${polled.status} ${polled.text}`);
  return polled.body;
}
