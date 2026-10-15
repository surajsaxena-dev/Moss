/**
 * End to end: the unsaved changes of Moss after a lock of Rumi.
 *
 * - An edit with no save goes to a draft in the kernel, encrypted.
 * - A lock removes the window of Moss and its page. The file on disk does
 *   not change.
 * - After the unlock, Moss opens the file again with the unsaved change.
 * - A save writes the file, and the draft goes away.
 * - No CSP violation and no console error.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  makeShopRepo,
  noProblems,
  openDesktop,
  openMoss,
  type Rumi,
  shot,
  startRumi,
  windowSettled,
} from './harness.ts';

/** The workbench of Soul with its full status bar: the Constellation look has it. */
const LOOK = { 'rumi.moss.look.soul': 'constellation' };

let rumi: Rumi;
let root: string;
let repoId: string;

beforeAll(async () => {
  rumi = await startRumi({ name: 'drafts' });
  root = (await makeShopRepo(rumi.base)).root;
  repoId = (await rumi.cli.call<{ repo: { id: string } }>('repo.mount', { path: root })).repo.id;
  await rumi.cli.call('repo.allow', { repoId, scope: 'write' });
});

afterAll(async () => {
  await rumi?.stop();
});

describe('the unsaved changes of Moss after a lock', () => {
  it('keeps an unsaved edit through a lock, opens it again, and saves it', async () => {
    const context = await rumi.browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await context.newPage();
    const problems = await openDesktop(rumi, page, 'midnight', LOOK);
    const moss = await openMoss(page, 'soul');
    await moss.getByTestId('code-dir-api').click();
    await moss.getByTestId('code-file-api/orders.ts').click();
    await moss.getByTestId('code-editor').locator('.cm-content').waitFor();
    await moss
      .getByTestId('code-lsp')
      .filter({ hasText: 'TypeScript · ready' })
      .waitFor({ timeout: 30_000 });
    await moss.getByRole('button', { name: 'Format on save' }).click();
    const before = readFileSync(join(root, 'api', 'orders.ts'), 'utf8');
    await moss
      .getByTestId('code-editor')
      .locator('.cm-line', { hasText: 'const order = ' })
      .click();
    await page.keyboard.press('End');
    await page.keyboard.type(' // kept through a lock');
    await expect.poll(() => moss.getByTestId('code-status').textContent()).toContain('Not saved');
    // The draft goes to the kernel 2 seconds after the last key.
    await expect
      .poll(() => rumi.drafts().map((d) => d.path), { timeout: 10_000 })
      .toEqual(['api/orders.ts']);

    // A lock from the terminal: the window of Moss and its page go away.
    await rumi.cli.call('desktop.lock');
    await page.getByTestId('lock-screen').waitFor({ timeout: 15_000 });
    expect(await page.getByTestId('appframe-frame-moss').count()).toBe(0);
    expect(readFileSync(join(root, 'api', 'orders.ts'), 'utf8')).toBe(before);

    // After the unlock, Moss opens the file again with the unsaved change.
    await rumi.cli.call('desktop.unlock');
    await page
      .getByTestId('halo-state')
      .filter({ hasText: 'kernel online' })
      .waitFor({ timeout: 15_000 });
    await page.getByTestId('appframe-frame-moss').waitFor({ timeout: 15_000 });
    await windowSettled(page);
    const again = page.frameLocator('[data-testid="appframe-frame-moss"]');
    await again
      .getByText('Moss opened orders.ts again, with your unsaved changes.')
      .waitFor({ timeout: 30_000 });
    await again.getByTestId('moss-soul').waitFor();
    await again
      .getByTestId('code-editor')
      .locator('.cm-line', { hasText: '// kept through a lock' })
      .waitFor();
    await expect.poll(() => again.getByTestId('code-status').textContent()).toContain('Not saved');
    await shot(page, 'drafts-restored');

    // A save writes the file, and the draft goes away.
    await again.getByTestId('code-editor').locator('.cm-content').click();
    await page.keyboard.press('Meta+s');
    await expect
      .poll(() => readFileSync(join(root, 'api', 'orders.ts'), 'utf8'))
      .toContain('// kept through a lock');
    await expect.poll(() => rumi.drafts(), { timeout: 10_000 }).toEqual([]);

    await noProblems(page, problems);
    await context.close();
  });
});
