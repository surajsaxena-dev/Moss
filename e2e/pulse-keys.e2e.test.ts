/**
 * End to end: the room of Pulse with the keyboard only, in the pastel theme
 * with Reduce motion and Reduce transparency, and in a narrow window.
 *
 * - Tab reaches each control that the test uses, and the control shows a
 *   ring. ↩ opens a card or a sheet: the focus goes inside, Tab stays
 *   inside, Esc closes it and gives the focus back to its button.
 * - ↩ on Cancel of a card cancels (it does not create).
 * - ← → Home End move in a list of tabs (the views of an answer, the sides
 *   of the studio), and only the tab in front is in the order of Tab.
 * - With Reduce motion a card fades (no move, 0.2 s at most); with Reduce
 *   transparency its glass is solid.
 * - In a window 640 px wide nothing of the room scrolls sideways.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import type { Locator, Page } from 'playwright-core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type Env, git, noProblems, openMoss, openPage, shot, startEnv } from './harness.ts';
import { emulate } from './media.ts';
import { railOf, still } from './pulse-kit.ts';

let env: Env;
let server: Server;

beforeAll(async () => {
  env = await startEnv({ name: 'pulse-keys' });
  server = createServer((req, res) => {
    req.resume();
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ id: 42, name: 'Lamp', tags: ['a', 'b'] }));
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const root = join(env.base, 'keys');
  const file = (path: string, lines: string[]) => {
    mkdirSync(join(root, path, '..'), { recursive: true });
    writeFileSync(join(root, path), `${lines.join('\n')}\n`);
  };
  file('local.values', [`base = ${origin}`]);
  file('.env.staging', ['API_URL=https://staging.api.keysdemo.dev']);
  file('shop/collection.pulse', ['name = Shop']);
  file('shop/v1/version.pulse', ['status = current']);
  file('shop/v1/get-item.http', ['# Get one item', 'GET {{base}}/items/42', '', '> status == 200']);
  file('shop/v1/list-items.http', ['# List the items', 'GET {{base}}/items']);
  file('misc/ping.http', ['# Ping', 'GET {{base}}/ping']);
  git(root, env.user, 'init', '-q', '-b', 'main');
  git(root, env.user, 'add', '-A');
  git(root, env.user, 'commit', '-q', '-m', 'The requests');
  const repoId = (await env.engine.mount(root)).repo.id;
  // The cards of the room write files (a collection, a version): the repo allows changes (the dev server
  // gives the consent with no dialog).
  await env.engine.grant(repoId, 'write');
});

afterAll(async () => {
  await env?.stop();
  server?.closeAllConnections();
  await new Promise<void>((done) => (server ? server.close(() => done()) : done()));
});

/** A page in the pastel theme with Reduce motion and Reduce transparency. */
async function quietPage(
  width = 1440,
  storage: Record<string, string> = {},
): Promise<{ page: Page; problems: string[]; close(): Promise<void> }> {
  const context = await env.browser.newContext({
    viewport: { width, height: 900 },
    colorScheme: 'light',
    reducedMotion: 'reduce',
  });
  const page = await context.newPage();
  await emulate(page, { pastel: true, reduceMotion: true, reduceTransparency: true });
  const problems = await openPage(env, page, 'pastel', storage);
  return { page, problems, close: () => context.close() };
}

async function openRoom(page: Page): Promise<{ moss: Locator; room: Locator }> {
  const moss = await openMoss(page, 'soul');
  await moss.getByTestId('moss-app').press('Control+Meta+5');
  const room = moss.getByTestId('moss-pulse');
  await room
    .locator('[data-testid="pulse-rail"], [data-testid="pulse-rail-open"]')
    .first()
    .waitFor();
  return { moss, room };
}

/** Whether a part has the focus. */
function focused(part: Locator): Promise<boolean> {
  return part.evaluate((el) => el === document.activeElement);
}

/** Press Tab until the part has the focus (Shift+Tab with `back`). */
async function tabTo(page: Page, part: Locator, back = false): Promise<void> {
  for (let i = 0; i < 80; i++) {
    if (await focused(part)) return;
    await page.keyboard.press(back ? 'Shift+Tab' : 'Tab');
  }
  throw new Error(`Tab did not reach ${part}`);
}

