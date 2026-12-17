/**
 * Real extensions in Moss: each one runs its code, and its work shows on the screen. These are the checks
 * behind "Works in Moss" in the store (src/moss/extensions/works.ts).
 *
 * The normal run skips them: they need files that are not in this repo.
 * - MOSS_REAL_EXTENSIONS: a folder with the files of Open VSX, as `<publisher>.<name>.vsix`.
 * - MOSS_REAL_PROJECT: a small project with the files below and its node_modules (ESLint, Stylelint…).
 * - MOSS_REAL_ONLY: words, with commas: only the extensions whose id has one of them.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import type { FrameLocator, Locator, Page } from 'playwright-core';
import { describe, expect, it } from 'vitest';
import { PretendGallery } from './gallery.ts';
import { openMoss, openPage, PANES, shot, startEnv } from './harness.ts';

const FILES = process.env.MOSS_REAL_EXTENSIONS ?? '';
const PROJECT = process.env.MOSS_REAL_PROJECT ?? '';
const ONLY = (process.env.MOSS_REAL_ONLY ?? '').split(',').filter(Boolean);
const LONG = { timeout: 30_000 };

class Screen {
  readonly page: Page;
  readonly moss: Locator;

  constructor(page: Page, moss: Locator) {
    this.page = page;
    this.moss = moss;
  }

  get text(): Locator {
    return this.moss.getByTestId('code-editor').locator('.cm-content');
  }

  get cells(): Locator {
    return this.moss.getByTestId('zeal-cell');
  }

  /** What the extension draws in the outputs of a cell. */
  drawn(cell: number): FrameLocator {
    const frame = this.cells.nth(cell).getByTestId('ext-frame');
    return frame.contentFrame().frameLocator('iframe');
  }

  async command(title: string): Promise<void> {
    await this.moss.getByTestId('moss-app').press('Meta+Shift+p');
    await this.moss.getByTestId('code-palette-input').fill(`>${title}`);
    await this.moss.getByTestId('code-palette').getByText(title).first().waitFor(LONG);
    await this.page.keyboard.press('Enter');
  }

  /** The formatter of the extension is ready a moment after it started: ask until the text is right. */
  async formats(want: RegExp): Promise<void> {
    await expect
      .poll(
        async () => {
          await this.command('Format the Document');
          await this.page.waitForTimeout(700);
          return (await this.text.locator('.cm-line').allTextContents()).join('\n');
        },
        { ...LONG, interval: 600 },
      )
      .toMatch(want);
  }

  async problem(want: RegExp): Promise<void> {
    await this.command('View: Show the Problems');
    await this.moss.getByTestId('code-problems').getByText(want).first().waitFor(LONG);
  }

  /** Text or a picture that the extension draws in the editor. */
  async draws(want: RegExp, kind = '.cm-ext-after, .cm-ext-before'): Promise<void> {
    await this.text.locator(kind).filter({ hasText: want }).first().waitFor(LONG);
  }

  /** The place of a word in the editor: the middle of its first letter. */
  async placeOf(word: string): Promise<{ x: number; y: number }> {
    const at = await this.text.evaluate((root, text) => {
      for (const line of root.querySelectorAll('.cm-line')) {
        let i = (line.textContent ?? '').indexOf(text);
        if (i < 0) continue;
        const walk = document.createTreeWalker(line, NodeFilter.SHOW_TEXT);
        for (let n = walk.nextNode(); n; n = walk.nextNode()) {
          const size = n.textContent?.length ?? 0;
          if (i < size) {
            const range = document.createRange();
            range.setStart(n, i);
            range.setEnd(n, i + 1);
            const box = range.getBoundingClientRect();
            return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
          }
          i -= size;
        }
      }
      return null;
    }, word);
    if (!at) throw new Error(`"${word}" is not in the editor.`);
    return at;
  }

  async hover(word: string, want: RegExp): Promise<void> {
    await expect
      .poll(
        async () => {
          await this.page.mouse.move(700, 600);
          const at = await this.placeOf(word);
          await this.page.mouse.move(at.x, at.y, { steps: 3 });
          await this.page.waitForTimeout(900);
          return (await this.moss.locator('.cm-tooltip').allTextContents()).join(' ');
        },
        { ...LONG, interval: 500 },
      )
      .toMatch(want);
  }

  /** Type at the end of a line, and see a completion. */
  async completes(line: number, typed: string, want: RegExp | string): Promise<void> {
    const row = this.text.locator('.cm-line').nth(line - 1);
    const list = this.moss.locator('.cm-tooltip-autocomplete');
    await expect
      .poll(
        async () => {
          await row.click({ position: { x: 2, y: 6 } });
          await this.page.keyboard.press('Meta+ArrowRight');
          await this.page.keyboard.type(typed, { delay: 40 });
          await this.page.waitForTimeout(900);
          const all = (await list.allTextContents()).join(' ');
          await this.page.keyboard.press('Escape');
          for (let i = 0; i < typed.length; i++) await this.page.keyboard.press('Backspace');
          return all;
        },
        { ...LONG, interval: 500 },
      )
      .toMatch(want);
  }
}

