/**
 * Assistants of your own, end to end: you add them in the panel (the + after the beads), each one
 * gets its bead and its chat, and its turns go through Enigma.
 *
 * - A program of the Agent Client Protocol: the fake `fake-acp` of enigma-assist. Adding it asks in a
 *   dialog that shows what will run; its first question asks for its own consent to read the repo.
 * - A model behind an address with the chat API of OpenAI: a small server of this test on
 *   127.0.0.1. It needs no key on this Mac, and Moss sends no Authorization header.
 *
 * Enigma allows three dialogs a minute: this file uses three (add the program, and one consent for
 * each assistant).
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import type { Locator } from 'playwright-core';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { type Env, makeShopRepo, openMoss, openPage, shot, startEnv } from './harness.ts';
import { LOOK, withLook } from './media.ts';

let env: Env;
let repoId: string;
let server: Server;
let base: string;
const seen: Array<{ auth: string | undefined; body: Record<string, unknown> }> = [];
const theme = LOOK?.pastel ? 'pastel' : 'midnight';
const tag = LOOK?.pastel ? 'pastel' : 'dark';

beforeAll(async () => {
  env = await startEnv({ name: 'own' });
  const root = (await makeShopRepo(env.base)).root;
  repoId = (await env.engine.mount(root)).repo.id;
  await env.engine.grant(repoId, 'write');
  // The model: each request gets one short answer, streamed as the chat API of OpenAI does.
  server = createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => {
      raw += c;
    });
    req.on('end', () => {
      seen.push({ auth: req.headers.authorization, body: JSON.parse(raw || '{}') });
      const chunks = [
        { choices: [{ delta: { content: 'Hi from ' } }] },
        { choices: [{ delta: { content: 'the model.' }, finish_reason: 'stop' }] },
        { choices: [], usage: { prompt_tokens: 12, completion_tokens: 4 } },
      ];
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.end(`${chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join('')}data: [DONE]\n\n`);
    });
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
});

afterAll(async () => {
  server?.close();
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

describe('assistants of your own', () => {
  it('adds a program of the Agent Client Protocol, which answers in its own chat', async () => {
    const script = join(env.base, 'acp-script.json');
    const log = join(env.base, 'acp-log.jsonl');
    writeFileSync(
      script,
      JSON.stringify({ steps: [{ read: 'README.md' }, { say: 'Hello from Gemini.' }] }),
    );
    const { page, panel, context } = await openPanel();
    await panel.getByTestId('ai-bead-add').click();
    const form = panel.getByTestId('ai-own-form');
    await form.waitFor();
    await form.getByTestId('ai-own-name').fill('Gemini');
    await form.getByTestId('ai-own-command').fill('gemini --acp');
    // A command with its arguments in one field: the form says where they go.
    expect(await form.innerText()).toContain('Put the arguments in their own field.');
    expect(await form.getByTestId('ai-own-save').isDisabled()).toBe(true);
    await form.getByTestId('ai-own-command').fill(inject('fakeAcp'));
    await form.getByTestId('ai-own-args').fill(`${script} ${log}`);
    await shot(page, `own-add-program-${tag}`);
    await form.getByTestId('ai-own-save').click();
    // Added: its bead is in front, with its name, and its chat is open.
    const bead = panel.locator('[data-testid^="ai-bead-own-"]');
    await expect.poll(() => bead.innerText(), { timeout: 20_000 }).toBe('Gemini');
    const dialogs = await env.dialogs();
    const added = dialogs.find((d) => d.title === 'Run a program as your assistant');
    expect(added?.message).toContain(inject('fakeAcp'));
    await ask(panel, 'What is this repo?');
    await expect
      .poll(() => panel.getByTestId('ai-stream').innerText(), { timeout: 40_000 })
      .toContain('Hello from Gemini.');
    // Its consent to read the repo is its own, and its read went through Enigma.
    const titles = (await env.dialogs()).map((d) => d.title);
    expect(titles).toContain('Allow Gemini to read a project');
    const answers = readFileSync(log, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((l) => JSON.parse(l) as { answer?: { result?: { content?: string } } })
      .filter((l) => l.answer);
    expect(answers[0]?.answer?.result?.content).toContain('#');
    await shot(page, `own-program-chat-${tag}`);
    await context.close();
  });

  it('adds a model at an address on this Mac, with no key', async () => {
    const { page, moss, panel, context } = await openPanel();
    await panel.getByTestId('ai-bead-add').click();
    const form = panel.getByTestId('ai-own-form');
    await form.waitFor();
    await form.getByTestId('ai-own-kind-model').click();
    await form.getByTestId('ai-own-name').fill('Local');
    await form.getByTestId('ai-own-url').fill('http://example.com/v1');
    expect(await form.innerText()).toContain('only for a model on this Mac');
    await form.getByTestId('ai-own-url').fill(base);
    await form.getByTestId('ai-own-model').fill('qwen3:8b');
    expect(await form.getByTestId('ai-own-key').getAttribute('placeholder')).toBe(
      'None needed on this Mac',
    );
    await shot(page, `own-add-model-${tag}`);
    await form.getByTestId('ai-own-save').click();
    const on = panel.locator('[data-testid^="ai-bead-own-"].is-on');
    await expect.poll(() => on.innerText(), { timeout: 20_000 }).toBe('Local');
    // The program of the first test keeps its own bead.
    expect(await panel.locator('[data-testid^="ai-bead-own-"]').count()).toBe(2);
    await ask(panel, 'Say hi.');
    await expect
      .poll(() => panel.getByTestId('ai-stream').innerText(), { timeout: 40_000 })
      .toContain('Hi from the model.');
    expect(seen).toHaveLength(1);
    expect(seen[0]?.auth).toBeUndefined();
    expect(seen[0]?.body.model).toBe('qwen3:8b');
    await shot(page, `own-model-chat-${tag}`);
    // Its Accounts view is its form, where you change or remove it.
    await panel.locator('.ai-ttl').click();
    await moss.getByRole('menuitemradio', { name: 'Accounts' }).click();
    await panel.getByTestId('ai-own').waitFor();
    expect(await panel.getByTestId('ai-own-form').innerText()).toContain('Change Local');
    await shot(page, `own-accounts-${tag}`);
    await context.close();
  });
});
