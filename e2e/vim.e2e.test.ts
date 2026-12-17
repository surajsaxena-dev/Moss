/**
 * End to end: the keys of Vim, on the dev server of Enigma with a pretend Open VSX (e2e/gallery.ts).
 *
 * - The Vim extension gives its keys with no question, and its code never runs.
 * - The keys move, edit, save and close a file. The status chip says the mode.
 * - The keys of Moss (⌘S, ⌘P) and the completions work as before.
 * - A read-only file moves with the keys, and asks at the first key that changes the text.
 * - Off: the editor types again.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Locator } from 'playwright-core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type Extension, PretendGallery } from './gallery.ts';
import {
  type Env,
  makeShopRepo,
  noProblems,
  openMoss,
  openPage,
  PANES,
  shot,
  startEnv,
  unsaved,
} from './harness.ts';
import { LOOK, withLook } from './media.ts';

const theme = LOOK?.pastel ? 'pastel' : 'midnight';
const tag = `${LOOK?.pastel ? 'pastel' : 'dark'}${LOOK?.width ? `-${LOOK.width}` : ''}`;

const VIM: Extension = {
  id: 'vscodevim.vim',
  name: 'Vim',
  description: 'Vim emulation for Visual Studio Code',
  downloads: 8_000_000,
  color: [40, 130, 70],
  categories: ['Keymaps'],
  more: { main: './main.js', activationEvents: ['*'] },
  files: { 'main.js': 'throw new Error("the code of Vim ran")' },
};

const FILE = `export function total(prices: number[]) {
  let sum = 0;
  for (const price of prices) {
    sum += price;
  }
  return sum;
}

export const first = total([1, 2]);
export const second = total([3, 4]);
`;

let env: Env;
let root: string;
let repoId: string;

beforeAll(async () => {
  env = await startEnv({
    name: 'vim',
    hooks: ({ base }) => {
      const g = new PretendGallery(base);
      g.publish(VIM);
      g.answer({ query: 'vim' }, [VIM.id]);
      return { ext: g.hooks() };
    },
  });
  root = makeShopRepo(env.base).root;
  writeFileSync(join(root, 'sums.ts'), FILE);
  repoId = (await env.engine.mount(root)).repo.id;
});

afterAll(async () => {
  await env?.stop();
});

async function open(file = 'sums.ts') {
  const context = await env.browser.newContext(
    withLook({ viewport: { width: 1440, height: 900 } }),
  );
  const page = await context.newPage();
  const problems = await openPage(env, page, theme, { [PANES]: '{}' });
  const moss = await openMoss(page, 'soul');
  await moss.getByTestId('pin-files').getByTestId(`code-file-${file}`).click();
  const editor = moss.getByTestId('code-editor').locator('.cm-content');
  await editor.getByText('export').first().waitFor();
  return { context, page, problems, moss, editor };
}

const mode = (moss: Locator) => moss.getByTestId('moss-vim-mode');
/** The text of the file in front, without the buttons and marks in its lines. */
const textOf = async (moss: Locator) =>
  (await moss.getByTestId('code-editor').locator('.cm-line').allInnerTexts()).join('\n');

