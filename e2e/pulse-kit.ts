/**
 * Helpers of the end to end tests of Pulse: open a page, open a file, wait
 * for motion, read each frame and the storage of Moss, and check that a
 * secret value shows nowhere.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Frame, Locator, Page } from 'playwright-core';
import { expect } from 'vitest';
import { type Dialog, type Env, openPage } from './harness.ts';

/** Open a file with Go to File. */
export async function goToFile(moss: Locator, name: string): Promise<void> {
  await moss.getByTestId('moss-app').press('Meta+p');
  await moss.getByTestId('code-palette-input').fill(name);
  await moss
    .getByTestId('code-palette')
    .getByText(name.split('/').pop() as string)
    .first()
    .waitFor();
  await moss.getByTestId('code-palette-input').press('Enter');
}

export async function newPage(
  env: Env,
): Promise<{ page: Page; problems: string[]; close(): Promise<void> }> {
  const context = await env.browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await context.newPage();
  const problems = await openPage(env, page);
  return { page, problems, close: () => context.close() };
}

/** Wait until the motion of a part ends (each animation of it is done). */
export async function still(part: Locator): Promise<void> {
  await expect
    .poll(
      () =>
        part.evaluate((el) =>
          el.getAnimations({ subtree: true }).every((a) => a.playState === 'finished'),
        ),
      { timeout: 10_000 },
    )
    .toBe(true);
}

/** The page of Moss: its main frame. */
export function mossPage(page: Page): Frame {
  return page.mainFrame();
}

/**
 * All the text of a frame: its DOM with its attributes, the DOM in each
 * shadow root (the editor of Moss is in one), and the values of its fields.
 */
export function deepText(frame: Frame): Promise<string> {
  return frame.evaluate(() => {
    const out: string[] = [];
    const walk = (root: Document | ShadowRoot) => {
      out.push(root instanceof Document ? root.documentElement.outerHTML : root.innerHTML);
      for (const el of root.querySelectorAll('*')) {
        if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) out.push(el.value);
        if (el.shadowRoot) walk(el.shadowRoot);
      }
    };
    walk(document);
    return out.join('\n');
  });
}

/** The answers that Pulse keeps (IndexedDB) and the local storage of Moss, as text. */
export function mossStorage(frame: Frame): Promise<string> {
  return frame.evaluate(
    () =>
      new Promise<string>((done, fail) => {
        const open = indexedDB.open('moss-pulse');
        open.onerror = () => fail(open.error);
        open.onsuccess = () => {
          const all = open.result
            .transaction('answers', 'readonly')
            .objectStore('answers')
            .getAll();
          all.onerror = () => fail(all.error);
          all.onsuccess = () => {
            open.result.close();
            done(`${JSON.stringify(all.result)}\n${JSON.stringify({ ...localStorage })}`);
          };
        };
      }),
  );
}

/**
 * The secret value is in no frame of the page (Moss and each other frame),
 * and not in the storage of Moss. The masked text (`masked`: the test
 * server put the value in its answer) is in the kept answers, and on the
 * screen when an answer with it shows (`shown`).
 */
export async function noSecret(
  page: Page,
  secret: string,
  masked: string,
  shown: boolean,
): Promise<void> {
  const app = await deepText(mossPage(page));
  expect(app).toContain('data-testid="moss-app"');
  if (shown) expect(app).toContain(masked);
  expect(app).not.toContain(secret);
  for (const frame of page.frames())
    if (!frame.isDetached()) expect(await deepText(frame)).not.toContain(secret);
  const kept = await mossStorage(mossPage(page));
  expect(kept).toContain(masked);
  expect(kept).not.toContain(secret);
}

/** The files under a folder that have a text in them. */
export function filesWith(dir: string, text: string): string[] {
  const out: string[] = [];
  for (const e of readdirSync(dir, { withFileTypes: true, recursive: true })) {
    if (!e.isFile()) continue;
    const path = join(e.parentPath, e.name);
    if (readFileSync(path).includes(text)) out.push(path);
  }
  return out;
}

/**
 * The dialogs of Enigma with a title, oldest first. Enigma has no audit log of its calls: the dev server
 * keeps the dialogs that it asked (each one names a host or a secret by name, never a value), and a
 * test reads them to see which consent was asked for.
 */
export async function dialogsOf(env: Env, title: string): Promise<Dialog[]> {
  return (await env.dialogs()).filter((d) => d.title === title);
}

/** The collections rail of the room. A narrow window folds it: its button shows it as a sheet first. */
export async function railOf(room: Locator): Promise<Locator> {
  const open = room.getByTestId('pulse-rail-open');
  const rail = room.getByTestId('pulse-rail');
  await room
    .locator('[data-testid="pulse-rail"], [data-testid="pulse-rail-open"]')
    .first()
    .waitFor();
  if ((await open.isVisible()) && (await open.getAttribute('aria-expanded')) !== 'true')
    await open.click();
  await rail.waitFor();
  return rail;
}

/** Close the sheet of the rail, in a narrow window where it is open. */
export async function closeRail(room: Locator): Promise<void> {
  const open = room.getByTestId('pulse-rail-open');
  if ((await open.isVisible()) && (await open.getAttribute('aria-expanded')) === 'true') {
    // The dim layer covers the room while the sheet is open: Esc closes it, as a person does.
    await room.page().keyboard.press('Escape');
    await room.getByTestId('pulse-rail-sheet').waitFor({ state: 'detached' });
  }
}

/** Pick a set, a version or a collection in the rail. In a narrow window the pick also closes the sheet. */
export async function pickInRail(room: Locator, testId: string): Promise<void> {
  await (await railOf(room)).getByTestId(testId).click();
  await room.getByTestId('pulse-rail-sheet').waitFor({ state: 'detached' });
}

/**
 * An item of the rail, in a rail that shows. A narrow window can close the sheet of the rail after a
 * change of the set, so this opens it again until the item is there.
 */
export async function inRail(room: Locator, testId: string, timeout = 30_000): Promise<Locator> {
  const end = Date.now() + timeout;
  for (;;) {
    const item = (await railOf(room)).getByTestId(testId);
    try {
      await item.waitFor({ timeout: 1500 });
      await room.page().waitForTimeout(300);
      if (await item.isVisible()) return item;
    } catch {
      // Not there yet, or the sheet closed: look again.
    }
    if (Date.now() > end) throw new Error(`The rail has no ${testId}.`);
  }
}
