/**
 * End to end: the unsaved changes of Moss after a reload of its page.
 *
 * - An edit with no save goes to a draft in Enigma, encrypted.
 * - A reload removes the page of Moss and its memory. The file on disk does
 *   not change.
 * - After the reload, Moss opens the file again with the unsaved change.
 * - A save writes the file, and the draft goes away.
 * - No CSP violation and no console error.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  type Env,
  lspChipText,
  makeShopRepo,
  noProblems,
  openMoss,
  openPage,
  shot,
  startEnv,
  unsaved,
} from './harness.ts';

/** The workbench of Soul with its full status bar: the Constellation look has it. */
const LOOK = { 'rumi.moss.look.soul': 'constellation' };

let env: Env;
let root: string;
let repoId: string;

beforeAll(async () => {
  env = await startEnv({ name: 'drafts' });
  root = (await makeShopRepo(env.base)).root;
  repoId = (await env.engine.mount(root)).repo.id;
  await env.engine.call('repo.allow', { repoId, scope: 'write' });
});

afterAll(async () => {
  await env?.stop();
});

describe('the unsaved changes of Moss after a reload', () => {
  it('keeps an unsaved edit through a reload, opens it again, and saves it', async () => {
    const context = await env.browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await context.newPage();
    const problems = await openPage(env, page, 'midnight', LOOK);
    const moss = await openMoss(page, 'soul');
    await moss.getByTestId('code-dir-api').click();
    await moss.getByTestId('code-file-api/orders.ts').click();
    await moss.getByTestId('code-editor').locator('.cm-content').waitFor();
    await expect.poll(() => lspChipText(moss), { timeout: 30_000 }).toBe('TypeScript · ready');
    // Format on save is a switch in the status popover: turn it off, so the file keeps its exact form.
    await moss.getByTestId('status-format-on-save').click();
    expect(await moss.getByTestId('status-format-on-save').textContent()).toContain('Off');
    await page.keyboard.press('Escape');
    await moss.getByTestId('moss-status-pop').waitFor({ state: 'detached' });
    const before = readFileSync(join(root, 'api', 'orders.ts'), 'utf8');
    await moss
      .getByTestId('code-editor')
      .locator('.cm-line', { hasText: 'const order = ' })
      .click();
    await page.keyboard.press('End');
    await page.keyboard.type(' // kept through a reload');
    await expect.poll(() => unsaved(moss)).toBe(true);
    // The draft goes to the kernel 2 seconds after the last key.
    await expect
      .poll(async () => (await env.drafts()).map((d) => d.path), { timeout: 10_000 })
      .toEqual(['api/orders.ts']);

    // The page goes away and comes back (a reload): the file on disk does not change.
    await page.reload();
    expect(readFileSync(join(root, 'api', 'orders.ts'), 'utf8')).toBe(before);

    // Moss opens the file again with the unsaved change.
    const again = await openMoss(page, 'soul');
    await again
      .getByText('Moss opened orders.ts again, with your unsaved changes.')
      .waitFor({ timeout: 30_000 });
    await again.getByTestId('moss-soul').waitFor();
    await again
      .getByTestId('code-editor')
      .locator('.cm-line', { hasText: '// kept through a reload' })
      .waitFor();
    await expect.poll(() => unsaved(again)).toBe(true);
    await shot(page, 'drafts-restored');

    // A save writes the file, and the draft goes away.
    await again.getByTestId('code-editor').locator('.cm-content').click();
    await page.keyboard.press('Meta+s');
    await expect
      .poll(() => readFileSync(join(root, 'api', 'orders.ts'), 'utf8'))
      .toContain('// kept through a reload');
    await expect.poll(() => env.drafts(), { timeout: 10_000 }).toEqual([]);

    await noProblems(page, problems);
    await context.close();
  });
});
