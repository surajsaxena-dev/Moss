/**
 * Docking and layouts (moss/layout/Dock.tsx, Layouts.tsx), in Soul in Threadwork.
 *
 * - The ⋯ menu of a place moves its pane; two panes at one place share it as
 *   tabs; the place stays after a reload.
 * - A drag of a grip raises the three berths; the one under the pointer takes
 *   the colour of the pane; a release moves the pane there.
 * - ⌃⌥ and an arrow on a grip move its pane.
 * - The Layouts button: Focus closes the panes, Save keeps a layout, Balanced
 *   opens them again, Reset gives the first places and sizes.
 * - The assistant docks at the foot like any pane, and a narrow window shows
 *   it as a sheet.
 *
 * Pictures of each state (MOSS_E2E_SHOTS) in the theme of the run.
 */
import type { FrameLocator, Locator, Page } from 'playwright-core';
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
  rumi = await startRumi({ name: 'dock' });
  const { root } = await makeShopRepo(rumi.base);
  await rumi.cli.call('repo.mount', { path: root });
});

afterAll(async () => {
  await rumi?.stop();
});

async function open(width = 1440) {
  const context = await rumi.browser.newContext(withLook({ viewport: { width, height: 900 } }));
  const page = await context.newPage();
  const problems = await openDesktop(rumi, page, theme, { 'rumi.moss.look.soul': 'threadwork' });
  const moss = await openMoss(page, 'soul');
  await moss.getByTestId('code-dir-api').click();
  await moss.getByTestId('code-file-api/orders.ts').click();
  await moss.getByTestId('code-editor').locator('.cm-content').waitFor();
  return { context, page, problems, moss };
}

/** What the storage of Moss keeps for the layout of Soul in Threadwork. */
async function saved(moss: FrameLocator) {
  const raw = await moss
    .getByTestId('moss-app')
    .evaluate(() => localStorage.getItem('rumi.moss.layout.soul.threadwork'));
  return raw
    ? (JSON.parse(raw) as { sizes: Record<string, number>; dock: Record<string, string> })
    : null;
}

const berth = (moss: FrameLocator, place: string) => moss.getByTestId(`berth-${place}`);
const front = (moss: FrameLocator, place: string) => berth(moss, place).getAttribute('data-front');

async function centre(el: Locator) {
  const b = await el.boundingBox();
  if (!b) throw new Error('Not on the screen.');
  return { x: b.x + b.width / 2, y: b.y + b.height / 2, b };
}

/** Drag a grip to a share of the look (fx, fy), and stop before the release. */
async function dragTo(page: Page, moss: FrameLocator, grip: Locator, fx: number, fy: number) {
  const from = await centre(grip);
  const look = await centre(moss.locator('[data-moss-layout]').first());
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await page.mouse.move(from.x + 12, from.y + 4, { steps: 3 });
  await page.mouse.move(look.b.x + look.b.width * fx, look.b.y + look.b.height * fy, {
    steps: 12,
  });
}

describe('Docking in Soul in Threadwork', () => {
  it('moves a pane with its menu, shares a place as tabs, and keeps the place after a reload', async () => {
    const { context, page, problems, moss } = await open();
    await expect.poll(() => front(moss, 'left')).toBe('side');
    await expect.poll(() => front(moss, 'right')).toBe('tools');

    await moss.getByTestId('berth-more-left').click();
    await moss.getByTestId('move-right').click();
    await expect.poll(() => berth(moss, 'left').count()).toBe(0);
    const right = berth(moss, 'right');
    await expect.poll(() => right.getByRole('tab').count()).toBe(2);
    expect(await front(moss, 'right')).toBe('side');
    expect((await saved(moss))?.dock).toEqual({ side: 'right' });
    await shot(page, `dock-tabs-${tag}`);

    // A tab brings its pane to the front; the place keeps its size.
    const w0 = (await right.boundingBox())?.width ?? 0;
    await moss.getByTestId('grip-tools').click();
    await expect.poll(() => front(moss, 'right')).toBe('tools');
    expect((await right.boundingBox())?.width).toBeCloseTo(w0, 0);

    await page.reload();
    const again = await openMoss(page, 'soul');
    await expect.poll(() => again.getByTestId('berth-right').getByRole('tab').count()).toBe(2);
    expect(await again.getByTestId('berth-left').count()).toBe(0);

    // Back to its first place: the storage forgets the dock.
    await again.getByTestId('grip-side').click();
    await again.getByTestId('berth-more-right').click();
    await again.getByTestId('move-left').click();
    await expect
      .poll(() => again.getByTestId('berth-left').getAttribute('data-front'))
      .toBe('side');
    expect((await saved(again))?.dock ?? {}).toEqual({});
    await noProblems(page, problems);
    await context.close();
  });

  it('raises the berths while you drag a grip, and moves the pane where you let go', async () => {
    const { context, page, problems, moss } = await open();
    await dragTo(page, moss, moss.getByTestId('grip-tools'), 0.5, 0.85);
    const berths = moss.getByTestId('dock-berths');
    await expect.poll(() => berths.getAttribute('class')).toContain('is-on');
    await expect
      .poll(() => berths.locator('[data-zone="bottom"]').getAttribute('class'))
      .toContain('is-over');
    expect(await berths.locator('[data-zone="right"]').innerText()).toContain('Here now');
    await shot(page, `dock-drag-${tag}`);
    await page.mouse.up();
    await expect.poll(() => berths.count()).toBe(0);
    // The panel is closed in this repo: the tools are alone at the foot.
    await expect.poll(() => front(moss, 'bottom')).toBe('tools');
    expect(await berth(moss, 'right').count()).toBe(0);
    expect((await saved(moss))?.dock).toEqual({ tools: 'bottom' });

    // A release outside the berths moves nothing.
    await dragTo(page, moss, moss.getByTestId('grip-side'), 0.5, 0.2);
    await page.mouse.up();
    expect(await front(moss, 'left')).toBe('side');
    await noProblems(page, problems);
    await context.close();
  });

  it('moves a pane with ⌃⌥ and an arrow on its grip', async () => {
    const { context, page, problems, moss } = await open();
    await moss.getByTestId('grip-side').focus();
    await page.keyboard.press('Control+Alt+ArrowRight');
    await expect.poll(() => berth(moss, 'right').getByRole('tab').count()).toBe(2);
    expect(await front(moss, 'right')).toBe('side');
    expect(await berth(moss, 'left').count()).toBe(0);
    // The arrows move between the tabs of a place.
    await moss.getByTestId('grip-side').focus();
    await page.keyboard.press('ArrowLeft');
    await expect.poll(() => front(moss, 'right')).toBe('tools');
    await page.keyboard.press('Control+Alt+ArrowDown');
    await expect.poll(() => front(moss, 'bottom')).toBe('tools');
    await expect.poll(() => front(moss, 'right')).toBe('side');
    await page.keyboard.press('Control+Alt+ArrowRight');
    await moss.getByTestId('grip-side').focus();
    await page.keyboard.press('Control+Alt+ArrowLeft');
    await expect.poll(() => front(moss, 'left')).toBe('side');
    await noProblems(page, problems);
    await context.close();
  });
});

