/**
 * The publisher keys of Moss: `pnpm app:keys` makes the key file once and never replaces it, and
 * prints only fingerprints. The notes of an update come from the CHANGELOG.
 *
 * The keys here are throwaway keys in a temporary folder. The real key file is never read.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
// @ts-expect-error: a script of the build, in plain JavaScript
import { readPublisherKeys } from '../app/scripts/publisher.mjs';
// @ts-expect-error: a script of the build, in plain JavaScript
import { notesFor } from '../app/scripts/update.mjs';

const SCRIPT = join(import.meta.dirname, '../app/scripts/publisher.mjs');
const dir = mkdtempSync(join(tmpdir(), 'moss-keys-'));
const env = { ...process.env, MOSS_PUBLISHER_KEY: '' };

afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe('pnpm app:keys', () => {
  const file = join(dir, 'moss', 'publisher.key');

  it('makes the two keys in a file of mode 0600, in a folder of mode 0700, and prints no key', () => {
    const out = execFileSync('node', [SCRIPT, '--new', file], { encoding: 'utf8', env });
    expect(out).toContain('Public key fingerprints (SHA-256)');
    expect(out).not.toMatch(/PRIVATE KEY|BEGIN/);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(statSync(join(dir, 'moss')).mode & 0o777).toBe(0o700);
    const keys = readPublisherKeys(file);
    expect(keys.ed25519.asymmetricKeyType).toBe('ed25519');
    expect(keys.mldsa65.asymmetricKeyType).toBe('ml-dsa-65');
    // The fingerprints that it printed are the ones of the file.
    const prints = execFileSync('node', [SCRIPT, '--fingerprints', file], {
      encoding: 'utf8',
      env,
    });
    for (const line of prints.trim().split('\n')) expect(out).toContain(line);
  });

  it('never replaces a key file that is there', () => {
    const before = readFileSync(file);
    const again = spawnSync('node', [SCRIPT, '--new', file], { encoding: 'utf8', env });
    expect(again.status).toBe(1);
    expect(again.stderr).toContain('A key file is already there');
    expect(again.stdout).toBe('');
    expect(readFileSync(file).equals(before)).toBe(true);
  });

  it('says how to use it', () => {
    const r = spawnSync('node', [SCRIPT, '--nothing'], { encoding: 'utf8', env });
    expect(r.status).toBe(2);
    expect(r.stderr).toContain('--new [file]');
  });
});

describe('the notes of an update', () => {
  const log = `# Changes

## 1.1.0

Moss 1.1 updates itself.

- **Updates.** Moss looks once a day,
  and asks first.
- \`pnpm app:keys\` makes the keys.

## 1.0.0

- Old.
`;

  it('are the part of the CHANGELOG for the version, as plain lines', () => {
    expect(notesFor(log, '1.1.0')).toBe(
      'Moss 1.1 updates itself.\n\n- Updates. Moss looks once a day, and asks first.\n- pnpm app:keys makes the keys.',
    );
    expect(notesFor(log, '1.0.0')).toBe('- Old.');
    expect(notesFor(log, '2.0.0')).toBe('');
  });
});
