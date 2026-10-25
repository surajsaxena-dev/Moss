/**
 * The license token (protocol v1): sign, verify, and each rule of the client.
 * Each bad license here is signed with the right key, so only the rule under test fails.
 */
import { createPublicKey, verify } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  DAY,
  HOUR,
  isoSeconds,
  issueLicense,
  kidOf,
  LICENSE_LIFE,
  MINUTE,
  matchesHash,
  rawPublicKey,
  sha256Hex,
  signerOf,
  toBase64Url,
  verifyLicense,
} from '../src/token.ts';
import { makeKey, T0 } from './fake.ts';

const ACCOUNT = 'acc_0123456789abcdef01234567';
const fields = { appId: 'moss', account: ACCOUNT, plan: 'pro', status: 'active' } as const;

/** Sign any payload with a signer, as the service does. */
async function signPayload(seed: string, payload: Record<string, unknown>): Promise<string> {
  const signer = await signerOf(seed);
  const signed = `v1.${toBase64Url(new TextEncoder().encode(JSON.stringify(payload)))}`;
  return `${signed}.${toBase64Url(await signer.sign(new Uint8Array(new TextEncoder().encode(signed))))}`;
}

async function payloadAt(seed: string, issued: number, expires: number, extra = {}) {
  const signer = await signerOf(seed);
  return {
    v: 1,
    appId: 'moss',
    account: ACCOUNT,
    plan: 'pro',
    status: 'active',
    issuedAt: isoSeconds(issued),
    expiresAt: isoSeconds(expires),
    kid: signer.kid,
    ...extra,
  };
}

describe('the license key', () => {
  it('reads a seed in the text of Rumi and gives the same public key and kid as keygen', async () => {
    const key = makeKey();
    const signer = await signerOf(key.seed);
    expect(signer.publicKey).toBe(key.publicKey);
    expect(signer.publicKey).toMatch(/^ed25519:[A-Za-z0-9+/]{43}=$/);
    const raw = rawPublicKey(key.publicKey);
    expect(raw).not.toBeNull();
    expect(signer.kid).toBe((await sha256Hex(raw ?? new Uint8Array())).slice(0, 16));
    expect(signer.kid).toMatch(/^[0-9a-f]{16}$/);
  });

  it('refuses a seed that is not 32 bytes of base64', async () => {
    await expect(signerOf('not base64!')).rejects.toThrow(/base64/);
    await expect(signerOf(Buffer.alloc(31).toString('base64'))).rejects.toThrow(/32-byte/);
  });

  it('matches a secret to its hash, and nothing else', async () => {
    const hash = await sha256Hex('a-secret');
    expect(await matchesHash('a-secret', hash)).toBe(true);
    expect(await matchesHash('b-secret', hash)).toBe(false);
    expect(await matchesHash('a-secret', hash.slice(1))).toBe(false);
  });
});

