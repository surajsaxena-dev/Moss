/**
 * End to end: the pinned views of the side view, on the dev server of Enigma.
 *
 * - A title folds and opens its row, a drag moves it, the border between two open rows sizes them.
 * - "Views" lists every view by its name. A pin keeps a view; a view without a pin is the guest, and
 *   the next one takes its place.
 * - The pins are the same in every IDE and after a reload. Files is in each look of each IDE.
 */
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Locator, Page } from 'playwright-core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  type Env,
  makeShopRepo,
  noProblems,
  openMoss,
  openPage,
  shot,
  startEnv,
} from './harness.ts';
import { LOOK, withLook } from './media.ts';

type Ide = Parameters<typeof openMoss>[1];

let env: Env;
let repoId: string;
const theme = LOOK?.pastel ? 'pastel' : 'midnight';
const tag = `${LOOK?.pastel ? 'pastel' : 'dark'}${LOOK?.width ? `-${LOOK.width}` : ''}`;

beforeAll(async () => {
  env = await startEnv({ name: 'pins' });
  const { root } = await makeShopRepo(env.base);
  writeFileSync(
    join(root, 'analysis.ipynb'),
    JSON.stringify({
      cells: [
        { cell_type: 'markdown', metadata: {}, source: ['# Orders'] },
        { cell_type: 'code', execution_count: null, metadata: {}, outputs: [], source: ['x = 1'] },
        { cell_type: 'markdown', metadata: {}, source: ['## Payments'] },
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
});

afterAll(async () => {
  await env?.stop();
});

async function open(ide: Ide, look: string) {
  const context = await env.browser.newContext(
    withLook({ viewport: { width: 1440, height: 900 } }),
  );
  const page = await context.newPage();
  const problems = await openPage(env, page, theme, { [`rumi.moss.look.${ide}`]: look });
  const moss = await openMoss(page, ide);
  return { context, page, problems, moss };
}

/** The rows of the stack from the top, the open ones with a plus. */
const rows = (moss: Locator) =>
  moss
    .getByTestId('moss-pins')
    .locator('[data-pin]')
    .evaluateAll((all) =>
      all.map(
        (el) => `${el.classList.contains('is-open') ? '+' : '-'}${el.getAttribute('data-pin')}`,
      ),
    );

const title = (moss: Locator, id: string) =>
  moss.getByTestId(`pin-${id}`).locator('.moss-pin-title');

const heightOf = async (moss: Locator, id: string) =>
  (await moss.getByTestId(`pin-${id}`).boundingBox())?.height ?? 0;

async function drag(page: Page, from: Locator, by: number) {
  const box = await from.boundingBox();
  if (!box) throw new Error('The part is not on the screen.');
  const x = box.x + Math.min(60, box.width / 2);
  const y = box.y + box.height / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x, y + by / 2, { steps: 6 });
  await page.mouse.move(x, y + by, { steps: 6 });
  await page.mouse.up();
}

describe('The pinned views', () => {
  it('fold, move, size, and stay: in Soul, in the other IDEs and after a reload', async () => {
    const { context, page, problems, moss } = await open('soul', 'threadwork');
    await expect.poll(() => rows(moss)).toEqual(['+files', '-open', '-scm', '-timeline']);

    // A file that you open is in Open files and in the tree at the same time.
    await moss.getByTestId('code-dir-api').click();
    await moss.getByTestId('code-file-api/orders.ts').click();
    await moss.getByTestId('code-editor').locator('.cm-content').waitFor();
    await moss.getByTestId('code-file-api/payments.ts').dblclick();
    await title(moss, 'open').click();
    await expect.poll(() => moss.getByTestId('open-file').count()).toBe(2);
    await shot(page, `pins-soul-first-${tag}`);

    // A click on a title folds a row and opens it: the other rows stay.
    await title(moss, 'scm').click();
    await expect.poll(() => rows(moss)).toEqual(['+files', '+open', '+scm', '-timeline']);
    await title(moss, 'open').click();
    await expect.poll(() => rows(moss)).toEqual(['+files', '-open', '+scm', '-timeline']);

    // Changes takes the height that it needs: nothing of it is cut, and Commit stays in its box.
    const changes = moss.getByTestId('moss-scm');
    await expect
      .poll(() => changes.evaluate((el) => el.scrollHeight - el.clientHeight))
      .toBeLessThanOrEqual(1);
    const box = await changes.locator('.rumi-scm-box').boundingBox();
    const commit = await changes.getByTestId('moss-scm-commit').boundingBox();
    if (!box || !commit) throw new Error('Changes is not on the screen.');
    expect(commit.x + commit.width).toBeLessThanOrEqual(box.x + box.width - 4);
    expect(commit.x).toBeGreaterThan(box.x);

    // The border between the two open rows, past the folded one: one gives what the other takes.
    const files = await heightOf(moss, 'files');
    const scm = await heightOf(moss, 'scm');
    await drag(page, moss.getByTestId('pin-edge-files'), -80);
    await expect.poll(() => heightOf(moss, 'files')).toBeCloseTo(files - 80, -1);
    await expect.poll(() => heightOf(moss, 'scm')).toBeCloseTo(scm + 80, -1);
    expect(await rows(moss)).toEqual(['+files', '-open', '+scm', '-timeline']);
    await shot(page, `pins-soul-sized-${tag}`);

    // A title under the pointer moves its row: one step is one line. The keys do the same.
    await drag(page, title(moss, 'scm'), -70);
    await expect.poll(() => rows(moss)).toEqual(['+scm', '+files', '-open', '-timeline']);
    await title(moss, 'scm').focus();
    await page.keyboard.press('Alt+ArrowDown');
    await expect.poll(() => rows(moss)).toEqual(['+files', '+scm', '-open', '-timeline']);

    // Search has no pin: it is the guest at the foot, Files stays, and the next view replaces it.
    await page.keyboard.press('Meta+Shift+KeyF');
    await expect
      .poll(() => rows(moss))
      .toEqual(['+files', '+scm', '-open', '-timeline', '+search']);
    await shot(page, `pins-soul-guest-${tag}`);
    await moss.getByTestId('pins-views').click();
    await shot(page, `pins-soul-views-${tag}`);
    await moss.getByTestId('view-problems').click();
    await expect
      .poll(() => rows(moss))
      .toEqual(['+files', '+scm', '-open', '-timeline', '+problems']);

    // Its pin keeps it. Without its pin, Timeline leaves.
    await moss.getByTestId('pin-toggle-problems').click();
    await moss.getByTestId('pin-toggle-timeline').click();
    const kept = ['+files', '+scm', '-open', '+problems'];
    await expect.poll(() => rows(moss)).toEqual(kept);

    // The same pins after a reload and in the other IDEs.
    await page.reload();
    await moss.getByTestId('moss-pins').waitFor();
    await expect.poll(() => rows(moss)).toEqual(kept);
    for (const ide of ['atman', 'gusto'] as const) {
      await moss.getByTestId('moss-menu').first().click();
      await moss.getByTestId(`moss-menu-${ide}`).click();
      await moss.getByTestId(`moss-${ide}`).waitFor();
      await expect.poll(() => rows(moss)).toEqual(kept);
    }
    await noProblems(page, problems);
    await context.close();
  });

  it('work in Zeal: Search, Files and the contents of the notebook in one view', async () => {
    const { context, page, problems, moss } = await open('zeal', 'threadwork');
    await moss.getByTestId('zeal-open-analysis.ipynb').click();
    await moss.getByTestId('zeal-contents').getByText('Payments').waitFor();
    const first = ['+files', '+own', '-open', '-scm', '-timeline'];
    await expect.poll(() => rows(moss)).toEqual(first);
    // Search had no place in Zeal before: its key and its icon open it under the pins.
    await page.keyboard.press('Meta+Shift+KeyF');
    await expect.poll(() => rows(moss)).toEqual([...first, '+search']);
    await moss.getByTestId('code-side-search').click();
    await expect.poll(() => rows(moss)).toEqual(first);
    // The icon of the cells goes to the contents; a second click folds them, a third brings them back.
    await moss.getByTestId('bar-cells').click();
    await expect.poll(() => rows(moss)).toEqual(first);
    await moss.getByTestId('bar-cells').click();
    await expect.poll(() => rows(moss)).toEqual(['+files', '-own', '-open', '-scm', '-timeline']);
    await moss.getByTestId('bar-cells').click();
    await moss.getByTestId('zeal-contents').waitFor();
    await noProblems(page, problems);
    await context.close();
  });
});

describe('The side view in a narrow window', () => {
  it('keeps the tools of the files clear of the name of the row', async () => {
    // The tools show when changes are allowed. Gusto has the longest name: "Project".
    await env.engine.call('repo.allow', { repoId, scope: 'write' });
    const context = await env.browser.newContext({ viewport: { width: 900, height: 700 } });
    const page = await context.newPage();
    const problems = await openPage(env, page, theme, {});
    const moss = await openMoss(page, 'gusto');
    const name = await moss.getByTestId('pin-files').locator('.moss-pin-name').boundingBox();
    const tool = await moss.getByTestId('code-new-file').boundingBox();
    expect((name?.x ?? Number.NaN) + (name?.width ?? 0)).toBeLessThan((tool?.x ?? 0) - 3);
    await shot(page, `pins-files-tools-${tag}`);
    // The first view of the next test is read only again.
    await env.engine.call('repo.revoke', { repoId, scope: 'write' });
    await noProblems(page, problems);
    await context.close();
  });

  it('leaves the launch path of Gusto and the menus of Atman their room', async () => {
    const context = await env.browser.newContext({ viewport: { width: 900, height: 700 } });
    const page = await context.newPage();
    const problems = await openPage(env, page, theme, {});
    const moss = await openMoss(page, 'gusto');
    await moss.getByTestId('pin-files').waitFor();
    expect((await moss.getByTestId('launch-thread').boundingBox())?.height).toBeGreaterThan(90);

    await moss.getByTestId('moss-menu').first().click();
    await moss.getByTestId('moss-menu-atman').click();
    const code = await moss.locator('.tw-sci-code').boundingBox();
    const line = await moss.getByTestId('atman-run-line').boundingBox();
    const help = await moss.getByRole('menubar').getByRole('menuitem').last().boundingBox();
    const right = (box: typeof code) => (box ? box.x + box.width : Number.NaN);
    expect(right(line)).toBeLessThanOrEqual(right(code));
    expect(right(help)).toBeLessThanOrEqual(right(code));
    // An open menu shows whole, over the panels next to the code.
    await moss.getByRole('menubar').getByRole('menuitem').last().click();
    const item = moss.locator('.rumi-menubar-list button').first();
    await item.click({ trial: true });
    await shot(page, `pins-atman-menus-${tag}`);
    await noProblems(page, problems);
    await context.close();
  });
});

describe('Files on the left in each look', () => {
  const flows: Array<[Ide, string[]]> = [
    ['soul', ['threadwork', 'tide', 'strata', 'constellation']],
    ['gusto', ['threadwork', 'tide']],
    ['atman', ['threadwork', 'tide', 'strata', 'constellation']],
    ['zeal', ['threadwork', 'folio', 'loom', 'lens']],
  ];
  for (const [ide, looks] of flows)
    for (const look of looks)
      it(`${ide} in ${look}`, async () => {
        const { context, page, problems, moss } = await open(ide, look);
        if (ide === 'zeal') {
          await moss.getByTestId('zeal-open-analysis.ipynb').click();
          await moss.getByTestId('zeal-open-analysis.ipynb').waitFor({ state: 'detached' });
        }
        await moss.getByTestId('pin-files').getByTestId('code-dir-api').waitFor();
        await page.waitForTimeout(500);
        await shot(page, `pins-${ide}-${look}-${tag}`);
        await noProblems(page, problems);
        await context.close();
      });
});
