/**
 * End to end: the desk of Pulse, on the dev server of Enigma, with a web
 * server of the test on 127.0.0.1 that keeps what it got.
 *
 * - Local files: a cURL with a file of the project, one with a file of your
 *   home (a dialog names it), a file that you choose for a body, and a form
 *   with files.
 * - Untracked: a new request to try stays out of the sets; keep it in git,
 *   delete it, and bring it back.
 * - Delete and close: a request, a set, the page of a request, Pulse.
 * - Assist asks for its consent and for the sign-in, and goes on by itself.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import type { Locator, Page } from 'playwright-core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type Env, git, noProblems, openMoss, shot, startEnv } from './harness.ts';
import { dialogsOf, filesWith, inRail, newPage, pickInRail, railOf, still } from './pulse-kit.ts';

interface Hit {
  method: string;
  path: string;
  type: string;
  body: Buffer;
}

let env: Env;
let server: Server;
let origin: string;
let root: string;
let repoId: string;
const hits: Hit[] = [];
const last = () => hits[hits.length - 1] as Hit;

/** Open the room of Pulse. */
async function pulse(page: Page): Promise<{ moss: Locator; room: Locator }> {
  const moss = await openMoss(page, 'soul');
  await moss.getByTestId('moss-app').press('Control+Meta+5');
  const room = moss.getByTestId('moss-pulse');
  await room.getByTestId('pulse-set').waitFor();
  return { moss, room };
}

/** Open the cURL sheet with a command in it. */
async function pasteCurl(room: Locator, command: string): Promise<Locator> {
  await (await inRail(room, 'pulse-paste-curl')).click();
  const sheet = room.getByTestId('pulse-curl');
  await sheet.getByTestId('pulse-curl-input').fill(command);
  await sheet.getByRole('button', { name: 'Read it' }).click();
  await sheet.getByTestId('pulse-curl-send').waitFor();
  return sheet;
}

/** Open a request of a set on its page. */
async function openRequest(room: Locator, file: string): Promise<Locator> {
  await room.getByTestId(`pulse-station-${file}`).click();
  await room.getByTestId('pulse-open-request').click();
  const page = room.getByTestId('pulse-request');
  await page.waitFor();
  return page;
}

const inGit = () => execFileSync('git', ['ls-files'], { cwd: root, encoding: 'utf8' }).split('\n');

beforeAll(async () => {
  env = await startEnv({ name: 'pulse-desk', claude: true });
  server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const body = Buffer.concat(chunks);
    hits.push({
      method: req.method ?? '',
      path: req.url ?? '',
      type: req.headers['content-type'] ?? '',
      body,
    });
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ got: body.length }));
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  root = join(env.base, 'desk');
  const file = (path: string, text: string) => {
    mkdirSync(join(root, path, '..'), { recursive: true });
    writeFileSync(join(root, path), text);
  };
  file('requests/local.values', `base = ${origin}\n`);
  file('requests/1-list.http', '# List the items\nGET {{base}}/items\n\n> status == 200\n');
  file('requests/2-upload.http', '# Upload\nPOST {{base}}/upload\n');
  file('requests/old/a.http', '# Old one\nGET {{base}}/old/1\n');
  file('requests/old/b.http', '# Old two\nGET {{base}}/old/2\n');
  file('data/order.json', '{"item":42}\n');
  git(root, env.user, 'init', '-q', '-b', 'main');
  git(root, env.user, 'add', '-A');
  git(root, env.user, 'commit', '-q', '-m', 'The requests');
  mkdirSync(join(env.user, 'Documents'), { recursive: true });
  writeFileSync(join(env.user, 'Documents', 'note.txt'), 'a note of mine');
  // Bytes that are no text: they go as they are.
  writeFileSync(join(env.user, 'Documents', 'photo.png'), Buffer.from([137, 80, 78, 71, 0, 255]));
  repoId = (await env.engine.mount(root)).repo.id;
  await env.engine.grant(repoId, 'write');
});

afterAll(async () => {
  await env?.stop();
  server?.closeAllConnections();
  await new Promise<void>((done) => (server ? server.close(() => done()) : done()));
});