describe('Layouts', () => {
  it('restores Focus, saves a layout, brings Balanced back, and resets', async () => {
    const { context, page, problems, moss } = await open();
    await moss.getByTestId('layouts-button').click();
    const sheet = moss.getByTestId('layouts-sheet');
    await sheet.waitFor();
    // The panel is closed in this repo, so no card is on; Balanced opens it.
    expect(await moss.getByTestId('layout-balanced').getAttribute('aria-current')).toBe('false');
    await moss.getByTestId('layout-balanced').click();
    await expect.poll(() => front(moss, 'bottom')).toBe('panel');
    await moss.getByTestId('layouts-button').click();
    expect(await moss.getByTestId('layout-balanced').getAttribute('aria-current')).toBe('true');
    await shot(page, `layouts-cards-${tag}`);

    await moss.getByTestId('layout-focus').click();
    await expect.poll(() => berth(moss, 'left').count()).toBe(0);
    expect(await berth(moss, 'right').count()).toBe(0);
    expect(await berth(moss, 'bottom').count()).toBe(0);

    // Your own: the side view at the foot, saved under a name.
    await moss.getByTestId('layouts-button').click();
    await moss.getByTestId('layout-balanced').click();
    await expect.poll(() => front(moss, 'left')).toBe('side');
    await moss.getByTestId('berth-more-left').click();
    await moss.getByTestId('move-bottom').click();
    await moss.getByTestId('layouts-button').click();
    await moss.getByTestId('layout-name').fill('Review');
    await moss.getByTestId('layout-save').click();
    const mine = sheet.getByRole('button', { name: 'Review', exact: true });
    await mine.waitFor();
    expect(await mine.getAttribute('aria-current')).toBe('true');
    const list = await moss
      .getByTestId('moss-app')
      .evaluate(() => localStorage.getItem('rumi.moss.layouts.soul.threadwork'));
    expect(list).toContain('Review');
    await shot(page, `layouts-saved-${tag}`);

    await moss.getByTestId('layout-balanced').click();
    await expect.poll(() => front(moss, 'left')).toBe('side');
    await moss.getByTestId('layouts-button').click();
    await mine.click();
    await expect.poll(() => berth(moss, 'bottom').getByRole('tab').count()).toBe(2);
    expect(await berth(moss, 'left').count()).toBe(0);

    // Reset: every pane at its first place and size.
    await moss.getByTestId('layouts-button').click();
    await moss.getByTestId('layout-reset').click();
    await expect.poll(() => front(moss, 'left')).toBe('side');
    expect(await saved(moss)).toBeNull();
    await noProblems(page, problems);
    await context.close();
  });
});

describe('The assistant as a pane', () => {
  it('docks at the foot, and shows as a sheet in a narrow window', async () => {
    const { context, page, problems, moss } = await open();
    await moss.getByTestId('moss-app').focus();
    await page.keyboard.press('Control+Meta+KeyA');
    await moss.getByTestId('ai-panel').waitFor();
    await expect.poll(() => front(moss, 'right')).toBe('ai');
    await moss.getByTestId('berth-more-right').click();
    await moss.getByTestId('move-bottom').click();
    await expect.poll(() => front(moss, 'bottom')).toBe('ai');
    await expect.poll(() => front(moss, 'right')).toBe('tools');
    await shot(page, `dock-ai-foot-${tag}`);

    await moss.getByTestId('grip-ai').focus();
    await page.keyboard.press('Control+Alt+ArrowRight');
    await expect.poll(() => front(moss, 'right')).toBe('ai');
    await page.setViewportSize({ width: 630, height: 800 });
    const sheet = moss.getByTestId('berth-sheet-ai');
    await sheet.waitFor();
    expect(await sheet.getAttribute('class')).toContain('is-full');
    await shot(page, `dock-ai-sheet-${tag}`);
    await page.keyboard.press('Escape');
    await expect.poll(() => moss.getByTestId('ai-panel').count()).toBe(0);
    await noProblems(page, problems);
    await context.close();
  });
});
