/**
 * End to end: the Git sheet on a repo with no commit yet. The history shows a
 * guide with three steps (choose files, write a message, commit). Each step
 * lights when you do it, and the first commit is the first bead of the graph.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Locator } from 'playwright-core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { git, noProblems, openDesktop, openMoss, type Rumi, shot, startRumi } from './harness.ts';

let rumi: Rumi;
let root: string;

beforeAll(async () => {
  rumi = await startRumi({ name: 'git-empty' });
  root = join(rumi.base, 'fresh');
  mkdirSync(root, { recursive: true });
  writeFileSync(
    join(rumi.user, '.gitconfig'),
    '[user]\n\tname = Ada Fixture\n\temail = ada@example.com\n',
  );
  git(root, rumi.user, 'init', '-q', '-b', 'main');
  writeFileSync(join(root, 'README.md'), '# Fresh\n');
  writeFileSync(join(root, 'index.ts'), 'export const hello = "world";\n');
  const repoId = (await rumi.cli.call<{ repo: { id: string } }>('repo.mount', { path: root })).repo
    .id;
  await rumi.cli.call('repo.allow', { repoId, scope: 'write' });
});

afterAll(async () => {
  await rumi?.stop();
});

const POLL = { timeout: 20_000, interval: 100 };
const text = (l: Locator) => expect.poll(async () => (await l.textContent()) ?? '', POLL);
const attr = (l: Locator, name: string) => expect.poll(() => l.getAttribute(name), POLL);

describe('the Git sheet on a repo with no commit', () => {
  it('guides the first commit, step by step', async () => {
    const context = await rumi.browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await context.newPage();
    const problems = await openDesktop(rumi, page, 'midnight', {
      'rumi.moss.look.soul': 'constellation',
    });
    const moss = await openMoss(page, 'soul');
    const chip = moss.getByTestId('git-chip');
    await chip.waitFor({ timeout: 30_000 });
    await attr(chip, 'data-state').toBe('empty');
    await text(chip).toContain('no commits');
    await chip.click();
    await moss.getByTestId('git-sheet').waitFor();
    const guide = moss.getByTestId('git-guide');
    await guide.waitFor();
    await text(guide).toContain('No commits yet.');
    // Step 1 is lit: nothing is staged yet.
    await expect.poll(() => guide.locator('.rgit-gstep.rgit-on').count(), POLL).toBe(1);
    await shot(page, 'git-empty-1-guide');

    // The button of the guide stages all the files: step 2 lights.
    await guide.getByRole('button', { name: 'Stage all files' }).click();
    await expect.poll(() => guide.locator('.rgit-gstep.rgit-on').count(), POLL).toBe(2);
    // A message lights step 3.
    await moss.getByTestId('git-message').fill('Start the project');
    await expect.poll(() => guide.locator('.rgit-gstep.rgit-on').count(), POLL).toBe(3);
    await shot(page, 'git-empty-2-ready');

    // Amend has nothing to amend in a repo with no commit.
    await expect.poll(() => moss.getByTestId('git-amend').isDisabled(), POLL).toBe(true);
    await moss.getByTestId('git-message').press('Meta+Enter');
    await expect
      .poll(() => git(root, rumi.user, 'log', '-1', '--format=%s'), { timeout: 20_000 })
      .toBe('Start the project');
    // The guide goes, and the first commit is the first row of the graph.
    await guide.waitFor({ state: 'detached' });
    await moss.getByTestId('git-graph').getByText('Start the project').waitFor();
    // The repo has no remote: nowhere to publish, so no "not published" note.
    await attr(chip, 'data-state').toBe('clean');
    await shot(page, 'git-empty-3-first-commit');
    await noProblems(page, problems);
    await context.close();
  });
});
