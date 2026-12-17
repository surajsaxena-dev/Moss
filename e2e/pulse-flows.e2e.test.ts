/**
 * End to end: the parts of Pulse that only had unit tests, on the dev server
 * of Enigma. Two small web servers of the test on 127.0.0.1 (two hosts: a and b)
 * keep a list of the requests that they got.
 *
 * - Snapshots: save one, change a request, Compare lists the file and its
 *   lines, Restore (with a snapshot of now first) brings it back. A file that
 *   changed after the compare stops the restore.
 * - A token from a login request (@token): the login goes first; after a
 *   401, the login goes again, then the request once more.
 * - A pre-request script signs the body with pulse.sign: the consent of the
 *   host names the secret of the signature, the server gets the right HMAC,
 *   and the value of the secret shows nowhere.
 * - @retry 2 against a server that fails twice; the cookies of each place;
 *   a redirect to another host drops Authorization and Cookie.
 * - A cURL pasted in the ⌃⌘R sheet or in a .http editor opens the cURL sheet.
 *   All of it stays yours to change: the address, the method, the headers, the
 *   body and the value of a secret, before a send, after it, and in the page of
 *   the saved request.
 * - A post-response script keeps a value, the next request uses it, Clear
 *   removes it.
 */
import { createHmac } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import type { Locator } from 'playwright-core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type Env, git, MASK, noProblems, openMoss, shot, startEnv } from './harness.ts';
import { dialogsOf, filesWith, goToFile, newPage, noSecret, still } from './pulse-kit.ts';

/** The key of the signatures. The test puts it in the vault; Moss must never see it. */
const SIGN_KEY = 'sign-e2e-3b9f1c7a5d2e8046';

/** The token of a pasted cURL, and the one that takes its place in the sheet. */
const OLD_TOKEN = 'old-e2e-11aa22bb33cc';
const NEW_TOKEN = 'new-e2e-44dd55ee66ff';

/** A request that a test server got. */
interface Hit {
  host: 'a' | 'b';
  method: string;
  path: string;
  status: number;
  auth: string | null;
  cookie: string | null;
  sig: string | null;
  body: string;
}

let env: Env;
let a: Server;
let b: Server;
let originA: string;
let originB: string;
let root: string;
let repoId: string;
const hits: Hit[] = [];
/** The token that /me takes now (null: none, after the test ends it). */
let liveToken: string | null = null;
let logins = 0;
/** The sends to /flaky that fail before one gets an answer. */
let flakyFails = 2;

async function bodyOf(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  return Buffer.concat(chunks).toString('utf8');
}

function serve(host: 'a' | 'b') {
  return async (req: IncomingMessage, res: ServerResponse) => {
    const body = await bodyOf(req);
    const hit: Hit = {
      host,
      method: req.method ?? '',
      path: req.url ?? '',
      status: 0,
      auth: req.headers.authorization ?? null,
      cookie: req.headers.cookie ?? null,
      sig: (req.headers['x-signature'] as string | undefined) ?? null,
      body,
    };
    hits.push(hit);
    const send = (status: number, data: unknown, headers: Record<string, string> = {}) => {
      hit.status = status;
      res.writeHead(status, { 'Content-Type': 'application/json', ...headers });
      res.end(JSON.stringify(data));
    };
    const url = new URL(req.url ?? '/', 'http://test');
    if (host === 'b') return send(200, { landed: true });
    if (req.method === 'POST' && url.pathname === '/login') {
      liveToken = `tok-${++logins}`;
      return send(200, { access_token: liveToken });
    }
    if (url.pathname === '/me')
      return liveToken && hit.auth === `Bearer ${liveToken}`
        ? send(200, { user: 'ada' })
        : send(401, { error: 'Log in first.' });
    if (req.method === 'POST' && url.pathname === '/pay') {
      const want = createHmac('sha256', SIGN_KEY).update(body).digest('hex');
      // A careless server: it puts the key back in its answer. Enigma must mask it.
      return send(200, { ok: hit.sig === want, key: SIGN_KEY }, { 'X-Echo-Key': SIGN_KEY });
    }
    if (url.pathname === '/flaky') {
      if (flakyFails > 0) {
        flakyFails--;
        hit.status = -1;
        req.socket.destroy();
        return;
      }
      return send(200, { ok: true });
    }
    if (url.pathname === '/cookie/set')
      return send(
        200,
        { set: url.searchParams.get('v') },
        {
          'Set-Cookie': `sid=${url.searchParams.get('v')}; Path=/`,
        },
      );
    if (url.pathname === '/cookie/echo') return send(200, { cookie: hit.cookie });
    if (url.pathname === '/hop') {
      hit.status = 302;
      res.writeHead(302, { Location: `${originB}/landed` });
      res.end();
      return;
    }
    if (req.method === 'POST' && url.pathname === '/orders') return send(201, { id: 'ord-77' });
    if (url.pathname.startsWith('/orders/'))
      return send(200, { id: url.pathname.slice('/orders/'.length) });
    send(404, { error: 'No such thing.' });
  };
}

