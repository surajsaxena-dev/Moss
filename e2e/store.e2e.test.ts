/**
 * End to end: the extension store, on the dev server of Enigma with a pretend Open VSX (e2e/gallery.ts).
 *
 * - The store opens from the bar and with ⇧⌘X, over an IDE and over Moss Home. It has shelves, kinds,
 *   a search, and a page for each extension.
 * - A theme colors the IDE and stays after a reload. File icons show in the file tree. Snippets show in
 *   the completions of the editor. A grammar colors the files of its language.
 * - An extension that needs its code says so, and does not install.
 * - An extension installs from an address and from a file too. Moss asks first when it has no signature.
 * - Your assistant proposes extensions: the store shows only the ones that the gallery has.
 */
// biome-ignore-all lint/suspicious/noTemplateCurlyInString: the body of a snippet has ${1:..} in plain text.
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Locator } from 'playwright-core';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { type Extension, PretendGallery } from './gallery.ts';
import {
  type Env,
  makeShopRepo,
  mossVar,
  noProblems,
  openMoss,
  openPage,
  PANES,
  type Room,
  say,
  shot,
  startEnv,
} from './harness.ts';
import { LOOK, withLook } from './media.ts';

const theme = LOOK?.pastel ? 'pastel' : 'midnight';
const tag = `${LOOK?.pastel ? 'pastel' : 'dark'}${LOOK?.width ? `-${LOOK.width}` : ''}`;

const colorTheme = (background: string, keyword: string) =>
  JSON.stringify({
    colors: {
      'editor.background': background,
      'editor.foreground': '#E6E9F0',
      'sideBar.background': background,
      'activityBarBadge.background': keyword,
      'list.activeSelectionBackground': '#2A3A55',
    },
    tokenColors: [
      { scope: 'comment', settings: { foreground: '#7F8CA3' } },
      { scope: ['keyword', 'storage'], settings: { foreground: keyword } },
      { scope: 'string', settings: { foreground: '#A5E3B0' } },
    ],
  });

const harbor: Extension = {
  id: 'acme.harbor',
  name: 'Harbor Theme',
  description: 'A calm dark theme with the blue of deep water.',
  downloads: 820_000,
  color: [42, 92, 160],
  contributes: {
    themes: [{ label: 'Harbor Night', uiTheme: 'vs-dark', path: './themes/night.json' }],
  },
  files: { 'themes/night.json': colorTheme('#0B1626', '#6CB6FF') },
  readme: '# Harbor\n\nCalm colors for long evenings.\n\n![A picture](https://example.com/a.png)\n',
};
const ember: Extension = {
  ...harbor,
  id: 'acme.ember',
  name: 'Ember Theme',
  description: 'Warm colors on dark brown.',
  downloads: 96_000,
  color: [190, 92, 48],
  contributes: {
    themes: [{ label: 'Ember', uiTheme: 'vs-dark', path: './themes/ember.json' }],
  },
  files: { 'themes/ember.json': colorTheme('#1C1410', '#FFB27A') },
};
const pebble: Extension = {
  id: 'acme.pebble-icons',
  name: 'Pebble Icon Theme',
  description: 'File icons as small round stones.',
  downloads: 410_000,
  color: [86, 160, 120],
  contributes: {
    iconThemes: [{ id: 'pebble', label: 'Pebble', path: './icons/pebble.json' }],
  },
  files: {
    'icons/pebble.json': JSON.stringify({
      iconDefinitions: { f: { iconPath: './f.svg' }, ts: { iconPath: './ts.svg' } },
      file: 'f',
      fileExtensions: { ts: 'ts' },
    }),
    'icons/f.svg':
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><circle cx="8" cy="8" r="6" fill="#8FA8D8"/></svg>',
    'icons/ts.svg':
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><circle cx="8" cy="8" r="6" fill="#5AA9FF"/></svg>',
  },
};
const shorthand: Extension = {
  id: 'acme.shorthand',
  name: 'Shorthand Snippets',
  description: 'Snippets for the code that you type each day.',
  downloads: 52_000,
  color: [150, 110, 220],
  categories: ['Snippets'],
  contributes: { snippets: [{ language: 'typescript', path: './ts.json' }] },
  files: {
    'ts.json': JSON.stringify({
      'Sleep for a time': {
        prefix: 'zsleep',
        body: ['await new Promise((done) => setTimeout(done, ${1:1000}));', '$0'],
        description: 'Wait for some milliseconds',
      },
    }),
  },
};
const tables: Extension = {
  id: 'acme.tables',
  name: 'Table Colors',
  description: 'A color for each column of a table.',
  downloads: 31_000,
  color: [70, 150, 190],
  contributes: {
    languages: [{ id: 'table', extensions: ['.tbl'] }],
    grammars: [{ language: 'table', scopeName: 'text.table', path: './table.json' }],
  },
  files: {
    'table.json': JSON.stringify({
      patterns: [{ match: '([^|]*)\\|([^|]*)', captures: { 2: { name: 'keyword.column' } } }],
    }),
  },
};
const tidy: Extension = {
  id: 'acme.tidy-code',
  name: 'Tidy Code',
  description: 'Formats your files with its own program.',
  downloads: 9_300_000,
  color: [210, 170, 60],
  categories: ['Formatters'],
  contributes: { commands: [{ command: 'tidy.run', title: 'Tidy this file' }] },
  more: { main: './main.js', activationEvents: ['onStartupFinished'] },
  files: { 'main.js': 'exports.activate = () => {};' },
};
const stepper: Extension = {
  id: 'acme.stepper',
  name: 'Stepper',
  description: 'Opens a notebook of steps.',
  downloads: 4_100_000,
  color: [120, 120, 200],
  categories: ['Notebooks'],
  contributes: { notebooks: [{ type: 'stepper', displayName: 'Stepper' }] },
  more: { main: './main.js', activationEvents: ['onNotebook:stepper'] },
  files: { 'main.js': 'exports.activate = () => {};' },
};
const jupyter: Extension = {
  ...stepper,
  id: 'ms-toolsai.jupyter',
  name: 'Jupyter',
  description: 'Jupyter notebooks.',
  contributes: { notebooks: [{ type: 'jupyter-notebook', displayName: 'Jupyter' }] },
  more: { main: './main.js', activationEvents: ['onNotebook:jupyter-notebook'] },
};
const spoiled: Extension = {
  ...harbor,
  id: 'acme.spoiled',
  name: 'Spoiled Theme',
  description: 'A theme whose file changed on its way.',
};
const loose: Extension = {
  ...ember,
  id: 'nobody.loose',
  name: 'Loose Theme',
  contributes: {
    themes: [{ label: 'Loose', uiTheme: 'vs-dark', path: './themes/ember.json' }],
  },
};

