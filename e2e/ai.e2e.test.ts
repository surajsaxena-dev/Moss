/**
 * The assistant panels end to end, with the mock Claude of the test Rumi:
 *
 * - Ask, get a change card, keep one hunk and skip the other, write: the
 *   file on disk has the kept hunk only.
 * - A command: the approval sheet, Allow once, and the turn goes on.
 * - A question: the question card, a choice, and the answer reaches Claude.
 * - The looks of the new surfaces (MOSS_E2E_SHOTS, in the theme of the run).
 */
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { FrameLocator, Locator } from 'playwright-core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  type MockDriver,
  makeShopRepo,
  openDesktop,
  openMoss,
  type Rumi,
  rumiModule,
  shot,
  startRumi,
} from './harness.ts';
import { LOOK, withLook } from './media.ts';

const agent = await rumiModule<{ MockDriver: new () => MockDriver }>('services/agent/src/index.ts');
const driver = new agent.MockDriver();
type Ctx = {
  req: { repoRoot: string };
  text(d: string): void;
  thinking(d: string): void;
  use(tool: string, input: Record<string, unknown>): Promise<{ allowed: boolean; text: string }>;
};
const script = (fn: (ctx: Ctx) => Promise<string>) => {
  (driver as unknown as { script: unknown }).script = fn;
};

const FILE = 'notes/limits.ts';
const BEFORE = 'export const max = 10;\nexport const min = 1;\n';

let rumi: Rumi;
let root: string;
const theme = LOOK?.pastel ? 'pastel' : 'midnight';
const tag = LOOK?.pastel ? 'pastel' : 'dark';

beforeAll(async () => {
  rumi = await startRumi({ name: 'ai', claude: driver });
  root = (await makeShopRepo(rumi.base)).root;
  mkdirSync(join(root, 'notes'), { recursive: true });
  writeFileSync(join(root, FILE), BEFORE);
  await rumi.cli.call('repo.mount', { path: root });
});

afterAll(async () => {
  await rumi?.stop();
});

async function openPanel() {
  const context = await rumi.browser.newContext(
    withLook({ viewport: { width: 1440, height: 900 } }),
  );
  const page = await context.newPage();
  await openDesktop(rumi, page, theme, { 'rumi.moss.look.soul': 'constellation' });
  const moss: FrameLocator = await openMoss(page, 'soul');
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

describe('the assistant panel', () => {
  it('asks, keeps one hunk of a change, skips the other, and writes the file', async () => {
    script(async (ctx) => {
      ctx.thinking('I read the limits first.');
      await ctx.use('Read', { file_path: join(ctx.req.repoRoot, FILE) });
      ctx.text('Two changes are ready.');
      await ctx.use('mcp__rumi__suggest_change', {
        path: FILE,
        edits: [
          { old: 'export const max = 10;', new: 'export const max = 20;' },
          { old: 'export const min = 1;', new: 'export const min = 0;' },
        ],
        summary: 'Raise the max, lower the min.',
      });
      return 'Two changes are ready.';
    });
    const { page, panel, context } = await openPanel();
    await ask(panel, 'Change the limits.');
    const card = panel.getByTestId('ai-change');
    await card.waitFor({ timeout: 30_000 });
    await expect
      .poll(() => panel.getByTestId('ai-stream').innerText(), { timeout: 30_000 })
      .toContain('Two changes are ready.');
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
    script(async (ctx) => {
      const run = await ctx.use('Bash', { command: 'pnpm test', description: 'Run the tests' });
      ctx.text(run.allowed ? 'The tests ran. ' : 'No tests. ');
      const q = await ctx.use('AskUserQuestion', {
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
      });
      ctx.text(`You chose ${q.text}.`);
      return 'Done.';
    });
    const { page, moss, panel, context } = await openPanel();
    // Commands are off until you turn them on (the shell consent of the repo).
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
      .toContain('You chose');
    const words = await panel.getByTestId('ai-stream').innerText();
    expect(words).toContain('The tests ran.');
    expect(words).toContain('22');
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
    script(async (ctx) => {
      const skill = await ctx.use('Skill', { skill: 'rumi-skills:review' });
      const tool = await ctx.use('mcp__docs__search', { q: 'limits' });
      ctx.text(`Skill ${skill.allowed}, search ${tool.allowed}.`);
      return 'Done.';
    });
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
      .toContain('Skill true, search false.');
    rmSync(join(root, '.claude'), { recursive: true, force: true });
    rmSync(join(root, '.mcp.json'), { force: true });
    await context.close();
  });

  it('shows the views of the panel', async () => {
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
    await page.waitForTimeout(450);
    await shot(page, `ai-view-sessions-${tag}`);
    for (const [label, name] of views) {
      await panel.locator('.ai-ttl').click();
      await moss.getByRole('menuitemradio', { name: label }).click();
      await page.waitForTimeout(450);
      await shot(page, `ai-view-${name}-${tag}`);
    }
    await panel.getByTestId('ai-bead-antigravity').click();
    await panel.locator('.ai-ttl').click();
    await moss.getByRole('menuitemradio', { name: 'Accounts' }).click();
    await page.waitForTimeout(450);
    await shot(page, `ai-antigravity-accounts-${tag}`);
    await context.close();
  });
});
