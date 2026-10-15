/**
 * End to end: the tools of Moss in a window of Rumi, on a copy of the Gauge
 * sample repo of Rumi (an API, a worker, a web app, Postgres and Redis, with
 * known risks under load).
 *
 * - The IDE that fits: a notebook opens in Zeal, with the images of its
 *   cells from the notebook itself.
 * - Gauge: Load with an input, the risks of Code, Data, Deploy (written only
 *   with the consent "write"), Now, and the risk marks in the editor.
 * - The test lanes, the commit guard and the env doctor.
 * - The debugger: a breakpoint, the river of the pauses and the output.
 * - Gusto: its run capsule and Search Everywhere.
 * - No CSP violation and no console error.
 */
import { cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { FrameLocator, Page } from 'playwright-core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  git,
  MOSS,
  noProblems,
  openDesktop,
  openMoss,
  RUMI,
  type Rumi,
  shot,
  startRumi,
} from './harness.ts';

const FIXTURE = join(RUMI, 'services', 'gauge', 'test', 'fixtures', 'shop');
const NOTEBOOK = join(MOSS, 'test', 'fixtures', 'ledger.ipynb');

let rumi: Rumi;
let root: string;
let repoId: string;

/** Run a command of the palette by its title. */
async function command(moss: FrameLocator, title: string): Promise<void> {
  await moss.getByTestId('moss-app').press('Meta+Shift+p');
  await moss.getByTestId('code-palette-input').fill(`>${title}`);
  await moss.getByTestId('code-palette').getByText(title).first().waitFor();
  await moss.getByTestId('code-palette-input').press('Enter');
}

/** Open a file with Go to File. */
async function goToFile(moss: FrameLocator, name: string): Promise<void> {
  await moss.getByTestId('moss-app').press('Meta+p');
  await moss.getByTestId('code-palette-input').fill(name);
  await moss
    .getByTestId('code-palette')
    .getByText(name.split('/').pop() as string)
    .first()
    .waitFor();
  await moss.getByTestId('code-palette-input').press('Enter');
}

async function newPage(): Promise<{ page: Page; problems: string[]; close(): Promise<void> }> {
  const context = await rumi.browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await context.newPage();
  const problems = await openDesktop(rumi, page);
  return { page, problems, close: () => context.close() };
}

beforeAll(async () => {
  rumi = await startRumi({ name: 'tools' });
  root = join(rumi.base, 'shop');
  cpSync(FIXTURE, root, { recursive: true });
  cpSync(NOTEBOOK, join(root, 'ledger.ipynb'));
  // Tests for the test lanes: node --test, one test that passes and one that fails.
  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  pkg.scripts = { ...pkg.scripts, test: 'node --test' };
  writeFileSync(join(root, 'package.json'), `${JSON.stringify(pkg, null, 2)}\n`);
  mkdirSync(join(root, 'lib'), { recursive: true });
  // A small program for the debugger.
  mkdirSync(join(root, 'tools'), { recursive: true });
  writeFileSync(
    join(root, 'tools', 'demo.js'),
    [
      "const order = { id: 'A-17', items: [1, 2, 3] };",
      'let total = 0;',
      'for (const item of order.items) {',
      '  total += item;',
      '}',
      "console.log('total', total);",
      '',
    ].join('\n'),
  );
  mkdirSync(join(root, 'test'), { recursive: true });
  writeFileSync(join(root, 'lib', 'sum.js'), 'export const sum = (a, b) => a + b;\n');
  writeFileSync(
    join(root, 'test', 'sum.test.js'),
    [
      "import test from 'node:test';",
      "import assert from 'node:assert';",
      "import { sum } from '../lib/sum.js';",
      "test('adds two numbers', () => assert.strictEqual(sum(2, 3), 5));",
      "test('rounds the cents', () => assert.strictEqual(sum(0.1, 0.2), 0.3));",
      '',
    ].join('\n'),
  );
  writeFileSync(
    join(rumi.user, '.gitconfig'),
    '[user]\n\tname = Ada Fixture\n\temail = ada@example.com\n',
  );
  git(root, rumi.user, 'init', '-q', '-b', 'main');
  git(root, rumi.user, 'add', '-A');
  git(root, rumi.user, 'commit', '-q', '-m', 'base');
  repoId = (await rumi.cli.call<{ repo: { id: string } }>('repo.mount', { path: root })).repo.id;
});

afterAll(async () => {
  await rumi?.stop();
});