async function listen(server: Server): Promise<string> {
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

/** The hits from a place in the list on, as "host METHOD path status". */
const seen = (from: number) =>
  hits.slice(from).map((h) => `${h.host} ${h.method} ${h.path} ${h.status}`);

/** Open a request in the IDE and send it with the Send of its page. */
async function send(moss: Locator, path: string): Promise<Locator> {
  await goToFile(moss, path);
  const page = moss.locator(`[data-testid="pulse-page"][data-path="${path}"]`);
  await page.waitFor();
  await moss.getByTestId('pulse-send').click();
  return page;
}

/** The status of the answer on the page of a request, after a send. */
async function statusOf(page: Locator): Promise<string | null> {
  const card = page.getByTestId('pulse-answer');
  await card.waitFor({ timeout: 30_000 });
  return card.locator('.pl-loop-arrive .pl-code').textContent();
}

/** Write a file of the repo through Enigma, as another tool would: Moss hears of the change. */
async function write(path: string, text: string): Promise<void> {
  await env.engine.call('fs.write', { repoId, path, content: text });
}

/** Paste a text in a part, as the clipboard does. */
function paste(target: Locator, text: string): Promise<void> {
  return target.evaluate((el, t) => {
    const data = new DataTransfer();
    data.setData('text/plain', t);
    el.dispatchEvent(
      new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }),
    );
  }, text);
}

/** Take the values from another place (the switch of the page or of the room). */
async function pickPlace(moss: Locator, place: string): Promise<void> {
  const button = moss.locator(`[data-testid="pulse-place-${place}"]:visible`).first();
  await button.click();
  await expect.poll(() => button.getAttribute('aria-pressed')).toBe('true');
}

const USE = [
  '# Get the order',
  'GET {{base}}/orders/{{orderId}}',
  'Accept: application/json',
  '',
].join('\n');

