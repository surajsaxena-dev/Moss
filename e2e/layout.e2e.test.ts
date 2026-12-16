/**
 * End to end: you drag the border of a pane, on the dev server of Enigma.
 *
 * - Soul in Threadwork (the first look): the side view, the panel at the foot
 *   and the two groups of the editor each change size when you drag their
 *   border. The size stays in the storage, for this IDE and this look.
 * - A double-click on a border and the key Home give the first size back.
 *   The arrow keys move a border by 8 px.
 * - A drag that makes a pane too small closes it. "Open" in the note brings
 *   it back, with the size that it had.
 * - The same drag works in the other looks of the code IDEs.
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

let env: Env;
let root: string;

beforeAll(async () => {
  env = await startEnv({ name: 'layout' });
  root = (await makeShopRepo(env.base)).root;
  // A notebook for Zeal.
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
  await env.engine.mount(root);
});

afterAll(async () => {
  await env?.stop();
});

/** The size of an element of Moss, in px of its own page. */
async function sizeOf(moss: Locator, selector: string) {
  return moss
    .locator(selector)
    .first()
    .evaluate((el) => {
      const r = el.getBoundingClientRect();
      return { w: r.width, h: r.height, x: r.x, y: r.y };
    });
}

/**
 * Where a hand takes a border: across it, a quarter of the way along it. (The middle of a border of
 * a column can be the place where the border of the two panes in it meets that border.)
 */
async function grip(edge: ReturnType<Locator['locator']>) {
  const box = await edge.boundingBox();
  if (!box) throw new Error('The border is not on the screen.');
  const along = box.width > box.height ? 'x' : 'y';
  return {
    x: along === 'x' ? box.x + box.width * 0.25 : box.x + box.width / 2,
    y: along === 'y' ? box.y + box.height * 0.25 : box.y + box.height / 2,
  };
}

/** A double-click on a border. */
async function reset(page: Page, edge: ReturnType<Locator['locator']>) {
  const { x, y } = await grip(edge);
  await page.mouse.dblclick(x, y);
}

/** Drag a border by (dx, dy), in many steps, as a hand does. */
async function drag(page: Page, edge: ReturnType<Locator['locator']>, dx: number, dy: number) {
  const { x, y } = await grip(edge);
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + dx / 2, y + dy / 2, { steps: 6 });
  await page.mouse.move(x + dx, y + dy, { steps: 6 });
  await page.mouse.up();
}

/** What the storage of Moss keeps for the sizes of an IDE in a look. */
async function saved(moss: Locator, ide: string, look: string) {
  const raw = await moss
    .getByTestId('moss-app')
    .evaluate((_, key) => localStorage.getItem(key), `rumi.moss.layout.${ide}.${look}`);
  return raw ? (JSON.parse(raw) as { v: number; sizes: Record<string, number> }) : null;
}

async function open(look: string, theme: 'midnight' | 'pastel' = 'midnight') {
  const context = await env.browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await context.newPage();
  const problems = await openPage(env, page, theme, { 'rumi.moss.look.soul': look });
  const moss = await openMoss(page, 'soul');
  await moss.getByTestId('code-dir-api').click();
  await moss.getByTestId('code-file-api/orders.ts').click();
  await moss.getByTestId('code-editor').locator('.cm-content').waitFor();
  return { context, page, problems, moss };
}

