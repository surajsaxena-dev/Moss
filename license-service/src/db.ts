/**
 * The queries of the service, on D1. No ORM: each query is plain SQL with bound
 * values. The `Db` type is the small part of D1 that the service uses, so a test
 * can give an in-memory SQLite in its place.
 */
import type { Plan, Status } from './token.ts';
import { isoSeconds, toHex } from './token.ts';

export interface Stmt {
  bind(...values: unknown[]): Stmt;
  first<T = Record<string, unknown>>(): Promise<T | null>;
  all<T = Record<string, unknown>>(): Promise<{ results: T[] }>;
  run(): Promise<{ meta: { changes?: number } }>;
}

export interface Db {
  prepare(sql: string): Stmt;
}

// --- accounts ---

export interface AccountRow {
  id: string;
  email: string;
  plan: Plan;
  status: Status;
  created_at: string;
  last_seen: string | null;
  license_expires_at: string | null;
}

/** An account as the API shows it. */
export interface Account {
  id: string;
  email: string;
  plan: Plan;
  status: Status;
  createdAt: string;
  lastSeen: string | null;
  licenseExpiresAt: string | null;
}

export function accountOf(row: AccountRow): Account {
  return {
    id: row.id,
    email: row.email,
    plan: row.plan,
    status: row.status,
    createdAt: row.created_at,
    lastSeen: row.last_seen,
    licenseExpiresAt: row.license_expires_at,
  };
}

const ACCOUNT_COLUMNS = 'id, email, plan, status, created_at, last_seen, license_expires_at';

export function newAccountId(): string {
  return `acc_${toHex(crypto.getRandomValues(new Uint8Array(12)))}`;
}

export function accountById(db: Db, id: string): Promise<AccountRow | null> {
  return db.prepare(`SELECT ${ACCOUNT_COLUMNS} FROM accounts WHERE id = ?`).bind(id).first();
}

export function accountByEmail(db: Db, email: string): Promise<AccountRow | null> {
  return db.prepare(`SELECT ${ACCOUNT_COLUMNS} FROM accounts WHERE email = ?`).bind(email).first();
}

/** Make an account. It is null when the email has an account already. */
export async function createAccount(
  db: Db,
  email: string,
  plan: Plan,
  now: number,
): Promise<AccountRow | null> {
  const id = newAccountId();
  const result = await db
    .prepare(
      'INSERT INTO accounts (id, email, plan, status, created_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT (email) DO NOTHING',
    )
    .bind(id, email, plan, 'active', new Date(now).toISOString())
    .run();
  return result.meta.changes === 1 ? accountById(db, id) : null;
}

/** Set the status of an account. The SQL never blocks an admin account. */
export async function setStatus(db: Db, id: string, status: Status): Promise<boolean> {
  const result = await db
    .prepare("UPDATE accounts SET status = ? WHERE id = ? AND status <> ? AND plan <> 'admin'")
    .bind(status, id, status)
    .run();
  return result.meta.changes === 1;
}

/** Note that the account was seen now, with a license that ends at `expiresAt`. */
export async function touchAccount(db: Db, id: string, now: number, expiresAt: string) {
  await db
    .prepare('UPDATE accounts SET last_seen = ?, license_expires_at = ? WHERE id = ?')
    .bind(new Date(now).toISOString(), expiresAt, id)
    .run();
}

export interface AccountQuery {
  status: Status | null;
  q: string | null;
  cursor: number | null;
  limit: number;
}

