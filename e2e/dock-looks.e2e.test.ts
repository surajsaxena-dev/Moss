/**
 * Docking in each look: a pane moves with the ⋯ menu of its place in Tide,
 * Strata, Constellation, Atman and Zeal, and the place keeps the look of the
 * look. Pictures of each state (MOSS_E2E_SHOTS) in the theme of the run.
 */
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { FrameLocator, Page } from 'playwright-core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  makeShopRepo,
  noProblems,
  openDesktop,
  openMoss,
  type Rumi,
  shot,
  startRumi,
} from './harness.ts';
import { LOOK, withLook } from './media.ts';

let rumi: Rumi;
const theme = LOOK?.pastel ? 'pastel' : 'midnight';
const tag = LOOK?.pastel ? 'pastel' : 'dark';

beforeAll(async () => {
  rumi = await startRumi({ name: 'dock-looks' });
  const { root } = await makeShopRepo(rumi.base);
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
  await rumi.cli.call('repo.mount', { path: root });
});

afterAll(async () => {
  await rumi?.stop();
});

async function open(ide: 'soul' | 'atman' | 'zeal', look: string) {
  const context = await rumi.browser.newContext(
    withLook({ viewport: { width: 1440, height: 900 } }),
  );
  const page = await context.newPage();
  const problems = await openDesktop(rumi, page, theme, { [`rumi.moss.look.${ide}`]: look });
  const moss = await openMoss(page, ide);
  if (ide === 'soul') {
    await moss.getByTestId('code-dir-api').click();
    await moss.getByTestId('code-file-api/orders.ts').click();
    await moss.getByTestId('code-editor').locator('.cm-content').waitFor();
  }
  if (ide === 'zeal') {
    await moss.getByTestId('zeal-open-analysis.ipynb').click();
    await moss.getByTestId('zeal-open-analysis.ipynb').waitFor({ state: 'detached' });
  }
  return { context, page, problems, moss };
}

const front = (moss: FrameLocator, place: string) =>
  moss.getByTestId(`berth-${place}`).getAttribute('data-front');

async function move(moss: FrameLocator, from: string, to: string) {
  await moss.getByTestId(`berth-more-${from}`).click();
  await moss.getByTestId(`move-${to}`).click();
}

/** Open the assistant (⌃⌘A): it comes at the right of every look. */
async function assistant(page: Page, moss: FrameLocator) {
  await moss.getByTestId('moss-app').focus();
  await page.keyboard.press('Control+Meta+KeyA');
  await moss.getByTestId('ai-panel').waitFor();
  await expect.poll(() => front(moss, 'right')).toBe('ai');
}

describe('Docking in each look', () => {
  for (const look of ['tide', 'strata', 'constellation'])
    it(`Soul in ${look}: the assistant moves to the left, the side view to the right`, async () => {
      const { context, page, problems, moss } = await open('soul', look);
      await assistant(page, moss);
      await move(moss, 'right', 'left');
      await expect.poll(() => front(moss, 'left')).toBe('ai');
      if ((await moss.getByTestId('grip-side').count()) > 0) {
        await moss.getByTestId('grip-side').click();
        await moss.getByTestId('berth-more-left').click();
        await moss.getByTestId('move-right').click();
        await expect.poll(() => front(moss, 'right')).toBe('side');
      }
      await page.waitForTimeout(600);
      await shot(page, `looks-${look}-${tag}`);
      await noProblems(page, problems);
      await context.close();
    });

  it('Atman in Threadwork: the console moves to the right beside the values', async () => {
    const { context, page, problems, moss } = await open('atman', 'threadwork');
    await expect.poll(() => front(moss, 'bottom')).toBe('panel');
    await move(moss, 'bottom', 'right');
    await expect
      .poll(() => moss.getByTestId('berth-right').locator('.moss-berth-bar [role="tab"]').count())
      .toBe(2);
    await page.waitForTimeout(600);
    await shot(page, `looks-atman-${tag}`);
    await noProblems(page, problems);
    await context.close();
  });

  it('Zeal in Loom: the threads move to the right, and the layouts open below the top bar', async () => {
    const { context, page, problems, moss } = await open('zeal', 'loom');
    await expect.poll(() => front(moss, 'left')).toBe('side');
    await move(moss, 'left', 'right');
    await expect.poll(() => front(moss, 'right')).toBe('side');
    await page.waitForTimeout(600);
    await shot(page, `looks-loom-right-${tag}`);
    await moss.getByTestId('layouts-button').click();
    const sheet = moss.getByTestId('layouts-sheet');
    await sheet.waitFor();
    // In the top bar, the cards open below the button.
    expect(await sheet.getAttribute('class')).toContain('is-down');
    await shot(page, `looks-zeal-layouts-${tag}`);
    await noProblems(page, problems);
    await context.close();
  });
});