beforeAll(async () => {
  env = await startEnv({ name: 'pulse-flows' });
  a = createServer(serve('a'));
  b = createServer(serve('b'));
  originA = await listen(a);
  originB = await listen(b);

  root = join(env.base, 'flows');
  const file = (path: string, lines: string[]) => {
    mkdirSync(join(root, path, '..'), { recursive: true });
    writeFileSync(join(root, path), `${lines.join('\n')}\n`);
  };
  // Two places on the same server: the cookies of each stay apart.
  file('local.values', [`base = ${originA}`, `baseUrl = ${originA}`, 'who = local']);
  file('qa.values', [`base = ${originA}`, 'who = qa']);
  file('auth/login.http', [
    '# Log in',
    'POST {{base}}/login',
    'Content-Type: application/json',
    '',
    '{"user":"ada"}',
  ]);
  file('auth/me.http', [
    '# Who am I',
    '# @token ./login.http body.access_token',
    'GET {{base}}/me',
    'Authorization: Bearer {{token}}',
  ]);
  file('pay/pay.http', [
    '# Pay',
    '< {%',
    'pulse.request.headers["X-Signature"] = pulse.sign("hmac-sha256", "pay.signing", pulse.request.body);',
    '%}',
    'POST {{base}}/pay',
    'Content-Type: application/json',
    '',
    '{"amount":19.5}',
  ]);
  file('net/flaky.http', ['# Flaky', '# @retry 2', 'GET {{base}}/flaky']);
  file('net/set-cookie.http', ['# Set a cookie', 'GET {{base}}/cookie/set?v={{who}}']);
  file('net/echo-cookie.http', ['# Echo the cookie', 'GET {{base}}/cookie/echo']);
  file('net/hop.http', ['# Hop', 'GET {{base}}/hop', 'Authorization: Bearer hop-plain-4d2a']);
  // A collection with one version: its snapshots, and a value that a script keeps.
  file('orders/collection.pulse', ['name = Orders']);
  file('orders/v1/version.pulse', ['status = current']);
  file('orders/v1/keep.http', [
    '# Make an order',
    'POST {{base}}/orders',
    'Content-Type: application/json',
    '',
    '{"item":42}',
    '',
    '> {%',
    'pulse.values.set("orderId", pulse.response.json().id);',
    '%}',
  ]);
  writeFileSync(join(root, 'orders/v1/use.http'), USE);
  git(root, env.user, 'init', '-q', '-b', 'main');
  git(root, env.user, 'add', '-A');
  git(root, env.user, 'commit', '-q', '-m', 'The requests');
  repoId = (await env.engine.mount(root)).repo.id;
  // The pages of Moss and the helper `write` change the files of the repo: the repo allows changes (the
  // dev server gives the consent with no dialog, so the dialogs of a minute stay for the tests).
  await env.engine.grant(repoId, 'write');
  // The key of the signatures goes in the vault of the dev server (in memory), with no dialog.
  await env.engine.setSecret('pay.signing', SIGN_KEY);
});

afterAll(async () => {
  await env?.stop();
  for (const s of [a, b]) {
    s?.closeAllConnections();
    await new Promise<void>((done) => (s ? s.close(() => done()) : done()));
  }
});

