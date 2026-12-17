/**
 * End to end: the Git sheet on the dev server of Enigma, on a real git repo
 * with a local remote.
 *
 * - The branch chip in the status bar shows the state of the repo and opens the
 *   sheet. Stage all, a message and ⌘↩ make a commit, and a new bead is in the graph.
 * - Terminals are off: Push waits, and the bar offers the consent. Then Push
 *   sends the commit to the remote.
 * - The branch menu makes a branch and switches to another one.
 * - A branch is dragged onto another branch: the card tells what comes in,
 *   and Merge makes a merge commit. A branch that conflicts opens the
 *   conflicts view; "Keep both" and Finish end it.
 * - The three looks of the graph, the narrow layout, and a repo that is read only.
 * - No CSP violation and no console error.
 */
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Locator, Page } from 'playwright-core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type Env, git, noProblems, openMoss, openPage, shot, startEnv } from './harness.ts';

let env: Env;
let root: string;
let remote: string;
let repoId: string;

const g = (...args: string[]) => git(root, env.user, ...args);
const money = (line: string) =>
  ['export const CURRENCY = "USD";', '// Every amount is a whole number of cents.', line, ''].join(
    '\n',
  );

beforeAll(async () => {
  env = await startEnv({ name: 'git' });
  root = join(env.base, 'gitshop');
  remote = join(env.base, 'gitshop-remote.git');
  mkdirSync(join(root, 'src'), { recursive: true });
  writeFileSync(
    join(env.user, '.gitconfig'),
    '[user]\n\tname = Ada Fixture\n\temail = ada@example.com\n',
  );
  git(env.base, env.user, 'init', '-q', '--bare', '-b', 'main', remote);
  g('init', '-q', '-b', 'main');
  writeFileSync(join(root, 'README.md'), '# Shop\n\nThe shop of the test.\n');
  writeFileSync(join(root, 'src', 'cart.ts'), 'export const cart = [];\n');
  writeFileSync(join(root, 'src', 'money.ts'), money('export const total = (a: number) => a;'));
  g('add', '-A');
  g('commit', '-q', '-m', 'Start the shop');
  writeFileSync(
    join(root, 'src', 'money.ts'),
    money('export const total = (a: number) => Math.round(a);'),
  );
  g('commit', '-qam', 'Add currency formatting');
  // A branch with two commits that do not conflict with main.
  g('switch', '-q', '-c', 'feature/checkout');
  writeFileSync(join(root, 'src', 'checkout.ts'), 'export const checkout = () => "page";\n');
  g('add', '-A');
  g('commit', '-q', '-m', 'Add the checkout page');
  writeFileSync(join(root, 'src', 'checkout.ts'), 'export const checkout = () => "page+ship";\n');
  g('commit', '-qam', 'Add the cost of shipping');
  // A branch that changes the same line of money.ts as main will.
  g('switch', '-q', 'main');
  g('switch', '-q', '-c', 'fix/rounding');
  writeFileSync(
    join(root, 'src', 'money.ts'),
    money('export const total = (a: number) => Math.floor(a);'),
  );
  g('commit', '-qam', 'Round down to whole cents');
  g('switch', '-q', 'main');
  writeFileSync(
    join(root, 'src', 'money.ts'),
    money('export const total = (a: number) => Math.ceil(a);'),
  );
  g('commit', '-qam', 'Round up to whole cents');
  g('remote', 'add', 'origin', remote);
  g('push', '-q', '-u', 'origin', 'main');
  g('push', '-q', 'origin', 'feature/checkout');
  // Changes that are not committed: one file changed, one file new.
  writeFileSync(join(root, 'README.md'), '# Shop\n\nThe shop of the test.\n\nRun it with npm.\n');
  writeFileSync(join(root, 'notes.txt'), 'Ask about the shipping rules.\n');
  repoId = (await env.engine.mount(root)).repo.id;
  await env.engine.call('repo.allow', { repoId, scope: 'write' });
});

afterAll(async () => {
  await env?.stop();
});

