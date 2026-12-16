// Test helper: a key file for the tests of the tamper lock, in the format of the publisher key
// file (two PKCS#8 PEM blocks: Ed25519 and ML-DSA-65). Never the real publisher key.
//   node make-keys.mjs <file>
import { generateKeyPairSync } from 'node:crypto';
import { writeFileSync } from 'node:fs';

const pem = (key) => String(key.export({ format: 'pem', type: 'pkcs8' }));
writeFileSync(
  process.argv[2],
  pem(generateKeyPairSync('ed25519').privateKey) + pem(generateKeyPairSync('ml-dsa-65').privateKey),
  { mode: 0o600, flag: 'wx' },
);
