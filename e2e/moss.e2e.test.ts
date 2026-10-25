/**
 * End to end: the start screen, Moss Home, Soul and Atman in a window of Rumi.
 *
 * - Moss installs from its installer and opens from the Dock, in a frame on
 *   its own origin, at its start screen: the most recent project is lit, and
 *   ↩ opens its Home. The chooser of Moss Home opens the start screen again;
 *   Esc goes back. "At start: Open the last project" opens its Home at once.
 * - Moss Home opens Soul (code in any language) and Atman (run a line, see
 *   the result). Each IDE has its own open files and its own hue: its Dark or
 *   its Pastel, as the desktop is, until you choose a theme for it. The
 *   choices stay after a reload.
 * - A long cell of Atman shows as a bubble in the Halo of the desktop. Its
 *   Stop in the Halo interrupts the kernel.
 * - No CSP violation and no console error.
 */
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  findPython,
  makeShopRepo,
  mossVar,
  noProblems,
  openDesktop,
  openMoss,
  pythonFor,
  type Rumi,
  shot,
  startRumi,
} from './harness.ts';

const python = await findPython();

let rumi: Rumi;
let repoId: string;
let restore: () => void = () => {};

beforeAll(async () => {
  rumi = await startRumi({ name: 'moss' });
  restore = pythonFor(rumi.user, python);
  const shop = await makeShopRepo(rumi.base);
  writeFileSync(
    join(shop.root, 'analysis.py'),
    [
      '# %% The orders of each day',
      'import numpy as np',
      'orders = np.array([[3, 5, 2, 8], [6, 1, 4, 7], [9, 2, 5, 3]])',
      'total = int(orders.sum())',
      '',
      '',
      'class Report:',
      '    def __init__(self, data):',
      '        self.data = data',
      '',
      '    def total(self):',
      '        return int(self.data.sum())',
      '',
      '',
      '# %% A long step',
      'import time',
      'time.sleep(6)',
      '',
    ].join('\n'),
  );
  repoId = (await rumi.cli.call<{ repo: { id: string } }>('repo.mount', { path: shop.root })).repo
    .id;
});

afterAll(async () => {
  restore();
  await rumi?.stop();
});