describe('Moss: the IDE that fits', () => {
  it('opens a notebook in Zeal, with the images of its cells', async () => {
    const { page, problems, close } = await newPage();
    const moss = await openMoss(page, 'soul');
    await goToFile(moss, 'ledger.ipynb');
    await moss.getByTestId('moss-zeal').waitFor();
    await moss.getByText('opened in Zeal, the IDE that fits it').waitFor();
    // The image of the first cell is a data URL from the notebook: no file to load.
    const img = moss.locator('.rumi-zc-md img.rumi-md-img').first();
    await img.waitFor({ timeout: 30_000 });
    expect(await img.getAttribute('src')).toMatch(/^data:image\/png;base64,/);
    await shot(page, 'tools-zeal-fit');
    await noProblems(page, problems);
    await close();
  });
});

describe('Moss: Gauge', () => {
  it('estimates the load, shows the risks and the data, and writes deploy files with consent', async () => {
    const { page, problems, close } = await newPage();
    const moss = await openMoss(page, 'soul');
    await moss.getByTestId('moss-gauge-open').click();
    const gauge = moss.getByTestId('gauge');
    await gauge.waitFor();
    // Load: the parts of the repo, and a new number of users.
    await moss.getByTestId('gauge-parts').getByText('worker', { exact: true }).waitFor();
    await moss.getByTestId('gauge-users-input').fill('200,000');
    await moss.getByTestId('gauge-users-input').press('Enter');
    await gauge.getByText('1,333').first().waitFor();
    await moss
      .getByTestId('gauge-clouds')
      .getByText(/From a price table in Rumi/)
      .waitFor();
    await shot(page, 'tools-gauge-load');
    // Code: the risks under load, with their places.
    await moss.getByTestId('gauge-tab-code').click();
    await moss.getByTestId('gauge-risks').getByText('Blocks the event loop.').waitFor();
    await moss.getByTestId('gauge-risks').getByText('api/auth.ts:9').waitFor();
    // Data: the tables of Postgres.
    await moss.getByTestId('gauge-tab-data').click();
    await moss.getByTestId('gauge-data').getByText('orders').first().waitFor();
    // Deploy: the files, then a write that needs the consent "write".
    await moss.getByTestId('gauge-tab-deploy').click();
    await moss.getByTestId('gauge-file-values.yaml').waitFor();
    await moss.getByTestId('gauge-file-text').getByText('replicas').first().waitFor();
    await moss.getByTestId('gauge-format-terraform').click();
    await moss.getByTestId('gauge-file-main.tf').waitFor();
    await moss.getByTestId('gauge-format-helm').click();
    await moss.getByTestId('gauge-file-values.yaml').waitFor();
    await moss.getByTestId('gauge-deploy').getByTestId('allow-write').click();
    await moss.getByTestId('gauge-write').click();
    await expect.poll(() => existsSync(join(root, 'deploy'))).toBe(true);
    await moss.getByTestId('gauge-write').filter({ hasText: 'The repo has these files' }).waitFor();
    await shot(page, 'tools-gauge-deploy');
    // Now: the processes that Moss started (none yet).
    await moss.getByTestId('gauge-tab-now').click();
    await moss.getByTestId('gauge-now').waitFor();
    await page.keyboard.press('Escape');
    await gauge.waitFor({ state: 'detached' });
    // The risk marks of Gauge in the editor.
    await goToFile(moss, 'api/auth.ts');
    await moss.locator('.cm-rumi-risk', { hasText: 'Blocks the event loop' }).waitFor();
    await shot(page, 'tools-risk-marks');
    await noProblems(page, problems);
    await close();
  });
});

