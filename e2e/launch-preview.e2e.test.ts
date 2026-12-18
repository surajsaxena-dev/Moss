/**
 * Gusto's launch steps, the console and the preview of the app, with no assistant:
 *
 * - the steps are cards in the order of the path, in rows that read left to right and wrap to the
 *   width of the room; a card runs its step on its own;
 * - Run locally starts the app; when it listens on a port, the Preview tab of the console shows
 *   its page in a sandboxed frame (the page of Moss allows frames of localhost, nothing else);
 * - the Docker tab says what the local cloud runs; the console folds to its tabs and opens again.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';
import type { Locator } from 'playwright-core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type Env, noProblems, openMoss, openPage, shot, startEnv } from './harness.ts';

let env: Env;
let repoId: string;
let port = 0;

/** A port that is free now, for the app of the test repo. */
function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const p = (srv.address() as { port: number }).port;
      srv.close(() => resolve(p));
    });
  });
}

function makeRepo(base: string): string {
  const dir = join(base, 'orders-web');
  mkdirSync(join(dir, 'scripts'), { recursive: true });
  mkdirSync(join(dir, 'node_modules'), { recursive: true });
  writeFileSync(join(dir, 'node_modules', '.keep'), '');
  writeFileSync(
    join(dir, 'package.json'),
    `${JSON.stringify({ name: 'orders-web', version: '1.0.0', private: true }, null, 2)}\n`,
  );
  // Run locally: a small web server on localhost, as a dev server would be.
  const page =
    '<!doctype html><title>orders</title><h1 id="hello">Hello from the preview</h1>' +
    '<script>document.getElementById("hello").dataset.ran = "yes"</script>';
  writeFileSync(
    join(dir, 'scripts', 'serve.js'),
    `require('node:http').createServer((q, s) => { s.setHeader('content-type', 'text/html'); s.end(${JSON.stringify(page)}); }).listen(${port}, 'localhost', () => console.log('listening on http://localhost:${port}'));\n`,
  );
  writeFileSync(join(dir, 'scripts', 'run-local.sh'), '#!/bin/sh\nexec node scripts/serve.js\n');
  return dir;
}

beforeAll(async () => {
  port = await freePort();
  env = await startEnv({ name: 'launch-preview' });
  repoId = (await env.engine.mount(makeRepo(env.base))).repo.id;
  await env.engine.grant(repoId, 'shell');
  await env.engine.grant(repoId, 'write');
});

afterAll(async () => {
  await env?.stop();
});

async function newPage(width = 1440, height = 1000) {
  const context = await env.browser.newContext({ viewport: { width, height } });
  const page = await context.newPage();
  const problems = await openPage(env, page, 'midnight');
  const moss = await openMoss(page, 'gusto');
  await moss.getByTestId('launch-thread').waitFor({ timeout: 60_000 });
  return { page, moss, problems, close: () => context.close() };
}

const textOf = async (loc: Locator): Promise<string> =>
  (await loc.textContent().catch(() => '')) ?? '';

async function hasText(loc: Locator, want: string | RegExp, ms = 30_000): Promise<void> {
  await expect
    .poll(
      async () =>
        typeof want === 'string'
          ? (await textOf(loc)).includes(want)
          : want.test(await textOf(loc)),
      { timeout: ms, message: `the text ${String(want)} in ${String(loc)}` },
    )
    .toBe(true);
}

describe('Gusto: the launch steps and the preview', () => {
  it('lays the steps out in rows that read left to right', async () => {
    const { page, moss, problems, close } = await newPage();
    const box = async (n: number) => {
      const b = await moss.getByTestId(`launch-step-${n}`).boundingBox();
      if (!b) throw new Error(`no step ${n}`);
      return b;
    };
    const [b1, b2, b3, b4] = [await box(1), await box(2), await box(3), await box(4)];
    // Three in a row in this room: 1, 2, 3, then 4 starts the next row under 1.
    expect(Math.abs(b1.y - b3.y)).toBeLessThan(2);
    expect(b2.x).toBeGreaterThan(b1.x);
    expect(b3.x).toBeGreaterThan(b2.x);
    expect(b4.y).toBeGreaterThan(b1.y);
    expect(Math.abs(b4.x - b1.x)).toBeLessThan(2);
    // No pan, no zoom: an IDE room, not a drawing board.
    expect(await moss.locator('.lp-cv, .lp-cv-tools').count()).toBe(0);
    await shot(page, 'launch-steps');
    await noProblems(page, problems);
    await close();
  });

  it('runs the app from its node and shows its page in the Preview tab', async () => {
    const { page, moss, problems, close } = await newPage();
    await moss.getByTestId('launch-tab-preview').click();
    await hasText(moss.getByTestId('launch-preview'), 'Run locally starts the app');
    await moss.getByTestId('launch-tab-docker').click();
    await hasText(moss.getByTestId('launch-docker'), 'No local cloud yet');

    await moss.getByTestId('launch-node-run-5').click();
    await moss
      .locator('[data-testid="launch-status-5"][data-state="pass"]')
      .waitFor({ timeout: 60_000 });
    await hasText(moss.getByTestId('launch-status-5'), `Running on :${port}`);
    await hasText(moss.getByTestId('launch-status-up'), `localhost:${port}`);

    await moss.getByTestId('launch-tab-preview').click();
    const frame = moss.getByTestId('launch-preview-frame');
    expect(await frame.getAttribute('src')).toBe(`http://localhost:${port}`);
    expect(await frame.getAttribute('sandbox')).toBe('allow-scripts allow-forms allow-same-origin');
    const inside = moss.frameLocator('[data-testid="launch-preview-frame"]');
    await inside.locator('#hello').waitFor({ timeout: 30_000 });
    expect(await inside.locator('#hello').textContent()).toBe('Hello from the preview');
    // Its scripts run in the frame.
    expect(await inside.locator('#hello').getAttribute('data-ran')).toBe('yes');
    await shot(page, 'launch-preview-tab');

    // The console folds to its tabs and opens again with a tab.
    await moss.getByTestId('launch-console-fold').click();
    await expect.poll(() => moss.locator('#lp-tabpanel').count()).toBe(0);
    await shot(page, 'launch-console-folded');
    await moss.getByTestId('launch-tab-run').click();
    await moss.getByTestId('launch-output').waitFor();

    // Stopped, the app is gone from the preview.
    await moss.getByTestId('launch-tab-preview').click();
    await moss.getByTestId('launch-preview-frame').waitFor();
    await moss.getByTestId('launch-node-stop-5').click();
    await hasText(moss.getByTestId('launch-preview'), 'Run locally starts the app');
    await noProblems(page, problems);
    await close();
  });

  it('fits a small window: the steps wrap and nothing runs off to the side', async () => {
    const { page, moss, problems, close } = await newPage(1024, 700);
    await moss.getByTestId('launch-step-6').waitFor();
    const flow = moss.locator('.lp-flow');
    expect(await flow.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
    await shot(page, 'launch-path-small');
    await noProblems(page, problems);
    await close();
  });
});
