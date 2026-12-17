// Test helper: the known-answer files of tests/fixtures/. A throwaway key pair (never the
// publisher key) signs a message with Node's crypto.sign (OpenSSL 3.5), once for Ed25519 and once
// for ML-DSA-65. tests/seal.rs checks that Rust verifies both. Run it again only to make new files.
//   node make-fixture.mjs <folder>
import { generateKeyPairSync, sign } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ed25519PublicBytes, mldsa65PublicBytes } from '../../scripts/publisher.mjs';

const dir = process.argv[2];
const message = Buffer.from('Moss 1.0: the list of files of a sealed app.\n');
const ed = generateKeyPairSync('ed25519').privateKey;
const pq = generateKeyPairSync('ml-dsa-65').privateKey;
writeFileSync(join(dir, 'message.txt'), message);
writeFileSync(join(dir, 'ed25519.pub'), ed25519PublicBytes(ed));
writeFileSync(join(dir, 'ed25519.sig'), sign(null, message, ed));
writeFileSync(join(dir, 'mldsa65.pub'), mldsa65PublicBytes(pq));
writeFileSync(join(dir, 'mldsa65.sig'), sign(null, message, pq));