describe('a license', () => {
  it('signs and verifies, with the keys in the order of the protocol', async () => {
    const key = makeKey();
    const signer = await signerOf(key.seed);
    const { token, license } = await issueLicense(signer, fields, T0 + 123);
    expect(token).toMatch(/^v1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);
    const payload = JSON.parse(
      Buffer.from(token.split('.')[1] ?? '', 'base64url').toString('utf8'),
    );
    expect(Object.keys(payload)).toEqual([
      'v',
      'appId',
      'account',
      'plan',
      'status',
      'issuedAt',
      'expiresAt',
      'kid',
    ]);
    expect(payload.issuedAt).toBe('2026-10-26T09:00:00Z');
    expect(payload.expiresAt).toBe('2026-11-09T09:00:00Z');
    expect(Date.parse(license.expiresAt) - Date.parse(license.issuedAt)).toBe(LICENSE_LIFE);
    expect(await verifyLicense(token, key.publicKey, 'moss', T0, ACCOUNT)).toEqual({
      ok: true,
      license: payload,
    });
  });

  it('verifies with node:crypto and the SPKI prefix of Rumi (kernel/src/sign/keys.ts)', async () => {
    const key = makeKey();
    const { token } = await issueLicense(await signerOf(key.seed), fields, T0);
    const [v, payload, sig] = token.split('.');
    const spki = Buffer.concat([
      Buffer.from('302a300506032b6570032100', 'hex'),
      Buffer.from(key.publicKey.slice(8), 'base64'),
    ]);
    const publicKey = createPublicKey({ key: spki, format: 'der', type: 'spki' });
    expect(
      verify(null, Buffer.from(`${v}.${payload}`), publicKey, Buffer.from(sig ?? '', 'base64url')),
    ).toBe(true);
  });

  it('fails E_SIGNATURE on a changed payload or a bad signature', async () => {
    const key = makeKey();
    const { token } = await issueLicense(await signerOf(key.seed), fields, T0);
    const [v, payload, sig] = token.split('.') as [string, string, string];
    const other = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    other.plan = 'admin';
    const changed = `${v}.${Buffer.from(JSON.stringify(other)).toString('base64url')}.${sig}`;
    expect(await verifyLicense(changed, key.publicKey, 'moss', T0)).toEqual({
      ok: false,
      code: 'E_SIGNATURE',
    });
    const flipped = `${v}.${payload}.${sig.startsWith('A') ? `B${sig.slice(1)}` : `A${sig.slice(1)}`}`;
    expect((await verifyLicense(flipped, key.publicKey, 'moss', T0)).ok).toBe(false);
  });

  it('fails E_SIGNATURE on a bad shape', async () => {
    const key = makeKey();
    for (const bad of ['', 'v1', 'v1.a', 'v2.a.b', 'v1.a.b.c', 'v1.!!.??']) {
      expect(await verifyLicense(bad, key.publicKey, 'moss', T0)).toEqual({
        ok: false,
        code: 'E_SIGNATURE',
      });
    }
    // Keys in another order, an extra key, and v 2: each signed with the right key.
    const p = await payloadAt(key.seed, T0, T0 + LICENSE_LIFE);
    const { v, appId, ...rest } = p;
    const reordered = { appId, v, ...rest };
    for (const payload of [reordered, { ...p, extra: 1 }, { ...p, v: 2 }, { ...p, plan: 'gold' }]) {
      const token = await signPayload(key.seed, payload);
      expect((await verifyLicense(token, key.publicKey, 'moss', T0)).ok).toBe(false);
    }
  });

  it('fails E_SIGNATURE for the key of another publisher (a wrong kid)', async () => {
    const key = makeKey();
    const other = makeKey();
    const { token } = await issueLicense(await signerOf(key.seed), fields, T0);
    expect(await verifyLicense(token, other.publicKey, 'moss', T0)).toEqual({
      ok: false,
      code: 'E_SIGNATURE',
    });
    // The right signature with a kid that is not the pinned one.
    const p = await payloadAt(key.seed, T0, T0 + LICENSE_LIFE, {
      kid: await kidOf(new Uint8Array(32)),
    });
    const token2 = await signPayload(key.seed, p);
    expect(await verifyLicense(token2, key.publicKey, 'moss', T0)).toEqual({
      ok: false,
      code: 'E_SIGNATURE',
    });
  });

  it('fails E_SIGNATURE for another app', async () => {
    const key = makeKey();
    const { token } = await issueLicense(await signerOf(key.seed), fields, T0);
    expect(await verifyLicense(token, key.publicKey, 'other-app', T0)).toEqual({
      ok: false,
      code: 'E_SIGNATURE',
    });
  });

  it('fails E_SIGNATURE for a life over 14 days + 1 hour, and accepts one just under', async () => {
    const key = makeKey();
    const long = await signPayload(
      key.seed,
      await payloadAt(key.seed, T0, T0 + LICENSE_LIFE + HOUR + 1000),
    );
    expect(await verifyLicense(long, key.publicKey, 'moss', T0)).toEqual({
      ok: false,
      code: 'E_SIGNATURE',
    });
    const edge = await signPayload(
      key.seed,
      await payloadAt(key.seed, T0, T0 + LICENSE_LIFE + HOUR),
    );
    expect((await verifyLicense(edge, key.publicKey, 'moss', T0)).ok).toBe(true);
    const backwards = await signPayload(key.seed, await payloadAt(key.seed, T0, T0 - DAY));
    expect((await verifyLicense(backwards, key.publicKey, 'moss', T0 - 2 * DAY)).ok).toBe(false);
  });

  it('fails E_SIGNATURE when issuedAt is more than 5 minutes ahead', async () => {
    const key = makeKey();
    const { token } = await issueLicense(await signerOf(key.seed), fields, T0);
    expect(await verifyLicense(token, key.publicKey, 'moss', T0 - 6 * MINUTE)).toEqual({
      ok: false,
      code: 'E_SIGNATURE',
    });
    expect((await verifyLicense(token, key.publicKey, 'moss', T0 - 4 * MINUTE)).ok).toBe(true);
  });

  it('fails E_EXPIRED more than 5 minutes past expiresAt', async () => {
    const key = makeKey();
    const { token } = await issueLicense(await signerOf(key.seed), fields, T0);
    expect(
      (await verifyLicense(token, key.publicKey, 'moss', T0 + LICENSE_LIFE + 4 * MINUTE)).ok,
    ).toBe(true);
    const late = await verifyLicense(token, key.publicKey, 'moss', T0 + LICENSE_LIFE + 6 * MINUTE);
    expect(late).toMatchObject({ ok: false, code: 'E_EXPIRED' });
  });

  it('fails E_BLOCKED for a blocked license, after the expiry rule', async () => {
    const key = makeKey();
    const signer = await signerOf(key.seed);
    const { token } = await issueLicense(signer, { ...fields, status: 'blocked' }, T0);
    expect(await verifyLicense(token, key.publicKey, 'moss', T0)).toMatchObject({
      ok: false,
      code: 'E_BLOCKED',
    });
    expect(await verifyLicense(token, key.publicKey, 'moss', T0 + 30 * DAY)).toMatchObject({
      ok: false,
      code: 'E_EXPIRED',
    });
  });

  it('fails E_SIGNATURE for the license of another account', async () => {
    const key = makeKey();
    const { token } = await issueLicense(await signerOf(key.seed), fields, T0);
    expect(
      await verifyLicense(token, key.publicKey, 'moss', T0, 'acc_ffffffffffffffffffffffff'),
    ).toEqual({
      ok: false,
      code: 'E_SIGNATURE',
    });
  });
});
