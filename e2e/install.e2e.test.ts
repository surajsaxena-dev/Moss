/**
 * End to end: the install of Moss from the Files app of Rumi, and its place
 * in the desktop.
 *
 * - The installer opens in Files as an install view: the checks, the
 *   publisher key and the seven capability groups. Install, then Open.
 * - The Halo shows the page of Moss: its groups and its publisher key.
 * - A web page that Moss opens needs your click first.
 * - The menu of the Dock icon removes Moss: its window closes.
 * - No CSP violation and no console error.
 */
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import {
  mossFrame,
  noProblems,
  openDesktop,
  type Rumi,
  shot,
  startRumi,
  windowSettled,
} from './harness.ts';

/** The version of the package that the test installs: the version of Moss. */
const VERSION = (
  JSON.parse(readFileSync(fileURLToPath(new URL('../rumi.app.json', import.meta.url)), 'utf8')) as {
    version: string;
  }
).version;

let rumi: Rumi;

beforeAll(async () => {
  rumi = await startRumi({ name: 'install', install: false });
  const repo = join(rumi.base, 'tools');
  mkdirSync(repo, { recursive: true });
  writeFileSync(join(repo, 'README.md'), '# Tools\n');
  copyFileSync(inject('mossPackage'), join(repo, `Moss-${VERSION}.rumiapp`));
  await rumi.cli.call('repo.mount', { path: repo });
});

afterAll(async () => {
  await rumi?.stop();
});

describe('the install of Moss', () => {
  it('installs from Files, shows in the Halo, asks before a web page, and goes away', async () => {
    const context = await rumi.browser.newContext({
      viewport: { width: 1440, height: 900 },
      deviceScaleFactor: 2,
    });
    const page = await context.newPage();
    const problems = await openDesktop(rumi, page);

    // The installer in Files: the checks and what Moss asks for.
    await page.getByTestId('repo-tools').click({ force: true });
    await page.getByTestId('repo-view').waitFor();
    await page
      .getByTestId('repo-view')
      .getByRole('button', { name: `File Moss-${VERSION}.rumiapp`, exact: true })
      .press('Enter');
    const view = page.getByTestId('install-view');
    await view.getByText('Signed').waitFor();
    for (const group of [
      'Read repos',
      'Change files',
      'Run code',
      'Language servers',
      'Ask for consents',
      'Open, get and make projects',
      'Send web requests',
    ])
      await view.getByText(group).waitFor();
    await shot(page, 'install-view');
    await page.getByTestId('install-app').click();
    await page.getByTestId('install-open').waitFor({ timeout: 30_000 });
    await page.getByTestId('install-open').click();

    // Moss opens in its window, on its own origin, and connects: its start screen shows.
    await page.getByTestId('appframe-frame-moss').waitFor();
    await windowSettled(page);
    const moss = mossFrame(page);
    await moss.getByTestId('moss-start').waitFor({ timeout: 30_000 });
    await shot(page, 'install-moss-start');

    // The Halo: the page of the window in front is the page of Moss.
    await page.getByTestId('halo-state').hover();
    const halo = page.getByTestId('halo-activity');
    await halo.getByText(`Moss ${VERSION}`).waitFor();
    await halo.getByText('Run code').waitFor();
    await shot(page, 'install-halo');
    // The panel of the Halo closes when the pointer goes from it into Moss. (Moss tells the
    // desktop: the desktop does not always see the pointer go into a frame.) First the panel
    // ends its motion: while it grows, a part of it does not catch the pointer yet, and the
    // pointer would go into Moss too early (Moss then tells the desktop once a second only).
    await expect.poll(() => page.getByTestId('halo').getAttribute('data-phase')).toBe('open');
    await page.getByTestId('halo').evaluate((root) =>
      Promise.all(
        document
          .getAnimations()
          .filter((a) => {
            const target = (a.effect as KeyframeEffect | null)?.target;
            const endless = a.effect?.getTiming().iterations === Number.POSITIVE_INFINITY;
            return !endless && target instanceof Element && root.contains(target);
          })
          .map((a) => a.finished.catch(() => undefined)),
      ),
    );
    const panel = await halo.boundingBox();
    if (!panel) throw new Error('The Halo has no panel.');
    await page.mouse.move(panel.x + panel.width / 2, panel.y + panel.height / 2);
    await page.mouse.move(panel.x + panel.width / 2, panel.y + panel.height + 160, { steps: 5 });
    await expect
      .poll(() => page.getByTestId('halo').getAttribute('data-phase'), { timeout: 5000 })
      .toBe('closed');

    // An empty part of the top bar of Moss moves its window, as a title bar does.
    const frameEl = page.getByTestId('appframe-frame-moss');
    const before = await frameEl.boundingBox();
    const head = await moss.locator('.tw-home-grip').boundingBox();
    if (!before || !head) throw new Error('The window of Moss has no box.');
    const x = head.x + head.width / 2;
    const y = head.y + 14;
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x + 60, y + 40, { steps: 6 });
    await page.mouse.up();
    await expect
      .poll(async () => {
        const box = await frameEl.boundingBox();
        return box ? [Math.round(box.x - before.x), Math.round(box.y - before.y)] : null;
      })
      .toEqual([60, 40]);
    await page.mouse.move(720, 600);

    // A web page that Moss opens: the desktop asks first, and Cancel opens nothing.
    const desktop = new URL(page.url()).origin;
    const frame = page.frames().find((f) => f.url().includes('moss.localhost'));
    await frame?.evaluate(
      (to) =>
        window.parent.postMessage(
          { rumi: 'rumi.app/1', type: 'open-url', url: 'https://github.com/surajsaxena123/Moss' },
          to,
        ),
      desktop,
    );
    await page.getByTestId('appframe-link-cancel').waitFor();
    await page.getByText('github.com', { exact: true }).waitFor();
    await shot(page, 'install-link');
    const pages = context.pages().length;
    await page.getByTestId('appframe-link-cancel').click();
    await page.getByTestId('appframe-link-cancel').waitFor({ state: 'detached' });
    expect(context.pages().length).toBe(pages);

    // The menu of the Dock icon removes Moss; its window closes.
    await page.getByTestId('dock-app-moss').click({ button: 'right' });
    await page.getByTestId('dock-remove-moss').waitFor();
    await shot(page, 'install-dock-menu');
    await page.getByTestId('dock-remove-moss').click();
    await page.getByTestId('appframe-frame-moss').waitFor({ state: 'detached', timeout: 15_000 });
    await page.getByTestId('dock-app-moss').waitFor({ state: 'detached' });
    const { apps } = await rumi.cli.call<{ apps: unknown[] }>('apps.list');
    expect(apps).toEqual([]);

    await noProblems(page, problems);
    await context.close();
  });
});
