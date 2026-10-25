#!/usr/bin/env node
/**
 * Make a new Ed25519 license key for the license service of Moss.
 *
 * It prints two halves:
 * - the secret: the base64 of the 32-byte seed. It goes in the Cloudflare Secrets
 *   Store, and nowhere else. Never commit it, never paste it in a chat or a file.
 * - the public key: "ed25519:<base64 of the 32 raw bytes>", and its kid. The public
 *   key goes in rumi.app.json (licensing.key) of each app.
 *
 * The kid is the first 16 hex characters of the SHA-256 of the raw public key.
 * Only node:crypto is used. Run: node scripts/keygen.mjs
 */
import { createHash, generateKeyPairSync } from 'node:crypto';

const { privateKey } = generateKeyPairSync('ed25519');
const jwk = privateKey.export({ format: 'jwk' });
const seed = Buffer.from(jwk.d, 'base64url');
const raw = Buffer.from(jwk.x, 'base64url');
if (seed.length !== 32 || raw.length !== 32)
  throw new Error('The key is not a 32-byte Ed25519 key.');

const kid = createHash('sha256').update(raw).digest('hex').slice(0, 16);

console.log(`Secret (for the Secrets Store only, paste it at the prompt of
  npx wrangler secrets-store secret create <store-id> --name moss-license-key --scopes workers --remote):

  ${seed.toString('base64')}

Public key (for rumi.app.json, "licensing": { "key": ... }):

  ed25519:${raw.toString('base64')}

kid: ${kid}

Clear your terminal after you copy the secret.`);
