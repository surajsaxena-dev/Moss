/**
 * The workflow of the checks (.github/workflows/ci.yml) stays least-privilege: a manual gate, a
 * read-only token, no secrets, no caches, every action pinned to a full commit, and the release
 * kept out. A seeded copy with each fault shows that the rules catch it.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const FILE = join(import.meta.dirname, '../.github/workflows/ci.yml');
const workflow = readFileSync(FILE, 'utf8');

/** The lines that count: no comments and no blank lines. */
const live = (text: string) =>
  text
    .split('\n')
    .map((l) => l.replace(/\s+#.*$/, ''))
    .filter((l) => l.trim() !== '' && !l.trim().startsWith('#'));

/** The triggers under `on:`, as written: only the ones that are not comments. */
function triggers(text: string): string[] {
  const lines = live(text);
  const start = lines.indexOf('on:');
  if (start < 0) return [];
  const out: string[] = [];
  for (const line of lines.slice(start + 1)) {
    if (!line.startsWith(' ')) break;
    if (/^ {2}\S/.test(line)) out.push(line.trim().replace(/:.*$/, ''));
  }
  return out;
}

/** Each rule that the workflow breaks, in words. */
function violations(text: string): string[] {
  const lines = live(text);
  const out: string[] = [];
  if (!lines.includes('permissions: {}')) out.push('the token has rights by default');
  if (lines.some((l) => /:\s*write\b/.test(l))) out.push('a job asks for a write right');
  if (lines.some((l) => /pull_request_target|workflow_run/.test(l)))
    out.push('a trigger gives untrusted code the rights of the repo');
  if (lines.some((l) => /\$\{\{\s*secrets\./.test(l))) out.push('a step reads a secret');
  if (lines.some((l) => /actions\/cache|cache:\s*(pnpm|npm|yarn)/.test(l)))
    out.push('a step keeps a cache');
  for (const l of lines.filter((l) => /^\s*(-\s*)?uses:/.test(l))) {
    if (!/@[0-9a-f]{40}$/.test(l.trim())) out.push(`an action is not pinned: ${l.trim()}`);
  }
  if (!lines.some((l) => /persist-credentials:\s*false/.test(l)))
    out.push('checkout keeps the token in git');
  if (lines.some((l) => /app:release|app:keys|MOSS_PUBLISHER_KEY|MOSS_SEAL/.test(l)))
    out.push('a release step runs in the checks');
  if (!lines.some((l) => /node scripts\/check\.mjs/.test(l)))
    out.push('the checks do not run through scripts/check.mjs');
  const on = triggers(text);
  if (on.join() !== 'workflow_dispatch') out.push(`the gate is not manual: ${on.join(', ')}`);
  return out;
}

describe('the workflow of the checks', () => {
  it('breaks no rule', () => {
    expect(violations(workflow)).toEqual([]);
  });

  it('pins the tools that it installs', () => {
    expect(workflow).toMatch(/NODE_VERSION: \d+\.\d+\.\d+/);
    expect(workflow).toMatch(/RUST_VERSION: \d+\.\d+\.\d+/);
    expect(workflow).toContain('pnpm install --frozen-lockfile');
    expect(workflow).toContain('package-manager-cache: false');
  });
});

describe('the rules catch a seeded fault', () => {
  const seeded: [string, (w: string) => string, RegExp][] = [
    ['an action on a tag', (w) => w.replace(/checkout@[0-9a-f]{40}/, 'checkout@v7'), /not pinned/],
    [
      'a pull_request_target trigger',
      (w) => w.replace('  workflow_dispatch:', '  workflow_dispatch:\n  pull_request_target:'),
      /rights of the repo/,
    ],
    [
      'a pull request trigger before the gate opens',
      (w) => w.replace('  # pull_request:', '  pull_request:'),
      /not manual/,
    ],
    [
      'a secret',
      (w) => w.replace('CARGO_TERM_COLOR: never', `TOKEN: $${'{{'} secrets.MOSS_PUBLISHER_KEY }}`),
      /reads a secret/,
    ],
    [
      'a write right',
      (w) => w.replace('      contents: read', '      contents: write'),
      /write right/,
    ],
    ['no default deny', (w) => w.replace('permissions: {}', 'permissions: write-all'), /default/],
    [
      'a release step',
      (w) => w.replace('node scripts/check.mjs', 'pnpm app:release && node scripts/check.mjs'),
      /release step/,
    ],
    [
      'a kept token',
      (w) => w.replace('persist-credentials: false', 'persist-credentials: true'),
      /keeps the token/,
    ],
  ];

  for (const [name, seed, rule] of seeded) {
    it(`finds ${name}`, () => {
      const text = seed(workflow);
      expect(text).not.toBe(workflow);
      expect(violations(text).join('\n')).toMatch(rule);
    });
  }
});
