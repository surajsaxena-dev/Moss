/**
 * End to end: edits in Soul, on the dev server of Enigma, on a copy of the
 * shop fixture repo.
 *
 * - Soul is read-only until you allow changes. Then the TypeScript server
 *   of Enigma helps, and a save writes the file. A save that finds a newer
 *   file on disk stops and asks.
 * - An assistant suggests a change (the stand-in for Claude Code, in the assistant panel). Write puts
 *   it in Soul as an edit and saves the file.
 * - Soul: the list of commands, Go to File, a split and a panel with a
 *   terminal.
 * - No CSP violation and no console error.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  type Env,
  fileState,
  lspChipText,
  makeShopRepo,
  noProblems,
  openMoss,
  openPage,
  say,
  shot,
  startEnv,
  suggest,
  unsaved,
} from './harness.ts';

/** These tests check the workbench of Soul with its full status bar: the Constellation look has it. */
const LOOK = { 'rumi.moss.look.soul': 'constellation' };

let env: Env;
let root: string;
let repoId: string;

beforeAll(async () => {
  env = await startEnv({ name: 'edit', claude: true });
  root = (await makeShopRepo(env.base)).root;
  repoId = (await env.engine.mount(root)).repo.id;
});

afterAll(async () => {
  await env?.stop();
});