async function newPage(
  width = 1440,
  theme: 'midnight' | 'pastel' = 'midnight',
): Promise<{ page: Page; moss: Locator; problems: string[]; close(): Promise<void> }> {
  const context = await env.browser.newContext({ viewport: { width, height: 900 } });
  const page = await context.newPage();
  const problems = await openPage(env, page, theme, {
    'rumi.moss.look.soul': 'constellation',
  });
  const moss = await openMoss(page, 'soul');
  return { page, moss, problems, close: () => context.close() };
}

/**
 * Wait until the motion on the page has ended: a place that moves has no place to drag to. A screen that
 * draws slowly (the headless Chrome here) takes a long time for a short motion.
 */
async function still(at: Locator): Promise<void> {
  await at.evaluate(async () => {
    const running = () =>
      document
        .getAnimations()
        .filter(
          (a) =>
            a.playState !== 'finished' && a.effect?.getComputedTiming().iterations !== Infinity,
        );
    const start = performance.now();
    while (running().length > 0 && performance.now() - start < 15_000)
      await new Promise((done) => requestAnimationFrame(done));
  });
}

/** Drag a ref chip onto a place, with the pointer in small steps as a hand does. */
async function drag(page: Page, from: Locator, to: Locator): Promise<void> {
  await from.scrollIntoViewIfNeeded();
  await still(from);
  const a = await from.boundingBox();
  const b = await to.boundingBox();
  if (!a || !b) throw new Error('A place to drag from or to is not on the screen.');
  const ax = a.x + a.width / 2;
  const ay = a.y + a.height / 2;
  await page.mouse.move(ax, ay);
  await page.mouse.down();
  await page.mouse.move(ax + 14, ay + 10, { steps: 4 });
  await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2, { steps: 14 });
  await page.waitForTimeout(150);
  await page.mouse.up();
}