describe('the desk of Pulse', () => {
  it('sends local files: from a cURL, as a body that you choose, and in a form', async () => {
    const { page, problems, close } = await newPage(env);
    const { room } = await pulse(page);

    // A file of the project: the sheet shows its name and its size, and the server gets its bytes.
    let sheet = await pasteCurl(room, `curl ${origin}/orders -d @data/order.json`);
    let row = sheet.getByTestId('pulse-file');
    await expect.poll(() => row.getAttribute('data-state')).toBe('ready');
    expect(await row.innerText()).toContain('order.json');
    expect(await row.innerText()).toContain('12 B');
    await sheet.getByTestId('pulse-curl-send').click();
    await expect.poll(() => hits.length).toBe(1);
    expect(last()).toMatchObject({ method: 'POST', type: 'application/json' });
    expect(last().body.toString()).toBe('{"item":42}\n');
    await sheet
      .getByTestId('pulse-answer-panel')
      .or(sheet.getByText('OK').first())
      .first()
      .waitFor();
    await still(sheet);
    await shot(page, 'pulse-curl-file');
    await sheet.getByTestId('pulse-curl-save').click();
    await room.getByTestId('pulse-request').waitFor();
    expect(readFileSync(join(root, 'requests/create-order.http'), 'utf8')).toContain(
      '\n\n< ../data/order.json\n',
    );

    // A file of your home by its full path: a dialog names it, and the request keeps the short path.
    const note = join(env.user, 'Documents', 'note.txt');
    sheet = await pasteCurl(room, `curl -T "${note}" ${origin}/notes/`);
    row = sheet.getByTestId('pulse-file');
    await row.getByText('Moss asks you when it goes').waitFor();
    await sheet.getByTestId('pulse-curl-send').click();
    await expect.poll(() => hits.length).toBe(2);
    expect(last()).toMatchObject({ method: 'PUT', path: '/notes/note.txt' });
    expect(last().body.toString()).toBe('a note of mine');
    const asked = await dialogsOf(env, 'Send a file of your Mac');
    expect(asked).toHaveLength(1);
    expect(asked[0]?.message).toContain(note);
    await sheet.getByTestId('pulse-curl-save').click();
    await room.getByTestId('pulse-request').waitFor();
    const [file] = filesWith(join(root, 'requests'), '< ~/Documents/note.txt');
    expect(file).toBeDefined();
    expect(readFileSync(file as string, 'utf8')).not.toContain(env.user);

    // The body of a request: choose a file in the chooser of the Mac, and send it as a try.
    await room.getByTestId('pulse-close-request').click();
    const request = await openRequest(room, '2-upload.http');
    await request.getByTestId('pulse-chip-body').click();
    await env.engine.call('devserver.chooseNext', { path: join(env.user, 'Documents/photo.png') });
    await room.getByTestId('pulse-body-file').click();
    await room.getByTestId('pulse-file').getByText('photo.png').waitFor();
    await expect
      .poll(() => room.getByTestId('pulse-file').getAttribute('data-state'))
      .toBe('ready');
    await still(room);
    await shot(page, 'pulse-body-file');
    await room.getByRole('button', { name: 'Send as a try' }).click();
    await expect.poll(() => hits.length).toBe(3);
    expect(last().type).toBe('image/png');
    expect([...last().body]).toEqual([137, 80, 78, 71, 0, 255]);

    // A form: the same file as one of its parts, with a field next to it. The file of the request has no body yet.
    await room.page().keyboard.press('Escape');
    await request.getByTestId('pulse-chip-body').click();
    await env.engine.call('devserver.chooseNext', { path: join(env.user, 'Documents/photo.png') });
    await room.getByTestId('pulse-form-file').click();
    await room.getByTestId('pulse-file').getByText('photo.png').waitFor();
    const text = room.getByLabel('Body', { exact: true });
    await text.fill(`title = Spring\n${await text.inputValue()}`);
    await shot(page, 'pulse-form-file');
    await room.getByRole('button', { name: 'Save to the file' }).click();
    await expect
      .poll(() => readFileSync(join(root, 'requests/2-upload.http'), 'utf8'))
      .toContain('title = Spring\nfile < ~/Documents/photo.png');
    await room.page().keyboard.press('Escape');
    await request.getByTestId('pulse-send').click();
    await expect.poll(() => hits.length).toBe(4);
    const form = last().body.toString('latin1');
    expect(last().type).toContain('multipart/form-data; boundary=');
    expect(form).toContain('name="title"\r\n\r\nSpring\r\n');
    expect(form).toContain('name="file"; filename="photo.png"\r\nContent-Type: image/png\r\n\r\n');
    expect(last().body.includes(Buffer.from([137, 80, 78, 71, 0, 255]))).toBe(true);
    // The file that you chose asked nothing more.
    expect(await dialogsOf(env, 'Send a file of your Mac')).toHaveLength(1);
    await noProblems(page, problems);
    await close();
  });

  it('keeps the requests to try apart, until you keep them in git', async () => {
    const { page, problems, close } = await newPage(env);
    const { room } = await pulse(page);
    // The two requests of the test before are in the set "requests", and git does not track them.
    const group = await inRail(room, 'pulse-untracked');
    await group.getByTestId('pulse-untracked-create-order.http').waitFor();
    await (await inRail(room, 'pulse-new-try')).click();
    const field = room.getByTestId('pulse-address-field');
    await field.waitFor();
    await field.fill('{{base}}/try');
    await field.press('Enter');
    await expect.poll(() => last().path).toBe('/try');
    await room.getByTestId('pulse-line-save').click();
    const path = join(root, 'requests/untracked/new-request.http');
    await expect.poll(() => readFileSync(path, 'utf8')).toContain('GET {{base}}/try');
    const row = await inRail(room, 'pulse-untracked-new-request.http');
    expect(await (await railOf(room)).getByText('requests/untracked').count()).toBe(0);
    await still(room);
    await shot(page, 'pulse-untracked');

    // Keep it: it moves to the folder above, and git tracks it.
    await row.hover();
    await group.getByRole('button', { name: 'Keep New request in git' }).click();
    await expect.poll(inGit).toContain('requests/new-request.http');
    expect(existsSync(path)).toBe(false);
    await expect.poll(() => row.count()).toBe(0);

    // Delete one, and bring it back.
    const orders = await inRail(room, 'pulse-untracked-create-order.http');
    await orders.hover();
    await group.getByRole('button', { name: 'Delete Create order' }).click();
    await expect.poll(() => existsSync(join(root, 'requests/create-order.http'))).toBe(false);
    await expect.poll(() => orders.count()).toBe(0);
    await page.getByRole('button', { name: 'Undo' }).last().click();
    await expect.poll(() => existsSync(join(root, 'requests/create-order.http'))).toBe(true);
    await orders.waitFor();
    await noProblems(page, problems);
    await close();
  });

  it('closes a request and Pulse, and deletes a request and a set', async () => {
    const { page, problems, close } = await newPage(env);
    const { moss, room } = await pulse(page);
    const request = await openRequest(room, '1-list.http');
    // Esc closes a card first, then the page.
    await request.getByTestId('pulse-chip-headers').click();
    await page.keyboard.press('Escape');
    expect(await request.isVisible()).toBe(true);
    await page.keyboard.press('Escape');
    await request.waitFor({ state: 'detached' });

    await pickInRail(room, 'pulse-set-old');
    await room.getByTestId('pulse-station-a.http').click();
    await room.getByTestId('pulse-delete-station').click();
    await expect.poll(() => existsSync(join(root, 'requests/old/a.http'))).toBe(false);
    await room.getByTestId('pulse-station-a.http').waitFor({ state: 'detached' });

    // A set goes with its folder, when nothing else is in it.
    await room.getByTestId('pulse-delete-set').click();
    const card = room.getByTestId('pulse-delete-card');
    expect(await card.innerText()).toContain('1 request goes to the trash of the project');
    await still(card);
    await shot(page, 'pulse-delete-set');
    await card.getByTestId('pulse-delete-go').click();
    await expect.poll(() => existsSync(join(root, 'requests/old'))).toBe(false);
    await room.getByTestId('pulse-station-1-list.http').waitFor();
    expect(existsSync(join(root, 'data/order.json'))).toBe(true);

    await room.getByTestId('pulse-close').click();
    await room.waitFor({ state: 'detached' });
    expect(await moss.getByTestId('moss-app').isVisible()).toBe(true);
    await noProblems(page, problems);
    await close();
  });

  it('asks for what Assist needs, and goes on by itself', async () => {
    env.claude.play([], false);
    await env.engine.call('assist.providers', { refresh: true });
    // The sign-in runs in a terminal. The tests before this one used the three dialogs of a minute,
    // so the repo allows terminals with no dialog: this test is about the sign-in.
    await env.engine.grant(repoId, 'shell');
    const { page, problems, close } = await newPage(env);
    const { room } = await pulse(page);
    const request = await openRequest(room, '1-list.http');
    await request.getByTestId('pulse-send').click();
    await request.getByTestId('pulse-assist').click();
    await request.getByTestId('pulse-assist-ask').fill('What does this give?');
    await request.getByTestId('pulse-assist-ask').press('Enter');
    const signin = request.getByTestId('pulse-assist-signin');
    await signin.waitFor({ timeout: 40_000 });
    await still(request);
    await shot(page, 'pulse-assist-signin');
    env.claude.play([
      {
        mcp: {
          server: 'moss',
          tool: 'pulse_propose',
          args: {
            items: [{ text: 'It gives the items of the shop.' }],
          },
        },
      },
      { say: 'Done.' },
    ]);
    // The sign-in runs in a card of Pulse: the stand-in signs in at once.
    await signin.click();
    await request
      .getByTestId('pulse-assist-card')
      .getByText('It gives the items of the shop.')
      .waitFor({ timeout: 40_000 });
    expect(await signin.count()).toBe(0);
    await shot(page, 'pulse-assist-done');
    await noProblems(page, problems);
    await close();
  });
});