describe('Soul in Moss', () => {
  it('edits and saves a file with the language server, and asks before it saves over a newer file', async () => {
    const context = await env.browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await context.newPage();
    const problems = await openPage(env, page, 'midnight', LOOK);
    const moss = await openMoss(page, 'soul');

    // Read-only first: a key in the editor asks to allow changes, in the question sheet of Moss.
    await moss.getByTestId('code-dir-api').click();
    await moss.getByTestId('code-file-api/orders.ts').click();
    await moss.getByTestId('code-editor').locator('.cm-content').waitFor();
    await shot(page, 'edit-read-only');
    await moss.getByTestId('code-editor').locator('.cm-content').click();
    await page.keyboard.press('a');
    await moss.getByTestId('moss-ask').waitFor();
    expect(readFileSync(join(root, 'api', 'orders.ts'), 'utf8')).not.toContain('aexport');
    await shot(page, 'edit-ask');
    await moss.getByTestId('ask-allow-write').click();
    await moss.getByTestId('moss-ask').waitFor({ state: 'detached' });
    await expect.poll(() => lspChipText(moss), { timeout: 30_000 }).toBe('TypeScript · ready');
    // Turn format on save off (in the status popover), so the file keeps its exact form.
    await moss.getByTestId('status-format-on-save').click();
    expect(await moss.getByTestId('status-format-on-save').textContent()).toContain('Off');
    await page.keyboard.press('Escape');
    await moss.getByTestId('moss-status-pop').waitFor({ state: 'detached' });
    const line = moss.getByTestId('code-editor').locator('.cm-line', { hasText: 'const order = ' });
    await line.click();
    await page.keyboard.press('End');
    await page.keyboard.type(' // checked in Moss');
    await expect.poll(() => unsaved(moss)).toBe(true);
    expect(await fileState(moss)).toBe('Not saved');
    await moss.getByTestId('code-editor').locator('.cm-content').click();
    await page.keyboard.press('Meta+s');
    await expect.poll(() => unsaved(moss)).toBe(false);
    expect(await fileState(moss)).toBe('Saved');
    expect(readFileSync(join(root, 'api', 'orders.ts'), 'utf8')).toContain(
      'items: body.items ?? [] }; // checked in Moss',
    );
    // Hover help from the TypeScript server of Enigma.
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
    // Save is in the menu of the editor.
    await moss.getByTestId('moss-editor-menu').click();
    await moss.getByTestId('code-save').click();
    await moss.getByTestId('code-conflict').waitFor();
    await shot(page, 'edit-conflict');
    await moss.getByTestId('code-reload').click();
    await moss.getByTestId('code-conflict').waitFor({ state: 'detached' });
    await expect
      .poll(() => moss.getByTestId('code-editor').locator('.cm-line').first().textContent())
      .toBe('// theirs');

    // The editor keeps the focus through a save: you type on, with no click.
    await moss.getByTestId('code-editor').locator('.cm-line').first().click();
    await page.keyboard.press('End');
    await page.keyboard.type(' one');
    await page.keyboard.press('Meta+s');
    await page.keyboard.type(' two');
    await expect.poll(() => unsaved(moss)).toBe(true);
    await page.keyboard.press('Meta+s');
    await expect.poll(() => unsaved(moss)).toBe(false);
    await page.keyboard.type(' three');
    expect(readFileSync(path, 'utf8')).toMatch(/^\/\/ theirs one two\n/);
    await expect
      .poll(() => moss.getByTestId('code-editor').locator('.cm-line').first().textContent())
      .toBe('// theirs one two three');

    await noProblems(page, problems);
    await context.close();
  });

  // The change comes from the assistant panel of Moss (the stand-in for Claude Code plays the answer). Write puts
  // the kept hunks into the editor of Soul as an edit and saves the file with the consent "write".
  it('applies a change that an assistant suggests', async () => {
    env.claude.play([
      say(
        'I suggest one change. `listOrders` now returns at most 50 orders (`api/orders.ts:11-13`). Review the diff, then write it.',
      ),
      suggest(
        'api/orders.ts',
        [
          {
            old: 'export async function listOrders() {\n  return selectOrders();\n}',
            new: 'export async function listOrders(limit = 50) {\n  const orders = await selectOrders();\n  return orders.slice(0, limit);\n}',
          },
        ],
        'Return at most 50 orders, so a large shop stays fast.',
      ),
    ]);
    // Each test works alone: changes and terminals are allowed here too.
    await env.engine.grant(repoId, 'write');
    await env.engine.grant(repoId, 'shell');
    const context = await env.browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await context.newPage();
    const problems = await openPage(env, page, 'midnight', LOOK);
    const moss = await openMoss(page, 'soul');
    await moss.getByTestId('moss-app').focus();
    await page.keyboard.press('Control+Meta+KeyA');
    const panel = moss.getByTestId('ai-panel');
    await panel.waitFor();
    await panel.getByTestId('ai-input').fill('Make listOrders return at most 50 orders.');
    await panel.getByTestId('ai-input').press('Enter');
    const card = panel.getByTestId('ai-change');
    await card.waitFor({ timeout: 30_000 });
    await card.getByText('return orders.slice(0, limit);').waitFor();
    await shot(page, 'edit-ask-diff');
    // The change waits for you: nothing changed on disk yet.
    expect(readFileSync(join(root, 'api', 'orders.ts'), 'utf8')).not.toContain('slice(0, limit)');
    await card.getByTestId('ai-write').click();
    // The change is in the editor of Soul, and saved: the file on disk has it.
    await moss.getByTestId('moss-soul').waitFor({ timeout: 30_000 });
    await moss
      .getByTestId('code-editor')
      .locator('.cm-line', { hasText: 'orders.slice(0, limit)' })
      .waitFor();
    await expect
      .poll(() => readFileSync(join(root, 'api', 'orders.ts'), 'utf8'), { timeout: 20_000 })
      .toContain('slice(0, limit)');
    await expect.poll(() => card.innerText()).toContain('Written.');
    expect(await unsaved(moss)).toBe(false);
    await shot(page, 'edit-suggestion');

    await noProblems(page, problems);
    await context.close();
  });

  it('uses the palette, a split and the panel', async () => {
    await env.engine.call('repo.allow', { repoId, scope: 'shell' });
    const context = await env.browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await context.newPage();
    const problems = await openPage(env, page, 'midnight', LOOK);
    const moss = await openMoss(page, 'soul');
    await moss.getByTestId('code-dir-api').click();
    await moss.getByTestId('code-file-api/orders.ts').click();
    await moss.getByTestId('code-editor').locator('.cm-content').waitFor();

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