describe('Pulse: snapshots', () => {
  it('compares a changed request, restores it, and stops when a file changed after the compare', async () => {
    const { page, problems, close } = await newPage(env);
    const moss = await openMoss(page, 'soul');
    const use = join(root, 'orders', 'v1', 'use.http');
    const snaps = () => {
      try {
        return readdirSync(join(root, 'orders', 'v1', '_snapshots')).map((n) =>
          readFileSync(join(root, 'orders', 'v1', '_snapshots', n), 'utf8'),
        );
      } catch {
        return [];
      }
    };
    await moss.getByTestId('moss-app').press('Control+Meta+5');
    const room = moss.getByTestId('moss-pulse');
    await room.getByTestId('pulse-ver-Orders-v1').click();
    await room.getByTestId('pulse-station-use.http').waitFor();
    await room.getByTestId('pulse-snapshots').click();
    const list = room.getByTestId('pulse-snapshots-list');
    const nowRow = list.locator('.pr-sr.is-now');

    // Save a snapshot: one file in the repo, with the text of each request.
    await list.getByTestId('pulse-snapshot-new').click();
    await list.getByLabel('Label of the snapshot').fill('before review');
    await list.getByTestId('pulse-snapshot-save').click();
    await expect.poll(() => snaps().length).toBe(1);
    expect(JSON.parse(snaps()[0] as string).files['use.http']).toBe(USE);
    await nowRow.getByText('the same as “before review”').waitFor();

    // Change a request: Now counts it, and Compare lists the file and its lines.
    await write(
      'orders/v1/use.http',
      USE.replace('Accept: application/json', 'Accept: text/plain'),
    );
    await nowRow.getByText('1 file changed since “before review”').waitFor();
    await list.getByRole('button', { name: /^before review/ }).click();
    await list.getByTestId('pulse-snapshot-compare').click();
    const compare = room.getByTestId('pulse-compare');
    await compare.getByText('1 file differs').waitFor();
    expect(await compare.locator('.pr-cfl button').allTextContents()).toEqual(['Muse.http+1 −1']);
    expect(await compare.locator('.pr-dl4.is-del .pr-x').allTextContents()).toEqual([
      'Accept: application/json',
    ]);
    expect(await compare.locator('.pr-dl4.is-add .pr-x').allTextContents()).toEqual([
      'Accept: text/plain',
    ]);
    await still(compare);
    await shot(page, 'pulse-snapshot-compare');

    // Restore, with a snapshot of now first (on by default): the request is back.
    await compare.getByRole('button', { name: 'Restore…' }).click();
    const sheet = room.getByTestId('pulse-restore');
    await sheet.waitFor();
    expect(await sheet.getByLabel('Save a snapshot of now first').isChecked()).toBe(true);
    expect(await sheet.locator('.pr-rlist').textContent()).toBe('Muse.httprestored');
    await still(sheet);
    await shot(page, 'pulse-snapshot-restore');
    await sheet.getByTestId('pulse-restore-ok').filter({ hasText: 'Restore 1 file' }).click();
    await expect.poll(() => readFileSync(use, 'utf8')).toBe(USE);
    await moss.getByText(/^Restored 1 file of “before review”/).waitFor();
    expect(snaps()).toHaveLength(2);
    const before = snaps()
      .map((t) => JSON.parse(t) as { label: string; files: Record<string, string> })
      .find((s) => s.label === 'Before restoring “before review”');
    expect(before?.files['use.http']).toContain('Accept: text/plain');

    // A change after the compare: the restore stops, and writes nothing.
    await write('orders/v1/use.http', USE.replace('Accept: application/json', 'Accept: text/csv'));
    await nowRow.getByText(/^1 file changed since/).waitFor();
    await list.getByTestId('pulse-snapshot-compare').click();
    await compare.locator('.pr-dl4.is-add .pr-x', { hasText: 'Accept: text/csv' }).waitFor();
    const later = USE.replace('Accept: application/json', 'Accept: text/html');
    await write('orders/v1/use.http', later);
    await compare.getByRole('button', { name: 'Restore…' }).click();
    await sheet.getByTestId('pulse-restore-ok').click();
    await moss.getByText(/use\.http changed after you compared/).waitFor();
    expect(readFileSync(use, 'utf8')).toBe(later);
    expect(snaps()).toHaveLength(2);
    // Compare again (now has the change), and the restore goes.
    await compare.locator('.pr-dl4.is-add .pr-x', { hasText: 'Accept: text/html' }).waitFor();
    await compare.getByRole('button', { name: 'Restore…' }).click();
    await sheet.getByTestId('pulse-restore-ok').click();
    await expect.poll(() => readFileSync(use, 'utf8')).toBe(USE);
    expect(snaps()).toHaveLength(3);
    await noProblems(page, problems);
    await close();
  });
});