interface Try {
  id: string;
  file: string;
  /** Other extensions that it works with. */
  also?: string[];
  /** Files of the project that it needs. */
  files?: Record<string, string>;
  /** The file is a notebook: it opens in Zeal. */
  notebook?: boolean;
  see(s: Screen): Promise<void>;
}

/** A notebook with one chart of Plotly, as Jupyter keeps it. */
const PLOTLY = JSON.stringify({
  nbformat: 4,
  nbformat_minor: 5,
  metadata: {},
  cells: [
    {
      id: 'chart',
      cell_type: 'code',
      execution_count: 1,
      metadata: {},
      source: 'fig.show()',
      outputs: [
        {
          output_type: 'display_data',
          metadata: {},
          data: {
            'application/vnd.plotly.v1+json': {
              data: [{ type: 'bar', x: ['Mon', 'Tue', 'Wed'], y: [4, 7, 5] }],
              layout: { title: { text: 'Orders' }, height: 320 },
            },
          },
        },
      ],
    },
  ],
});

const LAUNCH_PYTHON = `{
  "configurations": [
    { "name": "Main", "type": "debugpy", "request": "launch",
      "program": "\${workspaceFolder}/main.py", "console": "internalConsole" }
  ]
}`;

const TRIES: Try[] = [
  {
    id: 'esbenp.prettier-vscode',
    file: 'src/app.js',
    see: (s) => s.formats(/const x = \{ a: 1, b: 2 \};/),
  },
  { id: 'dbaeumer.vscode-eslint', file: 'src/app.js', see: (s) => s.problem(/unused/) },
  {
    id: 'charliermarsh.ruff',
    file: 'main.py',
    see: async (s) => {
      await s.problem(/imported but unused/);
      await s.formats(/def f\(a, b\):/);
    },
  },
  { id: 'meta.pyrefly', file: 'main.py', see: (s) => s.problem(/undefined_name/) },
  { id: 'detachhead.basedpyright', file: 'main.py', see: (s) => s.problem(/undefined_name/) },
  { id: 'ms-python.black-formatter', file: 'main.py', see: (s) => s.formats(/def f\(a, b\):/) },
  {
    id: 'ms-python.isort',
    file: 'main.py',
    see: async (s) => {
      await s.text.locator('.cm-line').first().click();
      await expect
        .poll(
          async () => {
            await s.page.keyboard.press('Meta+.');
            await s.page.waitForTimeout(900);
            const all = (await s.moss.getByTestId('quickfix').allTextContents()).join(' ');
            await s.page.keyboard.press('Escape');
            return all;
          },
          { ...LONG, interval: 500 },
        )
        .toMatch(/isort|Organize/i);
    },
  },
  {
    id: 'ms-python.python',
    file: 'main.py',
    see: async (s) => {
      await s.command('Python: Select Interpreter');
      await s.moss
        .getByTestId('ext-quick')
        .getByText(/Python 3/)
        .first()
        .waitFor(LONG);
    },
  },
  {
    id: 'ms-python.debugpy',
    file: 'main.py',
    also: ['ms-python.python'],
    files: { '.vscode/launch.json': LAUNCH_PYTHON },
    see: async (s) => {
      const here = s.moss.locator('.cm-debug-pause-line');
      const values = s.moss.getByTestId('debug-values');
      await s.text.locator('.cm-line', { hasText: 'x = a+b' }).click();
      await s.page.keyboard.press('F9');
      await s.page.keyboard.press('Meta+Shift+KeyD');
      await s.moss.getByTestId('debug-program').selectOption('extension:Main');
      await s.moss.getByTestId('debug-start').click();
      await here.filter({ hasText: 'x = a+b' }).waitFor({ timeout: 60_000 });
      await values.getByText('a', { exact: true }).first().waitFor(LONG);
      await s.page.keyboard.press('F10');
      await here.filter({ hasText: 'return' }).waitFor(LONG);
      await values.getByText('x', { exact: true }).first().waitFor(LONG);
      // The name is not defined: the program pauses at the error, then it ends.
      await s.page.keyboard.press('F5');
      await s.moss
        .getByText(/Paused at an exception/)
        .first()
        .waitFor(LONG);
      await s.page.keyboard.press('F5');
      await s.moss.getByText('Ended with exit code 1').first().waitFor(LONG);
      // Its own command: the open file, in a terminal of Moss.
      await s.command('Python Debugger: Debug Python File');
      await here.filter({ hasText: 'x = a+b' }).waitFor({ timeout: 60_000 });
      await s.moss.getByTestId('debug-runhead').waitFor(LONG);
      await shot(s.page, 'real-debugpy-terminal');
      await s.page.keyboard.press('Shift+F5');
      await here.waitFor({ state: 'detached', ...LONG });
    },
  },
  { id: 'redhat.vscode-yaml', file: 'ci.yaml', see: (s) => s.problem(/keys must be unique/i) },
  {
    id: 'bradlc.vscode-tailwindcss',
    file: 'index.html',
    see: (s) => s.hover('flex p-4', /display: flex/),
  },
  { id: 'rust-lang.rust-analyzer', file: 'src/main.rs', see: (s) => s.hover('main', /fn main/) },
  {
    id: 'llvm-vs-code-extensions.vscode-clangd',
    file: 'main.c',
    see: (s) => s.formats(/int x;\n\s+printf\("hi"\);/),
  },
  { id: 'svelte.svelte-vscode', file: 'src/App.svelte', see: (s) => s.hover('name', /string/) },
  {
    id: 'astro-build.astro-vscode',
    file: 'src/page.astro',
    see: (s) => s.hover('a = 1', /const a/),
  },
  {
    id: 'davidanson.vscode-markdownlint',
    file: 'notes.md',
    see: (s) => s.problem(/No space after hash/),
  },
  {
    id: 'streetsidesoftware.code-spell-checker',
    file: 'notes.md',
    see: (s) => s.problem(/txet/),
  },
  {
    id: 'editorconfig.editorconfig',
    file: 'main.py',
    see: async (s) => {
      await s.moss.getByTestId('moss-status-more').click();
      await s.moss.getByTestId('moss-status-pop').getByText('Spaces 4').waitFor(LONG);
    },
  },
  {
    id: 'usernamehw.errorlens',
    file: 'src/view.tsx',
    // The problems of Moss's own TypeScript.
    see: (s) => s.draws(/not assignable/),
  },
  {
    id: 'usernamehw.errorlens',
    also: ['charliermarsh.ruff'],
    file: 'main.py',
    see: (s) => s.draws(/imported but unused/),
  },
  {
    id: 'mechatroner.rainbow-csv',
    file: 'data.csv',
    // Each column has its own color.
    see: (s) =>
      expect
        .poll(
          () =>
            s.text
              .locator('.cm-line')
              .nth(1)
              .evaluate(
                (row) => new Set([...row.children].map((c) => getComputedStyle(c).color)).size,
              ),
          LONG,
        )
        .toBeGreaterThan(1),
  },
  {
    // Moss has its keys itself: the extension turns them on.
    id: 'vscodevim.vim',
    file: 'main.py',
    see: async (s) => {
      await s.moss.getByTestId('moss-vim-mode').getByText('normal').waitFor(LONG);
      const lines = await s.text.locator('.cm-line').count();
      await s.text.click();
      await s.page.keyboard.type('ggyyp');
      await expect.poll(() => s.text.locator('.cm-line').count()).toBe(lines + 1);
    },
  },
  { id: 'hashicorp.terraform', file: 'main.tf', see: (s) => s.hover('resource', /block/i) },
  {
    id: 'prisma.prisma',
    file: 'schema.prisma',
    see: (s) => s.formats(/ {2}id +Int +@id\n {2}name +String/),
  },
  { id: 'redhat.vscode-xml', file: 'data.xml', see: (s) => s.problem(/must be terminated/) },
  {
    id: 'ritwickdey.liveserver',
    file: 'index.html',
    see: async (s) => {
      await s.command('Live Server: Open with Live Server');
      await s.moss
        .getByTestId('ext-notes')
        .getByText(/127\.0\.0\.1:5500|port/i)
        .first()
        .waitFor(LONG);
    },
  },
  {
    id: 'eamodio.gitlens',
    file: 'src/app.js',
    see: async (s) => {
      await s.text.locator('.cm-line').first().click();
      await s.draws(/ago|You|•/);
    },
  },
  {
    id: 'bmewburn.vscode-intelephense-client',
    file: 'index.php',
    see: (s) => s.hover('greet', /function greet/),
  },
  {
    id: 'ms-azuretools.vscode-containers',
    file: 'ci.yaml',
    see: async (s) => {
      await s.moss.getByTestId('pins-views').click();
      await s.moss.getByRole('menuitem', { name: 'Containers' }).first().click(LONG);
      // The containers of this Mac, or the words of the extension about a Docker that does not run.
      await s.moss.locator('.mh-twig, .mh-welcome').first().waitFor(LONG);
    },
  },
  {
    id: 'biomejs.biome',
    file: 'src/app.js',
    see: (s) => s.formats(/const x = \{ a: 1, b: 2 \}/),
  },
  {
    id: 'christian-kohler.path-intellisense',
    file: 'src/app.js',
    see: (s) => s.completes(5, "\nimport './", /style\.css/),
  },
  {
    id: 'formulahendry.auto-rename-tag',
    file: 'index.html',
    see: async (s) => {
      await expect
        .poll(
          async () => {
            await s.text
              .locator('.cm-line')
              .first()
              .click({ position: { x: 2, y: 6 } });
            await s.page.keyboard.press('Meta+ArrowLeft');
            for (let i = 0; i < 5; i++) await s.page.keyboard.press('ArrowRight');
            await s.page.keyboard.type('x', { delay: 60 });
            await s.page.waitForTimeout(700);
            const all = (await s.text.textContent()) ?? '';
            for (let i = 0; i < 3 && (await s.text.textContent())?.includes('htmlx'); i++)
              await s.page.keyboard.press('Meta+z');
            return all;
          },
          { ...LONG, interval: 500 },
        )
        .toMatch(/<htmlx>.*<\/htmlx>/);
    },
  },
  {
    id: 'formulahendry.auto-close-tag',
    file: 'src/App.svelte',
    see: async (s) => {
      await s.text.locator('.cm-line').last().click();
      await s.page.keyboard.press('Meta+ArrowDown');
      await s.page.waitForTimeout(4000);
      await s.page.keyboard.type('\n<p>', { delay: 60 });
      await expect.poll(() => s.text.textContent(), LONG).toMatch(/<p><\/p>$/);
    },
  },
  {
    id: 'aaron-bond.better-comments',
    file: 'src/app.js',
    see: (s) => s.text.locator('[style*="color"]', { hasText: /TODO/ }).first().waitFor(LONG),
  },
  {
    id: 'gruntfuggly.todo-tree',
    file: 'src/app.js',
    see: async (s) => {
      // VS Code has ripgrep in it. A Mac without it: Moss offers it.
      const get = s.moss.getByTestId('ext-notes').getByRole('button', { name: 'Get ripgrep' });
      if (
        await get.waitFor({ timeout: 12_000 }).then(
          () => true,
          () => false,
        )
      ) {
        await get.click();
        await get.waitFor({ state: 'hidden' });
      }
      await s.moss.getByTestId('pins-views').click();
      await s.moss.getByRole('menuitem', { name: 'TODOs' }).click(LONG);
      const tree = s.moss.locator('.mh-tree');
      for (const name of ['sample', 'src']) await tree.getByText(name, { exact: true }).click(LONG);
      await tree.getByText('app.js').waitFor(LONG);
    },
  },
  {
    id: 'oderwat.indent-rainbow',
    file: 'main.py',
    see: (s) => s.text.locator('[style*="background-color"]').first().waitFor(LONG),
  },
  {
    id: 'naumovs.color-highlight',
    file: 'src/style.css',
    see: (s) =>
      s.text.locator('[style*="rgb(255, 0, 0)"], [style*="#FF0000" i]').first().waitFor(LONG),
  },
  { id: 'wix.vscode-import-cost', file: 'src/view.tsx', see: (s) => s.draws(/\d+(\.\d+)?\s?KB?/i) },
  {
    id: 'alefragnani.bookmarks',
    file: 'src/app.js',
    see: async (s) => {
      await s.text.locator('.cm-line').nth(1).click();
      await s.command('Bookmarks: Toggle');
      const icon = s.moss.getByTestId('code-editor').locator('.cm-ext-gutter img').first();
      await icon.waitFor(LONG);
      expect(await icon.evaluate((el) => (el as HTMLImageElement).naturalWidth)).toBeGreaterThan(0);
    },
  },
  {
    id: 'formulahendry.code-runner',
    file: 'main.py',
    see: async (s) => {
      await s.command('Run Code');
      await s.moss
        .getByTestId('code-output')
        .getByText(/Running\] python/)
        .waitFor(LONG);
    },
  },
  {
    id: 'stylelint.vscode-stylelint',
    file: 'src/style.css',
    see: (s) => s.problem(/unknown property|Unknown property/),
  },
  {
    id: 'tamasfe.even-better-toml',
    file: 'settings.toml',
    see: (s) => s.formats(/^name = "demo"$/m),
  },
  {
    id: 'yoavbls.pretty-ts-errors',
    file: 'src/view.tsx',
    see: async (s) => {
      await s.problem(/not assignable/);
      await s.hover('n: number', /Error\s+Type 'string' is not assignable/);
    },
  },
  {
    id: 'humao.rest-client',
    file: 'call.http',
    see: (s) => s.draws(/Send Request/, '.cm-ext-lens'),
  },
  {
    id: 'tanhakabir.rest-book',
    file: 'calls.restbook',
    files: {
      'calls.restbook': JSON.stringify([
        { kind: 1, language: 'markdown', value: '# Calls', outputs: [] },
        { kind: 2, language: 'rest-book', value: '', outputs: [] },
      ]),
    },
    notebook: true,
    see: async (s) => {
      const server = createServer((_, answer) => {
        answer.setHeader('Content-Type', 'application/json').end('{"greeting":"hello moss"}');
      });
      await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
      try {
        const { port } = server.address() as AddressInfo;
        await s.cells.nth(1).locator('.cm-content').click();
        await s.page.keyboard.type(`GET http://127.0.0.1:${port}/hello`);
        await s.moss.getByTestId('zeal-kernel').getByText('REST Book').waitFor(LONG);
        await s.page.keyboard.press('Meta+Enter');
        await s.drawn(1).getByText('hello moss').first().waitFor(LONG);
      } finally {
        server.close();
      }
    },
  },
  {
    id: 'ms-toolsai.jupyter-renderers',
    file: 'chart.ipynb',
    files: { 'chart.ipynb': PLOTLY },
    notebook: true,
    see: async (s) => {
      const chart = s.drawn(0).locator('.main-svg').first();
      await chart.waitFor(LONG);
      expect((await chart.boundingBox())?.height).toBeGreaterThan(200);
    },
  },
];

