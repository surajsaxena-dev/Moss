/**
 * End to end: Gusto's launch path on the dev server of Enigma, on a small Node repo
 * that the test makes (a build script, a test, and settings with no value).
 *
 * - Gusto opens to six steps: Read, Prepare, Build, Test, Run locally and Ship, each with its
 *   state and a short status. A click on a step opens its panel (Plan, Run, Logs).
 * - Read, Prepare, Build and Test run in task terminals: the exit code comes back as an event,
 *   and each run stays in the Logs (and after a reload).
 * - A failed test shows its output; the assistant card says plainly that no assistant is there,
 *   and the steps still run.
 * - A fact that names a file opens it in the code view, at its line; the code view comes back to
 *   the launch path with the switch.
 * - The local cloud: four clouds, what Moss writes, the preview of every file before Save (and
 *   Cancel leaves the repo as it was), the toggle for services that run their own containers,
 *   and Ship, which only writes a script for a real cloud.
 * - With MOSS_E2E_DOCKER=1 (Docker and the image of the emulator are needed): Start and Stop of
 *   the local AWS.
 * - No CSP violation and no console error.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { Locator, Page } from 'playwright-core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type Env, mossFrame, noProblems, openMoss, openPage, shot, startEnv } from './harness.ts';

const DOCKER = process.env.MOSS_E2E_DOCKER === '1';

/**
 * The test home gets a Docker context with the socket of yours (Docker Desktop, Colima, OrbStack,
 * Kiri and the like), and the folder of your CLI plugins (`docker compose`): the docker of Enigma and
 * the docker of its task terminals read the home, as in Moss.app. No other setting of yours is copied.
 */
function shareDockerSocket(home: string): void {
  const host =
    process.env.DOCKER_HOST ||
    execFileSync('docker', ['context', 'inspect', '--format', '{{.Endpoints.docker.Host}}'], {
      encoding: 'utf8',
    }).trim();
  const config = ['--config', join(home, '.docker')];
  execFileSync('docker', [...config, 'context', 'create', 'moss-e2e', '--docker', `host=${host}`]);
  execFileSync('docker', [...config, 'context', 'use', 'moss-e2e']);
  const file = join(home, '.docker', 'config.json');
  const settings = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
  settings.cliPluginsExtraDirs = [join(homedir(), '.docker', 'cli-plugins')];
  writeFileSync(file, JSON.stringify(settings, null, 2));
}

let env: Env;
let root: string;
let repoId: string;

/** A small Node repo: a build that writes dist/app.js, and two tests that pass. */
function makeRepo(base: string): string {
  const dir = join(base, 'orders-node');
  mkdirSync(join(dir, 'scripts'), { recursive: true });
  mkdirSync(join(dir, 'src'), { recursive: true });
  mkdirSync(join(dir, 'test'), { recursive: true });
  writeFileSync(
    join(dir, 'package.json'),
    `${JSON.stringify(
      {
        name: 'orders-node',
        version: '1.0.0',
        private: true,
        engines: { node: '>=20' },
        scripts: { build: 'node scripts/build.js', test: 'node --test' },
      },
      null,
      2,
    )}\n`,
  );
  writeFileSync(
    join(dir, 'scripts', 'build.js'),
    [
      "const fs = require('node:fs');",
      "fs.mkdirSync('dist', { recursive: true });",
      "fs.writeFileSync('dist/app.js', 'console.log(\"orders\");\\n');",
      "console.log('built dist/app.js');",
      '',
    ].join('\n'),
  );
  writeFileSync(
    join(dir, 'src', 'orders.js'),
    'module.exports = { total: (items) => items.reduce((a, b) => a + b, 0) };\n',
  );
  writePassingTest(dir);
  // The packages are "installed": with no node_modules the engine plans an npm install for Prepare.
  mkdirSync(join(dir, 'node_modules'), { recursive: true });
  writeFileSync(join(dir, 'node_modules', '.keep'), '');
  writeFileSync(join(dir, '.env.example'), 'DB_PASSWORD=\nAWS_REGION=\nPORT=3000\n');
  return dir;
}

function writePassingTest(dir: string): void {
  writeFileSync(
    join(dir, 'test', 'orders.test.js'),
    [
      "const test = require('node:test');",
      "const assert = require('node:assert');",
      "const { total } = require('../src/orders.js');",
      "test('adds the items', () => assert.strictEqual(total([1, 2, 3]), 6));",
      "test('adds nothing', () => assert.strictEqual(total([]), 0));",
      '',
    ].join('\n'),
  );
}