describe('Moss: the test lanes, the commit guard and the env doctor', () => {
  it('runs the tests, stops a commit with a secret, and shows the tools of the repo', async () => {
    await rumi.cli.call('repo.allow', { repoId, scope: 'shell' });
    await rumi.cli.call('repo.allow', { repoId, scope: 'write' });
    await rumi.cli.call('secret.set', { name: 'pay', value: 'sk-e2e-guard-4d7f2a91' });
    const { page, problems, close } = await newPage();
    const moss = await openMoss(page, 'soul');
    // The test lanes: one test passes, one fails.
    await command(moss, 'Tests: Show the Test Lanes');
    await moss.getByTestId('tests-panel').waitFor();
    await moss.getByTestId('tests-run-all').click();
    await moss
      .getByTestId('tests-panel')
      .getByText('rounds the cents')
      .waitFor({ timeout: 60_000 });
    await moss.getByTestId('tests-panel').getByText('adds two numbers').waitFor();
    await shot(page, 'tools-test-lanes');
    // The commit guard: a staged file with a value of the vault stops the commit.
    writeFileSync(join(root, 'lib', 'pay.js'), "export const key = 'sk-e2e-guard-4d7f2a91';\n");
    git(root, rumi.user, 'add', 'lib/pay.js');
    await moss.getByTestId('code-side-scm').click();
    await moss.getByTestId('moss-scm-message').fill('Add the pay key');
    await moss.getByTestId('moss-scm-commit').click();
    await moss.getByTestId('guard-sheet').waitFor();
    await moss.getByTestId('guard-sheet').getByText('lib/pay.js:1').waitFor();
    expect(await moss.getByTestId('guard-sheet').textContent()).not.toContain('sk-e2e-guard');
    expect(await moss.getByTestId('guard-commit-anyway').count()).toBe(0);
    await shot(page, 'tools-commit-guard');
    await moss.getByTestId('guard-cancel').click();
    await moss.getByTestId('guard-sheet').waitFor({ state: 'detached' });
    expect(git(root, rumi.user, 'log', '-1', '--format=%s')).toBe('base');
    git(root, rumi.user, 'reset', '-q', 'lib/pay.js');
    // The env doctor: Node is ready.
    await command(moss, 'Moss: Env Doctor');
    await moss.getByTestId('env-sheet').waitFor();
    await moss.getByTestId('env-check-node').waitFor({ timeout: 30_000 });
    await shot(page, 'tools-env-doctor');
    await moss.getByTestId('env-close').click();
    await moss.getByTestId('env-sheet').waitFor({ state: 'detached' });
    await noProblems(page, problems);
    await close();
  });
});

describe('Moss: the debugger and Gusto', () => {
  it('pauses at a breakpoint, steps, keeps the pauses on the river, and runs to the end', async () => {
    await rumi.cli.call('repo.allow', { repoId, scope: 'shell' });
    const { page, problems, close } = await newPage();
    const moss = await openMoss(page, 'soul');
    await goToFile(moss, 'tools/demo.js');
    // A breakpoint on line 4 (F9 at the caret line), then F5 starts the file in front.
    await moss
      .getByTestId('code-editor')
      .locator('.cm-line', { hasText: 'total += item;' })
      .click();
    await page.keyboard.press('F9');
    await page.keyboard.press('F5');
    const capsule = moss.getByTestId('moss-debug-capsule');
    await capsule.getByText(/Paused at a breakpoint/).waitFor({ timeout: 60_000 });
    await moss.getByTestId('debug-stack').waitFor();
    await moss.getByTestId('debug-values').getByText('total').first().waitFor();
    await shot(page, 'tools-debug-paused');
    // The river of the pauses is in the panel.
    await command(moss, 'Debug: Show the Pauses and the Output');
    await moss.getByTestId('debug-river').waitFor();
    // F5 again: the next pause at the same breakpoint (the loop).
    await moss.getByTestId('code-editor').locator('.cm-content').click();
    await page.keyboard.press('F5');
    await expect
      .poll(() => moss.locator('[data-testid^="debug-pause-"]').count())
      .toBeGreaterThan(1);
    await shot(page, 'tools-debug-river');
    // Remove the breakpoint and run to the end.
    await moss
      .getByTestId('code-editor')
      .locator('.cm-line', { hasText: 'total += item;' })
      .click();
    await page.keyboard.press('F9');
    await page.keyboard.press('F5');
    await moss.getByTestId('debug-output').getByText('total 6').waitFor({ timeout: 30_000 });
    await noProblems(page, problems);
    await close();
  });

  it('shows the run capsule of Gusto and its Search Everywhere', async () => {
    const { page, problems, close } = await newPage();
    const moss = await openMoss(page, 'gusto');
    await moss.getByTestId('gusto-run-capsule').waitFor();
    // Shift, Shift: Search Everywhere, with its tabs.
    await moss.getByTestId('moss-app').press('Shift');
    await moss.getByTestId('moss-app').press('Shift');
    await moss.getByTestId('everywhere').waitFor();
    await moss.getByTestId('code-palette-input').fill('orders');
    await moss.getByTestId('everywhere-tab-files').click();
    await moss.getByTestId('everywhere').getByText('orders.ts').first().waitFor();
    await shot(page, 'tools-gusto-everywhere');
    await page.keyboard.press('Escape');
    await moss.getByTestId('everywhere').waitFor({ state: 'detached' });
    await noProblems(page, problems);
    await close();
  });
});