/** The control with the focus shows a ring: an outline or a shadow, only while it has the focus. */
async function ringOn(part: Locator): Promise<void> {
  const ring = await part.evaluate((el) => {
    const cs = getComputedStyle(el);
    return {
      visible: el.matches(':focus-visible'),
      outline: cs.outlineStyle !== 'none' && Number.parseFloat(cs.outlineWidth) > 0,
      shadow: cs.boxShadow !== 'none',
    };
  });
  expect(ring.visible).toBe(true);
  expect(ring.outline || ring.shadow).toBe(true);
}

/** With Reduce transparency the glass is solid; with Reduce motion it only fades, for 0.2 s at most. */
async function quietGlass(part: Locator): Promise<void> {
  const seen = await part.evaluate((el) => {
    const cs = getComputedStyle(el);
    const alpha = (() => {
      const c = document.createElement('canvas').getContext('2d') as CanvasRenderingContext2D;
      c.fillStyle = cs.backgroundColor;
      c.fillRect(0, 0, 1, 1);
      return c.getImageData(0, 0, 1, 1).data[3];
    })();
    const motion = el.getAnimations({ subtree: true }).map((a) => {
      const effect = a.effect as KeyframeEffect;
      const values = effect.getKeyframes().map((k) => k.transform);
      return {
        ms: Number(effect.getComputedTiming().duration),
        moves: new Set(values.filter((v) => v !== undefined)).size > 1,
      };
    });
    return { blur: cs.backdropFilter, alpha, motion };
  });
  expect(seen.blur).toBe('none');
  expect(seen.alpha).toBe(255);
  for (const m of seen.motion) {
    expect(m.moves).toBe(false);
    expect(m.ms).toBeLessThanOrEqual(200);
  }
}

/** Tab stays in a dialog: ten presses never leave it. */
async function tabStaysIn(page: Page, dialog: Locator): Promise<void> {
  for (let i = 0; i < 10; i++) {
    await page.keyboard.press('Tab');
    expect(await dialog.evaluate((el) => el.contains(document.activeElement))).toBe(true);
  }
}

