/**
 * End to end: the panes beside the code, on the dev server of Enigma.
 *
 * - At the first start only the side view shows beside the editor, in every IDE and every look.
 * - An icon of the bottom bar shows a pane; the same icon, or the × of the pane, hides it.
 * - The values and the plots of Atman each show alone. A run shows the console, and a plot the plots.
 * - What you leave open is open again after a reload.
 */
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Locator } from 'playwright-core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  type Env,
  findPython,
  makeShopRepo,
  matplotlibCache,
  noProblems,
  openMoss,
  openPage,
  PANES,
  pythonEnv,
  shot,
  startEnv,
} from './harness.ts';
import { LOOK, withLook } from './media.ts';

type Ide = Parameters<typeof openMoss>[1];

const python = await findPython();
let env: Env;
let repoId: string;
const theme = LOOK?.pastel ? 'pastel' : 'midnight';
const tag = `${LOOK?.pastel ? 'pastel' : 'dark'}${LOOK?.width ? `-${LOOK.width}` : ''}`;

beforeAll(async () => {
  env = await startEnv({ name: 'panes', env: pythonEnv(python) });
  matplotlibCache(env.user);
  const { root } = await makeShopRepo(env.base);
  writeFileSync(
    join(root, 'analysis.py'),
    [
      '# %% The orders of each day',
      'orders = [3, 5, 2, 8]',
      'print("total orders", sum(orders))',
      '',
      '# %% A plot of the first day',
      'import matplotlib.pyplot as plt',
      'plt.plot(orders, marker="o")',
      'plt.title("Orders")',
      'plt.show()',
      '',
    ].join('\n'),
  );
  writeFileSync(
    join(root, 'analysis.ipynb'),
    JSON.stringify({
      cells: [
        { cell_type: 'markdown', metadata: {}, source: ['# Orders'] },
        { cell_type: 'code', execution_count: null, metadata: {}, outputs: [], source: ['x = 1'] },
      ],
      metadata: {
        kernelspec: { display_name: 'Python 3', language: 'python', name: 'python3' },
        language_info: { name: 'python' },
      },
      nbformat: 4,
      nbformat_minor: 5,
    }),
  );
  repoId = (await env.engine.mount(root)).repo.id;
  await env.engine.grant(repoId, 'shell');
});

afterAll(async () => {
  await env?.stop();
});

/** Moss as at its first start: the panes beside the code are hidden. */
async function open(ide: Ide, look: string) {
  const context = await env.browser.newContext(
    withLook({ viewport: { width: 1440, height: 900 } }),
  );
  const page = await context.newPage();
  const problems = await openPage(env, page, theme, {
    [`rumi.moss.look.${ide}`]: look,
    [PANES]: '{}',
  });
  const moss = await openMoss(page, ide);
  return { context, page, problems, moss };
}

/** The panes that show beside the code, by their place. */
const shownIn = (moss: Locator) =>
  moss
    .locator('.moss-berth:visible')
    .evaluateAll((all) =>
      all.map((b) => `${b.getAttribute('data-place')}:${b.getAttribute('data-front')}`),
    );

/** The test id of the icon of a feature: some keep the id of the button that they replace. */
const ICONS: Record<string, string> = { blueprint: 'code-side-blueprint' };
const icon = (moss: Locator, id: string) =>
  moss.getByTestId('moss-bar').getByTestId(ICONS[id] ?? `bar-${id}`);

const shareOf = async (moss: Locator) => {
  const edit = await moss.getByTestId('code-editor').boundingBox();
  const all = await moss.page().viewportSize();
  return edit && all ? (edit.width * edit.height) / (all.width * all.height) : 0;
};

