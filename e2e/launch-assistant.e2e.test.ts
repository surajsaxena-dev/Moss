/**
 * Gusto's assistant on the launch path, with the stand-in for Claude Code (no real assistant):
 *
 * - Explain on a step opens the one assistant pane on the launch session, with the step attached
 *   ("Step 4 · Test"); the answer comes in the pane as Markdown, and the node of the step follows
 *   it (it never stays on "answering");
 * - a follow-up typed in the pane carries the context of the step; Stop ends an answer that runs,
 *   and the next question goes;
 * - every question of the launch path goes to one session of its own, kept for the repo.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Locator, Page } from 'playwright-core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type Env, noProblems, openMoss, openPage, say, shot, startEnv } from './harness.ts';

let env: Env;
let repoId: string;

function makeRepo(base: string): string {
  const dir = join(base, 'orders-node');
  mkdirSync(join(dir, 'test'), { recursive: true });
  mkdirSync(join(dir, 'node_modules'), { recursive: true });
  writeFileSync(join(dir, 'node_modules', '.keep'), '');
  writeFileSync(
    join(dir, 'package.json'),
    `${JSON.stringify({ name: 'orders-node', version: '1.0.0', private: true, scripts: { test: 'node --test' } }, null, 2)}\n`,
  );
  writeFileSync(
    join(dir, 'test', 'orders.test.js'),
    "const test = require('node:test');\ntest('ok', () => {});\n",
  );
  return dir;
}

beforeAll(async () => {
  env = await startEnv({ name: 'launch-ai', claude: true });
  repoId = (await env.engine.mount(makeRepo(env.base))).repo.id;
  await env.engine.grant(repoId, 'shell');
  await env.engine.grant(repoId, 'write');
});

afterAll(async () => {
  await env?.stop();
});

async function newPage(): Promise<{
  page: Page;
  moss: Locator;
  problems: string[];
  close(): Promise<void>;
}> {
  const context = await env.browser.newContext({ viewport: { width: 1440, height: 1000 } });
  const page = await context.newPage();
  const problems = await openPage(env, page, 'midnight');
  const moss = await openMoss(page, 'gusto');
  await moss.getByTestId('launch-room').waitFor({ timeout: 30_000 });
  return { page, moss, problems, close: () => context.close() };
}

const textOf = async (loc: Locator): Promise<string> =>
  (await loc.textContent().catch(() => '')) ?? '';

async function hasText(loc: Locator, want: string | RegExp, ms = 30_000): Promise<void> {
  await expect
    .poll(
      async () =>
        typeof want === 'string'
          ? (await textOf(loc)).includes(want)
          : want.test(await textOf(loc)),
      { timeout: ms, message: `the text ${String(want)} in ${String(loc)}` },
    )
    .toBe(true);
}

/** Type in the composer of the pane and send. */
async function askInPane(moss: Locator, text: string): Promise<void> {
  const input = moss.getByTestId('ai-panel').getByTestId('ai-input');
  await input.fill(text);
  await input.press('Enter');
}

const lastTurn = (moss: Locator) => moss.getByTestId('ai-panel').getByTestId('ai-turn').last();

describe('Gusto: the assistant on the launch path', () => {
  it('answers in the pane with the step attached, in Markdown, and stops when you say', async () => {
    env.claude.play([
      say(
        'The test step runs **node --test**.\n\n1. It finds `test/orders.test.js`.\n2. It runs each test.\n\n```js\ntest("ok", () => {});\n```\n',
      ),
    ]);
    const { page, moss, problems, close } = await newPage();
    await moss.getByTestId('launch-thread').waitFor({ timeout: 60_000 });
    await moss.getByTestId('launch-step-4').click();
    await moss.locator('[data-testid="launch-panel"][data-step="4"]').waitFor();
    await moss.getByTestId('launch-tab-plan').click();
    await moss.getByTestId('launch-act-explain').click();

    // The one pane opens on the launch session, with the step attached as a chip.
    const pane = moss.getByTestId('ai-panel');
    await pane.waitFor({ timeout: 30_000 });
    await hasText(pane.getByTestId('ai-side'), 'Gusto · Launch');
    await hasText(pane.getByTestId('ai-side-focus'), 'Step 4 · Test');
    // The plate shows the short words; "What was sent" folds out the whole prompt.
    await hasText(pane.getByTestId('ai-plate').last(), 'Explain · Step 4 · Test');

    const answer = lastTurn(moss);
    await hasText(answer, 'It runs each test.');
    // Markdown, not raw marks: bold, a numbered list and a code block of its own.
    await answer.locator('strong', { hasText: 'node --test' }).waitFor();
    expect(await answer.locator('ol > li').count()).toBe(2);
    await answer.locator('pre code', { hasText: 'test("ok"' }).waitFor();
    expect(await textOf(answer)).not.toContain('**');
    await expect.poll(() => answer.getAttribute('data-state'), { timeout: 30_000 }).toBe('done');
    // The node of the step follows the answer, and never stays on "answering".
    await hasText(moss.getByTestId('launch-node-badge').first(), 'Explain · answered');
    await shot(page, 'launch-assistant-answer');

    // A follow-up in the pane carries the step; Stop ends an answer that runs.
    env.claude.play([say('Reading the output first…'), { wait_interrupt: true }]);
    await askInPane(moss, 'Why is it slow?');
    const running = lastTurn(moss);
    await hasText(running, 'Reading the output first');
    await hasText(running.getByTestId('ai-plate'), 'Why is it slow?');
    await pane.getByTestId('ai-stop').waitFor();
    await shot(page, 'launch-assistant-running');
    await pane.getByTestId('ai-stop').click();
    await hasText(running, 'You stopped the reply');
    await expect
      .poll(() => running.getAttribute('data-state'), { timeout: 30_000 })
      .toBe('cancelled');
    env.claude.play([say('It is fast now.')]);
    await askInPane(moss, 'And now?');
    await hasText(lastTurn(moss), 'It is fast now.');
    await noProblems(page, problems);
    await close();
  });

  it('keeps every question of the launch path in one session of its own, with the step in each', async () => {
    const { sessions } = await env.engine.call<{ sessions: Array<{ id: string; repoId: string }> }>(
      'assist.sessions',
      { repoId },
    );
    // Three questions, one session: the launch session of the repo, not a chat of the panel.
    expect(sessions.filter((s) => s.repoId === repoId)).toHaveLength(1);
    const { turns } = await env.engine.call<{ turns: Array<{ state: string; prompt: string }> }>(
      'assist.session.get',
      { sessionId: sessions[0]?.id },
    );
    expect(turns.map((t) => t.state)).toEqual(['done', 'cancelled', 'done']);
    // The follow-ups typed in the pane went with the context of the step.
    expect(turns[1]?.prompt).toContain('Why is it slow?');
    expect(turns[1]?.prompt).toContain('Step 4 of 6: Test');
  });
});
