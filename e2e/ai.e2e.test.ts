/**
 * The assistant panels end to end, with the stand-in for Claude Code (`env.claude`): a small program of
 * enigma-assist that speaks the protocol of the real one and plays the steps of a script. Enigma runs it
 * with its own guards, so each tool call below goes through them. No real assistant runs, and none has a
 * real account.
 *
 * - Ask, get a change card, keep one hunk and skip the other, write: the
 *   file on disk has the kept hunk only.
 * - A command: the approval sheet, Allow once, and the turn goes on.
 * - A question: the question card, a choice, and the answer reaches Claude.
 * - A skill and an MCP server that you turn on ask before each use.
 * - The views of the panel and the other assistants (none is installed in the test).
 * - The looks of the new surfaces (MOSS_E2E_SHOTS, in the theme of the run).
 */
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Locator } from 'playwright-core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  type Env,
  makeShopRepo,
  openMoss,
  openPage,
  say,
  shot,
  startEnv,
  suggest,
  think,
  tool,
} from './harness.ts';
import { LOOK, withLook } from './media.ts';

const FILE = 'notes/limits.ts';
const BEFORE = 'export const max = 10;\nexport const min = 1;\n';

let env: Env;
let root: string;
let repoId: string;
const theme = LOOK?.pastel ? 'pastel' : 'midnight';
const tag = LOOK?.pastel ? 'pastel' : 'dark';

beforeAll(async () => {
  env = await startEnv({ name: 'ai', claude: true });
  root = (await makeShopRepo(env.base)).root;
  mkdirSync(join(root, 'notes'), { recursive: true });
  writeFileSync(join(root, FILE), BEFORE);
  repoId = (await env.engine.mount(root)).repo.id;
  // Writing a change and running a command need the consents of the repo. Giving them here keeps the
  // three dialogs a minute that Enigma allows for what each test is about (the consent to read, turning on tools).
  await env.engine.grant(repoId, 'write');
  await env.engine.grant(repoId, 'shell');
});

afterAll(async () => {
  await env?.stop();
});

async function openPanel() {
  const context = await env.browser.newContext(
    withLook({ viewport: { width: 1440, height: 900 } }),
  );
  const page = await context.newPage();
  await openPage(env, page, theme, { 'rumi.moss.look.soul': 'constellation' });
  const moss: Locator = await openMoss(page, 'soul');
  await moss.getByTestId('moss-app').focus();
  await page.keyboard.press('Control+Meta+KeyA');
  const panel = moss.getByTestId('ai-panel');
  await panel.waitFor();
  return { page, moss, panel, context };
}

async function ask(panel: Locator, text: string) {
  const input = panel.getByTestId('ai-input');
  await input.fill(text);
  await input.press('Enter');
}

/** The text of the last turn of the newest session, as Enigma keeps it (the panel shows the same words). */
async function recordedText(): Promise<string> {
  const { sessions } = await env.engine.call<{
    sessions: Array<{ id: string; updatedAt: string }>;
  }>('assist.sessions', { repoId });
  const newest = [...sessions].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0];
  const { turns } = await env.engine.call<{ turns: Array<{ text: string }> }>(
    'assist.session.get',
    {
      sessionId: newest?.id,
    },
  );
  return turns.at(-1)?.text ?? '';
}

/** What the stand-in logged for each tool call: its name, whether it ran, and what the answer of the user was. */
function outcomes(): Array<{
  tool: string;
  ran: boolean;
  permission: { behavior?: string; updatedInput?: Record<string, unknown> } | null;
}> {
  return env.claude
    .log()
    .map((line) => line.outcome)
    .filter(Boolean) as ReturnType<typeof outcomes>;
}

