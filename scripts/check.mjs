#!/usr/bin/env node
/**
 * The checks of Moss in one command, with a report that keeps a skip a skip.
 *
 *   node scripts/check.mjs                      every check
 *   node scripts/check.mjs --only lint,unit     some checks: the others are "not run"
 *   node scripts/check.mjs --report out.json    also write the report as JSON
 *
 * Each check is run even when one before it failed, so the report is whole. A check whose
 * program or machine is missing is skipped, with the reason: it is never counted as passed. The
 * report also counts the tests of each check: passed, failed and skipped (a test that a check
 * skips, such as one that needs Docker, is listed as skipped, not passed).
 *
 * Exit code: 0 every check ran and passed, 1 a check failed, 2 none failed but one did not run
 * (the result is unknown).
 */
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const MOSS = fileURLToPath(new URL('..', import.meta.url));
/** The Chrome that the end to end tests drive (e2e/harness.ts). */
export const CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';

/** The PATH of the checks: rustup first, as in e2e/setup.ts, so cargo is found on a Mac. */
export function checkPath(env = process.env) {
  return ['/opt/homebrew/opt/rustup/bin', join(homedir(), '.cargo', 'bin'), env.PATH ?? ''].join(
    ':',
  );
}

/** The first line that a program prints for its version, or null when it does not run. */
export function versionOf(program, args = ['--version'], env = process.env) {
  try {
    const out = execFileSync(program, args, {
      encoding: 'utf8',
      env: { ...env, PATH: checkPath(env) },
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 20_000,
    });
    return out.trim().split('\n')[0] || null;
  } catch {
    return null;
  }
}

/** A program of node_modules/.bin, for its version. */
const bin = (name) => join(MOSS, 'node_modules', '.bin', name);

const needsNodeModules = () =>
  existsSync(join(MOSS, 'node_modules')) ? null : 'node_modules is missing: run pnpm install';
const needsCargo = () => (versionOf('cargo') ? null : 'cargo is not on the PATH');

/**
 * The checks, in the order of the pull request template. `needs` names what is missing, or null.
 * The end to end tests drive the system Chrome on a Mac with Apple silicon (e2e/harness.ts).
 */
export const CHECKS = [
  {
    id: 'typecheck',
    command: ['pnpm', 'typecheck'],
    version: [bin('tsc'), ['--version']],
    needs: needsNodeModules,
  },
  {
    id: 'lint',
    command: ['pnpm', 'lint'],
    version: [bin('biome'), ['--version']],
    needs: needsNodeModules,
  },
  {
    id: 'unit',
    command: ['pnpm', 'test'],
    counts: 'vitest',
    version: [bin('vitest'), ['--version']],
    needs: needsNodeModules,
  },
  {
    id: 'rust-test',
    command: ['cargo', 'test', '--workspace', '--locked', '--no-fail-fast'],
    counts: 'cargo',
    version: ['cargo', ['--version']],
    needs: needsCargo,
  },
  {
    id: 'rust-clippy',
    command: [
      'cargo',
      'clippy',
      '--workspace',
      '--all-targets',
      '--locked',
      '--',
      '-D',
      'warnings',
    ],
    version: ['cargo', ['clippy', '--version']],
    needs: needsCargo,
  },
  {
    id: 'e2e',
    command: ['pnpm', 'e2e'],
    counts: 'vitest',
    version: [CHROME, ['--version']],
    needs: () => {
      if (process.platform !== 'darwin' || process.arch !== 'arm64')
        return 'the end to end tests need a Mac with Apple silicon';
      if (!existsSync(CHROME)) return 'Google Chrome is not in /Applications';
      return needsNodeModules() ?? needsCargo();
    },
  },
];

/** The result of a whole run: a failure wins, then a check that did not run. */
export function summarize(results) {
  if (results.some((r) => r.status === 'fail')) return { result: 'fail', exitCode: 1 };
  if (results.length === 0 || results.some((r) => r.status !== 'pass'))
    return { result: 'unknown', exitCode: 2 };
  return { result: 'pass', exitCode: 0 };
}

const ANSI = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, 'g');
/** The output that a run keeps for its counts: the end of it. */
const KEEP = 4 * 1024 * 1024;

/**
 * The tests that a check counted, from its output: Vitest's "Tests  1 failed | 8 passed |
 * 2 skipped (11)" line, or the sum of cargo's "test result:" lines. Null when there is none.
 */
export function countTests(kind, output) {
  const text = output.replace(ANSI, '');
  if (kind === 'vitest') {
    const lines = [...text.matchAll(/^\s*Tests\s+(.+)$/gm)];
    const line = lines.at(-1)?.[1];
    if (!line) return null;
    const get = (word) => Number(line.match(new RegExp(`(\\d+) ${word}`))?.[1] ?? 0);
    return {
      passed: get('passed'),
      failed: get('failed'),
      skipped: get('skipped') + get('todo'),
    };
  }
  if (kind === 'cargo') {
    const rows = [
      ...text.matchAll(/test result: \w+\. (\d+) passed; (\d+) failed; (\d+) ignored/g),
    ];
    if (rows.length === 0) return null;
    const sum = (i) => rows.reduce((n, r) => n + Number(r[i]), 0);
    return { passed: sum(1), failed: sum(2), skipped: sum(3) };
  }
  return null;
}

