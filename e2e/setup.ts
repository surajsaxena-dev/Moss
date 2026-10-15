/**
 * The global setup of the end to end tests.
 *
 * 1. The desktop of the Rumi checkout: build it when it is not built.
 * 2. Moss: build it, and sign its installer with a new key for this run. The
 *    key and the installer stay in a temporary folder. The publisher key of
 *    the releases is not used.
 *
 * Set MOSS_E2E_BUILD=0 to use the build in dist/ as it is.
 */
import { type ExecFileSyncOptions, execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TestProject } from 'vitest/node';
import { MOSS, RUMI } from './harness.ts';

declare module 'vitest' {
  export interface ProvidedContext {
    /** The signed installer of Moss for this run. */
    mossPackage: string;
  }
}

const quiet: ExecFileSyncOptions = { stdio: ['ignore', 'ignore', 'inherit'] };
/** Vitest sets NODE_ENV to "test": a build needs "production", or React comes in its development form. */
const production: ExecFileSyncOptions = {
  ...quiet,
  env: { ...process.env, NODE_ENV: 'production' },
};

export default function setup(project: TestProject): () => void {
  if (!existsSync(join(RUMI, 'kernel', 'src', 'boot.ts')))
    throw new Error(`${RUMI} is not a checkout of Rumi. Set RUMI_DIR.`);
  if (!existsSync(join(RUMI, 'shell', 'dist', 'index.html')))
    execFileSync('pnpm', ['--filter', '@rumi/shell', 'build'], { cwd: RUMI, ...production });
  if (process.env.MOSS_E2E_BUILD !== '0')
    execFileSync('pnpm', ['build'], { cwd: MOSS, ...production });

  const dir = mkdtempSync(join(tmpdir(), 'moss-e2e-package-'));
  const key = join(dir, 'publisher.key');
  const out = join(dir, 'Moss-e2e.rumiapp');
  const tool = [
    '--import',
    './scripts/strip-types.ts',
    'node_modules/@rumi/app-sdk/bin/rumi-app.ts',
  ];
  execFileSync(process.execPath, [...tool, 'key', key], { cwd: MOSS, ...quiet });
  execFileSync(
    process.execPath,
    [...tool, 'pack', 'dist', 'rumi.app.json', key, out, 'package.json'],
    { cwd: MOSS, ...quiet },
  );
  project.provide('mossPackage', out);
  return () => rmSync(dir, { recursive: true, force: true });
}
