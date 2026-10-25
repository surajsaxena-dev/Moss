/**
 * The tokens of the service: random secrets, their hashes, and the signed license.
 *
 * A license is `v1.<payload>.<sig>` (protocol v1):
 * - payload: base64url of the JSON entitlement, with its keys in a fixed order.
 * - sig: base64url of the Ed25519 signature over the ASCII bytes of `v1.<payload>`.
 *
 * The license key is the base64 of a 32-byte Ed25519 seed, the same text as a
 * secret of Rumi (kernel/src/sign/keys.ts). The public key is
 * "ed25519:<base64 of the 32 raw bytes>". The kid is the first 16 hex characters of
 * the SHA-256 of the raw public key. Only Web Crypto is used, so the same code runs
 * in a Worker and in Node.
 */

export const MINUTE = 60_000;
export const HOUR = 60 * MINUTE;
export const DAY = 24 * HOUR;

/** The life of a license. */
export const LICENSE_LIFE = 14 * DAY;
/** The clock skew that a client accepts. */
const SKEW = 5 * MINUTE;

export const PLANS = ['pro', 'team', 'admin'] as const;
export type Plan = (typeof PLANS)[number];
export const STATUSES = ['active', 'blocked'] as const;
export type Status = (typeof STATUSES)[number];

export interface License {
  v: 1;
  appId: string;
  account: string;
  plan: Plan;
  status: Status;
  issuedAt: string;
  expiresAt: string;
  kid: string;
}

/** The keys of the payload, in their order. */
const PAYLOAD_KEYS = ['v', 'appId', 'account', 'plan', 'status', 'issuedAt', 'expiresAt', 'kid'];

const ED25519 = { name: 'Ed25519' } as const;
/** The DER prefix of an Ed25519 private key (PKCS#8) made from its 32-byte seed. */
const PKCS8_SEED = hexBytes('302e020100300506032b657004220420');
const PUBLIC_KEY = /^ed25519:[A-Za-z0-9+/]{43}=$/;
const ISO_SECONDS = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;

// --- bytes and text ---

function hexBytes(hex: string): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

export function toHex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

export function toBase64(bytes: Uint8Array): string {
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s);
}

/** The bytes of base64 text. It throws on text that is not base64. */
export function fromBase64(text: string): Uint8Array<ArrayBuffer> {
  const s = atob(text);
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}

