/**
 * End to end: the debugger of an extension, on the dev server.
 *
 * The extension is the toy of the tests of Enigma (enigma-ext/tests/toy): it runs a file of Lua line by
 * line. Its code, its debug adapter and the native question of Enigma are real.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Locator } from 'playwright-core';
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

const toy = (file: string) =>
  readFileSync(join(MOSS, 'enigma/crates/enigma-ext/tests/toy', file), 'utf8');
const { contributes, main, activationEvents, description } = JSON.parse(toy('package.json'));
const lines: Extension = {
  id: 'acme.lines',
  name: 'Lines',
  description,
  downloads: 1_200_000,
  color: [90, 110, 220],
  categories: ['Debuggers'],
  contributes,
  more: { main, activationEvents },
  files: { 'extension.js': toy('extension.js'), 'adapter.js': toy('adapter.js') },
  readme: '# Lines\n\nRuns a file line by line.\n',
};

let env: Env;
let root: string;

beforeAll(async () => {
  env = await startEnv({
    name: 'debugger',
    hooks: ({ base }) => {
      const g = new PretendGallery(base);
      g.publish(lines);
      g.answer({ sort: 'downloadCount' }, [lines.id]);
      g.answer({ sort: 'downloadCount', category: 'Debuggers' }, [lines.id]);
      return { ext: g.hooks() };
    },
  });
  root = makeShopRepo(env.base).root;
  writeFileSync(join(root, 'main.lua'), 'price = 3\nprint(price)\ncount = 4\nprint(count)\n');
  const { repo } = await env.engine.mount(root);
  await env.engine.grant(repo.id, 'write');
  await env.engine.grant(repo.id, 'shell');
});

afterAll(async () => {
  await env?.stop();
});

async function open() {
  const context = await env.browser.newContext(
    withLook({ viewport: { width: 1440, height: 900 } }),
  );
  const page = await context.newPage();
  const problems = await openPage(env, page, theme, { [PANES]: '{}' });
  const moss = await openMoss(page, 'soul');
  return { context, page, problems, moss };
}

const goToFile = async (moss: Locator, path: string) => {
  await moss.page().keyboard.press('Meta+p');
  await moss.getByTestId('code-palette-input').fill(path);
  await moss
    .getByTestId('code-palette')
    .getByText(path.split('/').pop() as string)
    .first()
    .waitFor();
  await moss.page().keyboard.press('Enter');
  await moss.getByTestId('code-editor').locator('.cm-content').waitFor();
};

const starts = async () =>
  (await env.dialogs()).filter((d) => d.title === 'Start a program of the project');

const line = (moss: Locator, text: string) =>
  moss.getByTestId('code-editor').locator('.cm-line', { hasText: text });

describe('The debugger of an extension', () => {
  it('installs from its shelf, and gives breakpoints to its language', async () => {
    const { context, page, problems, moss } = await open();
    await goToFile(moss, 'main.lua');
    expect(await moss.locator('.cm-debug-gutter').count()).toBe(0);
    await page.keyboard.press('Meta+Shift+KeyX');
    await moss.getByTestId('store-go-debug').click();
    await moss.getByTestId(`ext-card-${lines.id}`).first().locator('.mx-card-open').click();
    await moss.getByTestId('ext-page').getByText('Debugger: Lines').waitFor();
    await moss.getByTestId(`ext-get-${lines.id}`).click();
    await expect
      .poll(() => moss.getByTestId('ext-code').textContent(), { timeout: 20_000 })
      .toContain('It starts when a file or a command needs it.');
    await shot(page, `debugger-page-${tag}`);
    await moss.getByTestId('store-close').click();
    // The open file has its gutter now.
    await moss.locator('.cm-debug-gutter').waitFor();
    await noProblems(page, problems);
    await context.close();
  });

  it('makes launch.json, asks once with the command, and pauses, shows values and ends', async () => {
    const { context, page, problems, moss } = await open();
    await goToFile(moss, 'main.lua');
    await line(moss, 'print(price)').click();
    await page.keyboard.press('F9');
    await page.keyboard.press('Meta+Shift+KeyD');
    const side = moss.getByTestId('debug-start-area');
    await side.getByTestId('debug-make-launch-lines').waitFor({ timeout: 20_000 });
    await shot(page, `debugger-set-up-${tag}`);
    await side.getByTestId('debug-make-launch-lines').click();
    await line(moss, '"Run the lines"').waitFor();
    expect(JSON.parse(readFileSync(join(root, '.vscode/launch.json'), 'utf8'))).toEqual({
      version: '0.2.0',
      configurations: contributes.debuggers[0].initialConfigurations,
    });
    const program = side.getByTestId('debug-program');
    await expect.poll(() => program.inputValue()).toBe('extension:Run the lines');
    // The watch and the profile are Moss's own.
    expect(await side.getByRole('radio', { name: 'Watch' }).isDisabled()).toBe(true);
    await shot(page, `debugger-launch-${tag}`);

    // F5 in the file: its configuration starts, after a question that shows what it runs.
    await goToFile(moss, 'main.lua');
    await line(moss, 'price = 3').click();
    await page.keyboard.press('F5');
    await moss.locator('.cm-debug-pause-line').waitFor({ timeout: 30_000 });
    const [asked, ...more] = await starts();
    expect(more).toEqual([]);
    // biome-ignore lint/suspicious/noTemplateCurlyInString: a variable of launch.json
    expect(asked?.message).toContain('program: ${workspaceFolder}/main.lua');
    await moss.getByTestId('debug-runhead').getByText('Run the lines').waitFor();
    await moss.getByTestId('debug-values').getByText('price').first().waitFor();
    await shot(page, `debugger-paused-${tag}`);
    await page.keyboard.press('F10');
    await expect
      .poll(() => moss.locator('.cm-debug-pause-line').textContent())
      .toContain('count = 4');
    await page.keyboard.press('F5');
    await side.waitFor({ timeout: 20_000 });
    await moss.getByTestId('debug-runs').getByText('Run the lines').waitFor();

    // Again: no question, for the same command.
    await page.keyboard.press('F5');
    await moss.locator('.cm-debug-pause-line').waitFor({ timeout: 30_000 });
    expect(await starts()).toHaveLength(1);
    await page.keyboard.press('Shift+F5');
    await moss.locator('.cm-debug-pause-line').waitFor({ state: 'detached' });
    await noProblems(page, problems);
    await context.close();
  });

  it('starts what an extension asks for, and says what is wrong in launch.json', async () => {
    const { context, page, problems, moss } = await open();
    await goToFile(moss, 'main.lua');
    await line(moss, 'count = 4').click();
    await page.keyboard.press('F9');
    await page.keyboard.press('Meta+Shift+p');
    await moss.getByTestId('code-palette-input').fill('>Run the open file');
    await moss.getByTestId('code-palette').getByText('Run the open file').first().waitFor();
    await page.keyboard.press('Enter');
    await moss.getByTestId('debug-runhead').getByText('The open file').waitFor({ timeout: 20_000 });
    const here = moss.locator('.cm-debug-pause-line');
    await here.waitFor();
    expect(await starts()).toHaveLength(1);
    // A restart of yours needs nothing from the extension.
    await page.keyboard.press('Meta+Shift+F5');
    const rows = moss.getByTestId('debug-runs').getByRole('listitem');
    await expect
      .poll(() => rows.filter({ hasText: 'The open file' }).count(), { timeout: 20_000 })
      .toBe(2);
    await here.waitFor();
    await page.keyboard.press('Shift+F5');

    const side = moss.getByTestId('debug-start-area');
    const c = { request: 'launch', name: 'Shop' };
    const write = (text: string) => writeFileSync(join(root, '.vscode/launch.json'), text);
    write(
      JSON.stringify({
        configurations: [
          { ...c, type: 'lines' },
          { ...c, type: 'node', name: 'The API' },
          { ...c, type: 'cppdbg', name: 'Native' },
        ],
      }),
    );
    await side.getByText('No extension of yours has a debugger for "cppdbg".').waitFor();
    await side.getByText('Moss debugs Node itself: choose the file of the program.').waitFor();
    await shot(page, `debugger-reasons-${tag}`);
    write('{ "configurations": [ oops ] }');
    await side.getByText(/\.vscode\/launch\.json has a mistake/).waitFor();
    await shot(page, `debugger-mistake-${tag}`);
    await side.getByTestId('debug-open-launch').click();
    await line(moss, 'oops').waitFor();
    await noProblems(page, problems);
    await context.close();
  });
});