describe('Pulse with the keyboard only (pastel, Reduce motion, Reduce transparency)', () => {
  it('opens and closes the cards and the sheets of the rail, and gives the focus back', async () => {
    const { page, problems, close } = await quietPage();
    const { room } = await openRoom(page);
    // The settings reach the page of Moss.
    expect(
      await room.evaluate(() => ({
        theme: document.documentElement.dataset.theme,
        motion: matchMedia('(prefers-reduced-motion: reduce)').matches,
        glass: matchMedia('(prefers-reduced-transparency: reduce)').matches,
      })),
    ).toEqual({ theme: 'pastel', motion: true, glass: true });
    await room.getByTestId('pulse-rail').locator('.pr-cap').first().click();

    // The collection: ↩ opens it, and its + makes a new version.
    const coll = room.getByTestId('pulse-coll-Shop');
    await tabTo(page, coll);
    await ringOn(coll);
    await page.keyboard.press('Enter');
    await room.getByTestId('pulse-station-get-item.http').waitFor();
    const plus = room.getByTestId('pulse-newver-Shop');
    await tabTo(page, plus);
    await ringOn(plus);
    await page.keyboard.press('Enter');
    const ver = room.getByTestId('pulse-newver-card');
    await ver.waitFor();
    expect(await focused(ver.getByTestId('pulse-newver-name'))).toBe(true);
    await still(ver);
    await quietGlass(ver);
    await tabStaysIn(page, ver);
    // ↩ on Cancel cancels: no v2.
    const cancel = ver.getByRole('button', { name: 'Cancel' });
    await tabTo(page, cancel);
    await ringOn(cancel);
    await page.keyboard.press('Enter');
    await ver.waitFor({ state: 'detached' });
    expect(await room.getByTestId('pulse-ver-Shop-v2').count()).toBe(0);
    expect(await focused(plus)).toBe(true);

    // New collection: Esc closes the card and the focus goes back to its button.
    const make = room.getByTestId('pulse-newcoll');
    await tabTo(page, make, true);
    await ringOn(make);
    await page.keyboard.press('Enter');
    const card = room.getByTestId('pulse-newcoll-card');
    await card.waitFor();
    expect(await focused(card.getByTestId('pulse-newcoll-name'))).toBe(true);
    await still(card);
    await quietGlass(card);
    await shot(page, 'keys-new-collection');
    await page.keyboard.press('Escape');
    await card.waitFor({ state: 'detached' });
    expect(await focused(make)).toBe(true);

    // The cURL sheet: the field takes the focus; Esc gives it back to "Paste a cURL".
    const paste = room.getByTestId('pulse-paste-curl');
    await tabTo(page, paste);
    await ringOn(paste);
    await page.keyboard.press('Enter');
    const curl = room.getByTestId('pulse-curl');
    await curl.waitFor();
    await expect.poll(() => focused(room.getByTestId('pulse-curl-input'))).toBe(true);
    await still(curl);
    await quietGlass(curl);
    await page.keyboard.press('Escape');
    await curl.waitFor({ state: 'detached' });
    expect(await focused(paste)).toBe(true);

    // Places: Accept of a place found in the code opens its sheet; Esc closes it.
    const places = room.getByTestId('pulse-places').first();
    await tabTo(page, places);
    await page.keyboard.press('Enter');
    const accept = room
      .getByTestId('pulse-found-row')
      .filter({ hasText: 'https://staging.api.keysdemo.dev' })
      .getByTestId('pulse-found-accept');
    await accept.waitFor({ timeout: 30_000 });
    await tabTo(page, accept);
    await ringOn(accept);
    await page.keyboard.press('Enter');
    const sheet = room.getByTestId('pulse-accept');
    await sheet.waitFor();
    expect(await focused(sheet.getByTestId('pulse-accept-ok'))).toBe(true);
    // The page scrolled down to the place; the sheet shows over the room, all of it in the window.
    expect(
      await sheet.evaluate((el) => {
        const r = el.getBoundingClientRect();
        return r.top >= 0 && r.bottom <= innerHeight;
      }),
    ).toBe(true);
    await still(sheet);
    await quietGlass(sheet);
    await page.keyboard.press('Escape');
    await sheet.waitFor({ state: 'detached' });
    expect(await focused(accept)).toBe(true);

    await noProblems(page, problems);
    await close();
  });

  it('sends a request and moves in the tabs of its answer and of the studio with the arrows', async () => {
    const { page, problems, close } = await quietPage();
    const { room } = await openRoom(page);
    await room.getByTestId('pulse-rail').locator('.pr-cap').first().click();
    const coll = room.getByTestId('pulse-coll-Shop');
    await tabTo(page, coll);
    await page.keyboard.press('Enter');
    const station = room.getByTestId('pulse-station-get-item.http');
    await tabTo(page, station);
    await ringOn(station);
    await page.keyboard.press('Enter');
    const open = room.getByTestId('pulse-open-request');
    await tabTo(page, open);
    await page.keyboard.press('Enter');
    const req = room.getByTestId('pulse-request');
    await req.waitFor();
    const send = req.getByTestId('pulse-send');
    await tabTo(page, send);
    await ringOn(send);
    await page.keyboard.press('Enter');
    await req
      .getByTestId('pulse-answer')
      .locator('[data-testid="pulse-status"][data-status="200"]')
      .waitFor({ timeout: 30_000 });

    // The views of the answer: one stop of Tab, then the arrows.
    const tree = req.getByTestId('pulse-view-tree');
    await tabTo(page, tree);
    await ringOn(tree);
    expect(
      await req
        .getByTestId('pulse-view')
        .locator('[role="tab"]')
        .evaluateAll((tabs) => tabs.filter((t) => t.getAttribute('tabindex') === '0').length),
    ).toBe(1);
    await page.keyboard.press('ArrowRight');
    const table = req.getByTestId('pulse-view-table');
    expect(await table.getAttribute('aria-selected')).toBe('true');
    expect(await focused(table)).toBe(true);
    await page.keyboard.press('ArrowLeft');
    expect(await tree.getAttribute('aria-selected')).toBe('true');
    await page.keyboard.press('End');
    expect(await focused(req.getByTestId('pulse-view').locator('[role="tab"]').last())).toBe(true);
    await page.keyboard.press('Home');
    expect(await focused(tree)).toBe(true);

    // The studio: ← → between Pre-request and Post-response; Esc closes it.
    const chip = req.getByTestId('pulse-chip-scripts');
    await tabTo(page, chip, true);
    await ringOn(chip);
    await page.keyboard.press('Enter');
    const studio = room.getByTestId('pulse-studio');
    await studio.waitFor();
    await still(studio);
    await quietGlass(studio);
    const pre = studio.getByTestId('pulse-studio-pre');
    const post = studio.getByTestId('pulse-studio-post');
    const front = (await pre.getAttribute('aria-selected')) === 'true' ? pre : post;
    await tabTo(page, front);
    await ringOn(front);
    await page.keyboard.press('ArrowRight');
    const other = front === pre ? post : pre;
    expect(await other.getAttribute('aria-selected')).toBe('true');
    expect(await focused(other)).toBe(true);
    await shot(page, 'keys-studio');
    await page.keyboard.press('Escape');
    await studio.waitFor({ state: 'detached' });
    expect(await focused(chip)).toBe(true);

    await noProblems(page, problems);
    await close();
  });
});

