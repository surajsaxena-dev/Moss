/**
 * The rate limits of the service: a count per key in a fixed window, and a lock.
 *
 * A key is a scope and the SHA-256 of a value (an IP or an email) with the salt of
 * the day. The rate table never holds a plain IP or email, and each row expires.
 * The salt is random and new each day (UTC), so a key of one day does not match
 * a key of another day.
 */
import type { Db } from './db.ts';
import { randomSecret, sha256Hex } from './token.ts';

async function dailySalt(db: Db, now: number): Promise<string> {
  const day = new Date(now).toISOString().slice(0, 10);
  await db
    .prepare('INSERT INTO salts (day, salt) VALUES (?, ?) ON CONFLICT (day) DO NOTHING')
    .bind(day, randomSecret())
    .run();
  const row = await db
    .prepare('SELECT salt FROM salts WHERE day = ?')
    .bind(day)
    .first<{ salt: string }>();
  if (!row) throw new Error('No salt for the rate keys.');
  return row.salt;
}

/** The rate key of a value in a scope: "<scope>:<sha256(value + daily salt)>". */
export async function rateKey(db: Db, scope: string, value: string, now: number): Promise<string> {
  return `${scope}:${await sha256Hex(value + (await dailySalt(db, now)))}`;
}

/**
 * Count one hit on a key, and give the count in the current window. A window
 * starts at the first hit and lasts `windowMs`.
 */
export async function hit(db: Db, key: string, windowMs: number, now: number): Promise<number> {
  const row = await db
    .prepare(
      `INSERT INTO rate (key, count, window_start, locked_until, expires_at) VALUES (?1, 1, ?2, NULL, ?3)
       ON CONFLICT (key) DO UPDATE SET
         count = CASE WHEN rate.window_start + ?4 <= ?2 THEN 1 ELSE rate.count + 1 END,
         window_start = CASE WHEN rate.window_start + ?4 <= ?2 THEN ?2 ELSE rate.window_start END,
         expires_at = MAX(rate.expires_at, ?3)
       RETURNING count`,
    )
    .bind(key, now, now + windowMs, windowMs)
    .first<{ count: number }>();
  return Number(row?.count ?? 1);
}

/** The time when the lock of a key ends, or null when there is no lock now. */
export async function lockedUntil(db: Db, key: string, now: number): Promise<number | null> {
  const row = await db
    .prepare('SELECT locked_until FROM rate WHERE key = ? AND locked_until > ?')
    .bind(key, now)
    .first<{ locked_until: number }>();
  return row ? Number(row.locked_until) : null;
}

/**
 * Lock a key until `until`. It is true only for the call that set the lock, so a
 * lockout writes one event and sends one alert, even when two requests race.
 */
export async function lock(db: Db, key: string, until: number, now: number): Promise<boolean> {
  const result = await db
    .prepare(
      'UPDATE rate SET locked_until = ?, expires_at = MAX(expires_at, ?) WHERE key = ? AND (locked_until IS NULL OR locked_until <= ?)',
    )
    .bind(until, until, key, now)
    .run();
  return result.meta.changes === 1;
}

/** The seconds until a time, for a Retry-After header. */
export function retryAfter(until: number, now: number): Record<string, string> {
  return { 'retry-after': String(Math.max(1, Math.ceil((until - now) / 1000))) };
}