/** A page of accounts, newest first. The cursor is the rowid of the last item. */
export async function listAccounts(
  db: Db,
  query: AccountQuery,
): Promise<{ items: Account[]; next: string | null }> {
  const where: string[] = [];
  const values: unknown[] = [];
  if (query.status) {
    where.push('status = ?');
    values.push(query.status);
  }
  if (query.q) {
    // A plain substring of the email or the id. LIKE wildcards in q are escaped.
    const like = `%${query.q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
    where.push("(email LIKE ? ESCAPE '\\' OR id LIKE ? ESCAPE '\\')");
    values.push(like, like);
  }
  if (query.cursor !== null) {
    where.push('rowid < ?');
    values.push(query.cursor);
  }
  const sql = `SELECT rowid AS n, ${ACCOUNT_COLUMNS} FROM accounts${
    where.length ? ` WHERE ${where.join(' AND ')}` : ''
  } ORDER BY rowid DESC LIMIT ?`;
  const { results } = await db
    .prepare(sql)
    .bind(...values, query.limit + 1)
    .all<AccountRow & { n: number }>();
  const page = results.slice(0, query.limit);
  const last = page[page.length - 1];
  return {
    items: page.map(accountOf),
    next: results.length > query.limit && last ? String(last.n) : null,
  };
}

export interface Overview {
  accounts: number;
  active: number;
  blocked: number;
  expiringSoon: number;
  flags7d: number;
}

/** The event types that count as a flag in the overview. */
export const FLAG_TYPES = ['integrity.fail', 'license.signature', 'admin.lockout'];

/** The counts of the admin overview. "Expiring soon" is an active license that ends in 3 days. */
export async function overview(db: Db, now: number): Promise<Overview> {
  const counts = await db
    .prepare(
      `SELECT COUNT(*) AS accounts,
        COALESCE(SUM(status = 'active'), 0) AS active,
        COALESCE(SUM(status = 'blocked'), 0) AS blocked,
        COALESCE(SUM(status = 'active' AND license_expires_at >= ? AND license_expires_at <= ?), 0) AS soon
      FROM accounts`,
    )
    .bind(isoSeconds(now), isoSeconds(now + 3 * 86_400_000))
    .first<{ accounts: number; active: number; blocked: number; soon: number }>();
  const flags = await db
    .prepare(`SELECT COUNT(*) AS n FROM events WHERE type IN (?, ?, ?) AND ts >= ?`)
    .bind(...FLAG_TYPES, new Date(now - 7 * 86_400_000).toISOString())
    .first<{ n: number }>();
  return {
    accounts: Number(counts?.accounts ?? 0),
    active: Number(counts?.active ?? 0),
    blocked: Number(counts?.blocked ?? 0),
    expiringSoon: Number(counts?.soon ?? 0),
    flags7d: Number(flags?.n ?? 0),
  };
}

// --- sign-in requests ---

export interface RequestRow {
  id: string;
  email: string;
  app_id: string;
  token_hash: string | null;
  poll_hash: string;
  created_at: number;
  expires_at: number;
  confirmed_at: number | null;
  done_at: number | null;
}

export async function createRequest(db: Db, row: RequestRow) {
  await db
    .prepare(
      'INSERT INTO signin_requests (id, email, app_id, token_hash, poll_hash, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    )
    .bind(
      row.id,
      row.email,
      row.app_id,
      row.token_hash,
      row.poll_hash,
      row.created_at,
      row.expires_at,
    )
    .run();
}

export function requestById(db: Db, id: string): Promise<RequestRow | null> {
  return db.prepare('SELECT * FROM signin_requests WHERE id = ?').bind(id).first();
}

/** Mark a request as confirmed. Only the first call, before it expires, does it. */
export async function confirmRequest(db: Db, id: string, now: number): Promise<boolean> {
  const result = await db
    .prepare(
      'UPDATE signin_requests SET confirmed_at = ? WHERE id = ? AND confirmed_at IS NULL AND token_hash IS NOT NULL AND expires_at >= ?',
    )
    .bind(now, id, now)
    .run();
  return result.meta.changes === 1;
}

/** Mark a confirmed request as done. Only one poll gets the session. */
export async function finishRequest(db: Db, id: string, now: number): Promise<boolean> {
  const result = await db
    .prepare(
      'UPDATE signin_requests SET done_at = ? WHERE id = ? AND done_at IS NULL AND confirmed_at IS NOT NULL',
    )
    .bind(now, id)
    .run();
  return result.meta.changes === 1;
}

// --- sessions ---

export async function createSession(
  db: Db,
  hash: string,
  accountId: string,
  appId: string,
  now: number,
  life: number,
) {
  await db
    .prepare(
      'INSERT INTO sessions (hash, account_id, app_id, created_at, expires_at) VALUES (?, ?, ?, ?, ?)',
    )
    .bind(hash, accountId, appId, now, now + life)
    .run();
}

export interface SessionRow extends AccountRow {
  app_id: string;
}

/** The account and the app of a live session, by the hash of its token. */
export function sessionByHash(db: Db, hash: string, now: number): Promise<SessionRow | null> {
  return db
    .prepare(
      `SELECT s.app_id, a.id, a.email, a.plan, a.status, a.created_at, a.last_seen, a.license_expires_at
       FROM sessions s JOIN accounts a ON a.id = s.account_id
       WHERE s.hash = ? AND s.expires_at > ?`,
    )
    .bind(hash, now)
    .first();
}

export async function deleteSession(db: Db, hash: string) {
  await db.prepare('DELETE FROM sessions WHERE hash = ?').bind(hash).run();
}

// --- clean-up ---

/** Drop the rows that are past their use. The daily cron calls this. */
export async function cleanUp(db: Db, now: number) {
  await db.prepare('DELETE FROM sessions WHERE expires_at <= ?').bind(now).run();
  await db
    .prepare('DELETE FROM signin_requests WHERE expires_at <= ?')
    .bind(now - 86_400_000)
    .run();
  await db.prepare('DELETE FROM rate WHERE expires_at <= ?').bind(now).run();
  await db
    .prepare('DELETE FROM salts WHERE day < ?')
    .bind(new Date(now).toISOString().slice(0, 10))
    .run();
}
