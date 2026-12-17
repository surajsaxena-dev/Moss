/**
 * The global setup of the end to end tests.
 *
 * 1. Build the screens of Moss (`pnpm build` into dist).
 * 2. Build the dev server of Enigma (`cargo build -p enigma-devserver`) and the stand-in for
 *    Claude Code of enigma-assist (`fake-claude`) into target/e2e of Moss (CARGO_TARGET_DIR),
 *    so it never waits on another build.
 *
 * Set MOSS_E2E_BUILD=0 to use dist/ as it is, MOSS_E2E_DEVSERVER to use a
 * dev server binary that you built yourself, and MOSS_E2E_FAKE_CLAUDE for the stand-in.
 */
import { type ExecFileSyncOptions, execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { TestProject } from 'vitest/node';
import { MOSS, TARGET } from './harness.ts';

const quiet: ExecFileSyncOptions = { stdio: ['ignore', 'ignore', 'inherit'] };

/** Vitest sets NODE_ENV to "test": a build needs "production", or React comes in its development form. */
const production: ExecFileSyncOptions = {
  ...quiet,
  env: { ...process.env, NODE_ENV: 'production' },
};

/** The environment of cargo: rustup first on the PATH, and a build folder of our own. */
function cargoEnv(): NodeJS.ProcessEnv {
  const path = [
    '/opt/homebrew/opt/rustup/bin',
    join(homedir(), '.cargo', 'bin'),
    process.env.PATH ?? '',
  ].join(':');
  return {
    ...process.env,
    PATH: path,
    CARGO_TARGET_DIR: TARGET,
    // Three jobs, so a build of the dev server leaves room for the other builders.
    CARGO_BUILD_JOBS: process.env.CARGO_BUILD_JOBS ?? '3',
  };
}

export default function setup(project: TestProject): void {
  if (process.env.MOSS_E2E_BUILD !== '0')
    execFileSync('pnpm', ['build'], { cwd: MOSS, ...production });

  const devserver = process.env.MOSS_E2E_DEVSERVER ?? join(TARGET, 'debug', 'enigma-devserver');
  // The stand-in for Claude Code is the one program of enigma-assist (`--bins` builds it and the dev server).
  const fakeClaude = process.env.MOSS_E2E_FAKE_CLAUDE ?? join(TARGET, 'debug', 'fake-claude');
  if (
    process.env.MOSS_E2E_BUILD !== '0' &&
    !process.env.MOSS_E2E_DEVSERVER &&
    !process.env.MOSS_E2E_FAKE_CLAUDE
  )
    execFileSync('cargo', ['build', '-p', 'enigma-devserver', '-p', 'enigma-assist', '--bins'], {
      cwd: MOSS,
      ...quiet,
      env: cargoEnv(),
    });
  if (!existsSync(devserver))
    throw new Error(`${devserver} is not there. Build it: cargo build -p enigma-devserver.`);
  if (!existsSync(fakeClaude))
    throw new Error(`${fakeClaude} is not there. Build it: cargo build -p enigma-assist --bins.`);
  // A fake program of the Agent Client Protocol, for an assistant of your own (built with fake-claude).
  const fakeAcp = process.env.MOSS_E2E_FAKE_ACP ?? join(TARGET, 'debug', 'fake-acp');
  if (!existsSync(fakeAcp))
    throw new Error(`${fakeAcp} is not there. Build it: cargo build -p enigma-assist --bins.`);
  project.provide('devserver', devserver);
  project.provide('fakeClaude', fakeClaude);
  project.provide('fakeAcp', fakeAcp);
}