describe('Soul in Threadwork', () => {
  it('changes the size of the side view, the panel and the groups when you drag a border', async () => {
    const { context, page, problems, moss } = await open('threadwork');
    const side = '.tw-code-side';

    // The side view: a drag to the right makes it wider, and the editor narrower.
    const w0 = (await sizeOf(moss, side)).w;
    const editor0 = (await sizeOf(moss, '.tw-editor')).w;
    const edge = moss.getByTestId('edge-left');
    await edge.waitFor();
    await drag(page, edge, 60, 0);
    await expect.poll(async () => (await sizeOf(moss, side)).w).toBeCloseTo(w0 + 60, -1);
    expect((await sizeOf(moss, '.tw-editor')).w).toBeCloseTo(editor0 - 60, -1);
    expect((await saved(moss, 'soul', 'threadwork'))?.sizes.left).toBeCloseTo(w0 + 60, -1);
    await shot(page, 'layout-threadwork-side');

    // A double-click gives the first size back, and the storage forgets it.
    await reset(page, edge);
    await expect.poll(async () => (await sizeOf(moss, side)).w).toBeCloseTo(w0, -1);
    expect(await saved(moss, 'soul', 'threadwork')).toBeNull();

    // The arrow keys: 8 px, and 32 px with Shift. Home gives the first size back.
    await edge.focus();
    await page.keyboard.press('ArrowRight');
    await expect.poll(async () => (await sizeOf(moss, side)).w).toBeCloseTo(w0 + 8, 0);
    await page.keyboard.press('Shift+ArrowRight');
    await expect.poll(async () => (await sizeOf(moss, side)).w).toBeCloseTo(w0 + 40, 0);
    await page.keyboard.press('ArrowLeft');
    await expect.poll(async () => (await sizeOf(moss, side)).w).toBeCloseTo(w0 + 32, 0);
    await expect.poll(() => edge.getAttribute('aria-valuenow')).toBe(String(Math.round(w0 + 32)));
    await page.keyboard.press('Home');
    await expect.poll(async () => (await sizeOf(moss, side)).w).toBeCloseTo(w0, -1);

    // A drag that is too small closes the pane. "Open" brings it back with its size.
    await drag(page, edge, 90, 0);
    await expect.poll(async () => (await sizeOf(moss, side)).w).toBeCloseTo(w0 + 90, -1);
    await drag(page, edge, -300, 0);
    await moss.locator(side).waitFor({ state: 'detached' });
    await moss.getByText('Side view closed.').waitFor();
    await shot(page, 'layout-threadwork-folded');
    // The button of the note (the branch chip also has "Open" in its name).
    await moss.getByTestId('toasts').getByRole('button', { name: 'Open' }).click();
    await moss.locator(side).waitFor();
    await expect.poll(async () => (await sizeOf(moss, side)).w).toBeCloseTo(w0 + 90, -1);

    // The panel at the foot: a drag up makes it higher.
    await moss.getByTestId('code-editor').locator('.cm-content').click();
    await page.keyboard.press('Meta+j');
    const panel = moss.getByTestId('code-panel');
    await panel.waitFor();
    // The place at the foot has the size (the panel has the bar of the place above it).
    const foot = '[data-testid="berth-bottom"]';
    const h0 = (await sizeOf(moss, foot)).h;
    await drag(page, moss.getByTestId('edge-bottom'), 0, -90);
    await expect.poll(async () => (await sizeOf(moss, foot)).h).toBeCloseTo(h0 + 90, -1);
    expect((await saved(moss, 'soul', 'threadwork'))?.sizes.bottom).toBeCloseTo(h0 + 90, -1);
    await shot(page, 'layout-threadwork-panel');

    // The two groups of the editor: a drag to the right gives the first group more of the row.
    await moss.getByTestId('moss-split').click();
    await moss.getByTestId('edge-split').waitFor();
    const group = '.rumi-groups-row > .rumi-code-group';
    const row = (await sizeOf(moss, '.rumi-groups-row')).w;
    const g0 = (await sizeOf(moss, group)).w;
    expect(g0).toBeCloseTo(row / 2, -1);
    await drag(page, moss.getByTestId('edge-split'), 50, 0);
    await expect.poll(async () => (await sizeOf(moss, group)).w).toBeCloseTo(g0 + 50, -1);
    expect((await saved(moss, 'soul', 'threadwork'))?.sizes.split).toBeCloseTo((g0 + 50) / row, 1);
    // Past the room of the other group, the border stops: each group keeps 200 px.
    await drag(page, moss.getByTestId('edge-split'), 400, 0);
    await expect.poll(async () => (await sizeOf(moss, group)).w).toBeCloseTo(row - 200, -1);
    await shot(page, 'layout-threadwork-split');

    await noProblems(page, problems);
    await context.close();
  });

  it('gives the panes less room in a small window and keeps the room of the editor', async () => {
    const { context, page, problems, moss } = await open('threadwork');
    const side = '.tw-code-side';
    const tools = '.tw-code-tools';
    // Large panes: the side view and the tools take as much as the editor allows.
    await drag(page, moss.getByTestId('edge-left'), 400, 0);
    await drag(page, moss.getByTestId('edge-right'), -400, 0);
    const wide = {
      side: (await sizeOf(moss, side)).w,
      tools: (await sizeOf(moss, tools)).w,
      editor: (await sizeOf(moss, '.tw-editor')).w,
      grid: (await sizeOf(moss, '.tw-code-grid')).w,
    };
    expect(wide.editor).toBeGreaterThanOrEqual(318);
    // The window gets smaller: the panes give way first, and the editor keeps its room.
    await page.setViewportSize({ width: 1100, height: 760 });
    await expect
      .poll(async () => (await sizeOf(moss, '.tw-code-grid')).w)
      .toBeLessThan(wide.grid - 100);
    const small = {
      side: (await sizeOf(moss, side)).w,
      tools: (await sizeOf(moss, tools)).w,
      editor: (await sizeOf(moss, '.tw-editor')).w,
    };
    expect(small.editor).toBeGreaterThanOrEqual(318);
    expect(small.side).toBeGreaterThanOrEqual(168);
    expect(small.tools).toBeGreaterThanOrEqual(218);
    expect(small.side + small.tools).toBeLessThan(wide.side + wide.tools);
    // The saved sizes do not change: they are what you chose, and a larger window shows them again.
    const kept = (await saved(moss, 'soul', 'threadwork'))?.sizes;
    expect(kept?.left).toBeCloseTo(wide.side, -1);
    expect(kept?.right).toBeCloseTo(wide.tools, -1);
    await shot(page, 'layout-threadwork-small-window');
    await noProblems(page, problems);
    await context.close();
  });

  it('folds a pane in a narrow window, shows the one that you open, and keeps your choice', async () => {
    const context = await env.browser.newContext({ viewport: { width: 700, height: 900 } });
    const page = await context.newPage();
    const problems = await openPage(env, page, 'midnight', {
      'rumi.moss.look.soul': 'threadwork',
    });
    const moss = await openMoss(page, 'soul');
    const side = moss.locator('.tw-code-side');
    const tools = moss.locator('.tw-code-tools');
    // 700 px: the editor and one pane fit. The tools fold first, and their button is not on.
    await side.waitFor();
    await expect.poll(() => tools.count()).toBe(0);
    const button = moss.getByTestId('code-side-blueprint');
    expect(await button.getAttribute('aria-pressed')).toBe('false');
    // The button of the tools shows them in the place of the side view, and the side view comes back.
    await button.click();
    await tools.waitFor();
    await expect.poll(() => side.count()).toBe(0);
    await moss.getByTestId('code-side-files').click();
    await side.waitFor();
    await expect.poll(() => tools.count()).toBe(0);
    // 640 px: the side view and the editor fit. Nothing scrolls sideways.
    await page.setViewportSize({ width: 640, height: 900 });
    await expect
      .poll(() =>
        moss.locator('.tw-code-grid').evaluate((el) => el.scrollWidth <= el.clientWidth + 1),
      )
      .toBe(true);
    expect(await side.count()).toBe(1);
    expect(await tools.count()).toBe(0);
    await shot(page, 'layout-threadwork-640');
    // The tools do not fit even alone: their button shows them as a sheet over the editor. The sheet
    // takes the focus, and Esc closes it and gives the focus back to the button.
    await button.click();
    const sheet = moss.getByTestId('code-tools-sheet');
    await sheet.waitFor();
    expect(await button.getAttribute('aria-pressed')).toBe('true');
    expect(await side.count()).toBe(1);
    await expect.poll(() => sheet.evaluate((el) => el.contains(document.activeElement))).toBe(true);
    await shot(page, 'layout-threadwork-640-sheet');
    await page.keyboard.press('Escape');
    await sheet.waitFor({ state: 'detached' });
    await expect.poll(() => button.evaluate((el) => el === document.activeElement)).toBe(true);
    expect(await button.getAttribute('aria-pressed')).toBe('false');
    // The narrow window closed nothing: the tools of Soul are still open in the choices of this browser.
    const hidden = await moss
      .getByTestId('moss-app')
      .evaluate(() => localStorage.getItem('rumi.moss.thread.tools'));
    expect(JSON.parse(hidden ?? '{}').soul).not.toBe(true);
    await noProblems(page, problems);
    await context.close();
  });

  it('changes the pointer on a border, shows a line while you drag, and dims a pane that a release closes', async () => {
    const { context, page, problems, moss } = await open('threadwork');
    const edge = moss.getByTestId('edge-left');
    // Point at the border: the pointer is the arrows of a resize, and nothing else is drawn.
    expect(await edge.evaluate((el) => getComputedStyle(el).cursor)).toBe('col-resize');
    expect(await moss.getByTestId('edge-bottom').count()).toBe(0);
    expect(await edge.evaluate((el) => getComputedStyle(el, '::after').opacity)).toBe('0');
    const box = await edge.boundingBox();
    if (!box) throw new Error('The border is not on the screen.');
    const x = box.x + box.width / 2;
    const y = box.y + box.height / 2;
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x + 40, y, { steps: 5 });
    // While you drag: a thin line of the hue.
    await expect.poll(() => edge.getAttribute('class')).toContain('is-drag');
    // The line fades in: wait for the end of its transition.
    await expect
      .poll(() => edge.evaluate((el) => getComputedStyle(el, '::after').opacity))
      .toBe('1');
    await shot(page, 'layout-drag-live');
    // Too small: the pane is dim, and the line has the color of a warning.
    await page.mouse.move(x - 300, y, { steps: 8 });
    await expect.poll(() => edge.getAttribute('class')).toContain('is-fold');
    expect(await moss.locator('.tw-code-side').getAttribute('data-folding')).not.toBeNull();
    await shot(page, 'layout-drag-fold');
    // Back to a usable size before the release: the pane stays open, with no dim.
    await page.mouse.move(x + 10, y, { steps: 8 });
    await expect.poll(() => moss.locator('.tw-code-side').getAttribute('data-folding')).toBeNull();
    await page.mouse.up();
    await moss.locator('.tw-code-side').waitFor();
    await expect.poll(() => edge.getAttribute('class')).not.toContain('is-drag');
    await noProblems(page, problems);
    await context.close();
  });

  it('keeps the sizes of a look when you go to another room and come back', async () => {
    const { context, page, problems, moss } = await open('threadwork');
    const w0 = (await sizeOf(moss, '.tw-code-side')).w;
    await drag(page, moss.getByTestId('edge-left'), 70, 0);
    await expect.poll(async () => (await sizeOf(moss, '.tw-code-side')).w).toBeCloseTo(w0 + 70, -1);
    // To Moss Home and back: the look draws again from the store.
    await moss.getByTestId('moss-menu').first().click();
    await moss.getByTestId('moss-menu-home').click();
    await moss.getByTestId('moss-home').waitFor();
    await moss.getByTestId('moss-open-soul').click();
    await moss.getByTestId('moss-soul').waitFor();
    await expect.poll(async () => (await sizeOf(moss, '.tw-code-side')).w).toBeCloseTo(w0 + 70, -1);
    await noProblems(page, problems);
    await context.close();
  });
});

