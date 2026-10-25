/**
 * The bindings of the Worker (wrangler.toml) and their checked config.
 *
 * - DB: the D1 database.
 * - LICENSE_KEY: the Secrets Store binding. get() gives the base64 seed of the
 *   license key. The Worker reads it only to sign. It never logs it or stores it.
 * - RESEND_API_KEY: a Worker secret.
 * - PUBLIC_URL, APP_IDS, SIGNUP, MAIL_FROM, PUBLISHER_EMAIL: plain vars.
 */
import type { Db } from './db.ts';
import { APP_ID } from './http.ts';
import type { MailEnv } from './mail.ts';
import { type Signer, sha256Hex, signerOf } from './token.ts';

export interface Env extends MailEnv {
  DB: Db;
  LICENSE_KEY: { get(): Promise<string> };
  PUBLIC_URL: string;
  APP_IDS: string;
  SIGNUP: string;
}

/** The part of the execution context that the service uses. */
export interface Waiter {
  waitUntil(promise: Promise<unknown>): void;
}

export interface Config {
  /** The base URL, with no slash at the end. */
  publicUrl: string;
  appIds: string[];
  /** "invite": only an account that exists may sign in. "open": a new email makes an account. */
  signup: 'invite' | 'open';
}

/** What each route gets: the request, the bindings, the config and the time. */
export interface Ctx {
  request: Request;
  url: URL;
  env: Env;
  ctx: Waiter;
  config: Config;
  now: number;
}

/** The checked config. A bad var stops each request with E_SERVER. */
export function configOf(env: Env): Config {
  const publicUrl = (env.PUBLIC_URL ?? '').replace(/\/+$/, '');
  if (
    !/^https:\/\/[a-z0-9.-]+(:\d+)?$/.test(publicUrl) &&
    !/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(publicUrl)
  ) {
    throw new Error('config: PUBLIC_URL must be https://<host>.');
  }
  const appIds = (env.APP_IDS ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  if (appIds.length === 0 || appIds.some((id) => !APP_ID.test(id))) {
    throw new Error('config: APP_IDS must be a comma list of app ids.');
  }
  if (env.SIGNUP !== 'invite' && env.SIGNUP !== 'open') {
    throw new Error('config: SIGNUP must be "invite" or "open".');
  }
  if (!env.MAIL_FROM || !env.PUBLISHER_EMAIL)
    throw new Error('config: MAIL_FROM and PUBLISHER_EMAIL are needed.');
  return { publicUrl, appIds, signup: env.SIGNUP };
}

/** One signer per isolate. A new key (after a rotation) makes a new signer. */
let cached: { seedHash: string; signer: Signer } | null = null;

export async function signerFor(env: Env): Promise<Signer> {
  const seed = await env.LICENSE_KEY.get();
  const seedHash = await sha256Hex(seed);
  if (cached?.seedHash === seedHash) return cached.signer;
  const signer = await signerOf(seed);
  cached = { seedHash, signer };
  return signer;
}