describe('Pulse: a token from a login request', () => {
  it('logs in first, and after a 401 logs in again and sends the request once more', async () => {
    const { page, problems, close } = await newPage(env);
    const moss = await openMoss(page, 'soul');
    let from = hits.length;
    const me = await send(moss, 'auth/me.http');
    await expect.poll(() => seen(from)).toEqual(['a POST /login 200', 'a GET /me 200']);
    expect(hits.at(-1)?.auth).toBe('Bearer tok-1');
    expect(await statusOf(me)).toBe('200');

    // The token stays: no login for the next send.
    from = hits.length;
    await moss.getByTestId('pulse-send').click();
    await expect.poll(() => seen(from)).toEqual(['a GET /me 200']);

    // The server ends the token: a 401, a new login, and the request once more.
    liveToken = null;
    from = hits.length;
    await moss.getByTestId('pulse-send').click();
    await expect
      .poll(() => seen(from))
      .toEqual(['a GET /me 401', 'a POST /login 200', 'a GET /me 200']);
    expect(hits.slice(from).map((h) => h.auth)).toEqual(['Bearer tok-1', null, 'Bearer tok-2']);
    await expect.poll(() => me.locator('.pl-loop-arrive .pl-code').textContent()).toBe('200');
    await still(me);
    await shot(page, 'pulse-token');
    await noProblems(page, problems);
    await close();
  });
});

describe('Pulse: a signature from a pre-request script', () => {
  it('names the secret in the consent, sends the right HMAC, and never shows the key', async () => {
    const { page, problems, close } = await newPage(env);
    const moss = await openMoss(page, 'soul');
    const from = hits.length;
    const pay = await send(moss, 'pay/pay.http');
    await expect.poll(() => seen(from)).toEqual(['a POST /pay 200']);
    const hit = hits[from] as Hit;
    expect(hit.body).toBe('{"amount":19.5}');
    expect(hit.sig).toBe(createHmac('sha256', SIGN_KEY).update(hit.body).digest('hex'));
    expect(await statusOf(pay)).toBe('200');
    await pay.locator('.pl-json').getByText('true').waitFor();

    // Enigma asked for the host with the secret of the signature (the dev server said yes), and keeps it
    // with the host.
    // The host had a consent with no secret (an earlier test), so the dialog is the one for more secrets.
    const asks = (await dialogsOf(env, 'Allow web requests')).filter((d) =>
      d.message.includes(`${originA} for the repo`),
    );
    expect(asks.length).toBeGreaterThan(0);
    expect(asks.at(-1)?.message).toContain('Allow Moss to use more secrets with');
    expect(asks.at(-1)?.message).toContain('these secrets with this host: pay.signing.');
    const hosts = await env.engine.call<{ hosts: Array<{ host: string; secrets: string[] }> }>(
      'net.hosts',
      { app: 'moss' },
    );
    expect(hosts.hosts.find((h) => h.host === originA)?.secrets).toContain('pay.signing');

    // The server put the key in its answer: Moss got the mask, in the body and in the header.
    await pay.locator('.pl-json').getByText(`"${MASK}"`).waitFor();
    await still(pay);
    await shot(page, 'pulse-sign');
    await noSecret(page, SIGN_KEY, MASK, true);
    expect(filesWith(env.base, SIGN_KEY)).toEqual([]);
    await noProblems(page, problems);
    await close();
  });
});