/**
 * One pane in one look: its element, its border, and how far the pointer goes to make it larger.
 * `grow` is the move of the pointer that makes the pane 40 px larger (a border at the start of a
 * pane pulls against the pointer).
 */
interface Case {
  ide: 'soul' | 'atman' | 'zeal';
  look: string;
  pane: 'left' | 'right' | 'bottom' | 'stack';
  selector: string;
  /** For a pane that is a share of two: the pane next to it. */
  partner?: string;
  axis: 'x' | 'y';
  grow: 40 | -40;
  /** The panel at the foot is hidden until Moss shows it. */
  needsPanel?: boolean;
}

const CASES: Case[] = [
  { ide: 'soul', look: 'tide', pane: 'left', selector: '.rumi-tide-sheet', axis: 'x', grow: 40 },
  {
    ide: 'soul',
    look: 'tide',
    pane: 'bottom',
    selector: '.rumi-tide-drawer',
    axis: 'y',
    grow: -40,
    needsPanel: true,
  },
  {
    ide: 'soul',
    look: 'strata',
    pane: 'left',
    selector: '.rumi-slab.is-left',
    axis: 'x',
    grow: 40,
  },
  {
    ide: 'soul',
    look: 'strata',
    pane: 'bottom',
    selector: '.rumi-slab.is-bottom',
    axis: 'y',
    grow: -40,
    needsPanel: true,
  },
  {
    ide: 'soul',
    look: 'constellation',
    pane: 'left',
    selector: '.rumi-const-side',
    axis: 'x',
    grow: 40,
  },
  {
    ide: 'soul',
    look: 'constellation',
    pane: 'bottom',
    selector: '.rumi-const-panel',
    axis: 'y',
    grow: -40,
    needsPanel: true,
  },
  {
    ide: 'atman',
    look: 'threadwork',
    pane: 'right',
    selector: '.tw-sci-side',
    axis: 'x',
    grow: -40,
  },
  {
    ide: 'atman',
    look: 'threadwork',
    pane: 'bottom',
    selector: '.tw-sci-low',
    axis: 'y',
    grow: -40,
  },
  { ide: 'atman', look: 'tide', pane: 'right', selector: '.rumi-tide-pools', axis: 'x', grow: -40 },
  {
    ide: 'atman',
    look: 'strata',
    pane: 'right',
    selector: '.rumi-strata-panes',
    axis: 'x',
    grow: -40,
  },
  {
    ide: 'atman',
    look: 'constellation',
    pane: 'right',
    selector: '.rumi-const-panes',
    axis: 'x',
    grow: -40,
  },
  {
    ide: 'zeal',
    look: 'threadwork',
    pane: 'left',
    selector: '.tw-nb-contents',
    axis: 'x',
    grow: 40,
  },
  {
    ide: 'atman',
    look: 'tide',
    pane: 'stack',
    selector: '.rumi-pool',
    partner: '.rumi-pool ~ .rumi-pool',
    axis: 'y',
    grow: 40,
  },
  {
    ide: 'atman',
    look: 'strata',
    pane: 'stack',
    selector: '.rumi-slab.is-pool',
    partner: '.rumi-slab.is-pool:last-child',
    axis: 'y',
    grow: 40,
  },
  {
    ide: 'atman',
    look: 'constellation',
    pane: 'stack',
    selector: '.rumi-const-pane',
    partner: '.rumi-const-pane ~ .rumi-const-pane',
    axis: 'y',
    grow: 40,
  },
  { ide: 'zeal', look: 'threadwork', pane: 'right', selector: '.tw-nb-loom', axis: 'x', grow: -40 },
  { ide: 'zeal', look: 'folio', pane: 'left', selector: '.rumi-folio-margin', axis: 'x', grow: 40 },
  { ide: 'zeal', look: 'loom', pane: 'left', selector: '.rumi-loom-side', axis: 'x', grow: 40 },
];