let env: Env;
let looseFile: string;

beforeAll(async () => {
  env = await startEnv({
    name: 'store',
    claude: true,
    hooks: ({ base }) => {
      const g = new PretendGallery(base);
      for (const e of [harbor, ember, pebble, shorthand, tables, tidy, stepper, jupyter])
        g.publish(e);
      g.publish(spoiled, true);
      looseFile = g.vsix(loose);
      const most = { sort: 'downloadCount' } as const;
      const themes = { ...most, category: 'Themes' };
      g.answer({ ...themes, query: 'theme' }, [harbor.id, pebble.id, ember.id, spoiled.id]);
      g.answer({ ...themes, query: 'icon theme' }, [pebble.id, harbor.id]);
      g.answer({ ...most, category: 'Snippets', query: 'snippets' }, [shorthand.id]);
      g.answer({ ...most, category: 'Formatters' }, [tidy.id]);
      g.answer({ ...most, category: 'Notebooks' }, [stepper.id, jupyter.id]);
      g.answer(most, [tidy.id, harbor.id, pebble.id]);
      g.answer({ query: 'harbor' }, [harbor.id]);
      g.answer({ query: 'spoiled' }, [spoiled.id]);
      g.answer({ query: 'nothing like this' }, []);
      g.put('https://files.example.com/loose.vsix', g.vsixBytes(loose));
      return { ext: g.hooks() };
    },
  });
  const { root } = makeShopRepo(env.base);
  writeFileSync(join(root, 'cities.tbl'), 'Pune|India\nOslo|Norway\n');
  const { repo } = await env.engine.mount(root);
  await env.engine.grant(repo.id, 'write');
});

// Each test starts with no extension.
afterEach(async () => {
  for (const id of await have()) await env.engine.call('ext.remove', { id });
});

afterAll(async () => {
  await env?.stop();
});

async function open(room: Room = 'soul') {
  const context = await env.browser.newContext(
    withLook({ viewport: { width: 1440, height: 900 } }),
  );
  const page = await context.newPage();
  const problems = await openPage(env, page, theme, { [PANES]: '{}' });
  const moss = await openMoss(page, room);
  return { context, page, problems, moss };
}