describe('Pulse: retries, cookies and redirects', () => {
  it('retries twice, keeps the cookies of each place, and drops Authorization and Cookie for another host', async () => {
    const { page, problems, close } = await newPage(env);
    const moss = await openMoss(page, 'soul');

    // @retry 2: the server fails twice, the third send gets the answer.
    let from = hits.length;
    const flaky = await send(moss, 'net/flaky.http');
    await expect
      .poll(() => seen(from), { timeout: 30_000 })
      .toEqual(['a GET /flaky -1', 'a GET /flaky -1', 'a GET /flaky 200']);
    expect(await statusOf(flaky)).toBe('200');

    // The cookies of each place, in memory.
    const cookieOf = async (path: string) => {
      const n = hits.length;
      await send(moss, path);
      await expect.poll(() => hits.length).toBe(n + 1);
      return hits[n] as Hit;
    };
    expect((await cookieOf('net/set-cookie.http')).path).toBe('/cookie/set?v=local');
    expect((await cookieOf('net/echo-cookie.http')).cookie).toBe('sid=local');
    await pickPlace(moss, 'qa');
    expect((await cookieOf('net/echo-cookie.http')).cookie).toBe(null);
    expect((await cookieOf('net/set-cookie.http')).path).toBe('/cookie/set?v=qa');
    expect((await cookieOf('net/echo-cookie.http')).cookie).toBe('sid=qa');
    await pickPlace(moss, 'local');
    expect((await cookieOf('net/echo-cookie.http')).cookie).toBe('sid=local');

    // A redirect to another host: host a gets Authorization and the cookie, host b gets neither.
    from = hits.length;
    const hop = await send(moss, 'net/hop.http');
    await expect.poll(() => seen(from)).toEqual(['a GET /hop 302', 'b GET /landed 200']);
    expect(hits.slice(from).map((h) => [h.auth, h.cookie])).toEqual([
      ['Bearer hop-plain-4d2a', 'sid=local'],
      [null, null],
    ]);
    expect(await statusOf(hop)).toBe('200');
    // Host b is new: Enigma asked for it, with no secret.
    const asks = (await dialogsOf(env, 'Allow web requests')).filter((d) =>
      d.message.includes(`web requests to ${originB} `),
    );
    expect(
      asks.map((d) => [d.action, d.message.includes('It may use no secret with this host.')]),
    ).toEqual([['Allow', true]]);
    await noProblems(page, problems);
    await close();
  });
});