describe('The other looks in a narrow window', () => {
  // Strata, Tide and Constellation: at 900 px each pane fits beside the editor, which keeps its room
  // of 320 px, and nothing scrolls sideways. At 640 px the side view still fits; the panes of Atman
  // (220 px) do not: they fold, and their chip in the status bar shows them as a sheet.
  const PANES: Array<[string, string, string]> = [
    ['soul', 'tide', '.rumi-tide-sheet'],
    ['soul', 'constellation', '.rumi-const-side'],
    ['atman', 'tide', '.rumi-tide-pools'],
    ['atman', 'strata', '.rumi-strata-panes'],
    ['atman', 'constellation', '.rumi-const-panes'],
  ];
  for (const [ide, look, pane] of PANES)
    it(`${ide} in ${look}: the pane and the editor fit at 900 and 640 px, or the pane folds to its chip`, async () => {
      const context = await env.browser.newContext({ viewport: { width: 900, height: 900 } });
      const page = await context.newPage();
      const problems = await openPage(env, page, 'midnight', {
        [`rumi.moss.look.${ide}`]: look,
      });
      const moss = await openMoss(page, ide as 'soul' | 'atman');
      await moss.locator(pane).first().waitFor();
      for (const width of [900, 640]) {
        await page.setViewportSize({ width, height: 900 });
        if (width === 640 && ide === 'atman') {
          await expect.poll(() => moss.locator(pane).count()).toBe(0);
          await moss.getByTestId('fold-tools').click();
          await moss.getByTestId('code-tools-sheet').locator(pane).waitFor();
          await page.keyboard.press('Escape');
          await expect.poll(() => moss.getByTestId('code-tools-sheet').count()).toBe(0);
          const editor = await sizeOf(moss, '[data-moss-fill]');
          expect(editor.w).toBeGreaterThanOrEqual(319);
          continue;
        }
        await expect
          .poll(
            async () => {
              const editor = await sizeOf(moss, '[data-moss-fill]');
              const side = await sizeOf(moss, pane);
              const inner = await moss.getByTestId('moss-app').evaluate(() => window.innerWidth);
              return (
                editor.w >= 319 &&
                side.w >= 169 &&
                Math.max(editor.x + editor.w, side.x + side.w) <= inner + 1
              );
            },
            { message: `${ide} ${look} at ${width}` },
          )
          .toBe(true);
      }
      await noProblems(page, problems);
      await context.close();
    });

  // The status bar of Strata (Blame, History, Save, the caret) is the bottom bar now: its groups fold whole
  // into "More" as the window narrows, its status chip drops to the caret, and Save, Blame and History
  // moved into the menu of the editor. This test follows each job to its new place.
  it('Strata folds the groups of its bottom bar whole, keeps each control that shows inside it, and finds the file actions in the editor menu', async () => {
    const context = await env.browser.newContext({ viewport: { width: 1278, height: 900 } });
    const page = await context.newPage();
    const problems = await openPage(env, page, 'midnight', { 'rumi.moss.look.soul': 'strata' });
    const moss = await openMoss(page, 'soul');
    await moss.getByTestId('code-dir-api').click();
    await moss.getByTestId('code-file-api/orders.ts').click();
    await moss.getByTestId('code-editor').locator('.cm-content').waitFor();
    const bar = moss.getByTestId('moss-bar');
    const inside = () =>
      bar.evaluate((row) => {
        const box = row.getBoundingClientRect();
        return [...row.querySelectorAll<HTMLElement>('button, [tabindex="0"]')].map((b) => {
          const r = b.getBoundingClientRect();
          const shown = b.checkVisibility() && r.width > 0;
          return {
            text: b.getAttribute('aria-label') ?? b.textContent?.trim() ?? '',
            shown,
            within: !shown || (r.right <= box.right + 1 && r.left >= box.left - 1),
          };
        });
      });
    /** The groups of the bar, each with the number of its buttons that show: a group shows whole, or folds whole. */
    const groups = () =>
      bar.evaluate((row) =>
        [...row.querySelectorAll<HTMLElement>('[data-group]')].map((g) => ({
          id: g.dataset.group ?? '',
          shown: [...g.querySelectorAll<HTMLElement>('button')].filter(
            (b) => b.checkVisibility() && b.getBoundingClientRect().width > 0,
          ).length,
          all: g.querySelectorAll('button').length,
        })),
      );
    const counts: number[] = [];
    for (const width of [1278, 900]) {
      await page.setViewportSize({ width, height: 900 });
      await expect
        .poll(async () => (await inside()).every((b) => b.within), { message: `at ${width}` })
        .toBe(true);
      // The status chip is on the bar, and each group is whole or gone.
      await moss.getByTestId('moss-status-more').waitFor();
      expect((await inside()).some((b) => b.shown && b.text.startsWith('Status:'))).toBe(true);
      const now = await groups();
      expect(now.every((g) => g.shown === 0 || g.shown === g.all)).toBe(true);
      counts.push(now.reduce((sum, g) => sum + g.shown, 0));
      // The caret and the language server are in the status chip, whatever the width.
      await moss.getByTestId('moss-status-more').click();
      await moss.getByTestId('code-cursor').waitFor();
      await page.keyboard.press('Escape');
      await moss.getByTestId('moss-status-pop').waitFor({ state: 'detached' });
      // Save, Blame and History are in the menu of the editor.
      await moss.getByTestId('moss-editor-menu').click();
      await moss.getByTestId('code-save').waitFor();
      await moss.getByTestId('code-blame').waitFor();
      await moss.getByTestId('moss-history').waitFor();
      await page.keyboard.press('Escape');
      await moss.getByTestId('moss-editor-pop').waitFor({ state: 'detached' });
      await shot(page, `layout-strata-status-${width}`);
    }
    // The narrow window shows no more of the groups than the wide one.
    expect(counts[1] as number).toBeLessThanOrEqual(counts[0] as number);
    await noProblems(page, problems);
    await context.close();
  });
});

