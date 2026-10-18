/**
 * End to end: edits in Soul, in a window of Rumi, on a copy of the shop
 * fixture repo of Rumi.
 *
 * - Soul is read-only until you allow changes. Then the TypeScript server
 *   of Rumi helps, and a save writes the file. A save that finds a newer
 *   file on disk stops and asks.
 * - Ask (the Ask app of Rumi): Claude (the mocked driver) suggests a change.
 *   "Open in Moss" puts it in Soul as an unsaved edit, and a save writes it.
 * - Soul: the list of commands, Go to File, a split and a panel with a
 *   terminal.
 * - No CSP violation and no console error.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  type MockDriver,
  makeShopRepo,
  noProblems,
  openDesktop,
  openMoss,
  type Rumi,
  rumiModule,
  shot,
  startRumi,
  windowSettled,
} from './harness.ts';

const agent = await rumiModule<{
  MockDriver: new () => MockDriver;
  changeScript(o: unknown): unknown;
}>('services/agent/src/index.ts');
const driver = new agent.MockDriver();

/** These tests check the workbench of Soul with its full status bar: the Constellation look has it. */
const LOOK = { 'rumi.moss.look.soul': 'constellation' };

let rumi: Rumi;
let root: string;
let repoId: string;

beforeAll(async () => {
  rumi = await startRumi({ name: 'edit', claude: driver });
  root = (await makeShopRepo(rumi.base)).root;
  repoId = (await rumi.cli.call<{ repo: { id: string } }>('repo.mount', { path: root })).repo.id;
});

afterAll(async () => {
  await rumi?.stop();
});

