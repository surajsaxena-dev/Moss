/**
 * The check runner of Moss (scripts/check.mjs): a failed check blocks the run, and a check that
 * did not run leaves the result unknown, never passed.
 *
 * The checks here are synthetic: real Node processes that end as each case needs. Only the last
 * test runs the script itself, with one real check (lint).
 */
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
// @ts-expect-error: a script of the repo, in plain JavaScript
import { countTests, runChecks, summarize } from '../scripts/check.mjs';

interface Result {
  id: string;
  status: 'pass' | 'fail' | 'skip';
  exitCode?: number | null;
  reason?: string | null;
  tests?: { passed: number; failed: number; skipped: number } | null;
}

const node = (code: string) => [process.execPath, '-e', code];
const check = (
  id: string,
  code: string,
  needs: () => string | null = () => null,
  counts?: string,
) => ({ id, command: node(code), needs, counts });

const dir = mkdtempSync(join(tmpdir(), 'moss-check-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe('summarize', () => {
  it('passes only when every check ran and passed', () => {
    expect(summarize([{ status: 'pass' }, { status: 'pass' }])).toEqual({
      result: 'pass',
      exitCode: 0,
    });
  });

  it('fails when any check failed, whatever the others did', () => {
    const results = [{ status: 'pass' }, { status: 'skip' }, { status: 'fail' }];
    expect(summarize(results)).toEqual({ result: 'fail', exitCode: 1 });
  });

  it('is unknown when a check did not run, and when nothing ran', () => {
    expect(summarize([{ status: 'pass' }, { status: 'skip' }])).toEqual({
      result: 'unknown',
      exitCode: 2,
    });
    expect(summarize([])).toEqual({ result: 'unknown', exitCode: 2 });
  });
});

describe('countTests', () => {
  it('reads the Tests line of Vitest, and counts todo as skipped', () => {
    const out =
      ' Test Files  1 failed | 3 passed (4)\n      Tests  1 failed | 8 passed | 2 skipped | 1 todo (12)\n';
    expect(countTests('vitest', out)).toEqual({ passed: 8, failed: 1, skipped: 3 });
    expect(countTests('vitest', 'Tests  9 passed (9)')).toEqual({
      passed: 9,
      failed: 0,
      skipped: 0,
    });
  });

  it('adds up the test results of cargo, ignored as skipped', () => {
    const out = [
      'test result: ok. 12 passed; 0 failed; 1 ignored; 0 measured; 0 filtered out',
      'test result: FAILED. 3 passed; 2 failed; 0 ignored; 0 measured; 0 filtered out',
    ].join('\n');
    expect(countTests('cargo', out)).toEqual({ passed: 15, failed: 2, skipped: 1 });
  });

  it('says nothing when the output has no count', () => {
    expect(countTests('vitest', 'error: no tests')).toBeNull();
    expect(countTests('cargo', '')).toBeNull();
  });
});

describe('runChecks', () => {
  it('blocks the run on a seeded failing check, and still runs the checks after it', async () => {
    const results: Result[] = await runChecks([
      check('first', 'process.exit(0)'),
      check('seeded', 'process.exit(3)'),
      check('last', 'process.exit(0)'),
    ]);
    expect(results.map((r) => [r.id, r.status, r.exitCode])).toEqual([
      ['first', 'pass', 0],
      ['seeded', 'fail', 3],
      ['last', 'pass', 0],
    ]);
    expect(summarize(results).exitCode).toBe(1);
  });

  it('skips a check whose prerequisite is missing, with the reason, and never passes it', async () => {
    const results: Result[] = await runChecks([
      check('ran', 'process.exit(0)'),
      check('chrome', 'process.exit(0)', () => 'Google Chrome is not in /Applications'),
    ]);
    expect(results[1]).toMatchObject({
      status: 'skip',
      reason: 'Google Chrome is not in /Applications',
    });
    expect(summarize(results)).toEqual({ result: 'unknown', exitCode: 2 });
  });

  it('reports the checks outside --only as not run', async () => {
    const results: Result[] = await runChecks(
      [check('lint', 'process.exit(0)'), check('e2e', 'process.exit(0)')],
      { only: ['lint'] },
    );
    expect(results.map((r) => r.status)).toEqual(['pass', 'skip']);
    expect(results[1]?.reason).toMatch(/not run/);
    expect(summarize(results).result).toBe('unknown');
  });

  it('keeps the tests that a passing check skipped in its counts', async () => {
    const results: Result[] = await runChecks([
      check('unit', "console.log('      Tests  5 passed | 2 skipped (7)')", () => null, 'vitest'),
    ]);
    expect(results[0]).toMatchObject({
      status: 'pass',
      tests: { passed: 5, failed: 0, skipped: 2 },
    });
  });

  it('fails a check that a signal stopped, or whose program is missing', async () => {
    const results: Result[] = await runChecks([
      check('killed', "process.kill(process.pid, 'SIGKILL')"),
      { id: 'missing', command: [join(dir, 'no-such-program')], needs: () => null },
    ]);
    expect(results[0]).toMatchObject({
      status: 'fail',
      exitCode: null,
      reason: 'stopped by SIGKILL',
    });
    expect(results[1]).toMatchObject({ status: 'fail', exitCode: null });
    expect(results[1]?.reason).toMatch(/ENOENT/);
    expect(summarize(results).result).toBe('fail');
  });
});

describe('node scripts/check.mjs', () => {
  const script = join(import.meta.dirname, '../scripts/check.mjs');

  it('refuses a check that it does not know', () => {
    const run = spawnSync(process.execPath, [script, '--only', 'lint,nope'], { encoding: 'utf8' });
    expect(run.status).not.toBe(0);
    expect(run.stderr).toContain('Unknown check: nope');
  });

  it('runs one real check and reports the others as not run: the result is unknown', () => {
    const report = join(dir, 'report.json');
    const run = spawnSync(process.execPath, [script, '--only', 'lint', '--report', report], {
      encoding: 'utf8',
    });
    const json = JSON.parse(readFileSync(report, 'utf8'));
    expect(json.moss).toMatch(/^\d+\.\d+\.\d+$/);
    const lint = json.checks.find((c: Result) => c.id === 'lint');
    expect(lint).toMatchObject({ command: 'pnpm lint' });
    expect(lint.version).toBeTruthy();
    // Whatever lint says, five checks did not run, so the run never passes.
    expect(run.status).not.toBe(0);
    expect(json.result).toBe(lint.status === 'pass' ? 'unknown' : 'fail');
    expect(run.status).toBe(lint.status === 'pass' ? 2 : 1);
    expect(json.checks.filter((c: Result) => c.status === 'skip')).toHaveLength(5);
  }, 60_000);
});