describe('the assistant panel', () => {
  it('asks, keeps one hunk of a change, skips the other, and writes the file', async () => {
    env.claude.play([
      think('I read the limits first.'),
      tool('Read', { file_path: join(root, FILE) }),
      say('Two changes are ready.'),
      suggest(
        FILE,
        [
          { old: 'export const max = 10;', new: 'export const max = 20;' },
          { old: 'export const min = 1;', new: 'export const min = 0;' },
        ],
        'Raise the max, lower the min.',
      ),
    ]);
    const { page, panel, context } = await openPanel();
    await ask(panel, 'Change the limits.');
    const card = panel.getByTestId('ai-change');
    await card.waitFor({ timeout: 30_000 });
    await expect
      .poll(() => panel.getByTestId('ai-stream').innerText(), { timeout: 30_000 })
      .toContain('Two changes are ready.');
    // The change waits for you: the file on disk is as it was. Enigma let the read through.
    expect(readFileSync(join(root, FILE), 'utf8')).toBe(BEFORE);
    expect(outcomes().find((o) => o.tool === 'Read')?.ran).toBe(true);
    await shot(page, `ai-change-${tag}`);
    await card.getByTestId('ai-skip').nth(1).click();
    await card.getByTestId('ai-write').click();
    await expect
      .poll(() => readFileSync(join(root, FILE), 'utf8'), { timeout: 20_000 })
      .toBe('export const max = 20;\nexport const min = 1;\n');
    await expect.poll(() => card.innerText()).toContain('Written.');
    await context.close();
  });

  it('asks before a command, and sends the answer of a question', async () => {
    env.claude.play([
      tool('Bash', { command: 'pnpm test', description: 'Run the tests' }),
      say('The tests ran. '),
      tool('AskUserQuestion', {
        questions: [
          {
            question: 'Which Node version should CI use?',
            header: 'Node',
            options: [
              { label: '22', description: 'As package.json asks' },
              { label: '20', description: 'Lower the engines field' },
            ],
            multiSelect: false,
          },
        ],
      }),
      say('Done.'),
    ]);
    const { page, moss, panel, context } = await openPanel();
    // Commands are off until you turn them on (the shell consent of the repo is given: the switch only asks the assistant).
    await panel.getByTestId('ai-new').click();
    await panel.getByTestId('ai-hello').waitFor();
    await panel.getByRole('button', { name: /^Model / }).click();
    const commands = panel.getByRole('switch', { name: 'Run commands' });
    await commands.click();
    await expect.poll(() => commands.getAttribute('aria-checked')).toBe('true');
    await panel.locator('.ai-scrim').first().click();
    await ask(panel, 'Run the tests, then ask me about Node.');
    const sheet = moss.getByTestId('ai-approval');
    await sheet.waitFor({ timeout: 30_000 });
    expect(await sheet.innerText()).toContain('pnpm test');
    await shot(page, `ai-approval-${tag}`);
    await sheet.getByTestId('ai-allow').click();
    const question = panel.getByTestId('ai-question');
    await question.waitFor({ timeout: 30_000 });
    await shot(page, `ai-question-${tag}`);
    await question.getByRole('button', { name: /^22/ }).click();
    await question.getByTestId('ai-answer').click();
    await expect
      .poll(() => panel.getByTestId('ai-stream').innerText(), { timeout: 30_000 })
      .toContain('Done.');
    const words = await panel.getByTestId('ai-stream').innerText();
    // The words are whole in Enigma and in the panel (a missing part says which side lost it).
    expect(await recordedText()).toBe('The tests ran. Done.');
    expect(words).toContain('The tests ran.');
    // What the program got: the command ran after "Allow once", and the answer is the choice.
    const [bash, asked] = outcomes().slice(-2);
    expect(bash?.tool).toBe('Bash');
    expect(bash?.ran).toBe(true);
    expect(bash?.permission?.behavior).toBe('allow');
    expect(asked?.tool).toBe('AskUserQuestion');
    expect(asked?.ran).toBe(true);
    expect(asked?.permission?.updatedInput?.answers).toEqual({
      'Which Node version should CI use?': '22',
    });
    await shot(page, `ai-done-${tag}`);
    await context.close();
  });

  it('turns on a skill and an MCP server, and asks before each use', async () => {
    mkdirSync(join(root, '.claude', 'skills', 'review'), { recursive: true });
    writeFileSync(
      join(root, '.claude', 'skills', 'review', 'SKILL.md'),
      '---\nname: review\ndescription: Review a change.\n---\nRead the diff first.\n',
    );
    writeFileSync(
      join(root, '.mcp.json'),
      JSON.stringify({
        mcpServers: { docs: { type: 'http', url: 'https://docs.example.test/mcp' } },
      }),
    );
    env.claude.play([
      tool('Skill', { skill: 'moss-skills:review' }),
      tool('mcp__docs__search', { q: 'limits' }),
      say('Skill and search are done.'),
    ]);
    const { page, panel, context } = await openPanel();
    await panel.getByTestId('ai-new').click();
    await panel.getByTestId('ai-hello').waitFor();
    await panel.getByRole('button', { name: /^Model / }).click();
    const skill = panel.getByRole('switch', { name: 'Skill review' });
    const server = panel.getByRole('switch', { name: 'MCP server docs' });
    await skill.waitFor();
    expect(await panel.locator('.ai-pop').innerText()).toContain('Reaches docs.example.test');
    await skill.click();
    await expect.poll(() => skill.getAttribute('aria-checked')).toBe('true');
    await server.click();
    await expect.poll(() => server.getAttribute('aria-checked')).toBe('true');
    await shot(page, `ai-tools-${tag}`);
    await panel.locator('.ai-scrim').first().click();
    expect(await panel.getByRole('button', { name: 'Tools, 2 on' }).count()).toBe(1);

    await ask(panel, 'Review the limits.');
    const card = panel.getByTestId('ai-tool-ask');
    await card.waitFor({ timeout: 30_000 });
    expect(await card.innerText()).toContain('the skill review');
    await card.getByTestId('ai-tool-allow').click();
    await expect.poll(() => card.innerText(), { timeout: 30_000 }).toContain('search of docs');
    await shot(page, `ai-tool-${tag}`);
    await card.getByRole('button', { name: 'Deny' }).click();
    await expect
      .poll(() => panel.getByTestId('ai-stream').innerText(), { timeout: 30_000 })
      .toContain('Skill and search are done.');
    // What the program got: the skill ran after your yes, and the search did not after your no.
    const [used, searched] = outcomes().slice(-2);
    expect(used?.tool).toBe('Skill');
    expect(used?.ran).toBe(true);
    expect(searched?.tool).toBe('mcp__docs__search');
    expect(searched?.ran).toBe(false);
    expect(searched?.permission?.behavior).toBe('deny');
    rmSync(join(root, '.claude'), { recursive: true, force: true });
    rmSync(join(root, '.mcp.json'), { force: true });
    await context.close();
  });

  it('gives each row of the chooser its own place when the sheet is longer than the window', async () => {
    env.claude.play([]);
    const { page, panel, context } = await openPanel();
    // A low window: the sheet is capped, so its rows do not all fit and it must scroll.
    await page.setViewportSize({ width: page.viewportSize()?.width ?? 1440, height: 620 });
    await panel.getByTestId('ai-new').click();
    await panel.getByTestId('ai-hello').waitFor();
    await panel.getByRole('button', { name: /^Model / }).click();
    const sheet = panel.getByTestId('ai-chooser');
    await sheet.getByTestId('ai-ultracode').waitFor();
    await page.waitForTimeout(450);
    const measured = await sheet.evaluate((el) => {
      const rows = [...el.children] as HTMLElement[];
      const name = (r: HTMLElement) => `${r.className || r.tagName}: ${r.innerText.slice(0, 40)}`;
      return {
        scrolls: el.scrollHeight > el.clientHeight,
        // A row that is squeezed has text below its own box, over the next row.
        squeezed: rows.filter((r) => r.scrollHeight > r.clientHeight + 1).map(name),
        overlaps: rows
          .slice(1)
          .filter((r, i) => {
            const before = rows[i]?.getBoundingClientRect().bottom ?? 0;
            return r.getBoundingClientRect().top < before - 0.5;
          })
          .map(name),
      };
    });
    expect(measured).toEqual({ scrolls: true, squeezed: [], overlaps: [] });
    // The sheet fills the panel above the composer: its first row (the mode) is never cut off, and
    // it is not squashed either.
    const [box, frame] = [await sheet.boundingBox(), await panel.boundingBox()];
    if (!box || !frame) throw new Error('The sheet or the panel has no box.');
    expect(box.y - frame.y).toBeGreaterThanOrEqual(9);
    expect(box.y - frame.y).toBeLessThanOrEqual(12);
    expect(box.height).toBeGreaterThan(frame.height - 92);
    await shot(page, `ai-chooser-low-${tag}`);
    await sheet.getByTestId('ai-ultracode').scrollIntoViewIfNeeded();
    await shot(page, `ai-chooser-low-end-${tag}`);
    await context.close();
  });

  it('asks you to sign in, keeps your question, and sends it when you are signed in', async () => {
    env.claude.play([], false);
    // Enigma keeps the state of an account for 30 seconds.
    await env.engine.call('assist.providers', { refresh: true });
    const { page, panel, context } = await openPanel();
    await panel.getByTestId('ai-new').click();
    const first = panel.getByTestId('ai-signin-first');
    await first.waitFor({ timeout: 40_000 });
    expect(await first.innerText()).toContain('Sign in to Claude');
    await ask(panel, 'Which limit is the largest?');
    await panel.getByTestId('ai-held').getByText('Which limit is the largest?').waitFor();
    await shot(page, `ai-signed-out-${tag}`);
    // The sign-in of the stand-in ends at once; from then on it says who you are.
    env.claude.play([say('The max is the largest.')]);
    await panel.getByTestId('ai-signin-go').click();
    await expect
      .poll(() => panel.getByTestId('ai-stream').innerText(), { timeout: 40_000 })
      .toContain('The max is the largest.');
    expect(await panel.getByTestId('ai-held').count()).toBe(0);
    expect(await panel.getByTestId('ai-signin-first').count()).toBe(0);
    await context.close();
  });

  it('shows the views of the panel', async () => {
    env.claude.play([]);
    const { page, moss, panel, context } = await openPanel();
    await panel.getByTestId('ai-new').click();
    await panel.getByTestId('ai-hello').waitFor();
    await shot(page, `ai-new-session-${tag}`);
    const views: Array<[string, string]> = [
      ['Changes to write', 'changes'],
      ['Relay', 'relay'],
      ['Duet', 'duet'],
      ['Proof run', 'proof'],
      ['What leaves your Mac', 'outbox'],
      ['One brief for all', 'brief'],
      ['Security check', 'security'],
    ];
    await panel.getByRole('button', { name: 'Sessions' }).click();
    await panel.getByRole('heading', { name: 'Sessions' }).waitFor();
    await page.waitForTimeout(450);
    await shot(page, `ai-view-sessions-${tag}`);
    for (const [label, name] of views) {
      await panel.locator('.ai-ttl').click();
      await moss.getByRole('menuitemradio', { name: label }).click();
      // The title of the panel is the name of the view.
      await expect.poll(() => panel.locator('.ai-ttl').innerText()).toContain(label);
      await page.waitForTimeout(450);
      await shot(page, `ai-view-${name}-${tag}`);
    }
    // Antigravity is not installed in the test (only the stand-in for Claude Code is): its accounts view says so.
    await panel.getByTestId('ai-bead-antigravity').click();
    await panel.locator('.ai-ttl').click();
    await moss.getByRole('menuitemradio', { name: 'Accounts' }).click();
    await expect.poll(() => panel.locator('.ai-ttl').innerText()).toContain('Accounts');
    await page.waitForTimeout(450);
    await shot(page, `ai-antigravity-accounts-${tag}`);
    await context.close();
  });
});
