/**
 * End to end: the start screen, Moss Home, Soul and Atman, on the dev server
 * of Enigma.
 *
 * - Moss is the page. It opens at its start screen when Enigma has no place
 *   to remember: the most recent project is lit, and ↩ opens its Home. The
 *   chooser of Moss Home opens the start screen again; Esc goes back. When
 *   Enigma remembers a place (the project and the room in front), a reload
 *   opens Moss there. "At start: Open the last project" opens its Home at once.
 * - Moss Home opens Soul (code in any language) and Atman (run a line, see
 *   the result). Each IDE has its own open files and its own hue: its Dark or
 *   its Pastel, as the system is, until you choose a theme for it. The
 *   choices stay after a reload.
 * - A long cell of Atman keeps the kernel busy, and its Stop interrupts the kernel.
 * - The errors of TypeScript show with no extension, and go when you mend them.
 * - No CSP violation and no console error.
 */
import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  type Env,
  findPython,
  makeShopRepo,
  matplotlibCache,
  mossFrame,
  mossVar,
  noProblems,
  openMoss,
  openPage,
  pythonEnv,
  shot,
  startEnv,
} from './harness.ts';

const python = await findPython();

let env: Env;
let repoId: string;

beforeAll(async () => {
  // The kernel gets the user packages of Python (numpy) from PYTHONUSERBASE.
  env = await startEnv({ name: 'moss', env: pythonEnv(python) });
  matplotlibCache(env.user);
  const shop = makeShopRepo(env.base);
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
      'time.sleep(30)',
      '',
    ].join('\n'),
  );
  writeFileSync(join(shop.root, 'wrong.ts'), "export const n: number = 'one';\n");
  repoId = (await env.engine.mount(shop.root)).repo.id;
});

afterAll(async () => {
  await env?.stop();
});