function writeFailingTest(dir: string): void {
  writeFileSync(
    join(dir, 'test', 'orders.test.js'),
    [
      "const test = require('node:test');",
      "const assert = require('node:assert');",
      "const { total } = require('../src/orders.js');",
      "test('adds the items', () => assert.strictEqual(total([1, 2, 3]), 7));",
      '',
    ].join('\n'),
  );
}

beforeAll(async () => {
  env = await startEnv({ name: 'launch' });
  if (DOCKER) shareDockerSocket(env.user);
  root = makeRepo(env.base);
  repoId = (await env.engine.mount(root)).repo.id;
  // The consents are given before the page opens: the sheets that ask for them are for another test.
  await env.engine.grant(repoId, 'shell');
  await env.engine.grant(repoId, 'write');
});

afterAll(async () => {
  await env?.stop();
});

async function newPage(
  theme: 'midnight' | 'pastel' = 'midnight',
): Promise<{ page: Page; moss: Locator; problems: string[]; close(): Promise<void> }> {
  const context = await env.browser.newContext({ viewport: { width: 1440, height: 1000 } });
  const page = await context.newPage();
  const problems = await openPage(env, page, theme);
  const moss = await openMoss(page, 'gusto');
  await moss.getByTestId('launch-room').waitFor({ timeout: 30_000 });
  return { page, moss, problems, close: () => context.close() };
}

/** The text of a part of the page, or "" when it is not there. */
const textOf = async (loc: Locator): Promise<string> =>
  (await loc.textContent().catch(() => '')) ?? '';

/** Wait until a part of the page has the text (a string is a part of it; a RegExp is a pattern). */
async function hasText(loc: Locator, want: string | RegExp, ms = 30_000): Promise<void> {
  await expect
    .poll(
      async () =>
        typeof want === 'string'
          ? (await textOf(loc)).includes(want)
          : want.test(await textOf(loc)),
      {
        timeout: ms,
        message: `the text ${String(want)} in ${String(loc)}`,
      },
    )
    .toBe(true);
}

/** Wait until a part of the page does not have the text. */
async function lacksText(loc: Locator, text: string, ms = 30_000): Promise<void> {
  await expect.poll(async () => (await textOf(loc)).includes(text), { timeout: ms }).toBe(false);
}

/** Wait until the whole text of a part of the page is this. */
async function textIs(loc: Locator, want: string, ms = 30_000): Promise<void> {
  await expect.poll(async () => (await textOf(loc)).trim(), { timeout: ms }).toBe(want);
}

async function attrIs(
  loc: Locator,
  name: string,
  want: string | RegExp,
  ms = 30_000,
): Promise<void> {
  await expect
    .poll(
      async () => {
        const v = (await loc.getAttribute(name).catch(() => null)) ?? '';
        return typeof want === 'string' ? v === want : want.test(v);
      },
      { timeout: ms, message: `${name} of ${String(loc)}` },
    )
    .toBe(true);
}

async function enabled(loc: Locator, want: boolean, ms = 30_000): Promise<void> {
  await expect.poll(() => loc.isEnabled().catch(() => !want), { timeout: ms }).toBe(want);
}

async function checked(loc: Locator, want: boolean): Promise<void> {
  await expect.poll(() => loc.isChecked(), { timeout: 10_000 }).toBe(want);
}

/** Run a command of Gusto by its title: Find Anything has a tab for its actions (⇧⌘A). */
async function command(moss: Locator, title: string): Promise<void> {
  await moss.getByTestId('moss-app').press('Meta+Shift+a');
  await moss.getByTestId('code-palette-input').fill(title);
  await moss.getByTestId('everywhere').getByText(title).first().waitFor();
  await moss.getByTestId('code-palette-input').press('Enter');
}

const step = (moss: Locator, n: number) => moss.getByTestId(`launch-step-${n}`);
const status = (moss: Locator, n: number) => moss.getByTestId(`launch-status-${n}`);

/** Wait for a step to be in a state (the thread shows it in data-state). */
async function waitState(moss: Locator, n: number, state: string, ms = 90_000): Promise<void> {
  await moss
    .locator(`[data-testid="launch-status-${n}"][data-state="${state}"]`)
    .waitFor({ timeout: ms });
}