describe('The other looks and IDEs', () => {
  const groups = new Map<string, Case[]>();
  for (const c of CASES)
    groups.set(`${c.ide}:${c.look}`, [...(groups.get(`${c.ide}:${c.look}`) ?? []), c]);

  for (const [key, cases] of groups) {
    const [ide, look] = key.split(':') as [Case['ide'], string];
    it(`${ide} in ${look}: ${cases.map((c) => c.pane).join(', ')}`, async () => {
      const context = await env.browser.newContext({ viewport: { width: 1440, height: 900 } });
      const page = await context.newPage();
      const problems = await openPage(env, page, 'midnight', {
        [`rumi.moss.look.${ide}`]: look,
      });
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
      for (const c of cases) {
        if (c.needsPanel) {
          // In Strata a slab on the left dims the page: a click on the dim layer closes the slab.
          if (look === 'strata') await moss.locator('.rumi-page-dim').click({ force: true });
          else await moss.getByTestId('code-editor').locator('.cm-content').click();
          await page.keyboard.press('Meta+j');
          await moss.locator(c.selector).first().waitFor();
          // The panel slides in. A border that moves cannot be grabbed: wait for the end of the motion.
          await page.waitForTimeout(800);
        }
        const edge = moss.getByTestId(`edge-${c.pane}`).first();
        await edge.waitFor({ state: 'attached' });
        // A place has the size, not the pane in it (the pane has the bar of the place above it).
        const measured = c.pane === 'stack' ? c.selector : `[data-testid="berth-${c.pane}"]`;
        const size = async () => (await sizeOf(moss, measured))[c.axis === 'x' ? 'w' : 'h'];
        const before = await size();
        // A share of two panes is saved as a number from 0 to 1: the share of the first pane.
        const together = c.partner
          ? before + (await sizeOf(moss, c.partner))[c.axis === 'x' ? 'w' : 'h']
          : 0;
        await drag(page, edge, c.axis === 'x' ? c.grow : 0, c.axis === 'y' ? c.grow : 0);
        await expect.poll(size, { message: `${c.pane} of ${look}` }).toBeCloseTo(before + 40, -1);
        const kept = (await saved(moss, ide, look))?.sizes[c.pane];
        if (c.partner) expect(kept).toBeCloseTo((before + 40) / together, 1);
        else expect(kept).toBeCloseTo(before + 40, -1);
        await shot(page, `layout-${ide}-${look}-${c.pane}`);
        // A double-click gives the first size back.
        await reset(page, edge);
        await expect.poll(size).toBeCloseTo(before, -1);
      }
      await noProblems(page, problems);
      await context.close();
    });
  }
});