describe('The keys of Vim', () => {
  it('come with the Vim extension, and its code does not run', async () => {
    const { context, page, problems, moss, editor } = await open();
    const asked = (await env.dialogs()).length;
    await page.keyboard.press('Meta+Shift+KeyX');
    await moss.getByTestId('store-search').fill('vim');
    await moss.getByTestId(`ext-card-${VIM.id}`).first().locator('.mx-card-open').click();
    await moss.getByTestId('ext-page').getByText('The keys of Vim, in your files').waitFor();
    await moss.getByTestId(`ext-get-${VIM.id}`).click();
    await moss.getByTestId(`ext-have-${VIM.id}`).waitFor();
    await shot(page, `vim-store-${tag}`);
    await moss.getByTestId('store-close').click();
    // The file that was open before has the keys too.
    await mode(moss).getByText('normal').waitFor();
    expect((await env.dialogs()).length).toBe(asked);
    const look = { theme: 'dark', colors: {}, settings: {} };
    const started = await env.engine.call<{ state: string; why: string }>('ext.host.start', {
      repoId,
      ...look,
    });
    expect(started).toEqual({ state: 'off', why: 'none' });

    // A read-only file: the keys move, with no question. A key that changes the text asks.
    await editor.click();
    await page.keyboard.type('ggjjww');
    expect(await moss.getByTestId('ask-allow-write').count()).toBe(0);
    await page.keyboard.press('x');
    await moss.getByTestId('ask-allow-write').waitFor();
    expect(await textOf(moss)).toContain('for (const price of prices)');
    await moss.getByTestId('ask-allow-write').click();
    await moss.getByTestId('ask-allow-write').waitFor({ state: 'detached' });
    await noProblems(page, problems);
    await context.close();
  });

  it('move, edit and save a file, and the keys of Moss stay', async () => {
    await env.engine.grant(repoId, 'write');
    const { context, page, problems, moss, editor } = await open();
    await editor.click();
    await mode(moss).getByText('normal').waitFor();
    // Two lines go, and come back.
    await page.keyboard.type('gg2dd');
    await expect.poll(() => textOf(moss)).not.toContain('let sum');
    await page.keyboard.type('u');
    await expect.poll(() => textOf(moss)).toContain('let sum');
    expect(await unsaved(moss)).toBe(false);
    // Change a word. The chip says each mode.
    await page.keyboard.type('gg/sum');
    await shot(page, `vim-find-${tag}`);
    await page.keyboard.press('Enter');
    await page.keyboard.type('ciw');
    await mode(moss).getByText('insert').waitFor();
    await page.keyboard.type('all');
    await page.keyboard.press('Escape');
    await mode(moss).getByText('normal').waitFor();
    await expect.poll(() => textOf(moss)).toContain('let all = 0;');
    await page.keyboard.type('Vj');
    await mode(moss).getByText('visual line').waitFor();
    await shot(page, `vim-visual-${tag}`);
    await page.keyboard.press('Escape');
    // A command of the ":" line changes the file, another one saves it.
    await page.keyboard.type(':%s/\\<sum\\>/all/g');
    await page.keyboard.press('Enter');
    await expect.poll(() => textOf(moss)).toContain('return all;');
    await page.keyboard.type(':w');
    await page.keyboard.press('Enter');
    await expect.poll(() => readFileSync(join(root, 'sums.ts'), 'utf8')).toContain('return all;');
    expect(await unsaved(moss)).toBe(false);
    // The editor has the focus again at once: ⌘S saves as before.
    await page.keyboard.type('Go');
    await page.keyboard.type('// the end');
    await page.keyboard.press('Meta+s');
    await expect.poll(() => readFileSync(join(root, 'sums.ts'), 'utf8')).toContain('// the end');
    await page.keyboard.press('Escape');
    await page.keyboard.press('Meta+p');
    await moss.getByTestId('code-palette-input').press('Escape');
    await moss.getByTestId('code-palette').waitFor({ state: 'detached' });
    await noProblems(page, problems);
    await context.close();
  });

  it('choose a completion, go to a definition, fold, and change the file in front', async () => {
    const { context, page, problems, moss, editor } = await open();
    await moss.getByTestId('pin-files').getByTestId('code-file-package.json').click();
    await editor.getByText('"name"').waitFor();
    await moss.getByTestId('pin-files').getByTestId('code-file-sums.ts').click();
    await editor.getByText('export function total').waitFor();
    await editor.click();
    // The second name in the list, with ⌃N. Esc closes the list and the insert mode.
    await page.keyboard.type('Go');
    await page.keyboard.type('tot', { delay: 40 });
    const list = moss.locator('.cm-tooltip-autocomplete');
    await list.waitFor();
    const second = list.locator('li').nth(1);
    await second.waitFor();
    // The list takes no keys in its first moment (75 ms).
    await page.waitForTimeout(200);
    await page.keyboard.press('Control+n');
    await expect.poll(() => second.getAttribute('aria-selected')).toBe('true');
    await page.keyboard.press('Control+p');
    await page.keyboard.press('Escape');
    await list.waitFor({ state: 'detached' });
    await mode(moss).getByText('normal').waitFor();
    await page.keyboard.type('dd');
    // The whole function closes, and opens.
    await page.keyboard.type('ggzc');
    await moss.locator('.cm-foldPlaceholder').waitFor();
    await page.keyboard.type('zo');
    await moss.locator('.cm-foldPlaceholder').waitFor({ state: 'detached' });
    // To the definition of "total", from its use.
    await page.keyboard.type('G?total');
    await page.keyboard.press('Enter');
    await page.keyboard.type('gd');
    await expect
      .poll(() => moss.getByTestId('moss-status-more').getAttribute('aria-label'), {
        timeout: 20_000,
      })
      .toContain('Ln 1, Col 17');
    // The other file of the row, and back.
    await page.keyboard.type('gt');
    await editor.getByText('"name"').waitFor();
    await page.keyboard.type('gT');
    await editor.getByText('export function total').waitFor();
    // ":q" asks for a file with changes. ":q!" does not.
    await page.keyboard.type('ggx:q');
    await page.keyboard.press('Enter');
    await moss.getByRole('alertdialog', { name: 'Unsaved changes' }).waitFor();
    await moss.getByRole('button', { name: 'Cancel' }).click();
    await editor.click();
    await page.keyboard.type(':q!');
    await page.keyboard.press('Enter');
    await editor.getByText('"name"').waitFor();
    expect(readFileSync(join(root, 'sums.ts'), 'utf8')).toMatch(/^export function total/);
    await noProblems(page, problems);
    await context.close();
  });

  it('go away when you turn the extension off', async () => {
    const { context, page, problems, moss, editor } = await open();
    await mode(moss).waitFor();
    await env.engine.call('ext.enable', { id: VIM.id, on: false });
    await mode(moss).waitFor({ state: 'detached' });
    await editor.click();
    await page.keyboard.press('Meta+ArrowDown');
    await page.keyboard.type('// just typing');
    await expect.poll(() => textOf(moss)).toContain('// just typing');
    await noProblems(page, problems);
    await context.close();
  });
});