/** Choose a step and a tab of its panel. */
async function open(
  moss: Locator,
  n: number,
  tab: 'plan' | 'run' | 'logs' = 'plan',
): Promise<void> {
  await step(moss, n).click();
  await moss.locator(`[data-testid="launch-panel"][data-step="${n}"]`).waitFor();
  await moss.getByTestId(`launch-tab-${tab}`).click();
}

describe('Gusto: the launch path', () => {
  it('opens to six steps, each with its state and a short status', async () => {
    const { page, moss, problems, close } = await newPage();
    await moss.getByTestId('launch-thread').waitFor({ timeout: 60_000 });
    for (const [n, name] of [
      [1, 'Read'],
      [2, 'Prepare'],
      [3, 'Build'],
      [4, 'Test'],
      [5, 'Run locally'],
      [6, 'Ship'],
    ] as const)
      await attrIs(step(moss, n), 'aria-label', new RegExp(`^Step ${n}, ${name}:`));
    // A fresh repo: Read and Prepare pass at once, Build is ready, the rest wait, and Run locally
    // has nothing to run yet.
    await waitState(moss, 1, 'pass');
    await waitState(moss, 2, 'pass');
    await waitState(moss, 3, 'wait');
    await waitState(moss, 4, 'wait');
    await waitState(moss, 5, 'needs');
    await hasText(status(moss, 3), 'Not run yet');
    await hasText(status(moss, 4), 'Waits for step 3');
    await hasText(status(moss, 5), 'Not set up yet');
    await hasText(moss.getByTestId('launch-count-pass'), '2 of 6');
    await hasText(moss.getByTestId('launch-count-last'), 'None yet');
    await textIs(moss.getByTestId('launch-run-from'), 'Run from step 3');
    await textIs(moss.getByTestId('launch-title'), 'Launch orders-node');
    // The step in front is the first one that does not pass.
    await attrIs(moss.getByTestId('launch-panel'), 'data-step', '3');
    await shot(page, 'launch-path-fresh');
    await noProblems(page, problems);
    await close();
  });

  it('shows the plan of a step: what it does, its command, its facts and why', async () => {
    const { moss, problems, page, close } = await newPage();
    await open(moss, 3, 'plan');
    await hasText(moss.getByTestId('launch-command'), 'build');
    await hasText(moss.getByTestId('launch-panel'), 'in the repo folder');
    await hasText(moss.getByTestId('launch-does'), /\S/);
    await moss.getByText('Why this step').click();
    // The arrow keys move between the steps, as between tabs.
    await step(moss, 3).focus();
    await page.keyboard.press('ArrowRight');
    await attrIs(moss.getByTestId('launch-panel'), 'data-step', '4');
    await page.keyboard.press('ArrowLeft');
    await attrIs(moss.getByTestId('launch-panel'), 'data-step', '3');
    await open(moss, 2, 'plan');
    // The settings with no value come from .env.example.
    await hasText(moss.getByTestId('launch-panel'), 'settings have no value yet');
    await hasText(moss.getByTestId('launch-panel'), 'DB_PASSWORD');
    await noProblems(page, problems);
    await close();
  });

  it('runs Read and Prepare, then Build and Test in task terminals, and keeps each run', async () => {
    const { page, moss, problems, close } = await newPage();
    await open(moss, 1, 'plan');
    await moss.getByTestId('launch-run-step').click();
    await moss.getByTestId('launch-run-tab').waitFor();
    await attrIs(moss.getByTestId('launch-run-tab'), 'data-run-state', 'pass');
    await hasText(moss.getByTestId('launch-output'), '✓');

    // "Run from step 3": Build, then Test.
    await moss.getByTestId('launch-run-from').click();
    await waitState(moss, 3, 'pass');
    await waitState(moss, 4, 'pass');
    await hasText(status(moss, 3), 'Passed in');
    // The run stops at step 5: it has nothing to run yet.
    await textIs(moss.getByTestId('launch-run-from'), 'Run from step 5');
    await hasText(moss.getByTestId('launch-strip-text'), '2 of 6 passed');

    // The Run tab: a bar for each part and the output of the build.
    await open(moss, 3, 'run');
    await hasText(moss.getByTestId('launch-output'), 'built dist/app.js');
    expect(await moss.locator('.lp-bar').count()).toBeGreaterThan(0);
    expect(existsSync(join(root, 'dist', 'app.js'))).toBe(true);
    await shot(page, 'launch-path-run-tab');

    // The Logs tab: the run, with its result and its time.
    await open(moss, 4, 'logs');
    await hasText(moss.getByTestId('launch-log-row').first(), 'Passed');
    await shot(page, 'launch-path-logs');

    // The runs stay after a reload, in the storage of the browser.
    await page.reload();
    await moss.getByTestId('launch-room').waitFor({ timeout: 60_000 });
    await open(moss, 3, 'logs');
    await hasText(moss.getByTestId('launch-log-row').first(), 'Passed');
    await lacksText(moss.getByTestId('launch-count-last'), 'None yet');
    await noProblems(page, problems);
    await close();
  });

  it('shows a failed test with its output, and the steps run with no assistant', async () => {
    writeFailingTest(root);
    const { page, moss, problems, close } = await newPage();
    await open(moss, 4, 'plan');
    await moss.getByTestId('launch-run-step').click();
    await waitState(moss, 4, 'fail');
    await hasText(status(moss, 4), /fail/i);
    await moss.getByTestId('launch-tab-run').click();
    await hasText(moss.getByTestId('launch-output'), /not ok|fail|expected/i);
    // The status bar says plainly that the assistant is not there; the step still runs.
    await hasText(moss.getByTestId('launch-helper-off'), 'The assistant is not available.');
    await hasText(moss.getByTestId('launch-helper-off'), 'The steps work without it.');
    await shot(page, 'launch-path-failed');
    // The test is fixed; the step passes at the next run.
    writePassingTest(root);
    await moss.getByTestId('launch-run-step').click();
    await waitState(moss, 4, 'pass');
    await open(moss, 4, 'logs');
    await hasText(moss.getByTestId('launch-log-row').nth(0), 'Passed');
    await hasText(moss.getByTestId('launch-log-row').nth(1), 'Failed');
    await noProblems(page, problems);
    await close();
  });

  it('opens a file that a step names in the code view, and comes back to the launch path', async () => {
    const { page, moss, problems, close } = await newPage();
    await open(moss, 1, 'plan');
    // The facts of Read name package.json: a click opens it in the code view.
    await moss.getByTestId('launch-fact-open').first().click();
    await moss.getByTestId('code-editor').first().waitFor({ timeout: 30_000 });
    await moss.getByTestId('launch-path').waitFor({ state: 'detached' });
    await shot(page, 'launch-path-code-view');
    // The code of Gusto is there as it was: its commands are in the palette.
    await command(moss, 'Gusto: Show the Launch Path');
    await moss.getByTestId('launch-path').waitFor();
    // The switch of the head goes to the code and back too.
    await moss.getByTestId('launch-view-code').click();
    await moss.getByTestId('code-editor').first().waitFor({ timeout: 30_000 });
    await command(moss, 'Gusto: Show the Launch Path');
    await moss.getByTestId('launch-path').waitFor();
    await noProblems(page, problems);
    await close();
  });
});