describe('Soul in a window of Rumi', () => {
  it('edits and saves a file with the language server, and asks before it saves over a newer file', async () => {
    const context = await rumi.browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await context.newPage();
    const problems = await openDesktop(rumi, page, 'midnight', LOOK);
    const moss = await openMoss(page, 'soul');

    // Read-only first, then allow changes.
    await moss.getByTestId('consent-write').waitFor();
    await moss.getByTestId('code-dir-api').click();
    await moss.getByTestId('code-file-api/orders.ts').click();
    await moss.getByTestId('code-editor').locator('.cm-content').waitFor();
    await shot(page, 'edit-read-only');
    await moss.getByTestId('allow-write').click();
    await moss.getByTestId('consent-write').waitFor({ state: 'detached' });
    await moss
      .getByTestId('code-lsp')
      .filter({ hasText: 'TypeScript · ready' })
      .waitFor({ timeout: 30_000 });
    // Turn format on save off, so the file keeps its exact form.
    await moss.getByRole('button', { name: 'Format on save' }).click();
    const line = moss.getByTestId('code-editor').locator('.cm-line', { hasText: 'const order = ' });
    await line.click();
    await page.keyboard.press('End');
    await page.keyboard.type(' // checked in Moss');
    await expect.poll(() => moss.getByTestId('code-status').textContent()).toContain('Not saved');
    await page.keyboard.press('Meta+s');
    await expect.poll(() => moss.getByTestId('code-status').textContent()).toContain('Saved');
    expect(readFileSync(join(root, 'api', 'orders.ts'), 'utf8')).toContain(
      'items: body.items ?? [] }; // checked in Moss',
    );
    // Hover help from the TypeScript server of Rumi.
    await moss
      .getByTestId('code-editor')
      .locator('.cm-line', { hasText: 'export async function createOrder' })
      .hover({ position: { x: 190, y: 8 } });
    await moss.locator('.cm-tooltip-hover').waitFor({ timeout: 15_000 });
    await shot(page, 'edit-saved');

    // Another program changes a file on disk: the save stops and asks.
    await moss.getByTestId('code-file-api/payments.ts').click();
    await moss.getByTestId('code-editor').locator('.cm-content').waitFor();
    await moss.getByTestId('code-editor').locator('.cm-line').first().click();
    await page.keyboard.type('// mine\n');
    const path = join(root, 'api', 'payments.ts');
    writeFileSync(path, `// theirs\n${readFileSync(path, 'utf8')}`);
    await moss.getByTestId('code-save').click();
    await moss.getByTestId('code-conflict').waitFor();
    await shot(page, 'edit-conflict');
    await moss.getByTestId('code-reload').click();
    await moss.getByTestId('code-conflict').waitFor({ state: 'detached' });
    await expect
      .poll(() => moss.getByTestId('code-editor').locator('.cm-line').first().textContent())
      .toBe('// theirs');

    await noProblems(page, problems);
    await context.close();
  });

  it('applies a change that Claude suggests, and uses the palette, a split and the panel', async () => {
    driver.script = agent.changeScript({
      changes: [
        {
          path: 'api/orders.ts',
          edits: [
            {
              old: 'export async function listOrders() {\n  return selectOrders();\n}',
              new: 'export async function listOrders(limit = 50) {\n  const orders = await selectOrders();\n  return orders.slice(0, limit);\n}',
            },
          ],
          summary: 'Return at most 50 orders, so a large shop stays fast.',
        },
      ],
      answer:
        'I suggest one change. `listOrders` now returns at most 50 orders (`api/orders.ts:11-13`). Review the diff, then apply it in Moss.',
    });
    await rumi.cli.call('agent.consent', { repoId });
    // Each test works alone: changes and terminals are allowed here too.
    await rumi.cli.call('repo.allow', { repoId, scope: 'write' });
    await rumi.cli.call('repo.allow', { repoId, scope: 'shell' });
    const context = await rumi.browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await context.newPage();
    const problems = await openDesktop(rumi, page, 'midnight', LOOK);
    await page.getByRole('button', { name: 'Ask', exact: true }).click();
    await page.getByTestId('ask-input').fill('Make listOrders return at most 50 orders.');
    await page.getByTestId('ask-send').click();
    await page.getByTestId('ask-suggestion').waitFor({ timeout: 20_000 });
    await page.getByTestId('ask-diff').getByText('return orders.slice(0, limit);').waitFor();
    await shot(page, 'edit-ask-diff');
    // Moss edits .ts files: the button names it, and the change opens in Soul.
    await page.getByTestId('ask-apply').filter({ hasText: 'Open in Moss' }).click();
    await page.getByTestId('appframe-frame-moss').waitFor();
    await windowSettled(page);
    const moss = page.frameLocator('[data-testid="appframe-frame-moss"]');
    await moss.getByTestId('moss-soul').waitFor({ timeout: 30_000 });
    await expect
      .poll(() => moss.getByTestId('code-status').textContent(), { timeout: 15_000 })
      .toContain('Not saved');
    await moss
      .getByTestId('code-editor')
      .locator('.cm-line', { hasText: 'orders.slice(0, limit)' })
      .waitFor();
    // Nothing changed on disk yet.
    expect(readFileSync(join(root, 'api', 'orders.ts'), 'utf8')).not.toContain('slice(0, limit)');
    await shot(page, 'edit-suggestion');
    // The keys go to the frame that has the focus: a click in the editor first.
    await moss.getByTestId('code-editor').locator('.cm-content').click();
    await page.keyboard.press('Meta+s');
    await expect
      .poll(() => readFileSync(join(root, 'api', 'orders.ts'), 'utf8'))
      .toContain('slice(0, limit)');

    // The list of commands splits the editor, Go to File opens a file on the left, the panel has a terminal.
    await moss.getByTestId('code-editor').locator('.cm-content').click();
    await page.keyboard.press('Meta+Shift+p');
    await moss.getByTestId('code-palette-input').fill('>split');
    await page.keyboard.press('Enter');
    await moss.getByTestId('code-editor-2').waitFor();
    // The left group has the focus after a click; Go to File opens the file there.
    await moss.getByRole('region', { name: 'Editor', exact: true }).click();
    await page.keyboard.press('Meta+p');
    await moss.getByTestId('code-palette-input').fill('payments');
    await moss
      .getByTestId('code-palette')
      .getByRole('button', { name: /payments\.ts/ })
      .first()
      .waitFor();
    await page.keyboard.press('Enter');
    await moss.getByTestId('code-editor').waitFor();
    await page.keyboard.press('Meta+j');
    await moss.getByTestId('code-panel').waitFor();
    await moss.getByRole('button', { name: 'New terminal' }).first().click();
    await moss
      .locator('[data-testid="code-panel"] [data-testid^="xterm-"] .xterm-screen')
      .waitFor({ timeout: 20_000 });
    await shot(page, 'edit-soul');

    await noProblems(page, problems);
    await context.close();
  });
});
