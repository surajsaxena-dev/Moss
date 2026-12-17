/**
 * End to end: notebooks of extensions, on the dev server.
 *
 * The toy extension "Sums" (enigma-ext, tests/toy/sums) reads "*.sums", runs its cells, draws one kind of
 * output itself, and has a kernel for Jupyter notebooks too.
 */
import { cpSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Locator, Page } from 'playwright-core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type Extension, PretendGallery } from './gallery.ts';
import {
  type Env,
  MOSS,
  makeShopRepo,
  noProblems,
  openMoss,
  openPage,
  PANES,
  shot,
  startEnv,
} from './harness.ts';
import { LOOK, withLook } from './media.ts';

const theme = LOOK?.pastel ? 'pastel' : 'midnight';
const tag = `${LOOK?.pastel ? 'pastel' : 'dark'}${LOOK?.width ? `-${LOOK.width}` : ''}`;
const TOY = join(MOSS, 'enigma', 'crates', 'enigma-ext', 'tests', 'toy', 'sums');
const toy = (f: string) => readFileSync(join(TOY, f), 'utf8');
const { contributes } = JSON.parse(toy('package.json')) as {
  contributes: Record<string, unknown>;
};

const sums: Extension = {
  id: 'acme.sums',
  name: 'Sums',
  description: 'Notebooks of sums.',
  color: [90, 140, 110],
  categories: ['Notebooks'],
  contributes,
  more: { main: './extension.js' },
  files: { 'extension.js': toy('extension.js'), 'renderer.js': toy('renderer.js') },
};

const BOOK = '# Two sums\n\n1 + 2\n=> 3\n\nbars 3 5\n';

let env: Env;
let root: string;
let repoId: string;

beforeAll(async () => {
  env = await startEnv({
    name: 'notebook-exts',
    hooks: ({ base }) => {
      const g = new PretendGallery(base);
      g.publish(sums);
      g.answer({ sort: 'downloadCount' }, [sums.id]);
      return { ext: g.hooks(), lsp: { download: { files: {} } } };
    },
  });
  ({ root } = makeShopRepo(env.base));
  writeFileSync(join(root, 'week.sums'), BOOK);
  writeFileSync(join(root, 'stop.sums'), 'wait\n\nfail\n');
  writeFileSync(join(root, 'plan.txt'), '2 + 2\n');
  cpSync(join(MOSS, 'test', 'fixtures', 'ledger.ipynb'), join(root, 'ledger.ipynb'));
  const { repo } = await env.engine.mount(root);
  repoId = repo.id;
  await env.engine.grant(repo.id, 'write');
  await env.engine.grant(repo.id, 'shell');
  await env.engine.call('ext.install', { id: sums.id });
});

afterAll(async () => {
  await env?.stop();
});

async function open(room: 'soul' | 'zeal' = 'soul') {
  const context = await env.browser.newContext(
    withLook({ viewport: { width: 1440, height: 900 } }),
  );
  const page = await context.newPage();
  const problems = await openPage(env, page, theme, { [PANES]: '{}' });
  const moss = await openMoss(page, room);
  return { context, page, problems, moss };
}

const goToFile = async (moss: Locator, name: string) => {
  await moss.page().keyboard.press('Meta+p');
  await moss.getByTestId('code-palette-input').fill(name);
  await moss.getByTestId('code-palette').getByText(name).first().waitFor();
  await moss.page().keyboard.press('Enter');
};
const until = <T>(read: () => T | Promise<T>) => expect.poll(read, { timeout: 15_000 });
/** Open a notebook from Go to File. The notebook before it may still be in front: wait for a text of it. */
const book = async (moss: Locator, name: string, text: string) => {
  await goToFile(moss, name);
  await cells(moss).first().getByText(text).first().waitFor({ timeout: 30_000 });
};
const command = async (moss: Locator, title: string) => {
  await moss.page().keyboard.press('Meta+Shift+p');
  await moss.getByTestId('code-palette-input').fill(`>${title}`);
  await moss.getByTestId('code-palette').getByText(title).first().waitFor({ timeout: 20_000 });
  await moss.page().keyboard.press('Enter');
};