describe('The panes beside the code', () => {
  it.each([
    ['soul', 'threadwork'],
    ['soul', 'tide'],
    ['soul', 'strata'],
    ['soul', 'constellation'],
    ['gusto', 'threadwork'],
    ['atman', 'threadwork'],
    ['atman', 'tide'],
    ['atman', 'strata'],
    ['atman', 'constellation'],
  ] as const)('are hidden at the first start: %s in %s', async (ide, look) => {
    const { context, page, problems, moss } = await open(ide, look);
    if (ide === 'gusto') await icon(moss, 'launch').click();
    const files = moss.getByTestId('pin-files');
    await files
      .getByTestId(`code-file-${ide === 'atman' ? 'analysis.py' : 'package.json'}`)
      .click();
    await moss.getByTestId('code-editor').locator('.cm-content').waitFor();
    await shot(page, `panes-first-${ide}-${look}-${tag}`);
    expect((await shownIn(moss)).filter((p) => !p.endsWith(':side'))).toEqual([]);
    if (!LOOK?.width) expect(await shareOf(moss)).toBeGreaterThan(0.6);
    await noProblems(page, problems);
    await context.close();
  });

  it('show and hide with their icon and their ×, and stay after a reload', async () => {
    const { context, page, problems, moss } = await open('soul', 'threadwork');
    await moss.getByTestId('pin-files').getByTestId('code-file-package.json').click();
    await icon(moss, 'blueprint').click();
    await expect.poll(() => shownIn(moss)).toContain('right:tools');
    await page.reload();
    await expect.poll(() => shownIn(moss)).toContain('right:tools');
    await moss.getByTestId('berth-hide-right').click();
    await expect.poll(() => shownIn(moss)).not.toContain('right:tools');
    await page.reload();
    await moss.getByTestId('pin-files').waitFor();
    expect(await shownIn(moss)).not.toContain('right:tools');
    await noProblems(page, problems);
    await context.close();
  });

  it('show the loom of Zeal with its icon', async () => {
    const { context, page, problems, moss } = await open('zeal', 'threadwork');
    await moss.getByTestId('pin-files').getByTestId('code-file-analysis.ipynb').click();
    expect(await shownIn(moss)).not.toContain('right:tools');
    await shot(page, `panes-first-zeal-threadwork-${tag}`);
    await icon(moss, 'loom').click();
    await expect.poll(() => shownIn(moss)).toContain('right:tools');
    await icon(moss, 'loom').click();
    await expect.poll(() => shownIn(moss)).not.toContain('right:tools');
    await noProblems(page, problems);
    await context.close();
  });

  it.skipIf(!python)(
    'show the console for a run and the plots for a plot; the values and the plots hide alone',
    async () => {
      const { context, page, problems, moss } = await open('atman', 'threadwork');
      await moss.getByTestId('pin-files').getByTestId('code-file-analysis.py').click();
      const line = (text: string) =>
        moss.getByTestId('code-editor').locator('.cm-line', { hasText: text });
      await line('print(').click();
      await page.keyboard.press('Meta+Enter');
      await moss
        .getByTestId('atman-console')
        .getByText('total orders 18')
        .waitFor({ timeout: 60_000 });
      expect(await shownIn(moss)).not.toContain('right:tools');
      await line('plt.title').click();
      await page.keyboard.press('Meta+Enter');
      await moss.getByTestId('atman-plots').locator('img').first().waitFor({ timeout: 90_000 });
      expect(await moss.getByTestId('atman-variables').count()).toBe(0);
      await shot(page, `panes-atman-plot-${tag}`);

      await icon(moss, 'variables').click();
      await moss.getByTestId('atman-variables').waitFor();
      await shot(page, `panes-atman-both-${tag}`);
      await moss.getByTestId('atman-hide-plots').click();
      await expect.poll(() => moss.getByTestId('atman-plots').count()).toBe(0);
      // Hidden by you: a new plot does not bring the plots back.
      await line('plt.title').click();
      await page.keyboard.press('Meta+Enter');
      await icon(moss, 'variables').click();
      await expect.poll(() => shownIn(moss)).not.toContain('right:tools');
      await moss.getByTestId('berth-hide-bottom').click();
      await expect.poll(() => shownIn(moss)).not.toContain('bottom:panel');
      await noProblems(page, problems);
      await context.close();
    },
  );
});