/** Wait until an element has a text, or a value, or an attribute (the matchers of Playwright are not in Vitest). */
const POLL = { timeout: 20_000, interval: 100 };
const hasText = (l: Locator, want: string | RegExp) =>
  expect
    .poll(async () => (await l.textContent()) ?? '', POLL)
    .toMatch(
      typeof want === 'string' ? new RegExp(want.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')) : want,
    );
const hasExact = (l: Locator, want: string) =>
  expect.poll(async () => ((await l.textContent()) ?? '').trim(), POLL).toBe(want);
const hasAttr = (l: Locator, name: string, want: string | RegExp) =>
  expect
    .poll(async () => (await l.getAttribute(name)) ?? '', POLL)
    .toMatch(
      typeof want === 'string'
        ? new RegExp(`^${want.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`)
        : want,
    );
const lacksAttr = (l: Locator, name: string, value: string) =>
  expect.poll(() => l.getAttribute(name), POLL).not.toBe(value);
const canClick = (l: Locator, yes: boolean) => expect.poll(() => l.isEnabled(), POLL).toBe(yes);
const isChecked = (l: Locator) => expect.poll(() => l.isChecked(), POLL).toBe(true);
const hasCount = (l: Locator, n: number) => expect.poll(() => l.count(), POLL).toBe(n);
const hasValue = (l: Locator, v: string) => expect.poll(() => l.inputValue(), POLL).toBe(v);

const sheet = (moss: Locator) => moss.getByTestId('git-sheet');

describe('the Git sheet', () => {
  it('shows the branch in the status bar, opens the sheet, stages all and commits', async () => {
    const { page, moss, problems, close } = await newPage();
    const chip = moss.getByTestId('git-chip');
    await chip.waitFor({ timeout: 30_000 });
    // The branch, and two changed files: the README (changed) and notes.txt (new).
    await hasText(chip, 'main');
    await hasAttr(chip, 'data-state', 'dirty');
    await hasExact(chip.locator('.rgit-gdot'), '2');
    await shot(page, 'git-1-chip');

    await chip.click();
    await sheet(moss).waitFor();
    await hasAttr(chip, 'aria-expanded', 'true');
    await hasText(moss.getByTestId('git-pill'), 'main');
    await hasExact(moss.getByTestId('git-count'), '2');
    // The graph: five commits, with the chips of the branches.
    await moss.getByTestId('git-graph').waitFor();
    await hasText(moss.getByTestId('git-meta'), 'commits');
    await moss.getByTestId('git-graph').getByText('Add the cost of shipping').waitFor();
    await moss.locator('[data-git-ref="feature/checkout"]').first().waitFor();
    await moss.locator('[data-git-ref="fix/rounding"]').first().waitFor();
    await shot(page, 'git-2-sheet');

    // The commit waits: nothing is staged and there is no message.
    await canClick(moss.getByTestId('git-commit'), false);
    await moss.getByTestId('git-stage-all').click();
    await isChecked(moss.getByTestId('git-stage-README.md'));
    await isChecked(moss.getByTestId('git-stage-notes.txt'));
    await canClick(moss.getByTestId('git-commit'), false);
    await hasText(moss.getByTestId('git-why'), 'Write a message');
    await moss.getByTestId('git-message').fill('Add the notes and the run steps');
    await canClick(moss.getByTestId('git-commit'), true);
    // A peek at the diff of a file.
    await moss.getByTestId('git-file-README.md').locator('.rgit-fmain').click();
    await hasText(moss.getByTestId('git-peek'), 'Run it with npm.');
    await shot(page, 'git-3-staged');
    await moss.getByTestId('git-message').press('Meta+Enter');
    await expect
      .poll(() => g('log', '-1', '--format=%s'), { timeout: 20_000 })
      .toBe('Add the notes and the run steps');
    // The new commit is the first row, the clean state is shown, and the chip counts one commit to send.
    await moss.getByTestId('git-graph').getByText('Add the notes and the run steps').waitFor();
    await moss.getByTestId('git-clean').waitFor();
    await hasValue(moss.getByTestId('git-message'), '');
    await hasAttr(chip, 'data-state', 'ahead');
    await hasExact(chip.locator('.rgit-gn.rgit-up'), '1');
    await shot(page, 'git-4-committed');
    await noProblems(page, problems);
    await close();
  });

  it('waits for the consent of terminals, then pushes to the remote', async () => {
    const { page, moss, problems, close } = await newPage();
    await moss.getByTestId('git-chip').click();
    await sheet(moss).waitFor();
    // Terminals are off: Push waits and the bar says why.
    await canClick(moss.getByTestId('git-push'), false);
    await moss.getByTestId('git-bar-shell').waitFor();
    await shot(page, 'git-5-need-terminals');
    // Moss asks first, in its question sheet; then Enigma asks in its dialog (the dev server says yes).
    await moss.getByTestId('git-allow-shell').click();
    await moss.getByTestId('moss-ask').waitFor();
    await moss.getByTestId('ask-allow-shell').click();
    await moss.getByTestId('git-bar-shell').waitFor({ state: 'detached' });
    await canClick(moss.getByTestId('git-push'), true);
    await hasText(moss.getByTestId('git-push'), 'Push');
    await moss.getByTestId('git-push').click();
    await expect
      .poll(
        () => git(env.base, env.user, '--git-dir', remote, 'log', '-1', '--format=%s', 'main'),
        {
          timeout: 30_000,
        },
      )
      .toBe('Add the notes and the run steps');
    await hasAttr(moss.getByTestId('git-chip'), 'data-state', 'clean');
    await hasText(moss.getByTestId('git-status-line'), /Sent 1 commit|In sync/);
    await shot(page, 'git-6-pushed');
    await noProblems(page, problems);
    await close();
  });

  it('shows what Git said, in the sheet, when a pull stops', async () => {
    // Someone else pushes a change of README.md, and the same file has a change here that is not committed.
    const other = join(env.base, 'gitshop-other');
    git(env.base, env.user, 'clone', '-q', remote, other);
    writeFileSync(join(other, 'README.md'), '# Shop\n\nChanged by someone else.\n');
    git(other, env.user, 'commit', '-qam', 'Change the readme');
    git(other, env.user, 'push', '-q', 'origin', 'main');
    const before = readFileSync(join(root, 'README.md'), 'utf8');
    writeFileSync(join(root, 'README.md'), `${before}Not committed.\n`);
    const { page, moss, problems, close } = await newPage();
    await moss.getByTestId('git-chip').click();
    await sheet(moss).waitFor();
    await moss.getByTestId('git-pull').click();
    const bar = moss.getByTestId('git-bar-error');
    await bar.waitFor({ timeout: 30_000 });
    await hasText(bar, 'would be overwritten by merge');
    await hasText(bar.getByTestId('git-output'), 'README.md');
    expect(await bar.innerText()).not.toContain('Read its output');
    await page.waitForTimeout(450);
    await shot(page, 'git-6b-pull-stopped');
    await bar.getByRole('button', { name: 'Dismiss' }).click();
    await hasCount(bar, 0);
    await noProblems(page, problems);
    await close();
    // The repo and its remote go back to how the next tests expect them.
    writeFileSync(join(root, 'README.md'), before);
    git(other, env.user, 'push', '-q', '--force', 'origin', 'HEAD~1:main');
    g('fetch', '-q', 'origin');
  });

  it('makes a branch and switches back, with the branch menu', async () => {
    const { page, moss, problems, close } = await newPage();
    await moss.getByTestId('git-chip').click();
    await sheet(moss).waitFor();
    await moss.getByTestId('git-pill').click();
    const menu = moss.getByTestId('git-branch-menu');
    await menu.waitFor();
    await shot(page, 'git-7-menu');
    // A search narrows the list.
    await menu.getByRole('textbox', { name: 'Find a branch' }).fill('fix');
    await menu.getByTestId('git-branch-fix/rounding').waitFor();
    await hasCount(menu.getByTestId('git-branch-main'), 0);
    await menu.getByRole('textbox', { name: 'Find a branch' }).fill('');
    // The form of a new branch checks the name as you type.
    await moss.getByTestId('git-new-branch').click();
    await moss.getByTestId('git-new-branch-name').fill('two words');
    await canClick(moss.getByTestId('git-new-branch-create'), false);
    await hasText(menu, 'no spaces');
    await moss.getByTestId('git-new-branch-name').fill('main');
    await hasText(menu, 'exists already');
    await moss.getByTestId('git-new-branch-name').fill('feature/notes');
    await shot(page, 'git-8-new-branch');
    await moss.getByTestId('git-new-branch-name').press('Enter');
    await expect.poll(() => g('branch', '--show-current')).toBe('feature/notes');
    await hasText(moss.getByTestId('git-pill'), 'feature/notes');
    await hasText(moss.getByTestId('git-chip'), 'feature/notes');
    // Back to main from the menu.
    await moss.getByTestId('git-pill').click();
    await moss.getByTestId('git-branch-main').click();
    await expect.poll(() => g('branch', '--show-current')).toBe('main');
    await hasText(moss.getByTestId('git-pill'), 'main');
    await noProblems(page, problems);
    await close();
  });

  it('merges by dragging one branch onto another, and shows what comes in first', async () => {
    const { page, moss, problems, close } = await newPage();
    await moss.getByTestId('git-chip').click();
    await sheet(moss).waitFor();
    const chip = moss.locator('[data-git-ref="feature/checkout"]').first();
    await drag(page, chip, moss.getByTestId('git-pill'));
    const card = moss.getByTestId('git-merge-card');
    await card.waitFor();
    await hasAttr(card, 'data-kind', 'merge');
    await hasText(card, 'Bring feature/checkout into main');
    await hasText(moss.getByTestId('git-merge-stats'), '2 commits');
    await hasText(card, 'No conflicts');
    await shot(page, 'git-9-merge-card');
    // Nothing changed yet.
    expect(g('log', '--merges', '--format=%s')).toBe('');
    await moss.getByTestId('git-merge-merge').click();
    await expect
      .poll(() => g('log', '--merges', '--format=%s'), { timeout: 30_000 })
      .toMatch(/Merge branch 'feature\/checkout'/);
    await hasCount(card, 0);
    expect(readFileSync(join(root, 'src', 'checkout.ts'), 'utf8')).toContain('page+ship');
    await hasText(moss.getByTestId('git-status-line'), 'Merged feature/checkout into main');
    await moss.getByTestId('git-undo').waitFor();
    await shot(page, 'git-10-merged');
    await noProblems(page, problems);
    await close();
  });

  it('opens the conflicts view for a merge that conflicts, and finishes it with "Keep both"', async () => {
    const { page, moss, problems, close } = await newPage();
    await moss.getByTestId('git-chip').click();
    await sheet(moss).waitFor();
    const chip = moss.locator('[data-git-ref="fix/rounding"]').first();
    await drag(page, chip, moss.getByTestId('git-pill'));
    const card = moss.getByTestId('git-merge-card');
    await card.waitFor();
    await hasAttr(card, 'data-kind', 'conflict');
    await hasText(card, '1 file will conflict');
    await hasText(card, 'src/money.ts');
    await hasText(moss.getByTestId('git-merge-merge'), 'Start the merge');
    await shot(page, 'git-11-conflict-card');
    await moss.getByTestId('git-merge-merge').click();
    const view = moss.getByTestId('git-conflicts');
    await view.waitFor({ timeout: 30_000 });
    await hasExact(moss.getByTestId('git-conflicts-title'), 'The merge stopped.');
    await canClick(moss.getByTestId('git-finish'), false);
    await moss.getByTestId('git-conflict-file-src/money.ts').waitFor();
    // The chip says that a merge waits with a conflict.
    await hasAttr(moss.getByTestId('git-chip'), 'data-state', 'conflict');
    // The result shows under the block when the pointer is on a button.
    await moss.getByTestId('git-keep-both').hover();
    await hasText(moss.getByTestId('git-block'), 'Math.ceil');
    await hasText(moss.getByTestId('git-block'), 'Math.floor');
    await shot(page, 'git-12-conflicts');
    // Stop asks twice only when you chose something; with no choice it stops at once, and starts again.
    await moss.getByTestId('git-stop').click();
    await view.waitFor({ state: 'detached', timeout: 30_000 });
    // The merge is gone and money.ts is as it was.
    expect(existsSync(join(root, '.git', 'MERGE_HEAD'))).toBe(false);
    expect(g('status', '--porcelain')).not.toMatch(/money\.ts/);
    expect(readFileSync(join(root, 'src', 'money.ts'), 'utf8')).toContain('Math.ceil');
    await drag(
      page,
      moss.locator('[data-git-ref="fix/rounding"]').first(),
      moss.getByTestId('git-pill'),
    );
    await moss.getByTestId('git-merge-merge').click();
    await view.waitFor({ timeout: 30_000 });
    await moss.getByTestId('git-keep-both').click();
    await canClick(moss.getByTestId('git-finish'), true);
    await hasExact(moss.getByTestId('git-conflicts-title'), 'The merge is ready.');
    await shot(page, 'git-13-solved');
    await moss.getByTestId('git-finish').click();
    await view.waitFor({ state: 'detached', timeout: 30_000 });
    const merged = readFileSync(join(root, 'src', 'money.ts'), 'utf8');
    expect(merged).toContain('Math.ceil');
    expect(merged).toContain('Math.floor');
    expect(merged).not.toMatch(/^[<=>]{7}/m);
    expect(existsSync(join(root, '.git', 'MERGE_HEAD'))).toBe(false);
    expect(g('status', '--porcelain')).not.toMatch(/money\.ts/);
    expect(g('log', '-1', '--format=%P').split(' ')).toHaveLength(2);
    await hasAttr(moss.getByTestId('git-chip'), 'data-state', 'ahead');
    await shot(page, 'git-14-after-conflict');
    await noProblems(page, problems);
    await close();
  });

  it('shows the history in the three looks, and keeps your choice', async () => {
    const { page, moss, problems, close } = await newPage();
    await moss.getByTestId('git-chip').click();
    await sheet(moss).waitFor();
    await moss.locator('.rgit-hist.rgit-look-braid').waitFor();
    await shot(page, 'git-15-braid');
    await moss.getByTestId('git-look-tideline').click();
    await moss.locator('.rgit-hist.rgit-look-tide').waitFor();
    await hasText(moss.locator('.rgit-mark').first(), /Today|Yesterday/);
    await shot(page, 'git-16-tideline');
    await moss.getByTestId('git-look-pleats').click();
    await moss.locator('.rgit-hist.rgit-look-pleats').waitFor();
    await shot(page, 'git-17-pleats');
    // The head is on the first row, and a click on a row opens the details with its files.
    const first = moss.locator('.rgit-row .rgit-row-hit').first();
    // The chips of the row take the middle of it: a press on the subject opens the details.
    await first.click({ position: { x: 140, y: 12 } });
    await moss.getByTestId('git-details').waitFor();
    await hasText(moss.getByTestId('git-details'), 'Changed files');
    await shot(page, 'git-18-details');
    await page.keyboard.press('Escape');
    await moss.getByTestId('git-details').waitFor({ state: 'detached' });
    await sheet(moss).waitFor();
    // Esc closes the sheet.
    await page.keyboard.press('Escape');
    await sheet(moss).waitFor({ state: 'detached' });
    // The look stays while Moss runs: the sheet opens again in Pleats.
    await moss.getByTestId('git-chip').click();
    await moss.locator('.rgit-hist.rgit-look-pleats').waitFor();
    await page.keyboard.press('Escape');
    await sheet(moss).waitFor({ state: 'detached' });
    await noProblems(page, problems);
    await close();
  });

  it('chooses the look of the graph in Settings', async () => {
    const { page, moss, problems, close } = await newPage();
    await moss.getByTestId('moss-app').press('Meta+,');
    const row = moss.getByTestId('moss-settings-git-graph');
    await row.waitFor();
    await row.scrollIntoViewIfNeeded();
    await shot(page, 'git-26-settings');
    await moss.getByTestId('moss-settings-git-graph-tideline').click();
    await page.keyboard.press('Escape');
    await moss.getByTestId('moss-settings').waitFor({ state: 'detached' });
    await moss.getByTestId('git-chip').click();
    await moss.locator('.rgit-hist.rgit-look-tide').waitFor();
    await page.keyboard.press('Escape');
    await sheet(moss).waitFor({ state: 'detached' });
    await noProblems(page, problems);
    await close();
  });

  it('commits and pushes in one step with ⇧⌘↩', async () => {
    await env.engine.call('repo.allow', { repoId, scope: 'shell' });
    writeFileSync(join(root, 'notes.txt'), 'Ask about the shipping rules.\nAnd the tax rules.\n');
    const { page, moss, problems, close } = await newPage();
    await moss.getByTestId('git-chip').click();
    await sheet(moss).waitFor();
    await moss.getByTestId('git-stage-all').click();
    await moss.getByTestId('git-message').fill('Note the tax rules');
    await canClick(moss.getByTestId('git-commit-push'), true);
    await shot(page, 'git-21-commit-push');
    await moss.getByTestId('git-message').press('Meta+Shift+Enter');
    await expect
      .poll(
        () => git(env.base, env.user, '--git-dir', remote, 'log', '-1', '--format=%s', 'main'),
        {
          timeout: 40_000,
        },
      )
      .toBe('Note the tax rules');
    // Everything that was waiting went with it: nothing is left to send.
    await hasAttr(moss.getByTestId('git-chip'), 'data-state', 'clean');
    expect(g('rev-parse', 'HEAD')).toBe(
      git(env.base, env.user, '--git-dir', remote, 'rev-parse', 'main'),
    );
    await noProblems(page, problems);
    await close();
  });

  // The guard of Enigma finds a secret by its shape (a key such as `apiKey` with a value like a secret), not
  // by the values of the vault as Rumi's did: the file holds a value of that shape.
  it('stops a commit that has a secret, with the guard above the sheet', async () => {
    writeFileSync(join(root, 'src', 'pay.ts'), "export const apiKey = 'sk-e2e-guard-4d7f2a91';\n");
    const before = g('rev-parse', 'HEAD');
    const { page, moss, problems, close } = await newPage();
    await moss.getByTestId('git-chip').click();
    await sheet(moss).waitFor();
    await moss.getByTestId('git-stage-all').click();
    await isChecked(moss.getByTestId('git-stage-src/pay.ts'));
    await moss.getByTestId('git-message').fill('Add the pay key');
    await moss.getByTestId('git-message').press('Meta+Enter');
    const guard = moss.getByTestId('guard-sheet');
    await guard.waitFor({ timeout: 30_000 });
    // The guard is on top of the sheet: a point in its middle belongs to the guard.
    expect(
      await guard.evaluate((el) => {
        const r = el.getBoundingClientRect();
        const hit = document.elementFromPoint(r.x + r.width / 2, r.y + 24);
        return !!hit && el.contains(hit);
      }),
    ).toBe(true);
    expect(await guard.textContent()).not.toContain('sk-e2e-guard');
    await shot(page, 'git-22-guard');
    await moss.getByTestId('guard-cancel').click();
    await guard.waitFor({ state: 'detached' });
    expect(g('rev-parse', 'HEAD')).toBe(before);
    // The sheet is still there, with the message.
    await hasValue(moss.getByTestId('git-message'), 'Add the pay key');
    await moss.getByTestId('git-unstage-all').click();
    await moss.getByTestId('git-message').fill('');
    unlinkSync(join(root, 'src', 'pay.ts'));
    await moss.getByTestId('git-clean').waitFor();
    await noProblems(page, problems);
    await close();
  });

  it('discards a file after a second press, and amends a commit that is not shared', async () => {
    writeFileSync(join(root, 'README.md'), 'Changed by mistake.\n');
    const { page, moss, problems, close } = await newPage();
    await moss.getByTestId('git-chip').click();
    await sheet(moss).waitFor();
    // The first press asks again: the button turns into "Discard" for three seconds.
    // The tool of a row shows while the row has the pointer or the focus: the focus keeps it, also on a slow screen.
    await moss.getByTestId('git-file-README.md').locator('.rgit-fmain').focus();
    await moss.getByTestId('git-discard-README.md').click();
    await shot(page, 'git-23-discard');
    await moss.getByTestId('git-discard-sure-README.md').click();
    await moss.getByTestId('git-clean').waitFor();
    expect(readFileSync(join(root, 'README.md'), 'utf8')).toContain('Run it with npm.');
    // A new commit, then an amend of it.
    writeFileSync(
      join(root, 'notes.txt'),
      'Ask about the shipping rules.\nAnd the tax rules.\nAnd more.\n',
    );
    await moss.getByTestId('git-stage-all').click();
    await isChecked(moss.getByTestId('git-stage-notes.txt'));
    await moss
      .getByTestId('git-message')
      .fill('Add a note about more rules\n\nThe body tells why.');
    await moss.getByTestId('git-message').press('Meta+Enter');
    await expect.poll(() => g('log', '-1', '--format=%s')).toBe('Add a note about more rules');
    const count = g('rev-list', '--count', 'HEAD');
    writeFileSync(
      join(root, 'notes.txt'),
      'Ask about the shipping rules.\nAnd the tax rules.\nAnd more.\nAnd the returns.\n',
    );
    await moss.getByTestId('git-stage-all').click();
    await isChecked(moss.getByTestId('git-stage-notes.txt'));
    await moss.getByTestId('git-amend').check({ force: true });
    // The message of the last commit comes into the box.
    // The whole message comes into the box, with its body.
    await hasValue(
      moss.getByTestId('git-message'),
      'Add a note about more rules\n\nThe body tells why.',
    );
    await hasText(moss.getByTestId('git-why'), 'replaces your last commit');
    await moss
      .getByTestId('git-message')
      .fill('Add the notes about more rules\n\nThe body tells why.');
    await shot(page, 'git-24-amend');
    await moss.getByTestId('git-message').press('Meta+Enter');
    await expect.poll(() => g('log', '-1', '--format=%s')).toBe('Add the notes about more rules');
    expect(g('log', '-1', '--format=%b')).toBe('The body tells why.');
    expect(g('rev-list', '--count', 'HEAD')).toBe(count);
    expect(g('show', '--stat', '--format=', 'HEAD')).toContain('notes.txt');
    await noProblems(page, problems);
    await close();
  });

  it('knows a head that is not on a branch, and makes a branch there', async () => {
    g('switch', '-q', '--detach', 'HEAD~1');
    const { page, moss, problems, close } = await newPage();
    const chip = moss.getByTestId('git-chip');
    await hasAttr(chip, 'data-state', 'detached');
    await chip.click();
    await sheet(moss).waitFor();
    await moss.getByTestId('git-detached').waitFor();
    await shot(page, 'git-25-detached');
    await moss
      .getByTestId('git-detached')
      .getByRole('button', { name: 'Make a branch here' })
      .click();
    await moss.getByTestId('git-new-branch-name').fill('fix/from-detached');
    await moss.getByTestId('git-new-branch-name').press('Enter');
    await expect.poll(() => g('branch', '--show-current')).toBe('fix/from-detached');
    await moss.getByTestId('git-detached').waitFor({ state: 'detached' });
    // Back to main from the menu.
    await moss.getByTestId('git-pill').click();
    await moss.getByTestId('git-branch-main').click();
    await expect.poll(() => g('branch', '--show-current')).toBe('main');
    await noProblems(page, problems);
    await close();
  });

  it('works from the keyboard: ⌃⌘G, the palette, and a small window', async () => {
    const { page, moss, problems, close } = await newPage(700);
    await moss.getByTestId('moss-app').press('Control+Meta+g');
    await sheet(moss).waitFor();
    await hasAttr(moss.getByTestId('git-layer'), 'class', /rgit-narrow/);
    await shot(page, 'git-19-narrow');
    await page.keyboard.press('Escape');
    await sheet(moss).waitFor({ state: 'detached' });
    // A command of the palette opens the sheet with the branch menu ready.
    await moss.getByTestId('moss-app').press('Meta+Shift+p');
    await moss.getByTestId('code-palette-input').fill('>Git: Switch');
    await moss.getByTestId('code-palette').getByText('Git: Switch to Another Branch…').waitFor();
    await moss.getByTestId('code-palette-input').press('Enter');
    await moss.getByTestId('git-branch-menu').waitFor();
    await page.keyboard.press('Escape');
    await moss.getByTestId('git-branch-menu').waitFor({ state: 'detached' });
    await sheet(moss).waitFor();
    await page.keyboard.press('Escape');
    await sheet(moss).waitFor({ state: 'detached' });
    await noProblems(page, problems);
    await close();
  });

  it('has the branch chip in every look of every IDE', async () => {
    const combos: Array<['soul' | 'atman' | 'zeal', string]> = [
      ['soul', 'threadwork'],
      ['soul', 'tide'],
      ['soul', 'strata'],
      ['soul', 'constellation'],
      ['atman', 'threadwork'],
      ['atman', 'tide'],
      ['atman', 'strata'],
      ['atman', 'constellation'],
      ['zeal', 'threadwork'],
      ['zeal', 'folio'],
    ];
    for (const [room, look] of combos) {
      const context = await env.browser.newContext({ viewport: { width: 1440, height: 900 } });
      const page = await context.newPage();
      const problems = await openPage(env, page, 'midnight', {
        [`rumi.moss.look.${room}`]: look,
      });
      const moss = await openMoss(page, room);
      const chip = moss.getByTestId('git-chip').first();
      await chip.waitFor({ timeout: 30_000 });
      await hasText(chip, 'main');
      await chip.click();
      await sheet(moss).waitFor();
      await shot(page, `git-look-${room}-${look}`);
      await page.keyboard.press('Escape');
      await sheet(moss).waitFor({ state: 'detached' });
      await noProblems(page, problems);
      await context.close();
    }
  }, 400_000);

  it('is read only when changes are not allowed, and the pastel theme looks right', async () => {
    await env.engine.call('repo.revoke', { repoId, scope: 'write' });
    const { page, moss, problems, close } = await newPage(1440, 'pastel');
    const chip = moss.getByTestId('git-chip');
    await hasAttr(chip, 'data-state', 'locked');
    await chip.click();
    await sheet(moss).waitFor();
    await moss.getByTestId('git-bar-write').waitFor();
    await canClick(moss.getByTestId('git-stage-all'), false);
    await canClick(moss.getByTestId('git-message'), false);
    await shot(page, 'git-20-readonly-pastel');
    await moss.getByTestId('git-allow-write').click();
    await moss.getByTestId('moss-ask').waitFor();
    await moss.getByTestId('ask-allow-write').click();
    await moss.getByTestId('git-bar-write').waitFor({ state: 'detached' });
    await lacksAttr(chip, 'data-state', 'locked');
    await noProblems(page, problems);
    await close();
  });
});
