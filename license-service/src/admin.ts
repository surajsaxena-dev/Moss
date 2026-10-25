/**
 * The admin API: /v1/admin/*. Only a session of an account with the admin plan
 * gets in.
 *
 * Each failed try (no session, a bad session, or an account that is not admin)
 * writes an "admin.authfail" event and counts on a rate key (the salted SHA-256 of
 * the IP). At 5 failures in 15 minutes the key is locked for 15 minutes: each
 * request from it gets 429 E_RATE, even with a good session. The lock writes one
 * "admin.lockout" event and sends one alert.
 *
 * The admin plan never blocks. This is a rule of the data (and of the schema), the
 * same for each account, not a hidden branch.
 */
import {
  accountById,
  accountOf,
  createAccount,
  listAccounts,
  overview,
  type SessionRow,
  setStatus,
} from './db.ts';
import type { Ctx } from './env.ts';
import { eventQueryOf, listEvents, writeEvent } from './events.ts';
import {
  ACCOUNT_ID,
  bad,
  bearerOf,
  cursorOf,
  emailOf,
  HttpError,
  json,
  limitOf,
  oneOf,
  readBody,
  shaped,
  textOf,
} from './http.ts';
import { sessionOf } from './license.ts';
import { sendAlert } from './mail.ts';
import { hit, lock, lockedUntil, rateKey, retryAfter } from './rate.ts';
import { MINUTE, STATUSES } from './token.ts';

const FAILS = 5;
const WINDOW = 15 * MINUTE;
const LOCK = 15 * MINUTE;

/** The plans that an invite may give. An admin account is made by hand (see the README). */
const INVITE_PLANS = ['pro', 'team'] as const;

const locked = (until: number, now: number) =>
  new HttpError(
    429,
    'E_RATE',
    'Too many failed tries. Try again in 15 minutes.',
    retryAfter(until, now),
  );

// /v1/admin/<path>
export async function admin(c: Ctx, path: string): Promise<Response> {
  const db = c.env.DB;
  const key = await rateKey(
    db,
    'admin',
    c.request.headers.get('cf-connecting-ip') ?? 'unknown',
    c.now,
  );
  const until = await lockedUntil(db, key, c.now);
  if (until !== null) throw locked(until, c.now);
  const session = await sessionOf(c);
  if (session?.plan !== 'admin') return refuse(c, key, session);
  return route(c, path, session);
}

async function refuse(c: Ctx, key: string, session: SessionRow | null): Promise<never> {
  const db = c.env.DB;
  const reason = session ? 'role' : bearerOf(c.request) ? 'invalid' : 'missing';
  const account = session?.id ?? null;
  await writeEvent(db, { type: 'admin.authfail', account, meta: { reason } }, c.now);
  const count = await hit(db, key, WINDOW, c.now);
  if (count >= FAILS) {
    const until = c.now + LOCK;
    if (await lock(db, key, until, c.now)) {
      await writeEvent(db, { type: 'admin.lockout', account, meta: { failures: count } }, c.now);
      c.ctx.waitUntil(sendAlert(c.env, 'admin.lockout', account, c.now));
    }
    throw locked(until, c.now);
  }
  if (session) throw new HttpError(403, 'E_FORBIDDEN', 'This account is not an admin.');
  throw new HttpError(401, 'E_SESSION', 'Sign in as an admin.');
}

const notFound = () => new HttpError(404, 'E_NOT_FOUND', 'There is no such admin route.');
const wrongMethod = (allow: string) =>
  new HttpError(405, 'E_METHOD', `Use ${allow} here.`, { allow });

async function route(c: Ctx, path: string, me: SessionRow): Promise<Response> {
  const method = c.request.method;
  if (path === '/overview') {
    if (method !== 'GET') throw wrongMethod('GET');
    return json(await overview(c.env.DB, c.now));
  }
  if (path === '/accounts') {
    if (method === 'GET') return listRoute(c);
    if (method === 'POST') return invite(c, me);
    throw wrongMethod('GET, POST');
  }
  if (path === '/events') {
    if (method !== 'GET') throw wrongMethod('GET');
    return json(await listEvents(c.env.DB, eventQueryOf(c.url.searchParams)));
  }
  const match = /^\/accounts\/([^/]+)\/(block|unblock)$/.exec(path);
  if (match) {
    if (method !== 'POST') throw wrongMethod('POST');
    const id = shaped(match[1], ACCOUNT_ID, 'account id');
    return setRoute(c, me, id, match[2] === 'block' ? 'blocked' : 'active');
  }
  throw notFound();
}

// GET /v1/admin/accounts?status=&q=&cursor=&limit=
async function listRoute(c: Ctx): Promise<Response> {
  const params = c.url.searchParams;
  for (const key of params.keys()) {
    if (!['status', 'q', 'cursor', 'limit'].includes(key))
      throw bad(`Unknown query: ${key.slice(0, 40)}.`);
  }
  const status = params.get('status');
  const q = params.get('q');
  return json(
    await listAccounts(c.env.DB, {
      status: status ? oneOf(status, STATUSES, 'status') : null,
      q: q ? textOf(q, 'q', 100) : null,
      cursor: cursorOf(params.get('cursor')),
      limit: limitOf(params.get('limit')),
    }),
  );
}

// POST /v1/admin/accounts {email, plan}
async function invite(c: Ctx, me: SessionRow): Promise<Response> {
  const body = await readBody(c.request, ['email', 'plan']);
  const email = emailOf(body.email);
  const plan = oneOf(body.plan, INVITE_PLANS, 'plan');
  const row = await createAccount(c.env.DB, email, plan, c.now);
  if (!row) throw new HttpError(409, 'E_EXISTS', 'This email has an account already.');
  await writeEvent(
    c.env.DB,
    { type: 'admin.invite', account: row.id, meta: { plan, by: me.id } },
    c.now,
  );
  return json({ account: accountOf(row) }, 201);
}

// POST /v1/admin/accounts/:id/block {reason}
// POST /v1/admin/accounts/:id/unblock {reason}
async function setRoute(
  c: Ctx,
  me: SessionRow,
  id: string,
  status: 'active' | 'blocked',
): Promise<Response> {
  const body = await readBody(c.request, ['reason']);
  const reason = textOf(body.reason, 'reason', 200, 1);
  const db = c.env.DB;
  const account = await accountById(db, id);
  if (!account) throw new HttpError(404, 'E_NOT_FOUND', 'There is no such account.');
  if (account.plan === 'admin' && status === 'blocked') {
    throw new HttpError(409, 'E_ADMIN', 'An admin account cannot be blocked.');
  }
  if (await setStatus(db, id, status)) {
    const type = status === 'blocked' ? 'admin.block' : 'admin.unblock';
    await writeEvent(db, { type, account: id, meta: { reason, by: me.id } }, c.now);
  }
  const fresh = await accountById(db, id);
  if (!fresh) throw new HttpError(404, 'E_NOT_FOUND', 'There is no such account.');
  return json({ account: accountOf(fresh) });
}