describe('Pulse: a pasted cURL', () => {
  it('opens the cURL sheet of the room from the ⌃⌘R sheet and from a .http editor', async () => {
    const { page, problems, close } = await newPage(env);
    const moss = await openMoss(page, 'soul');
    const room = moss.getByTestId('moss-pulse');
    const curl = `curl '${originA}/orders/ord-77' -H 'Accept: application/json'`;

    // In the ⌃⌘R sheet: the sheet goes, and the room reads the cURL.
    await moss.getByTestId('moss-app').press('Control+Meta+r');
    const quick = moss.getByTestId('pulse-sheet');
    await quick.waitFor();
    await paste(moss.getByTestId('pulse-sheet-input'), curl);
    await quick.waitFor({ state: 'detached' });
    const sheet = room.getByTestId('pulse-curl');
    await sheet
      .getByTestId('pulse-address')
      .filter({ hasText: /\/orders\/ord-77/ })
      .waitFor();
    await still(sheet);
    await shot(page, 'pulse-curl-from-sheet');
    await page.keyboard.press('Escape');
    await sheet.waitFor({ state: 'detached' });

    // In a .http editor: the file stays as it is, and the room reads the cURL.
    await moss.getByTestId('moss-menu').first().click();
    await moss.getByTestId('moss-menu-soul').click();
    await goToFile(moss, 'auth/login.http');
    const editor = moss.locator('[data-testid="pulse-page"][data-path="auth/login.http"]');
    await editor.waitFor();
    await paste(editor.locator('.cm-content'), curl.replace('ord-77', 'ord-88'));
    await sheet
      .getByTestId('pulse-address')
      .filter({ hasText: /\/orders\/ord-88/ })
      .waitFor();
    await moss.getByText(/^Pulse reads the cURL in its room/).waitFor();
    expect(readFileSync(join(root, 'auth', 'login.http'), 'utf8')).not.toContain('curl');
    await page.keyboard.press('Escape');
    await sheet.waitFor({ state: 'detached' });
    await noProblems(page, problems);
    await close();
  });

  it('changes any part of the paste, sends it, changes it again, and saves what shows', async () => {
    const { page, problems, close } = await newPage(env);
    const moss = await openMoss(page, 'soul');
    const room = moss.getByTestId('moss-pulse');
    await moss.getByTestId('moss-app').press('Control+Meta+5');
    await room.getByTestId('pulse-paste-curl').click();
    const input = room.getByTestId('pulse-curl-input');
    await input.fill(
      `curl '${originA}/wrong?page=1' -H 'Authorization: Bearer ${OLD_TOKEN}' -H 'X-Old: 1' --data '{"n":1}'`,
    );
    await input.press('Meta+Enter');
    const sheet = room.getByTestId('pulse-curl');
    const address = sheet.getByTestId('pulse-address');
    const field = sheet.getByTestId('pulse-address-field');

    // The address, the body, the headers, and the value of the secret (it never shows).
    await address.filter({ hasText: '{{baseUrl}}/wrong?page=1' }).click();
    await field.fill('{{baseUrl}}/orders?page=2');
    await sheet.getByLabel('Body', { exact: true }).fill('{"n":2}');
    await address.filter({ hasText: '{{baseUrl}}/orders?page=2' }).waitFor();
    await sheet.getByTestId('pulse-curl-headers').click();
    await sheet.getByRole('button', { name: 'Remove X-Old' }).click();
    await sheet.getByRole('button', { name: '+ Add a header' }).click();
    await sheet.getByLabel('Name of the header').last().fill('X-Signature');
    await sheet.getByLabel('Value of X-Signature').fill('sig-1');
    await sheet.getByTestId('pulse-curl-secret-edit').click();
    await sheet.getByLabel('New value of Authorization').fill(`Bearer ${NEW_TOKEN}`);
    await sheet.getByLabel('New value of Authorization').press('Enter');
    await sheet.getByLabel('Name of the secret of Authorization').fill('flows.edit');
    await still(sheet);
    await shot(page, 'pulse-curl-changed');
    expect(await sheet.textContent()).not.toMatch(new RegExp(`${OLD_TOKEN}|${NEW_TOKEN}`));

    // ⌘↩ sends what shows. Enigma asks at most three dialogs in a minute, and the tests before this one
    // asked some of them: then Moss says to wait a moment, and the next ⌘↩ sends.
    let from = hits.length;
    await expect
      .poll(
        async () => {
          if (hits.length === from) {
            await sheet.getByLabel('Name of the secret of Authorization').press('Meta+Enter');
            await page.waitForTimeout(1500);
          }
          return seen(from);
        },
        { timeout: 80_000, interval: 4000 },
      )
      .toEqual(['a POST /orders?page=2 201']);
    expect(hits[from]).toMatchObject({
      auth: `Bearer ${NEW_TOKEN}`,
      sig: 'sig-1',
      body: '{"n":2}',
    });

    // The name of the secret is fixed now. Its field keeps the focus, and ⌘↩ still sends from there.
    // After a press on Send (the button is off while it sends), ⌘↩ sends too.
    for (const press of [
      () => page.keyboard.press('Meta+Enter'),
      () => sheet.getByTestId('pulse-curl-send').click(),
      () => page.keyboard.press('Meta+Enter'),
    ]) {
      from = hits.length;
      await press();
      await expect.poll(() => seen(from)).toEqual(['a POST /orders?page=2 201']);
      await expect.poll(() => sheet.getByTestId('pulse-curl-send').isEnabled()).toBe(true);
    }

    // After a send it is still yours: another method, no body, another address, and Return sends.
    await sheet.getByTestId('pulse-method').selectOption('GET');
    await sheet.getByTestId('pulse-curl-body').click();
    await sheet.getByLabel('Body', { exact: true }).fill('');
    await address.click();
    await field.fill('{{baseUrl}}/orders/ord-9');
    from = hits.length;
    await field.press('Enter');
    await expect.poll(() => seen(from), { timeout: 30_000 }).toEqual(['a GET /orders/ord-9 200']);

    // Save writes what shows, and the file names the secret.
    await sheet.getByLabel('Folder').selectOption('net');
    await sheet.getByLabel('File name').fill('edited.http');
    await sheet.getByTestId('pulse-curl-save').click();
    const req = room.getByTestId('pulse-request');
    await req.waitFor({ timeout: 30_000 });
    const text = () => readFileSync(join(root, 'net', 'edited.http'), 'utf8');
    expect(text().split('\n').slice(1)).toEqual([
      'GET {{baseUrl}}/orders/ord-9',
      'Authorization: Bearer {{secret:flows.edit}}',
      'X-Signature: sig-1',
      '',
    ]);

    // The page of a request: the address and the method change in place. Send tries them, Save keeps them.
    await req.getByTestId('pulse-address').click();
    await req.getByTestId('pulse-address-field').fill('{{baseUrl}}/orders/ord-10');
    from = hits.length;
    await req.getByTestId('pulse-address-field').press('Enter');
    await expect.poll(() => seen(from), { timeout: 30_000 }).toEqual(['a GET /orders/ord-10 200']);
    await req.getByTestId('pulse-line-foot').getByText('GET {{baseUrl}}/orders/ord-9').waitFor();
    expect(text()).toContain('GET {{baseUrl}}/orders/ord-9\n');
    await shot(page, 'pulse-address-changed');
    await req.getByTestId('pulse-line-save').click();
    await expect.poll(text).toContain('GET {{baseUrl}}/orders/ord-10\n');
    await req.getByTestId('pulse-line-foot').waitFor({ state: 'detached' });
    await req.getByTestId('pulse-method').selectOption('DELETE');
    await req.getByTestId('pulse-chip-body').waitFor();
    await req.getByRole('button', { name: 'Put it back' }).click();
    await req.getByTestId('pulse-line-foot').waitFor({ state: 'detached' });
    expect(await req.getByTestId('pulse-method').inputValue()).toBe('GET');
    // Esc in the field puts back the address from before.
    await req.getByTestId('pulse-address').click();
    await req.getByTestId('pulse-address-field').fill('nope');
    await req.getByTestId('pulse-address-field').press('Escape');
    await req.getByTestId('pulse-address').filter({ hasText: '/orders/ord-10' }).waitFor();
    expect(await req.getByTestId('pulse-line-foot').count()).toBe(0);
    expect(text()).not.toMatch(new RegExp(`${OLD_TOKEN}|${NEW_TOKEN}`));
    await noProblems(page, problems);
    await close();
  });
});