describe('Moss on the dev server', () => {
  it('opens Soul and Atman from Moss Home, each with its own files and theme', async () => {
    const context = await env.browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await context.newPage();
    const problems = await openPage(env, page, 'pastel');

    // Moss is the page, on the origin of the dev server. It opens in the place that Enigma remembers
    // (the project that the setup opened), or at its start screen (openMoss opens the most recent
    // project with ↩).
    const moss = await openMoss(page, 'home');
    expect(new URL(page.url()).hostname).toBe('127.0.0.1');

    // Moss Home: one card for each IDE and a row for your VS Code.
    await moss.getByTestId('moss-open-soul').waitFor();
    await moss.getByTestId('moss-open-atman').waitFor();
    await moss.getByTestId('moss-open-vscode').waitFor();
    await shot(page, 'moss-home');

    // Soul: its own Pastel (paper with a wash of mint), as the system is.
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
    // (⌘K ⌘T opens the list of themes; the Manage menu of the old bar is gone.)
    await moss.getByTestId('moss-app').press('Meta+KeyK');
    await moss.getByTestId('moss-app').press('Meta+KeyT');
    await moss.getByTestId('moss-theme-glade').click();
    await expect.poll(() => mossVar(moss, '--moss-bg')).toBe('rgb(251, 252, 250)');
    await shot(page, 'moss-soul-light');

    // Atman: its own open files (none yet), its own Pastel (a wash of peach).
    await moss.getByTestId('moss-menu').first().click();
    await moss.getByTestId('moss-menu-atman').click();
    await moss.getByTestId('moss-atman').waitFor();
    expect(await moss.getByTestId('code-tab').count()).toBe(0);
    await expect.poll(() => mossVar(moss, '--moss-bedrock')).toBe('rgb(250, 241, 238)');
    await moss.getByTestId('pin-files').getByTestId('code-file-analysis.py').click();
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
    const again = await openMoss(page, 'soul');
    await expect.poll(() => mossVar(again, '--moss-bg')).toBe('rgb(251, 252, 250)');

    // The chooser of Moss Home opens the start screen ("Open another project…"); Esc goes back.
    await again.getByTestId('moss-menu').first().click();
    await again.getByTestId('moss-menu-home').click();
    await again.getByTestId('moss-home').waitFor();
    // The repo chip of the top bar has the chooser now: "Open another project…" is in its popover.
    await again.getByTestId('moss-repo').click();
    await again.getByTestId('moss-menu-start').click();
    await again.getByTestId('moss-start').waitFor();
    await again.getByText('shop is open').waitFor();
    // Its bar is the bar of every room: one line, after the window buttons of the Mac, and the rail fits in it.
    const bar = await again.getByTestId('moss-start-top').boundingBox();
    expect(bar).toMatchObject({ x: 0, y: 0, height: 36 });
    for (const part of await again.getByTestId('moss-start-top').locator(':scope > *').all()) {
      const box = await part.boundingBox();
      expect(box?.x).toBeGreaterThanOrEqual(84);
      expect(Math.abs((box?.y ?? 0) + (box?.height ?? 0) / 2 - 17.5)).toBeLessThanOrEqual(1);
    }
    await shot(page, 'moss-start-over-home');
    await again.getByTestId('moss-start').press('Escape');
    await again.getByTestId('moss-home').waitFor();

    // Enigma remembers the project and the room in front: a reload opens Moss there, with no start screen.
    await expect
      .poll(
        async () =>
          (await env.engine.call<{ open: { room?: string } | null }>('app.ready')).open?.room,
        { timeout: 10_000 },
      )
      .toBe('home');
    await page.reload();
    await again.getByTestId('moss-home').waitFor({ timeout: 30_000 });
    expect(await again.getByTestId('moss-start').count()).toBe(0);
    await noProblems(page, problems);
    await context.close();
  });

  it('opens at the start screen when Enigma has no place to remember: the project is lit, and ↩ opens its Home', async () => {
    rmSync(join(env.dataDir, 'last.json'), { force: true });
    const context = await env.browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await context.newPage();
    const problems = await openPage(env, page);
    const moss = mossFrame(page);
    await moss.getByTestId('moss-start').waitFor({ timeout: 30_000 });
    await moss.getByText('Moss knows 1 project').waitFor();
    await moss.getByTestId('moss-start-row-0').filter({ hasText: 'shop' }).waitFor();
    await shot(page, 'moss-start');
    await moss.getByTestId('moss-start').press('Enter');
    await moss.getByTestId('moss-home').waitFor();
    await noProblems(page, problems);
    await context.close();
  });

  it('opens the last project in its Home at once with "At start: Open the last project"', async () => {
    rmSync(join(env.dataDir, 'last.json'), { force: true });
    const context = await env.browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await context.newPage();
    const problems = await openPage(env, page, 'midnight', { 'rumi.moss.start.at': 'last' });
    const moss = mossFrame(page);
    await moss.getByTestId('moss-home').waitFor({ timeout: 30_000 });
    expect(await moss.getByTestId('moss-start').count()).toBe(0);
    await noProblems(page, problems);
    await context.close();
  });

  // The Halo of the old desktop showed the long cell as a bubble with a Stop. That bubble is gone: the
  // live tasks (engine/tasks.ts) hold the cell now, and a status bar will show them. Until it does,
  // this test follows the cell in Atman itself: the kernel is busy in the engine, and the Interrupt
  // button of Atman stops it. (The bubble and its Stop in the status bar wait for the new bar.)
  it('shows a long cell as busy, and its Stop interrupts the kernel', async () => {
    await env.engine.grant(repoId, 'shell');
    await env.engine.grant(repoId, 'write');
    const context = await env.browser.newContext({
      viewport: { width: 1440, height: 900 },
      deviceScaleFactor: 2,
    });
    const page = await context.newPage();
    const problems = await openPage(env, page);
    const moss = await openMoss(page, 'atman');
    await moss.getByTestId('pin-files').getByTestId('code-file-analysis.py').click();
    await moss.getByTestId('code-editor').locator('.cm-line', { hasText: 'time.sleep' }).click();
    await moss.getByTestId('atman-run-cell').click();
    // The kernel of Enigma is busy with the cell, and Atman offers its Interrupt.
    const sessions = () =>
      env.engine
        .call<{ sessions: Array<{ state: string }> }>('jupyter.list', { repoId })
        .then((r) => r.sessions.map((s) => s.state));
    await expect.poll(sessions, { timeout: 60_000 }).toContain('busy');
    const interrupt = moss.getByTestId('atman-interrupt');
    await expect.poll(() => interrupt.count(), { timeout: 20_000 }).toBe(1);
    await shot(page, 'moss-atman-busy', { height: 420 });
    // The Interrupt of Atman interrupts the kernel: the cell ends long before its 30 seconds.
    const clicked = Date.now();
    await interrupt.click();
    await moss
      .getByTestId('atman-console')
      .getByText('KeyboardInterrupt')
      .first()
      .waitFor({ timeout: 20_000 });
    expect(Date.now() - clicked).toBeLessThan(20_000);
    await expect.poll(sessions, { timeout: 20_000 }).toEqual(['idle']);
    // The Interrupt of Atman is there only while the kernel is busy.
    await expect.poll(() => interrupt.count(), { timeout: 15_000 }).toBe(0);

    await noProblems(page, problems);
    await context.close();
  });

  it('shows the errors of TypeScript as you type, and gives their help below the first lines', async () => {
    await env.engine.grant(repoId, 'write');
    const context = await env.browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await context.newPage();
    const problems = await openPage(env, page);
    const moss = await openMoss(page, 'soul');
    const app = moss.getByTestId('moss-app');
    const field = moss.getByTestId('code-palette-input');
    await app.press('Meta+p');
    await field.fill('wrong.ts');
    await moss.getByTestId('code-palette').getByText('wrong.ts').first().waitFor();
    await page.keyboard.press('Enter');
    // The palette opens again while the file opens: it keeps the focus.
    await app.press('Meta+Shift+p');
    await field.fill('>View: Show the Problems');
    await page.waitForTimeout(400);
    expect(await field.evaluate((el) => document.activeElement === el)).toBe(true);
    await page.keyboard.press('Enter');
    const list = moss.getByTestId('code-problems');
    await list.getByText("Type 'string' is not assignable to type 'number'.").waitFor();

    // Its help stands in the editor, not cut off above it.
    const editor = moss.getByTestId('code-editor');
    await editor.locator('.cm-lintRange-error').first().hover();
    const tip = editor.locator('.cm-tooltip').first();
    await tip.getByText('not assignable').waitFor();
    const [box, pane] = [await tip.boundingBox(), await editor.boundingBox()];
    expect(box && pane && box.y >= pane.y && box.y + box.height <= pane.y + pane.height).toBe(true);
    await shot(page, 'moss-errors', { height: 420 });

    // Mend it: the problem goes.
    await page.mouse.move(700, 500);
    await editor.locator('.cm-line').first().click();
    await page.keyboard.press('Meta+a');
    await page.keyboard.type('export const n: number = 1;');
    await list.getByText('not assignable').waitFor({ state: 'detached' });
    await noProblems(page, problems);
    await context.close();
  });
});