describe('Pulse in a narrow window', () => {
  const LAYOUTS = [
    { request: 'pr-capsule', set: 'ps-relay' },
    { request: 'pr-dialogue', set: 'ps-relay' },
    { request: 'pr-sentence', set: 'ps-list' },
  ];
  for (const layout of LAYOUTS)
    it(`scrolls nothing sideways at 640 px: ${layout.set} and ${layout.request}`, async () => {
      const { page, problems, close } = await quietPage(640, {
        'rumi.moss.pulse.layout': JSON.stringify({ ...layout, tries: 'pt-dialogue' }),
      });
      const { moss, room } = await openRoom(page);
      expect(await room.evaluate((el) => el.getBoundingClientRect().width)).toBeLessThanOrEqual(
        640,
      );
      // Each part that scrolls sideways.
      const sideways = () =>
        room.evaluate((el) =>
          [el, ...el.querySelectorAll('*')]
            .filter((e) => {
              const cs = getComputedStyle(e);
              return (
                (cs.overflowX === 'auto' || cs.overflowX === 'scroll' || e === el) &&
                e.scrollWidth > e.clientWidth + 1 &&
                // Code keeps its lines; a strip of tabs scrolls, and ← → bring each tab into view.
                !e.closest('pre, .cm-editor, .pr-code, [role="tablist"]')
              );
            })
            .map((e) => {
              const right = e.getBoundingClientRect().left + e.clientWidth;
              const out = [...e.querySelectorAll('*')].find(
                (c) => c.getBoundingClientRect().right > right + 1,
              );
              return `${e.className} > ${out ? `${out.tagName}.${out.className} “${out.textContent?.slice(0, 40)}”` : '?'}`;
            }),
        );
      // 640 px: the collections rail folds. Its button shows it as a sheet that takes the focus;
      // Esc closes it and gives the focus back to the button.
      const railButton = room.getByTestId('pulse-rail-open');
      expect(await room.getByTestId('pulse-rail').count()).toBe(0);
      await railButton.click();
      const railSheet = room.getByTestId('pulse-rail-sheet');
      await railSheet.waitFor();
      await expect
        .poll(() => railSheet.evaluate((el) => el.contains(document.activeElement)))
        .toBe(true);
      await page.keyboard.press('Escape');
      await railSheet.waitFor({ state: 'detached' });
      expect(await focused(railButton)).toBe(true);
      await (await railOf(room)).getByTestId('pulse-coll-Shop').click();
      // A pick in the sheet closes it.
      await railSheet.waitFor({ state: 'detached' });
      const station =
        layout.set === 'ps-list'
          ? room.getByTestId('pulse-verse-get-item.http')
          : room.getByTestId('pulse-station-get-item.http');
      await station.waitFor();
      await still(room);
      expect(await sideways()).toEqual([]);
      await shot(page, `keys-640-${layout.set}`);
      await station.click();
      await room.getByTestId('pulse-open-request').click();
      const req = room.getByTestId('pulse-request');
      await req.getByTestId('pulse-send').click();
      // The answer: its status, or the sentence of the answer (Sentence).
      await req
        .locator('[data-testid="pulse-status"][data-status="200"], [data-testid="pulse-reply"]')
        .first()
        .waitFor({ timeout: 30_000 });
      await still(room);
      expect(await sideways()).toEqual([]);
      await shot(page, `keys-640-${layout.request}`);
      // The page of Moss is the whole page now (it was a frame before): its root does not scroll sideways.
      expect(await moss.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
      await noProblems(page, problems);
      await close();
    });
});