describe('Gusto: the local cloud and Ship', () => {
  it('opens from step 5 with four clouds, and shows what Moss writes in plain words', async () => {
    const { page, moss, problems, close } = await newPage();
    await open(moss, 5, 'plan');
    await moss.getByTestId('launch-open-cloud').click();
    await moss.getByTestId('cloud-room').waitFor();
    // Deploy is a metal button: it shows even before the light of WebGL has drawn (or never does).
    await moss.getByTestId('metal').locator('.metal-fx-root').waitFor({ state: 'attached' });
    expect(await moss.getByTestId('cloud-toggle').isVisible()).toBe(true);
    await textIs(moss.getByTestId('cloud-toggle'), 'Deploy locally');
    // The six steps of a deploy, each with its state in a word.
    await hasText(moss.getByTestId('cloud-steps'), 'Write the files');
    await hasText(moss.getByTestId('cloud-steps'), 'Ready');
    await hasText(moss.getByTestId('cloud-steps'), 'Make the resources');
    for (const [id, port] of [
      ['aws', '4566'],
      ['azure', '4577'],
      ['gcp', '4588'],
      ['oci', '4599'],
    ] as const)
      await hasText(moss.getByTestId(`cloud-card-${id}`), port);
    await hasText(moss.getByTestId('cloud-path'), 'localhost:4566');
    await hasText(moss.getByTestId('cloud-compose'), '127.0.0.1:4566:4566');
    // The code of this repo calls no cloud, so it needs no resource: the list is left out.
    await hasText(moss.getByTestId('cloud-calls'), 'no cloud service');
    expect(await moss.getByTestId('cloud-needs').count()).toBe(0);
    await moss.getByTestId('cloud-card-gcp').click();
    await hasText(moss.getByTestId('cloud-path'), 'localhost:4588');
    await hasText(moss.getByTestId('cloud-compose'), '127.0.0.1:4588:4588');
    // Google Cloud has no console page, and nothing runs: the console button says so. Deploy
    // still works: it shows the files first.
    await enabled(moss.getByTestId('cloud-console'), false);
    await hasText(moss.getByTestId('cloud-no-console'), 'Google Cloud has no web console yet.');
    await enabled(moss.getByTestId('cloud-toggle'), true);
    await moss.getByTestId('cloud-card-aws').click();
    await shot(page, 'launch-local-cloud');
    await noProblems(page, problems);
    await close();
  });

  it('shows every file in a preview first; Cancel leaves the repo, Save writes the files', async () => {
    const { page, moss, problems, close } = await newPage();
    await moss.getByTestId('launch-local-cloud').click();
    await moss.getByTestId('cloud-room').waitFor();
    await enabled(moss.getByTestId('cloud-write'), true);
    await moss.getByTestId('cloud-write').click();
    const sheet = moss.getByTestId('preview-sheet');
    await sheet.waitFor();
    await hasText(sheet, 'The local cloud wants to write');
    const paths = await sheet.getByTestId('preview-path').allTextContents();
    expect(paths).toEqual(expect.arrayContaining(['compose.local.yml', '.env.local']));
    // Every file shows the lines that it adds.
    for (const adds of await sheet.getByTestId('preview-adds').allTextContents())
      expect(adds).toMatch(/^\+\d+ lines?$/);
    await shot(page, 'launch-preview-sheet');
    // Cancel: nothing is written.
    await sheet.getByTestId('preview-cancel').click();
    await sheet.waitFor({ state: 'detached' });
    expect(existsSync(join(root, 'compose.local.yml'))).toBe(false);
    expect(existsSync(join(root, '.env.local'))).toBe(false);
    // Again, and Save.
    await moss.getByTestId('cloud-write').click();
    await sheet.waitFor();
    await sheet.getByTestId('preview-save').click();
    await sheet.waitFor({ state: 'detached' });
    const compose = readFileSync(join(root, 'compose.local.yml'), 'utf8');
    expect(compose).toContain('127.0.0.1:4566:4566');
    expect(compose).not.toContain('docker.sock');
    expect(compose).not.toContain(':latest');
    expect(readFileSync(join(root, '.env.local'), 'utf8')).toContain(
      'AWS_ENDPOINT_URL=http://localhost:4566',
    );
    // Step 5 has a way to start now: the plan read the repo again.
    await moss.getByTestId('cloud-back').click();
    await waitState(moss, 5, 'wait', 30_000);
    await noProblems(page, problems);
    await close();
  });

  it('keeps the toggle for services that run their own containers off, and asks again', async () => {
    const { moss, problems, page, close } = await newPage();
    await moss.getByTestId('launch-local-cloud').click();
    // The choice is folded under Advanced.
    await moss.getByTestId('cloud-more-advanced').click();
    const box = moss.getByTestId('cloud-heavy');
    await box.waitFor();
    await checked(box, false);
    await hasText(moss.getByTestId('cloud-heavy-label'), 'Off. Turning it on gives');
    await box.check();
    await hasText(
      moss.getByTestId('cloud-heavy-label'),
      'On. The local cloud has control of Docker',
    );
    // The files change with it: the Docker socket comes in only now.
    await hasText(moss.getByTestId('cloud-compose'), 'docker.sock', 30_000);
    await box.uncheck();
    await lacksText(moss.getByTestId('cloud-compose'), 'docker.sock', 30_000);
    await noProblems(page, problems);
    await close();
  });

  it('writes a script for a real cloud in the preview, and never runs it', async () => {
    const { moss, problems, page, close } = await newPage();
    await open(moss, 6, 'plan');
    await moss.getByTestId('launch-write-ship').click();
    const sheet = moss.getByTestId('preview-sheet');
    await sheet.waitFor();
    await hasText(sheet, 'Ship wants to write');
    const paths = await sheet.getByTestId('preview-path').allTextContents();
    expect(paths.some((p) => p.includes('deploy'))).toBe(true);
    await sheet.getByTestId('preview-cancel').click();
    await sheet.waitFor({ state: 'detached' });
    expect(existsSync(join(root, 'scripts', 'deploy.sh'))).toBe(false);
    await noProblems(page, problems);
    await close();
  });

  it('starts over: the runs and the logs are forgotten', async () => {
    const { moss, problems, page, close } = await newPage();
    await open(moss, 3, 'plan');
    await moss.getByTestId('launch-run-step').click();
    await waitState(moss, 3, 'pass');
    await lacksText(moss.getByTestId('launch-count-last'), 'None yet');
    await moss.getByTestId('launch-start-over').click();
    await moss.getByTestId('launch-over-sheet').waitFor();
    await moss.getByTestId('launch-over-yes').click();
    await hasText(moss.getByTestId('launch-count-last'), 'None yet');
    await hasText(moss.getByTestId('launch-strip-text'), 'No run yet');
    await waitState(moss, 3, 'wait');
    await noProblems(page, problems);
    await close();
  });

  it('lists what the code needs, how sure Moss is and where, and opens that line', async () => {
    const infra = join(root, 'infra');
    mkdirSync(infra, { recursive: true });
    writeFileSync(
      join(infra, 'main.tf'),
      [
        'resource "aws_s3_bucket" "receipts" {',
        '  bucket = "orders-receipts"',
        '}',
        '',
        'resource "aws_sqs_queue" "refunds" {',
        // biome-ignore lint/suspicious/noTemplateCurlyInString: a Terraform interpolation
        '  name = "refunds-${var.stage}"',
        '}',
        '',
      ].join('\n'),
    );
    try {
      const { page, moss, problems, close } = await newPage();
      await moss.getByTestId('launch-local-cloud').click();
      await moss.getByTestId('cloud-room').waitFor();
      const needs = moss.getByTestId('cloud-needs');
      await hasText(needs, 'What your code needs');
      const rows = needs.getByTestId('cloud-need');
      await hasText(rows.nth(0), 'orders-receipts');
      await attrIs(rows.nth(0), 'data-sure', 'sure');
      await hasText(rows.nth(0), 'Terraform · main.tf:1');
      // A name with a variable that has no value: Moss is less sure of it.
      await hasText(rows.nth(1), 'refunds-local');
      await attrIs(rows.nth(1), 'data-sure', 'likely');
      // Nothing runs yet: Moss makes them in the running local cloud.
      await enabled(needs.getByTestId('cloud-make'), false);
      await enabled(needs.getByTestId('cloud-act-resources'), true);
      await shot(page, 'launch-local-cloud-needs');
      await rows.nth(0).getByRole('button').click();
      await moss.getByTestId('code-editor').first().waitFor({ timeout: 30_000 });
      await noProblems(page, problems);
      await close();
    } finally {
      rmSync(infra, { recursive: true, force: true });
    }
  });

  it('looks right in Pastel', async () => {
    const { page, moss, problems, close } = await newPage('pastel');
    await moss.getByTestId('launch-thread').waitFor({ timeout: 60_000 });
    await shot(page, 'launch-path-pastel');
    await moss.getByTestId('launch-local-cloud').click();
    await moss.getByTestId('cloud-room').waitFor();
    await shot(page, 'launch-local-cloud-pastel');
    await mossFrame(page).getByTestId('moss-gusto').waitFor();
    await noProblems(page, problems);
    await close();
  });

  // Docker and the image of the local AWS (floci/floci) are needed: it pulls the image.
  it.skipIf(!DOCKER)(
    'starts and stops the local AWS in Docker, with its console',
    async () => {
      const { page, moss, problems, close } = await newPage();
      await moss.getByTestId('launch-local-cloud').click();
      await moss.getByTestId('cloud-room').waitFor();
      await textIs(moss.getByTestId('cloud-toggle'), 'Deploy locally', 30_000);
      await moss.getByTestId('cloud-toggle').click();
      // With no files yet, the deploy shows them first; after Save it goes on by itself.
      const sheet = moss.getByTestId('preview-sheet');
      if (
        await sheet.waitFor({ timeout: 5_000 }).then(
          () => true,
          () => false,
        )
      )
        await sheet.getByTestId('preview-save').click();
      await attrIs(moss.getByTestId('cloud-card-aws'), 'data-state', 'Running', 240_000);
      await textIs(moss.getByTestId('cloud-toggle'), 'Stop');
      await enabled(moss.getByTestId('cloud-console'), true);
      await shot(page, 'launch-local-cloud-running');
      await moss.getByTestId('cloud-toggle').click();
      await attrIs(moss.getByTestId('cloud-card-aws'), 'data-state', 'Stopped', 120_000);
      await noProblems(page, problems);
      await close();
    },
    600_000,
  );
});