const openStore = async (moss: Locator) => {
  await moss.page().keyboard.press('Meta+Shift+KeyX');
  await moss.getByTestId('store').waitFor();
};
const card = (moss: Locator, e: Extension) => moss.getByTestId(`ext-card-${e.id}`).first();
const openCard = (moss: Locator, e: Extension) => card(moss, e).locator('.mx-card-open').click();
const have = async () =>
  (await env.engine.call<{ extensions: Array<{ id: string }> }>('ext.list', {})).extensions
    .map((e) => e.id)
    .sort();

describe('The extension store', () => {
  it('opens from the bar, shows its shelves, and closes with Esc', async () => {
    const { context, page, problems, moss } = await open();
    // A narrow window has its last icons in the menu "More".
    if (LOOK?.width) {
      await moss.getByTestId('bar-more').click();
      await moss.getByTestId('more-extensions').click();
    } else await moss.getByTestId('moss-bar').getByTestId('bar-extensions').click();
    const store = moss.getByTestId('store');
    await card(moss, harbor).waitFor();
    await card(moss, shorthand).waitFor();
    const shelf = (name: string) =>
      store.locator('.mx-shelf', { has: page.getByRole('heading', { name, exact: true }) });
    // A set of file icons is a theme for the gallery; the shelf of color themes leaves it out.
    await shelf('Color themes').getByTestId(`ext-card-${ember.id}`).waitFor();
    expect(await shelf('Color themes').getByTestId(`ext-card-${pebble.id}`).count()).toBe(0);
    expect(await shelf('File icons').getByTestId(`ext-card-${pebble.id}`).count()).toBe(1);
    // The pictures come through Enigma, as data.
    await expect
      .poll(() => card(moss, harbor).locator('.mx-pic img').getAttribute('src'))
      .toMatch(/^data:image\/png;base64,/);
    await shot(page, `store-discover-${tag}`);

    await moss.getByTestId('store-go-format').click();
    await card(moss, tidy).waitFor();
    expect(await moss.getByTestId('store-total').textContent()).toBe('1');
    await moss.getByTestId('store-go-installed').click();
    await moss.getByTestId('store-empty').getByText('You have no extensions yet.').waitFor();
    await page.keyboard.press('Escape');
    await store.waitFor({ state: 'detached' });
    await noProblems(page, problems);
    await context.close();
  });

  it('finds a theme, gets it, and colors the IDE with it, also after a reload', async () => {
    const { context, page, problems, moss } = await open();
    await moss.getByTestId('pin-files').getByTestId('code-file-package.json').click();
    const before = await mossVar(moss, '--moss-bg');
    await openStore(moss);
    await moss.getByTestId('store-search').fill('harbor');
    await openCard(moss, harbor);
    const detail = moss.getByTestId('ext-page');
    await detail.getByText('1 color theme').waitFor();
    await detail.getByText('Calm colors for long evenings.').waitFor();
    // The words of an extension load no picture from the network.
    expect(await detail.locator('.mx-readme img').count()).toBe(0);
    await moss.getByTestId(`ext-get-${harbor.id}`).click();
    await moss.getByTestId(`ext-have-${harbor.id}`).waitFor();
    await detail.getByText('Moss checked the signature of Open VSX on it.').waitFor();
    await moss.getByTestId('ext-theme-Harbor Night').click();
    // The background of the theme, #0B1626.
    const colors = 'rgb(11, 22, 38)';
    await expect.poll(() => mossVar(moss, '--moss-bg')).toBe(colors);
    await shot(page, `store-page-${tag}`);
    await moss.getByTestId('store-close').click();
    await shot(page, `store-theme-${tag}`);
    await page.reload();
    await moss.getByTestId('pin-files').waitFor();
    await expect.poll(() => mossVar(moss, '--moss-bg')).toBe(colors);

    // Off: the IDE has its own colors. On again: it has the theme that you chose. Removed: it is forgotten.
    await openStore(moss);
    await moss.getByTestId('store-go-installed').click();
    await moss.getByTestId(`ext-switch-${harbor.id}`).click();
    await expect.poll(() => mossVar(moss, '--moss-bg')).toBe(before);
    await moss.getByTestId('ext-theme-Harbor Night').waitFor({ state: 'detached' });
    await moss.getByTestId(`ext-switch-${harbor.id}`).click();
    await expect.poll(() => mossVar(moss, '--moss-bg')).toBe(colors);
    await shot(page, `store-installed-${tag}`);
    await moss.getByTestId(`ext-remove-${harbor.id}`).click();
    await moss.getByTestId('store-empty').waitFor();
    await expect.poll(() => mossVar(moss, '--moss-bg')).toBe(before);
    expect(await have()).toEqual([]);
    await noProblems(page, problems);
    await context.close();
  });

  it('puts the file icons of an extension in the file tree', async () => {
    const { context, page, problems, moss } = await open();
    await openStore(moss);
    await moss.getByTestId('store-go-icons').click();
    await moss.getByTestId(`ext-get-${pebble.id}`).click();
    await moss.getByTestId(`ext-have-${pebble.id}`).waitFor();
    await openCard(moss, pebble);
    await moss.getByTestId('ext-icons-pebble').click();
    await moss.getByTestId('store-close').click();
    const row = moss.getByTestId('pin-files').getByTestId('code-file-package.json');
    await expect.poll(() => row.locator('img').count()).toBe(1);
    await shot(page, `store-icons-${tag}`);
    await env.engine.call('ext.remove', { id: pebble.id });
    // Another window, or the command line, took it away: the tiles of Moss are back.
    await expect.poll(() => row.locator('img').count()).toBe(0);
    await noProblems(page, problems);
    await context.close();
  });

  it('puts the snippets of an extension in the completions', async () => {
    const { context, page, problems, moss } = await open();
    await openStore(moss);
    await moss.getByTestId('store-go-snippets').click();
    await moss.getByTestId(`ext-get-${shorthand.id}`).click();
    await moss.getByTestId(`ext-have-${shorthand.id}`).waitFor();
    await moss.getByTestId('store-close').click();
    const files = moss.getByTestId('pin-files');
    if (!(await files.getByTestId('code-file-worker/queue.ts').isVisible()))
      await files.getByText('worker', { exact: true }).click();
    await files.getByTestId('code-file-worker/queue.ts').click();
    const editor = moss.getByTestId('code-editor').locator('.cm-content');
    await editor.click();
    await page.keyboard.press('Meta+ArrowDown');
    await page.keyboard.press('Enter');
    await page.keyboard.type('zslee', { delay: 40 });
    await moss.locator('.cm-tooltip-autocomplete').getByText('zsleep').waitFor();
    await shot(page, `store-snippet-${tag}`);
    await page.keyboard.press('Enter');
    await editor.getByText('setTimeout(done, 1000)').waitFor();
    await noProblems(page, problems);
    await context.close();
  });

  it('colors a file that Moss has no colors for, also one that is open', async () => {
    const { context, page, problems, moss } = await open();
    await moss.getByTestId('pin-files').getByTestId('code-file-cities.tbl').click();
    const row = moss.getByTestId('code-editor').locator('.cm-line', { hasText: 'Oslo|Norway' });
    await row.waitFor();
    expect(await row.locator('span').count()).toBe(0);
    await env.engine.call('ext.install', { id: tables.id });
    await row.locator('span', { hasText: /^Norway$/ }).waitFor();
    await env.engine.call('ext.remove', { id: tables.id });
    await row.locator('span').waitFor({ state: 'detached' });
    await noProblems(page, problems);
    await context.close();
  });

  it('says what it knows of an extension with code', async () => {
    const { context, page, problems, moss } = await open();
    await openStore(moss);
    await moss.getByTestId('store-go-format').click();
    await card(moss, tidy).click();
    const detail = moss.getByTestId('ext-page');
    await detail.getByText('1 command').waitFor();
    await detail.getByText('we did not try this one yet').waitFor();
    expect(await moss.getByTestId(`ext-get-${tidy.id}`).textContent()).toBe('Get');
    await shot(page, `store-code-${tag}`);
    await noProblems(page, problems);
    await context.close();
  });

  it('says which extensions do not do their work yet, and does not install them', async () => {
    const { context, page, problems, moss } = await open();
    await openStore(moss);
    await moss.getByTestId('store-go-notebooks').click();
    // A notebook of an extension works.
    expect(await moss.getByTestId(`ext-get-${stepper.id}`).textContent()).toBe('Get');
    // The list does not promise an install: its button opens the page.
    expect(await moss.getByTestId(`ext-get-${jupyter.id}`).count()).toBe(0);
    const see = moss.getByTestId(`ext-see-${jupyter.id}`);
    expect(await see.textContent()).toBe('Coming soon');
    await see.click();
    const detail = moss.getByTestId('ext-page');
    await detail.getByText('Moss runs Jupyter notebooks itself').waitFor();
    expect(await moss.getByTestId(`ext-no-${jupyter.id}`).textContent()).toBe('Coming soon');
    await shot(page, `store-soon-${tag}`);
    expect(await have()).toEqual([]);
    // Esc goes one step back, to the list.
    await page.keyboard.press('Escape');
    await card(moss, jupyter).waitFor();
    expect(await moss.getByTestId(`ext-no-${jupyter.id}`).count()).toBe(1);
    await noProblems(page, problems);
    await context.close();
  });

  it('refuses a file that is not the one that Open VSX signed', async () => {
    const { context, page, problems, moss } = await open();
    await openStore(moss);
    await moss.getByTestId('store-search').fill('spoiled');
    await moss.getByTestId(`ext-get-${spoiled.id}`).click();
    await card(moss, spoiled).getByText('The signature of Open VSX does not fit').waitFor();
    expect(await moss.getByTestId(`ext-get-${spoiled.id}`).textContent()).toBe('Try again');
    expect(await have()).toEqual([]);
    await noProblems(page, problems);
    await context.close();
  });

  it('installs from an address and from a file, and asks when there is no signature', async () => {
    const { context, page, problems, moss } = await open();
    const field = moss.getByTestId('store-search');
    const detail = moss.getByTestId('ext-page');
    await openStore(moss);
    // A page of the VS Code marketplace: the extension comes from Open VSX, with its signature.
    const asked = (await env.dialogs()).length;
    await field.fill('https://marketplace.visualstudio.com/items?itemName=acme.ember');
    await moss.getByTestId('store-link').waitFor();
    await shot(page, `store-link-${tag}`);
    await moss.getByTestId('store-link-get').click();
    await detail.getByText('Moss checked the signature of Open VSX on it.').waitFor();
    expect((await env.dialogs()).length).toBe(asked);

    // A file of somebody else: Moss asks first.
    await field.fill('https://files.example.com/loose.vsix');
    await moss.getByTestId('store-link-get').click();
    await detail.getByText('Loose Theme').first().waitFor();
    const dialogs = await env.dialogs();
    expect(dialogs.length).toBe(asked + 1);
    expect(dialogs.at(-1)?.message).toContain('Loose Theme');
    expect(await have()).toEqual([ember.id, loose.id]);

    await env.engine.call('ext.remove', { id: loose.id });
    await env.engine.call('devserver.chooseNext', { path: looseFile });
    await moss.getByTestId('store-from-file').click();
    await expect.poll(have).toEqual([ember.id, loose.id]);
    await moss.getByTestId('ext-theme-Loose').waitFor();
    await noProblems(page, problems);
    await context.close();
  });

  it('asks your assistant, and shows only what the gallery has', async () => {
    const { context, page, problems, moss } = await open();
    env.claude.play([
      say(
        JSON.stringify({
          picks: [
            { id: 'acme.ember', why: 'Warm colors that are easy on the eyes at night.' },
            { id: 'acme.made-up', why: 'This one does not exist.' },
          ],
          search: ['harbor'],
          say: 'A warm dark theme fits this.',
        }),
      ),
    ]);
    await openStore(moss);
    await moss.getByTestId('store-search').fill('warm colors for the night');
    await page.keyboard.press('Meta+Enter');
    const answer = moss.getByTestId('store-asked');
    await answer.getByText('A warm dark theme fits this.').waitFor({ timeout: 30_000 });
    await answer.getByText('Warm colors that are easy on the eyes at night.').waitFor();
    expect(await answer.locator('[data-testid^="ext-card-"]').count()).toBe(1);
    await answer.getByText('left out 1 that it does not have').waitFor();
    await shot(page, `store-asked-${tag}`);
    // Nothing installs until you press Get.
    expect(await have()).toEqual([]);
    await moss.getByTestId(`ext-get-${ember.id}`).click();
    await moss.getByTestId(`ext-have-${ember.id}`).waitFor();
    await answer.getByRole('button', { name: 'harbor' }).click();
    await card(moss, harbor).waitFor();
    await noProblems(page, problems);
    await context.close();
  });

  it('says it when the gallery has nothing, and when it does not answer', async () => {
    const { context, page, problems, moss } = await open();
    await openStore(moss);
    await moss.getByTestId('store-search').fill('nothing like this');
    await moss.getByTestId('store-none').waitFor();
    await shot(page, `store-none-${tag}`);
    await moss.getByTestId('store-search').fill('no answer for this');
    await moss.getByTestId('store-again').waitFor();
    await noProblems(page, problems);
    await context.close();
  });

  it('opens over Moss Home too', async () => {
    const { context, page, problems, moss } = await open('home');
    await openStore(moss);
    await card(moss, harbor).waitFor();
    await shot(page, `store-home-${tag}`);
    await page.keyboard.press('Escape');
    await moss.getByTestId('store').waitFor({ state: 'detached' });
    await moss.getByTestId('moss-home').waitFor();
    await noProblems(page, problems);
    await context.close();
  });
});
