/**
 * End to end: the link of the page to Enigma.
 *
 * - A page with no token in its address has no engine: the full-screen state
 *   says "Open Moss from its app", and no IDE shows.
 * - When the dev server stops while Moss is open, the IDEs stay on the page
 *   (you can read), and a small quiet note says that Moss reconnects.
 * - The page follows the appearance of the system: a dark Mac gives the
 *   theme midnight, a light Mac gives pastel, and a change shows at once.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  type Env,
  makeShopRepo,
  mossFrame,
  noProblems,
  openMoss,
  openPage,
  startEnv,
} from './harness.ts';

let env: Env;

beforeAll(async () => {
  env = await startEnv({ name: 'engine' });
  await env.engine.mount(makeShopRepo(env.base).root);
});

afterAll(async () => {
  await env?.stop();
});

describe('the link of the page to Enigma', () => {
  it('asks you to open Moss from its app when the page has no token', async () => {
    const context = await env.browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await context.newPage();
    const problems = await openPage(env, page, 'midnight', {}, `http://127.0.0.1:${env.port}/`);
    const moss = mossFrame(page);
    await moss.getByTestId('moss-state-closed').waitFor({ timeout: 30_000 });
    await moss.getByText('Open Moss from its app').waitFor();
    expect(await moss.getByTestId('moss-app').count()).toBe(0);
    await noProblems(page, problems);
    await context.close();
  });

  it('follows the appearance of the system, at the start and at a change', async () => {
    const context = await env.browser.newContext({
      viewport: { width: 1440, height: 900 },
      colorScheme: 'dark',
    });
    const page = await context.newPage();
    const problems = await openPage(env, page, 'midnight');
    await openMoss(page, 'home');
    const theme = () => page.evaluate(() => document.documentElement.dataset.theme);
    expect(await theme()).toBe('midnight');
    await page.emulateMedia({ colorScheme: 'light' });
    await expect.poll(theme, { timeout: 10_000 }).toBe('pastel');
    await page.emulateMedia({ colorScheme: 'dark' });
    await expect.poll(theme, { timeout: 10_000 }).toBe('midnight');
    await noProblems(page, problems);
    await context.close();
  });

  it('keeps the IDE on the page when the engine goes away, with a quiet note', async () => {
    const context = await env.browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await context.newPage();
    await openPage(env, page);
    const moss = await openMoss(page, 'soul');
    await moss.getByTestId('code-dir-api').click();
    await moss.getByTestId('code-file-api/orders.ts').click();
    await moss.getByTestId('code-editor').locator('.cm-content').waitFor();
    expect(await moss.getByTestId('moss-offline').count()).toBe(0);

    await env.stopServer();
    await moss.getByTestId('moss-offline').waitFor({ timeout: 30_000 });
    // The IDE stays, with the file that you read, and no full-screen state covers it.
    expect(await moss.getByTestId('moss-soul').isVisible()).toBe(true);
    expect(await moss.getByTestId('code-editor').locator('.cm-content').isVisible()).toBe(true);
    expect(await moss.locator('[data-testid^="moss-state-"]').count()).toBe(0);
    await context.close();
  });
});