const cells = (moss: Locator) => moss.getByTestId('zeal-cell');
const kernel = (moss: Locator) => moss.getByTestId('zeal-kernel');
const outputs = (cell: Locator) => cell.locator('.rumi-zc-outputs');
/** Put the caret at the end of the text of a cell. */
const write = async (page: Page, cell: Locator, text: string) => {
  await cell.locator('.cm-content').click();
  await page.keyboard.press('Meta+End');
  await page.keyboard.type(text);
};
const onDisk = (name: string) => readFileSync(join(root, name), 'utf8');

describe('A notebook of an extension', () => {
  it('opens from its file, runs, draws and saves', async () => {
    const { context, page, problems, moss } = await open();
    await book(moss, 'week.sums', 'Two sums');
    expect(await cells(moss).count()).toBe(3);
    await cells(moss).nth(0).getByText('Two sums').waitFor();
    // The result that the file has.
    expect(await outputs(cells(moss).nth(1)).textContent()).toContain('3');
    await until(() => kernel(moss).textContent()).toContain('Sums');

    // A run: first the change of a moment ago goes to the extension.
    await write(page, cells(moss).nth(1), ' + 4');
    await page.keyboard.press('Meta+Enter');
    await until(() => outputs(cells(moss).nth(1)).textContent()).toContain('7');

    // An output that the extension draws, in its own frame, as high as it is.
    await cells(moss).nth(2).locator('.cm-content').click();
    await page.keyboard.press('Meta+Enter');
    const frame = cells(moss).nth(2).getByTestId('ext-frame');
    await frame.waitFor();
    const bars = frame.contentFrame().frameLocator('iframe');
    await bars.getByText('5', { exact: true }).click();
    await bars.getByText('5 heard').waitFor();
    await expect.poll(async () => (await frame.boundingBox())?.height).toBeGreaterThan(40);
    expect((await frame.boundingBox())?.height).toBeLessThan(90);
    await shot(page, `nbx-open-${tag}`);

    // The file gets its text from the extension. The keys of the drawn output are its own.
    await cells(moss).nth(1).locator('.cm-content').click();
    await page.keyboard.press('Meta+s');
    await expect
      .poll(() => onDisk('week.sums'))
      .toBe('# Two sums\n\n1 + 2 + 4\n=> 7\n\nbars 3 5\n=> 8\n');
    await noProblems(page, problems);
    await context.close();
  });

  it('stops a run, and shows an error', async () => {
    const { context, page, problems, moss } = await open('zeal');
    await book(moss, 'stop.sums', 'wait');
    await cells(moss).first().locator('.cm-content').click();
    await page.keyboard.press('Meta+Enter');
    await outputs(cells(moss).first()).getByText('waiting').waitFor();
    await until(() => kernel(moss).getAttribute('aria-label')).toContain('busy');
    // The loader turns while it runs, also with "reduce motion".
    const orb = cells(moss).first().getByTestId('orb').locator('canvas');
    for (const reducedMotion of ['reduce', 'no-preference'] as const) {
      await page.emulateMedia({ reducedMotion });
      const look = () => orb.evaluate((c: HTMLCanvasElement) => c.toDataURL());
      const first = await look();
      expect(first.length).toBeGreaterThan(400);
      await until(look).not.toBe(first);
    }
    await moss.getByTestId('zeal-interrupt').click();
    await until(() => kernel(moss).getAttribute('aria-label')).toContain('idle');
    await cells(moss).nth(1).locator('.cm-content').click();
    await page.keyboard.press('Meta+Enter');
    await cells(moss)
      .nth(1)
      .getByTestId('console-error')
      .getByText('TypeError: No sum here')
      .waitFor();
    await shot(page, `nbx-error-${tag}`);
    await noProblems(page, problems);
    await context.close();
  });

  it('takes the edits of its extension, and a new cell of yours', async () => {
    const { context, page, problems, moss } = await open('zeal');
    await book(moss, 'week.sums', 'Two sums');
    await command(moss, 'Sums: Add a cell with the total');
    await until(() => cells(moss).count()).toBe(4);
    await cells(moss).nth(3).getByText('1 + 2 + 4 + 3 + 5').waitFor();
    // Yours goes to the extension too: its next total has it.
    await moss.getByTestId('zeal-add-code').click();
    await page.keyboard.type('100');
    await command(moss, 'Sums: Add a cell with the total');
    await cells(moss).last().getByText('+ 100').waitFor();
    expect(await cells(moss).count()).toBe(6);
    // No draft stays for the next ones.
    await write(page, cells(moss).last(), ' + 0');
    await page.keyboard.press('Meta+s');
    await until(() => onDisk('week.sums')).toContain('+ 100 + 0');
    await noProblems(page, problems);
    await context.close();
  });

  it('starts as a new file, and a command of the extension opens one', async () => {
    const { context, page, problems, moss } = await open('zeal');
    await moss.getByTestId('zeal-new-sums-book').click();
    await cells(moss).first().waitFor({ timeout: 30_000 });
    await write(page, cells(moss).first(), '20 + 1');
    await page.keyboard.press('Meta+Enter');
    await until(() => outputs(cells(moss).first()).textContent()).toContain('21');
    await page.keyboard.press('Meta+s');
    await until(() => onDisk('Untitled.sums')).toBe('20 + 1\n=> 21\n');
    await command(moss, 'Sums: New notebook');
    await cells(moss).first().getByText('1 + 1').waitFor();
    expect(onDisk('Untitled 2.sums')).toBe('1 + 1\n');
    await noProblems(page, problems);
    await context.close();
  });

  it('keeps your changes after a reload, without its extension', async () => {
    const { context, page, problems, moss } = await open('zeal');
    await book(moss, 'week.sums', 'Two sums');
    await write(page, cells(moss).nth(1), ' + 1000');
    await until(async () => {
      const q = { repoId, path: 'week.sums' };
      const d = await env.engine.call<{ text: string }>('drafts.get', q).catch(() => null);
      return d?.text ?? '';
    }).toContain('+ 1000');
    await page.reload();
    const again = await openMoss(page, 'zeal');
    await cells(again).nth(1).getByText('1 + 2 + 4 + 1000').waitFor({ timeout: 30_000 });
    await cells(again).nth(1).locator('.cm-content').click();
    await until(() => kernel(again).textContent()).toContain('Sums');
    await page.keyboard.press('Meta+Enter');
    await until(() => outputs(cells(again).nth(1)).textContent()).toContain('1007');
    await page.keyboard.press('Meta+s');
    await until(() => onDisk('week.sums')).toContain('1 + 2 + 4 + 1000\n=> 1007');
    await noProblems(page, problems);
    await context.close();
  });

  it('does not take a text of yours, until you say so', async () => {
    const { context, page, problems, moss } = await open();
    await goToFile(moss, 'plan.txt');
    await moss.getByTestId('code-editor').first().getByText('2 + 2').waitFor();
    await command(moss, 'Open plan.txt as a Notebook: Sums in a text');
    // The toy has no reader for this kind: Moss says why it does not open.
    await moss.getByTestId('notebook-wait').getByText('did not start').waitFor({ timeout: 30_000 });
    await command(moss, 'Open plan.txt as Text');
    await moss.getByTestId('code-editor').first().getByText('2 + 2').waitFor();
    await noProblems(page, problems);
    await context.close();
  });
});