const picked = TRIES.filter((t) => !ONLY.length || ONLY.some((w) => t.id.includes(w)));

describe.skipIf(!FILES || !PROJECT)('A real extension', () => {
  it.each(picked)(
    '$id',
    { timeout: 120_000 },
    async ({ id, file, also = [], files = {}, notebook, see }) => {
      const env = await startEnv({
        name: 'real',
        // The home of a test is empty; rustup keeps its Rust in the real one.
        env: { RUSTUP_HOME: process.env.RUSTUP_HOME ?? join(homedir(), '.rustup') },
        hooks: ({ base }) => {
          const g = new PretendGallery(base);
          for (const x of [id, ...also]) g.publishFile(x, join(FILES, `${x}.vsix`));
          return { ext: g.hooks() };
        },
      });
      try {
        const root = join(env.base, 'sample');
        execFileSync('/bin/cp', ['-cR', PROJECT, root]);
        for (const [path, text] of Object.entries(files)) {
          mkdirSync(dirname(join(root, path)), { recursive: true });
          writeFileSync(join(root, path), text);
        }
        expect(existsSync(join(root, file))).toBe(true);
        const { repo } = await env.engine.mount(root);
        await env.engine.grant(repo.id, 'write');
        await env.engine.grant(repo.id, 'shell');
        for (const x of [id, ...also]) await env.engine.call('ext.install', { id: x });
        const context = await env.browser.newContext({ viewport: { width: 1440, height: 900 } });
        const page = await context.newPage();
        await openPage(env, page, 'midnight', { [PANES]: '{}' });
        const moss = await openMoss(page, 'soul');
        const s = new Screen(page, moss);
        await moss.getByTestId('moss-app').press('Meta+p');
        await moss.getByTestId('code-palette-input').fill(file);
        await moss.getByTestId('code-palette').getByText(file, { exact: true }).first().waitFor();
        await page.keyboard.press('Enter');
        await (notebook ? s.cells : s.text).first().waitFor(LONG);
        try {
          await see(s);
        } catch (error) {
          const said = await env.engine.call('ext.host.log', { repoId: repo.id, id });
          const all = await env.engine.call('ext.host.log', { repoId: repo.id, id: 'moss' });
          console.log(`${id}: ${JSON.stringify([said, all], null, 1).replaceAll('\\n', '\n')}`);
          throw error;
        } finally {
          await shot(page, `real-${id}`);
        }
      } finally {
        await env.stop();
      }
    },
  );
});
