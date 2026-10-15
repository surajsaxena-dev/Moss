/**
 * End to end: Atman and your VS Code, in a window of Rumi.
 *
 * - Atman runs cells with a real IPython kernel, when this computer has one:
 *   the console, the variables and a plot.
 * - Your VS Code: a fake OpenVSCode Server of this computer shows in a frame
 *   inside Moss.
 * - No CSP violation and no console error.
 */
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, it } from 'vitest';
import {
  findPython,
  makeShopRepo,
  noProblems,
  openDesktop,
  openMoss,
  pythonFor,
  type Rumi,
  shot,
  startRumi,
} from './harness.ts';

const python = await findPython();
const PATH_BEFORE = process.env.PATH;

let rumi: Rumi;
let repoId: string;
let bin: string;
let restore: () => void = () => {};

/** A fake OpenVSCode Server: a small page on the port that the kernel gives. */
function fakeVsCode(dir: string): void {
  writeFileSync(
    join(dir, 'openvscode-server'),
    `#!${process.execPath}
const args = process.argv.slice(2);
if (args[0] === '--version') { console.log('1.99.0'); process.exit(0); }
const port = Number(args[args.indexOf('--port') + 1]);
require('node:http').createServer((q, r) => {
  r.setHeader('content-type', 'text/html');
  r.end('<!doctype html><body style="margin:0;background:#1e1e1e;color:#ccc;font:14px sans-serif"><p style="padding:24px">The VS Code web server of this computer shows here.</p></body>');
}).listen(port, '127.0.0.1');
`,
  );
  chmodSync(join(dir, 'openvscode-server'), 0o755);
}

beforeAll(async () => {
  // The kernel finds the programs of this computer on the PATH.
  bin = realpathSync(mkdtempSync(join(tmpdir(), 'moss-e2e-bin-')));
  mkdirSync(bin, { recursive: true });
  fakeVsCode(bin);
  process.env.PATH = `${bin}:${PATH_BEFORE}`;
  rumi = await startRumi({ name: 'science' });
  restore = pythonFor(rumi.user, python);
  const shop = await makeShopRepo(rumi.base);
  writeFileSync(
    join(shop.root, 'analysis.py'),
    [
      '# %% The orders of each day',
      'import numpy as np',
      'orders = np.array([[3, 5, 2, 8], [6, 1, 4, 7], [9, 2, 5, 3]])',
      'total = int(orders.sum())',
      'print("total orders", total)',
      '',
      '# %% A plot of the first day',
      'import matplotlib.pyplot as plt',
      'plt.plot(orders[0], marker="o")',
      'plt.title("Orders")',
      'plt.show()',
      '',
    ].join('\n'),
  );
  repoId = (await rumi.cli.call<{ repo: { id: string } }>('repo.mount', { path: shop.root })).repo
    .id;
});

afterAll(async () => {
  process.env.PATH = PATH_BEFORE;
  restore();
  await rumi?.stop();
  if (bin) rmSync(bin, { recursive: true, force: true });
});

describe('Atman and your VS Code in a window of Rumi', () => {
  it.skipIf(!python)('runs cells in Atman: console, variables and a plot', async () => {
    await rumi.cli.call('repo.allow', { repoId, scope: 'shell' });
    const context = await rumi.browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await context.newPage();
    const problems = await openDesktop(rumi, page);
    const moss = await openMoss(page, 'atman');
    await moss.getByTestId('atman-tab-files').click();
    await moss.getByTestId('code-file-analysis.py').click();
    await moss.getByTestId('code-editor').locator('.cm-line', { hasText: 'total = int' }).click();
    await moss.getByTestId('atman-run-cell').click();
    await moss
      .getByTestId('atman-console')
      .getByText('total orders 55')
      .waitFor({ timeout: 60_000 });
    await moss.getByTestId('atman-tab-variables').click();
    await moss
      .getByTestId('atman-variables')
      .getByText('orders', { exact: true })
      .waitFor({ timeout: 20_000 });
    await moss.getByTestId('atman-variables').getByText('3 x 4').waitFor();
    await shot(page, 'science-variables');
    await moss.getByTestId('code-editor').locator('.cm-line', { hasText: 'plt.title' }).click();
    await page.keyboard.press('Meta+Enter');
    await moss.getByTestId('atman-plots').locator('img').first().waitFor({ timeout: 90_000 });
    await moss.getByTestId('console-input').locator('.cm-content').click();
    await page.keyboard.type('total * 2');
    await page.keyboard.press('Enter');
    await moss
      .getByTestId('atman-console')
      .getByText('110', { exact: true })
      .waitFor({ timeout: 20_000 });
    await shot(page, 'science-plot');

    await noProblems(page, problems);
    await context.close();
  });

  it('opens the repo in the VS Code server of this computer, in Moss', async () => {
    await rumi.cli.call('repo.allow', { repoId, scope: 'shell' });
    const context = await rumi.browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await context.newPage();
    const problems = await openDesktop(rumi, page);
    const moss = await openMoss(page, 'vscode');
    await moss.getByTestId('vscode-start').click();
    const frame = moss.frameLocator('[data-testid="vscode-frame"]');
    await frame
      .getByText('The VS Code web server of this computer shows here.')
      .waitFor({ timeout: 30_000 });
    await shot(page, 'science-vscode');
    await moss.getByTestId('vscode-stop').click();
    await moss.getByTestId('vscode-frame').waitFor({ state: 'detached' });

    await noProblems(page, problems);
    await context.close();
  });
});
