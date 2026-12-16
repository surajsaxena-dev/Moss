// Test helper: sign the list of a bundle again, as it is on the disk, with the Ed25519 key of one
// key file and the ML-DSA-65 key of another (they may be the same file).
//   node sign-manifest.mjs <Contents> <ed25519 key file> <ml-dsa-65 key file>
import { sign } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { MANIFEST, SIGNATURES } from '../../scripts/manifest.mjs';
import { readPublisherKeys } from '../../scripts/publisher.mjs';

const [contents, edFile, pqFile] = process.argv.slice(2);
const data = readFileSync(join(contents, MANIFEST));
writeFileSync(
  join(contents, SIGNATURES),
  `${JSON.stringify({
    ed25519: sign(null, data, readPublisherKeys(edFile).ed25519).toString('hex'),
    mldsa65: sign(null, data, readPublisherKeys(pqFile).mldsa65).toString('hex'),
  })}\n`,
);