/**
 * Runs a command with its output on this terminal, and keeps the end of the output. Resolves
 * with the exit code, or with the reason that the command did not end by itself.
 */
function spawnCheck(command, env) {
  const [program, ...args] = command;
  return new Promise((resolve) => {
    let output = '';
    const keep = (chunk, to) => {
      to.write(chunk);
      output = (output + chunk.toString('utf8')).slice(-KEEP);
    };
    const child = spawn(program, args, {
      cwd: MOSS,
      env: { ...env, PATH: checkPath(env) },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    child.stdout.on('data', (c) => keep(c, process.stdout));
    child.stderr.on('data', (c) => keep(c, process.stderr));
    child.on('error', (error) => resolve({ exitCode: null, reason: error.message, output }));
    child.on('close', (code, signal) => {
      if (signal) resolve({ exitCode: null, reason: `stopped by ${signal}`, output });
      else resolve({ exitCode: code, reason: null, output });
    });
  });
}

/**
 * Runs the checks whose ids are in `only` (all when it is null). The others are reported as
 * "not run". `exec` and `env` are for the tests.
 */
export async function runChecks(
  checks,
  { only = null, exec = spawnCheck, env = process.env } = {},
) {
  const results = [];
  for (const check of checks) {
    const base = { id: check.id, command: check.command.join(' ') };
    if (only && !only.includes(check.id)) {
      results.push({ ...base, status: 'skip', reason: 'not run: not in --only', version: null });
      continue;
    }
    const missing = check.needs?.() ?? null;
    if (missing) {
      results.push({ ...base, status: 'skip', reason: missing, version: null });
      continue;
    }
    const version = check.version ? versionOf(check.version[0], check.version[1], env) : null;
    const started = Date.now();
    const { exitCode, reason, output = '' } = await exec(check.command, env);
    const seconds = Math.round((Date.now() - started) / 100) / 10;
    const status = exitCode === 0 ? 'pass' : 'fail';
    const tests = check.counts ? countTests(check.counts, output) : null;
    results.push({ ...base, status, exitCode, reason, version, seconds, tests });
  }
  return results;
}

/** What a run says about its source: the version of Moss and the commit. */
export function sourceOf() {
  const pkg = JSON.parse(readFileSync(join(MOSS, 'package.json'), 'utf8'));
  let commit = null;
  let dirty = null;
  try {
    commit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: MOSS, encoding: 'utf8' }).trim();
    const status = execFileSync('git', ['status', '--porcelain', '--untracked-files=no'], {
      cwd: MOSS,
      encoding: 'utf8',
    });
    dirty = status.trim().length > 0;
  } catch {
    // Not a git checkout: the report says so with null.
  }
  return { moss: pkg.version, commit, dirty };
}

export function table(results) {
  const rows = results.map((r) => {
    const t = r.tests;
    const counted = t
      ? `, tests: ${t.passed} passed, ${t.failed} failed, ${t.skipped} skipped`
      : '';
    const detail =
      r.status === 'skip' ? r.reason : `exit ${r.exitCode ?? '-'}, ${r.seconds}s${counted}`;
    return `${r.status.toUpperCase().padEnd(5)} ${r.id.padEnd(12)} ${detail}`;
  });
  return rows.join('\n');
}

function parseArgs(argv) {
  const out = { only: null, report: null };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--only') out.only = (argv[++i] ?? '').split(',').filter(Boolean);
    else if (arg === '--report') out.report = argv[++i] ?? null;
    else throw new Error(`Unknown argument: ${arg}`);
  }
  const known = CHECKS.map((c) => c.id);
  const unknown = (out.only ?? []).filter((id) => !known.includes(id));
  if (unknown.length) throw new Error(`Unknown check: ${unknown.join(', ')} (${known.join(', ')})`);
  return out;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const startedAt = new Date().toISOString();
  const results = await runChecks(CHECKS, { only: args.only });
  const { result, exitCode } = summarize(results);
  const report = {
    ...sourceOf(),
    startedAt,
    machine: { platform: process.platform, arch: process.arch, node: process.version },
    result,
    checks: results,
  };
  if (args.report) {
    mkdirSync(dirname(args.report), { recursive: true });
    writeFileSync(args.report, `${JSON.stringify(report, null, 2)}\n`);
  }
  const skippedTests = results.reduce((n, r) => n + (r.tests?.skipped ?? 0), 0);
  const note = skippedTests ? ` (${skippedTests} tests skipped inside the checks: not passed)` : '';
  process.stdout.write(`\n${table(results)}\n\nResult: ${result}${note}\n`);
  process.exit(exitCode);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