describe('Moss in a window of Rumi', () => {
  it('opens Soul and Atman from Moss Home, each with its own files and theme', async () => {
    const context = await rumi.browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await context.newPage();
    const problems = await openDesktop(rumi, page, 'pastel');

    // The window of Moss is a frame on its own origin. Moss opens at its start screen (openMoss
    // opens the most recent project with ↩).
    const moss = await openMoss(page, 'home');
    const src = new URL((await page.getByTestId('appframe-frame-moss').getAttribute('src')) ?? '');
    expect(src.hostname).toBe('moss.localhost');

    // Moss Home: one card for each IDE and a row for your VS Code.
    await moss.getByTestId('moss-open-soul').waitFor();
    await moss.getByTestId('moss-open-atman').waitFor();
    await moss.getByTestId('moss-open-vscode').waitFor();
    await shot(page, 'moss-home');

    // Soul: its own Pastel (paper with a wash of mint), as the desktop is.
    await moss.getByTestId('moss-open-soul').click();
    await moss.getByTestId('moss-soul').waitFor();
    await expect.poll(() => mossVar(moss, '--moss-bedrock')).toBe('rgb(238, 246, 242)');
    await moss.getByTestId('code-dir-api').click();
    await moss.getByTestId('code-file-api/orders.ts').click();
    await moss.getByTestId('code-editor').locator('.cm-content').waitFor();
    await moss.getByTestId('code-side-scm').click();
    await moss.getByTestId('moss-scm').waitFor();
    await moss.getByTestId('code-side-files').click();
    // The jump bar: the folders, the file and the symbols of the file.
    await moss
      .getByTestId('code-editor')
      .locator('.cm-line', { hasText: 'selectOrders();' })
      .click();
    await moss.getByTestId('moss-jump-symbol').filter({ hasText: 'listOrders' }).waitFor();
    await shot(page, 'moss-soul');
    await moss.getByTestId('moss-jump-symbol').click();
    await moss.getByRole('menuitem', { name: /createOrder/ }).click();
    await moss.getByTestId('moss-jump-symbol').filter({ hasText: 'createOrder' }).waitFor();
    // Go to File, in the manner of Spotlight.
    await moss.getByTestId('moss-command-center').click();
    await moss.getByTestId('code-palette-input').fill('pay');
    await moss.getByTestId('code-palette').getByText('payments.ts').first().waitFor();
    await shot(page, 'moss-soul-palette');
    await page.keyboard.press('Escape');
    await moss.getByTestId('code-palette').waitFor({ state: 'detached' });

    // The color themes of Soul: the list shows a theme at once; Enter keeps it.
    await moss.getByTestId('moss-manage').click();
    await moss.getByTestId('moss-manage-theme').click();
    await moss.getByTestId('moss-theme-glade').click();
    await expect.poll(() => mossVar(moss, '--moss-bg')).toBe('rgb(251, 252, 250)');
    await shot(page, 'moss-soul-light');

    // Atman: its own open files (none yet), its own Pastel (a wash of peach).
    await moss.getByTestId('moss-menu').first().click();
    await moss.getByTestId('moss-menu-atman').click();
    await moss.getByTestId('moss-atman').waitFor();
    expect(await moss.getByTestId('code-tab').count()).toBe(0);
    await expect.poll(() => mossVar(moss, '--moss-bedrock')).toBe('rgb(250, 241, 238)');
    await moss.getByTestId('atman-tab-files').click();
    await moss.getByTestId('code-file-analysis.py').click();
    await moss.getByTestId('code-editor').locator('.cm-content').waitFor();
    await moss.getByTestId('atman-tab-outline').click();
    await moss.getByTestId('atman-outline').getByText('Report').waitFor();
    await moss.getByTestId('atman-outline').getByText('A long step').waitFor();
    await shot(page, 'moss-atman');

    // Tools > Preferences: the syntax theme of Atman.
    await moss.getByTestId('atman-menu-tools').click();
    await moss.getByTestId('atman-menu-preferences').click();
    await moss.getByTestId('atman-preferences').waitFor();
    await moss.getByTestId('atman-theme-lichen').check();
    await shot(page, 'moss-atman-preferences');
    await moss.getByTestId('atman-preferences-ok').click();
    await expect.poll(() => mossVar(moss, '--moss-bg')).toBe('rgb(20, 19, 14)');
    await shot(page, 'moss-atman-lichen');

    // Back to Soul: its file is still open, in its own theme.
    await moss.getByTestId('moss-menu').first().click();
    await moss.getByTestId('moss-menu-soul').click();
    await moss.getByTestId('moss-soul').waitFor();
    await expect.poll(() => moss.getByTestId('code-tab').count()).toBe(1);
    await expect.poll(() => mossVar(moss, '--moss-bg')).toBe('rgb(251, 252, 250)');

    // The choices stay after a reload: Moss keeps them on its own origin.
    await page.reload();
    await page
      .getByTestId('halo-state')
      .filter({ hasText: 'kernel online' })
      .waitFor({ timeout: 15_000 });
    const again = await openMoss(page, 'soul');
    await expect.poll(() => mossVar(again, '--moss-bg')).toBe('rgb(251, 252, 250)');

    // The chooser of Moss Home opens the start screen ("Open another project…"); Esc goes back.
    await again.getByTestId('moss-menu').first().click();
    await again.getByTestId('moss-menu-home').click();
    await again.getByTestId('moss-home').waitFor();
    await again.getByTestId('moss-home-repo').selectOption({ label: 'Open another project…' });
    await again.getByTestId('moss-start').waitFor();
    await again.getByText('shop is open').waitFor();
    await shot(page, 'moss-start-over-home');
    await again.getByTestId('moss-start').press('Escape');
    await again.getByTestId('moss-home').waitFor();

    // Moss opens at its start screen again: the project is lit, and ↩ opens its Home.
    await page.getByRole('button', { name: 'Close Moss' }).click();
    await page.getByTestId('appframe-moss').waitFor({ state: 'detached' });
    await page.getByTestId('dock-app-moss').click();
    await again.getByTestId('moss-start').waitFor({ timeout: 30_000 });
    await again.getByText('Moss knows 1 project').waitFor();
    await again.getByTestId('moss-start-row-0').filter({ hasText: 'shop' }).waitFor();
    await shot(page, 'moss-start');
    await again.getByTestId('moss-start').press('Enter');
    await again.getByTestId('moss-home').waitFor();

    await noProblems(page, problems);
    await context.close();
  });

  it('opens the last project in its Home at once with "At start: Open the last project"', async () => {
    const context = await rumi.browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await context.newPage();
    const problems = await openDesktop(rumi, page, 'midnight', { 'rumi.moss.start.at': 'last' });
    await page.getByTestId('dock-app-moss').click();
    const moss = page.frameLocator('[data-testid="appframe-frame-moss"]');
    await moss.getByTestId('moss-home').waitFor({ timeout: 30_000 });
    expect(await moss.getByTestId('moss-start').count()).toBe(0);
    await noProblems(page, problems);
    await context.close();
  });

  it.skipIf(!python)(
    'shows a long cell as a Halo bubble, and its Stop in the Halo interrupts the kernel',
    async () => {
      await rumi.cli.call('repo.allow', { repoId, scope: 'shell' });
      await rumi.cli.call('repo.allow', { repoId, scope: 'write' });
      const context = await rumi.browser.newContext({
        viewport: { width: 1440, height: 900 },
        deviceScaleFactor: 2,
      });
      const page = await context.newPage();
      const problems = await openDesktop(rumi, page);
      const moss = await openMoss(page, 'atman');
      await moss.getByTestId('atman-tab-files').click();
      await moss.getByTestId('code-file-analysis.py').click();
      await moss.getByTestId('code-editor').locator('.cm-line', { hasText: 'time.sleep' }).click();
      await moss.getByTestId('atman-run-cell').click();
      await page.getByTestId('halo-task-bubble-kernel').waitFor({ timeout: 60_000 });
      await shot(page, 'moss-halo-bubbles', { height: 120 });
      // The Stop of the task in the Halo interrupts the kernel.
      await page.getByTestId('halo-task-bubble-kernel').click();
      await page
        .getByRole('button', { name: /^Stop In \[/ })
        .first()
        .waitFor();
      await shot(page, 'moss-halo-tasks', { height: 420 });
      await page
        .getByRole('button', { name: /^Stop In \[/ })
        .first()
        .click();
      await page
        .getByTestId('halo-task')
        .filter({ hasText: 'Stopped' })
        .first()
        .waitFor({ timeout: 20_000 });

      await noProblems(page, problems);
      await context.close();
    },
  );
});
