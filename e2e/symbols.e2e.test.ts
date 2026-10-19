/**
 * End to end: the actions on a symbol in the Java IDE, with a fake language
 * server in a window of a real Rumi.
 *
 * - F2 renames: the card shows the name, Enter shows the change (the file in
 *   front and the other file), Enter again applies it in the editors.
 * - A rename of a class that moves its file: the files are saved first, then
 *   the file has its new name on the disk and its tab follows.
 * - ⌥⌘B goes to the implementation: one place opens at once, several show in
 *   a list. ⌃⇧B goes to the type definition.
 * - Typing "(" shows the signature, with the parameter at the caret in bold.
 * - ⌃⌥H shows the callers and the callees; Enter opens one.
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  type LspTestDeps,
  makeShopRepo,
  noProblems,
  openDesktop,
  openMoss,
  RUMI,
  type Rumi,
  rumiModule,
  shot,
  startRumi,
} from './harness.ts';

const FAKE_LSP = join(RUMI, 'kernel', 'test', 'fixtures', 'fake-lsp.mjs');

const MAIN = [
  'public class Main { // RENAME-ALSO',
  '  static int total(int price, int qty) { return price * qty; }',
  '  public static void main(String[] a) { int t = total(2, 3); Helper.run(total(1, 1)); }',
  '  void report() {',
  '    ',
  '  }',
  '}',
  '',
].join('\n');

let rumi: Rumi;
let root: string;
let repoId: string;

beforeAll(async () => {
  rumi = await startRumi({
    name: 'symbols',
    lsp: async ({ home, user }): Promise<LspTestDeps> => {
      const { Locator } = await rumiModule<{ Locator: new (o: unknown) => unknown }>(
        'kernel/src/lsp/discover.ts',
      );
      return {
        locator: new Locator({
          userHome: user,
          home,
          env: {},
          find: (program: string) => (program === 'fake-lsp' ? process.execPath : null),
          javaDirs: [],
          brewPrefixes: [],
          applications: [],
          platform: 'darwin',
          arch: 'arm64',
        }),
        extraServers: [
          {
            id: 'fake-java',
            language: 'java',
            label: 'Fake Java',
            program: 'fake-lsp',
            args: () => [FAKE_LSP],
            runsRepoCode: false,
          },
        ],
      };
    },
  });
  root = (await makeShopRepo(rumi.base)).root;
  writeFileSync(join(root, 'Main.java'), MAIN);
  writeFileSync(join(root, 'Helper.java'), 'total(1); // the helper\nclass Helper {}\n');
  writeFileSync(join(root, 'Shape.java'), 'public class Shape { // FILE-RENAME\n}\n');
  repoId = (await rumi.cli.call<{ repo: { id: string } }>('repo.mount', { path: root })).repo.id;
  await rumi.cli.call('repo.allow', { repoId, scope: 'write' });
});

afterAll(async () => {
  await rumi?.stop();
});

describe('the actions on a symbol in the Java IDE', () => {
  it('renames, goes to implementations, shows signatures and callers', async () => {
    const context = await rumi.browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await context.newPage();
    const problems = await openDesktop(rumi, page, 'midnight', {
      'rumi.moss.look.soul': 'constellation',
    });
    const moss = await openMoss(page, 'soul');
    const editor = moss.getByTestId('code-editor');
    await moss.getByTestId('code-file-Main.java').click();
    await editor.locator('.cm-content').waitFor();
    await expect
      .poll(() => moss.getByTestId('code-lsp').textContent(), { timeout: 30_000 })
      .toBe('Java · ready');

    /** Put the caret in a word of a line: a double click selects the word. */
    const word = async (lineText: string, name: string, nth = 0) => {
      await editor
        .locator('.cm-line', { hasText: lineText })
        .getByText(name, { exact: true })
        .nth(nth)
        .dblclick();
    };

    // ---- Rename: the card, the preview of two files, and the change in both editors.
    await word('static int total', 'total');
    await page.keyboard.press('F2');
    const card = moss.getByTestId('rename');
    await card.waitFor();
    const field = moss.getByTestId('rename-input');
    await expect.poll(() => field.inputValue()).toBe('total');
    await shot(page, 'symbols-rename-name');
    await field.fill('sum');
    await page.keyboard.press('Enter');
    await expect
      .poll(() => moss.getByTestId('rename-summary').textContent())
      .toContain('total → sum');
    expect(await moss.getByTestId('rename-summary').textContent()).toContain(
      '4 changes in 2 files',
    );
    expect(await card.textContent()).toContain('Helper.java');
    await shot(page, 'symbols-rename-preview');
    // Esc goes back to the name, Enter shows the change again, Enter applies it.
    await page.keyboard.press('Escape');
    await field.waitFor();
    await page.keyboard.press('Enter');
    await moss.getByTestId('rename-summary').waitFor();
    await page.keyboard.press('Enter');
    await card.waitFor({ state: 'detached' });
    await expect
      .poll(() => editor.locator('.cm-content').textContent())
      .toContain('static int sum(int price');
    expect(await editor.locator('.cm-content').textContent()).toContain('int t = sum(2, 3)');
    expect(await editor.locator('.cm-content').textContent()).not.toContain('total(');
    // The other file changed in its editor too, and is not saved yet.
    await moss.getByTestId('code-file-Helper.java').click();
    await expect.poll(() => editor.locator('.cm-line').first().textContent()).toContain('sum(1)');
    expect(readFileSync(join(root, 'Helper.java'), 'utf8')).toContain('total(1)');
    await moss.getByTestId('code-file-Main.java').click();

    // ---- Go to implementation: several places show in a list, one opens at once.
    await word('Helper.run', 'run');
    await page.keyboard.press('Meta+Alt+b');
    const pick = moss.getByTestId('pick');
    await pick.waitFor();
    await expect.poll(() => moss.getByTestId('pick-item-1').count()).toBe(1);
    expect(await pick.textContent()).toContain('Helper.java');
    await shot(page, 'symbols-implementations');
    await page.keyboard.press('ArrowDown');
    await page.keyboard.press('Enter');
    await pick.waitFor({ state: 'detached' });
    // The second place: line 2 of Main.java, the method that was renamed.
    await expect
      .poll(() => editor.locator('.cm-activeLine').textContent())
      .toContain('static int sum(');
    // One place opens at once (the name "Helper" has one implementation): the first line of Helper.java.
    await moss.getByTestId('code-file-Main.java').click();
    await word('Helper.run', 'Helper');
    await page.keyboard.press('Meta+Alt+b');
    await expect
      .poll(() => editor.locator('.cm-activeLine').textContent())
      .toContain('sum(1); // the helper');
    expect(await moss.getByTestId('pick').count()).toBe(0);

    // ---- Go to type definition (⌃⇧B) opens the file of the type.
    await moss.getByTestId('code-file-Main.java').click();
    await word('Helper.run', 'Helper');
    // The key of Shift is a capital letter, as a keyboard gives it.
    await page.keyboard.press('Control+Shift+B');
    await expect
      .poll(() => editor.locator('.cm-activeLine').textContent())
      .toContain('sum(1); // the helper');

    // ---- Callers and callees (⌃⌥H) of the method: two callers, one callee.
    await moss.getByTestId('code-file-Main.java').click();
    await word('static int sum', 'sum');
    await page.keyboard.press('Control+Alt+h');
    const calls = moss.getByTestId('calls');
    await calls.waitFor();
    await expect.poll(() => moss.getByTestId('calls-row-0').count()).toBe(1);
    expect(await moss.getByTestId('calls-callers').textContent()).toContain('Called by · 2');
    expect(await moss.getByTestId('calls-callees').textContent()).toContain('Calls · 1');
    expect(await calls.textContent()).toContain('checkout');
    expect(await calls.textContent()).toContain('round');
    await shot(page, 'symbols-calls');
    await page.keyboard.press('ArrowDown');
    await page.keyboard.press('ArrowRight');
    // The second caller is now the one in the middle, and ← goes back.
    await expect.poll(() => moss.getByTestId('calls-back').count()).toBe(1);
    await page.keyboard.press('ArrowLeft');
    await expect.poll(() => moss.getByTestId('calls-back').count()).toBe(0);
    await page.keyboard.press('Enter');
    await calls.waitFor({ state: 'detached' });
    // The first caller is "checkout", in Helper.java.
    await expect
      .poll(() => editor.locator('.cm-activeLine').textContent())
      .toContain('sum(1); // the helper');

    // ---- Signature help: "(" shows the parameters, a "," moves to the next one, ")" ends it.
    await moss.getByTestId('code-file-Main.java').click();
    await editor.locator('.cm-line', { hasText: '    ' }).nth(4).click();
    await page.keyboard.type('sum(');
    const sig = moss.locator('.rumi-sig');
    await sig.waitFor({ timeout: 10_000 });
    expect(await sig.textContent()).toContain('total(price: number, qty: number): number');
    await expect.poll(() => sig.locator('b').textContent()).toBe('price: number');
    await shot(page, 'symbols-signature');
    await page.keyboard.type('2, ');
    await expect.poll(() => sig.locator('b').textContent()).toBe('qty: number');
    expect(await sig.textContent()).toContain('How many.');
    await page.keyboard.press('Escape');
    await sig.waitFor({ state: 'detached' });

    await noProblems(page, problems);
    await context.close();
  });

  it('renames a class and moves its file', async () => {
    const context = await rumi.browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await context.newPage();
    const problems = await openDesktop(rumi, page, 'midnight', {
      'rumi.moss.look.soul': 'constellation',
    });
    const moss = await openMoss(page, 'soul');
    const editor = moss.getByTestId('code-editor');
    await moss.getByTestId('code-file-Shape.java').click();
    await editor.locator('.cm-content').waitFor();
    await expect
      .poll(() => moss.getByTestId('code-lsp').textContent(), { timeout: 30_000 })
      .toBe('Java · ready');
    await editor
      .locator('.cm-line', { hasText: 'public class Shape' })
      .getByText('Shape', { exact: true })
      .dblclick();
    await page.keyboard.press('Shift+F6');
    const card = moss.getByTestId('rename');
    await card.waitFor();
    await moss.getByTestId('rename-input').fill('Figure');
    await page.keyboard.press('Enter');
    await moss.getByTestId('rename-summary').waitFor();
    expect(await card.textContent()).toContain('also renames a file');
    expect(await card.textContent()).toContain('Shape.java → Figure.java');
    await shot(page, 'symbols-rename-file');
    await page.keyboard.press('Enter');
    await card.waitFor({ state: 'detached' });
    // The file has its new name on the disk, with the new text, and the old file is gone.
    await expect.poll(() => existsSync(join(root, 'Figure.java')), { timeout: 20_000 }).toBe(true);
    expect(existsSync(join(root, 'Shape.java'))).toBe(false);
    expect(readFileSync(join(root, 'Figure.java'), 'utf8')).toContain('public class Figure');
    // The editor shows the new file.
    await shot(page, 'symbols-after-file-rename');
    await expect
      .poll(() => editor.locator('.cm-content').textContent())
      .toContain('public class Figure');
    await noProblems(page, problems);
    await context.close();
  });
});