describe('Pulse: a value that a script keeps', () => {
  it('keeps a value of a post-response script, uses it in the next request, and Clear removes it', async () => {
    const { page, problems, close } = await newPage(env);
    const moss = await openMoss(page, 'soul');
    let from = hits.length;
    await send(moss, 'orders/v1/keep.http');
    await expect.poll(() => seen(from)).toEqual(['a POST /orders 201']);
    from = hits.length;
    const use = await send(moss, 'orders/v1/use.http');
    await expect.poll(() => seen(from)).toEqual(['a GET /orders/ord-77 200']);
    expect(await statusOf(use)).toBe('200');

    // The values from scripts, in the room: Clear removes them.
    await moss.getByTestId('moss-app').press('Control+Meta+5');
    const room = moss.getByTestId('moss-pulse');
    await room.getByTestId('pulse-places').first().click();
    const values = room.getByTestId('pulse-run-values');
    await values.locator('.pr-row', { hasText: 'orderId' }).getByText('ord-77').waitFor();
    await values.scrollIntoViewIfNeeded();
    await still(values);
    await shot(page, 'pulse-run-values');
    await values.getByTestId('pulse-run-values-clear').click();
    await values.getByText(/^No value yet/).waitFor();
    expect(await values.locator('.pr-row').count()).toBe(0);

    // The request has no value now: nothing goes.
    await moss.getByTestId('moss-menu').first().click();
    await moss.getByTestId('moss-menu-soul').click();
    from = hits.length;
    const again = await send(moss, 'orders/v1/use.http');
    await again.getByText('No value for orderId in local.values').first().waitFor();
    expect(seen(from)).toEqual([]);
    await noProblems(page, problems);
    await close();
  });
});