export function toBase64Url(bytes: Uint8Array): string {
  return toBase64(bytes).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** The bytes of base64url text with no padding, or null. */
export function fromBase64Url(text: string): Uint8Array<ArrayBuffer> | null {
  if (!/^[A-Za-z0-9_-]*$/.test(text) || text.length % 4 === 1) return null;
  const b64 = text.replace(/-/g, '+').replace(/_/g, '/');
  try {
    return fromBase64(b64 + '='.repeat((4 - (b64.length % 4)) % 4));
  } catch {
    return null;
  }
}

const utf8 = new TextEncoder();

/** The UTF-8 bytes of text, in a plain ArrayBuffer (the type that Web Crypto takes). */
function utf8Bytes(text: string): Uint8Array<ArrayBuffer> {
  return new Uint8Array(utf8.encode(text));
}

// --- random secrets and hashes ---

/** A new random secret: 32 bytes in base64url (43 characters). */
export function randomSecret(): string {
  return toBase64Url(crypto.getRandomValues(new Uint8Array(32)));
}

/** The SHA-256 of text, in hex. */
export async function sha256Hex(text: string | Uint8Array<ArrayBuffer>): Promise<string> {
  const data = typeof text === 'string' ? utf8Bytes(text) : text;
  return toHex(new Uint8Array(await crypto.subtle.digest('SHA-256', data)));
}

/**
 * True when a secret matches a stored SHA-256 hex. Both sides are hashes of the
 * same length, and the loop reads each character, so the time does not tell where
 * they differ.
 */
export async function matchesHash(secret: string, storedHash: string): Promise<boolean> {
  const hash = await sha256Hex(secret);
  if (hash.length !== storedHash.length) return false;
  let diff = 0;
  for (let i = 0; i < hash.length; i++) diff |= hash.charCodeAt(i) ^ storedHash.charCodeAt(i);
  return diff === 0;
}

// --- keys ---

/** The kid of a raw public key: the first 16 hex characters of its SHA-256. */
export async function kidOf(rawPublicKey: Uint8Array<ArrayBuffer>): Promise<string> {
  return (await sha256Hex(rawPublicKey)).slice(0, 16);
}

/** The 32 raw bytes of an "ed25519:<base64>" public key, or null. */
export function rawPublicKey(publicKeyText: string): Uint8Array<ArrayBuffer> | null {
  if (!PUBLIC_KEY.test(publicKeyText)) return null;
  const raw = fromBase64(publicKeyText.slice('ed25519:'.length));
  return raw.length === 32 ? raw : null;
}

export interface Signer {
  kid: string;
  /** "ed25519:<base64 of the raw public key>" */
  publicKey: string;
  sign(data: Uint8Array<ArrayBuffer>): Promise<Uint8Array<ArrayBuffer>>;
}

/**
 * A signer from the license key (the base64 of a 32-byte seed). The seed is
 * imported once to read its public half, then again as a key that cannot be
 * exported. The copies of the seed are wiped. Never log the seed.
 */
export async function signerOf(seedText: string): Promise<Signer> {
  let seed: Uint8Array<ArrayBuffer>;
  try {
    seed = fromBase64(seedText.trim());
  } catch {
    throw new Error('The license key is not base64.');
  }
  if (seed.length !== 32) throw new Error('The license key is not a 32-byte seed.');
  const pkcs8 = new Uint8Array(PKCS8_SEED.length + 32);
  pkcs8.set(PKCS8_SEED);
  pkcs8.set(seed, PKCS8_SEED.length);
  seed.fill(0);
  try {
    const open = await crypto.subtle.importKey('pkcs8', pkcs8, ED25519, true, ['sign']);
    const jwk = (await crypto.subtle.exportKey('jwk', open)) as JsonWebKey;
    const raw = fromBase64Url(jwk.x ?? '');
    if (raw?.length !== 32) throw new Error('The license key has no public half.');
    const key = await crypto.subtle.importKey('pkcs8', pkcs8, ED25519, false, ['sign']);
    return {
      kid: await kidOf(raw),
      publicKey: `ed25519:${toBase64(raw)}`,
      sign: async (data) => new Uint8Array(await crypto.subtle.sign(ED25519, key, data)),
    };
  } finally {
    pkcs8.fill(0);
  }
}

// --- the license ---

/** An ISO 8601 UTC time, to the second: 2026-10-26T09:00:00Z. */
export function isoSeconds(ms: number): string {
  return new Date(Math.floor(ms / 1000) * 1000).toISOString().replace('.000Z', 'Z');
}

/** Sign a new license that starts now and lives 14 days. */
export async function issueLicense(
  signer: Signer,
  fields: { appId: string; account: string; plan: Plan; status: Status },
  now: number,
): Promise<{ token: string; license: License }> {
  // The keys in the order of the protocol.
  const license: License = {
    v: 1,
    appId: fields.appId,
    account: fields.account,
    plan: fields.plan,
    status: fields.status,
    issuedAt: isoSeconds(now),
    expiresAt: isoSeconds(now + LICENSE_LIFE),
    kid: signer.kid,
  };
  const signed = `v1.${toBase64Url(utf8.encode(JSON.stringify(license)))}`;
  const sig = await signer.sign(utf8Bytes(signed));
  return { token: `${signed}.${toBase64Url(sig)}`, license };
}

export type Verdict =
  | { ok: true; license: License }
  | { ok: false; code: 'E_SIGNATURE' | 'E_EXPIRED' | 'E_BLOCKED'; license?: License };

function payloadOf(text: string): License | null {
  const bytes = fromBase64Url(text);
  if (!bytes) return null;
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(bytes));
  } catch {
    return null;
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const keys = Object.keys(value);
  if (keys.length !== PAYLOAD_KEYS.length || keys.some((k, i) => k !== PAYLOAD_KEYS[i]))
    return null;
  const l = value as Record<string, unknown>;
  const ok =
    l.v === 1 &&
    typeof l.appId === 'string' &&
    typeof l.account === 'string' &&
    /^acc_[A-Za-z0-9_-]{1,64}$/.test(l.account) &&
    (PLANS as readonly unknown[]).includes(l.plan) &&
    (STATUSES as readonly unknown[]).includes(l.status) &&
    typeof l.issuedAt === 'string' &&
    ISO_SECONDS.test(l.issuedAt) &&
    typeof l.expiresAt === 'string' &&
    ISO_SECONDS.test(l.expiresAt) &&
    typeof l.kid === 'string' &&
    /^[0-9a-f]{16}$/.test(l.kid);
  return ok ? (value as License) : null;
}

/**
 * Check a license as a client does (protocol v1). It fails closed, and the first
 * rule that fails wins:
 * 1. bad shape, bad JSON, v != 1, kid != the pinned kid, or a bad signature: E_SIGNATURE
 * 2. appId is not this app: E_SIGNATURE
 * 3. a life over 14 days + 1 hour, or issuedAt more than 5 minutes ahead: E_SIGNATURE
 * 4. now is more than 5 minutes past expiresAt: E_EXPIRED
 * 5. status "blocked": E_BLOCKED
 * 6. account is not the account of the session (when given): E_SIGNATURE
 */
export async function verifyLicense(
  token: string,
  publicKeyText: string,
  appId: string,
  now: number,
  account?: string,
): Promise<Verdict> {
  const fail = { ok: false, code: 'E_SIGNATURE' } as const;
  if (typeof token !== 'string' || token.length > 2048) return fail;
  const parts = token.split('.');
  if (parts.length !== 3 || parts[0] !== 'v1') return fail;
  const [, payloadText = '', sigText = ''] = parts;
  const raw = rawPublicKey(publicKeyText);
  const sig = fromBase64Url(sigText);
  const license = payloadOf(payloadText);
  if (!raw || !sig || sig.length !== 64 || !license) return fail;
  if (license.kid !== (await kidOf(raw))) return fail;
  let valid = false;
  try {
    const key = await crypto.subtle.importKey('raw', raw, ED25519, false, ['verify']);
    valid = await crypto.subtle.verify(ED25519, key, sig, utf8Bytes(`v1.${payloadText}`));
  } catch {
    valid = false;
  }
  if (!valid) return fail;
  if (license.appId !== appId) return fail;
  const issued = Date.parse(license.issuedAt);
  const expires = Date.parse(license.expiresAt);
  if (!Number.isFinite(issued) || !Number.isFinite(expires) || expires <= issued) return fail;
  if (expires - issued > LICENSE_LIFE + HOUR || issued > now + SKEW) return fail;
  if (now > expires + SKEW) return { ok: false, code: 'E_EXPIRED', license };
  if (license.status === 'blocked') return { ok: false, code: 'E_BLOCKED', license };
  if (account !== undefined && license.account !== account) return fail;
  return { ok: true, license };
}