describe('A Jupyter notebook', () => {
  it('runs with the kernel of an extension when you choose it', async () => {
    const { context, page, problems, moss } = await open('zeal');
    await book(moss, 'ledger.ipynb', 'Weekly ledger');
    await until(() => kernel(moss).textContent()).toContain('No kernel');
    await kernel(moss).click();
    const choice = moss.getByTestId('zeal-kernel-acme.sums/sums-any');
    await choice.waitFor({ timeout: 20_000 });
    await shot(page, `nbx-kernels-${tag}`);
    await choice.click();
    await until(() => kernel(moss).textContent()).toContain('Sums for Jupyter');
    await moss.getByTestId('zeal-add-code').click();
    await page.keyboard.type('bars 2 4');
    await page.keyboard.press('Meta+Enter');
    const last = moss.locator('[data-cell].is-focused');
    const bars = last.getByTestId('ext-frame').contentFrame().frameLocator('iframe');
    await bars.getByText('4', { exact: true }).waitFor();
    await page.keyboard.press('Meta+s');
    await until(() => onDisk('ledger.ipynb')).toContain('application/vnd.sums.bars+json');
    // Back to the one of Moss.
    await kernel(moss).click();
    await moss.getByTestId('zeal-kernel-moss').click();
    await until(() => kernel(moss).textContent()).toContain('No kernel');
    await noProblems(page, problems);
    await context.close();
  });
});
