/**
 * End to end: Pulse, the runner of web requests of Moss, in a window of Rumi.
 * The host is a small web server of the test on 127.0.0.1. It answers JSON
 * and it wants a bearer token. It keeps a list of the requests that it got.
 *
 * - The repo has a set of two requests (api/*.http) and a place
 *   (local.values). The requests name the token as {{secret:shop.token}}.
 *   The token is a user secret in the vault of Rumi.
 * - ⌘↩ sends the request in front. The host is new for this repo, so Rumi
 *   asks first (the test confirmations say yes); the consent is for this
 *   repo only. The answer shows its status, its time and its checks: one
 *   check passes, one fails. The hosts chip shows the host.
 * - The secret value never shows: not in the frame of Moss, not in the
 *   desktop, not in the headers of the answer, not in the storage of Moss,
 *   not in the audit log and not in a file. The server got the right token.
 * - ⇧⌘↩ shows the plan of the set first (each request, its host and where
 *   its secret goes) and sends nothing: Esc puts it away, ↩ runs the set in
 *   the order of the file names. ⌃⌘R opens the sheet over another IDE, and
 *   the sheet sends. ⌃⌘5 opens the room of Pulse.
 * - No CSP violation and no console error.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import type { Frame, FrameLocator, Locator, Page } from 'playwright-core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  git,
  noProblems,
  openDesktop,
  openMoss,
  type Rumi,
  rumiModule,
  shot,
  startRumi,
} from './harness.ts';

/** The value of the secret. The test puts it in the vault; Moss must never see it. */
const TOKEN = 'pulse-e2e-7c41d9a02f6b38e5';
/** The text that Rumi puts in place of a secret value in an answer. */
const { MASK } = await rumiModule<{ MASK: string }>('kernel/src/term/masker.ts');

/** A request that the test server got. */
interface Hit {
  method: string;
  path: string;
  auth: string | null;
  agent: string | null;
}

let rumi: Rumi;
let server: Server;
/** The repo of the requests: the consents of Moss are for it only. */
let repoId: string;
/** The origin of the test server: "http://127.0.0.1:<port>". */
let origin: string;
/** The host for people: "127.0.0.1:<port>". */
let host: string;
const hits: Hit[] = [];

/**
 * The test server. It wants the token, and it is careless: it puts the
 * Authorization header that it got back in the answer, in a header and in
 * the body. Rumi must mask it before Moss gets the answer.
 */
function answer(req: IncomingMessage, res: ServerResponse): void {
  req.resume();
  const auth = req.headers.authorization ?? null;
  hits.push({
    method: req.method ?? '',
    path: req.url ?? '',
    auth,
    agent: req.headers['user-agent'] ?? null,
  });
  const send = (status: number, body: unknown) => {
    res.writeHead(status, { 'Content-Type': 'application/json', 'X-Seen-Auth': auth ?? 'none' });
    res.end(JSON.stringify(body));
  };
  if (auth !== `Bearer ${TOKEN}`) send(401, { error: 'Give a valid token.' });
  else if (req.method === 'GET' && req.url === '/items/42')
    send(200, { id: 42, name: 'Lamp', price: 19.5, seen: auth });
  else if (req.method === 'GET' && req.url === '/items')
    send(200, {
      items: [
        { id: 42, name: 'Lamp' },
        { id: 7, name: 'Desk' },
      ],
      total: 2,
    });
  else send(404, { error: 'No such item.' });
}

/** Open a file with Go to File. */
async function goToFile(moss: FrameLocator, name: string): Promise<void> {
  await moss.getByTestId('moss-app').press('Meta+p');
  await moss.getByTestId('code-palette-input').fill(name);
  await moss
    .getByTestId('code-palette')
    .getByText(name.split('/').pop() as string)
    .first()
    .waitFor();
  await moss.getByTestId('code-palette-input').press('Enter');
}

async function newPage(): Promise<{ page: Page; problems: string[]; close(): Promise<void> }> {
  const context = await rumi.browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await context.newPage();
  const problems = await openDesktop(rumi, page);
  return { page, problems, close: () => context.close() };
}

/** Wait until the motion of a part ends (each animation of it is done). */
async function still(part: Locator): Promise<void> {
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

/** The page of Moss in its frame (not the frame that clears the storage of a removed app). */
function mossPage(page: Page): Frame {
  const frame = page
    .frames()
    .find((f) => /^http:\/\/moss\.localhost:\d+\//.test(f.url()) && !f.url().includes('/__rumi/'));
  if (!frame) throw new Error('The page has no frame of Moss.');
  return frame;
}

/**
 * All the text of a frame: its DOM with its attributes, the DOM in each
 * shadow root (the editor of Moss is in one), and the values of its fields.
 */
function deepText(frame: Frame): Promise<string> {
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
function mossStorage(frame: Frame): Promise<string> {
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
 * The secret value is in no frame of the page (Moss, the desktop and each
 * other frame), and not in the storage of Moss. The masked value is in the
 * kept answers (the test server put the token in its answer), and on the
 * screen when an answer with it shows (`shown`).
 */
async function noSecret(page: Page, shown: boolean): Promise<void> {
  const app = await deepText(mossPage(page));
  expect(app).toContain('data-testid="moss-app"');
  if (shown) expect(app).toContain(`Bearer ${MASK}`);
  expect(app).not.toContain(TOKEN);
  const desktop = await deepText(page.mainFrame());
  expect(desktop).toContain('data-testid="appframe-frame-moss"');
  expect(desktop).not.toContain(TOKEN);
  for (const frame of page.frames())
    if (!frame.isDetached()) expect(await deepText(frame)).not.toContain(TOKEN);
  const kept = await mossStorage(mossPage(page));
  expect(kept).toContain(`Bearer ${MASK}`);
  expect(kept).not.toContain(TOKEN);
}

/** The files under a folder that have a text in them. */
function filesWith(dir: string, text: string): string[] {
  const out: string[] = [];
  for (const e of readdirSync(dir, { withFileTypes: true, recursive: true })) {
    if (!e.isFile()) continue;
    const path = join(e.parentPath, e.name);
    if (readFileSync(path).includes(text)) out.push(path);
  }
  return out;
}

interface AuditRecord {
  call: string;
  decision: string;
  principal: { kind: string; id: string };
  meta?: Record<string, unknown>;
}

async function auditOf(call: string): Promise<AuditRecord[]> {
  const r = await rumi.cli.call<{ records: AuditRecord[] }>('audit.tail', { limit: 2000 });
  return r.records.filter((x) => x.call === call);
}

beforeAll(async () => {
  rumi = await startRumi({ name: 'pulse' });
  server = createServer(answer);
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const port = (server.address() as AddressInfo).port;
  origin = `http://127.0.0.1:${port}`;
  host = `127.0.0.1:${port}`;

  // The repo: a place with the values, and a set of two requests.
  const root = join(rumi.base, 'shop-api');
  mkdirSync(join(root, 'api'), { recursive: true });
  writeFileSync(
    join(root, 'local.values'),
    `# The test server\nbase = ${origin}\nbaseUrl = ${origin}\nid = 42\n`,
  );
  // The places of the app in its .env files: Pulse finds them in the code (only the web address).
  writeFileSync(
    join(root, '.env.staging'),
    'API_URL=https://staging.api.shopdemo.dev\nAPI_KEY=k_9f8e7d6c5b4a\n',
  );
  writeFileSync(join(root, '.env.production'), 'API_URL=https://api.shopdemo.dev\n');
  writeFileSync(
    join(root, 'api', 'get-item.http'),
    [
      '# Get one item',
      'GET {{base}}/items/{{id}}',
      'Accept: application/json',
      'Authorization: Bearer {{secret:shop.token}}',
      '',
      '> status == 200',
      '> body.price == 25',
      '',
    ].join('\n'),
  );
  writeFileSync(
    join(root, 'api', 'list-items.http'),
    [
      '# List the items',
      'GET {{base}}/items',
      'Accept: application/json',
      'Authorization: Bearer {{secret:shop.token}}',
      '',
      '> status == 200',
      '> body.total exists',
      '',
    ].join('\n'),
  );
  git(root, rumi.user, 'init', '-q', '-b', 'main');
  git(root, rumi.user, 'add', '-A');
  git(root, rumi.user, 'commit', '-q', '-m', 'The requests of the shop API');
  repoId = (await rumi.cli.call<{ repo: { id: string } }>('repo.mount', { path: root })).repo.id;
  // The CLI has each capability of the user: it puts the token in the vault (a memory vault here).
  await rumi.cli.call('secret.set', { name: 'shop.token', value: TOKEN });
});

afterAll(async () => {
  await rumi?.stop();
  server?.closeAllConnections();
  await new Promise<void>((done) => (server ? server.close(() => done()) : done()));
});

describe('Pulse: a request to a new host', () => {
  it('asks Rumi for the host, then shows the status, the time and the checks of the answer', async () => {
    const { page, problems, close } = await newPage();
    const moss = await openMoss(page, 'soul');
    await goToFile(moss, 'api/get-item.http');
    const request = moss.getByTestId('pulse-page');
    await request.waitFor();
    expect(await request.getAttribute('data-path')).toBe('api/get-item.http');
    const editor = moss.getByTestId('code-editor');
    // The address with the values of the place, after the request line.
    await editor.locator('.pl-inlay', { hasText: `${origin}/items/42` }).waitFor();
    // The host is new: Rumi asks first. No host is allowed yet.
    await moss.getByTestId('pulse-answer-hold').getByText(`${host} is a new host`).waitFor();
    await moss.getByTestId('pulse-hold-words').filter({ hasText: 'Rumi asks you first' }).waitFor();
    await moss.getByTestId('pulse-hosts').getByText('None yet').waitFor();
    expect(await moss.getByTestId('pulse-hosts-chip').count()).toBe(0);
    await shot(page, 'pulse-new-host');

    // ⌘↩ in the request sends it.
    await editor.locator('.cm-line', { hasText: 'Get one item' }).click();
    await page.keyboard.press('Meta+Enter');
    const card = moss.getByTestId('pulse-answer');
    await card.waitFor({ timeout: 30_000 });

    // Rumi asked in its dialog (the test confirmations said yes), and keeps the host with the
    // secret, for this repo.
    await expect
      .poll(async () =>
        (await auditOf('net.allow')).map((r) => [
          r.principal.kind,
          r.decision,
          r.meta?.host,
          r.meta?.repoId,
        ]),
      )
      .toEqual([['app', 'confirm-allow', origin, repoId]]);
    const hosts = await rumi.cli.call<{
      hosts: Array<{ host: string; secrets: string[]; repoId: string }>;
    }>('net.hosts', { app: 'moss' });
    expect(hosts.hosts.map((h) => [h.host, h.secrets, h.repoId])).toEqual([
      [origin, ['shop.token'], repoId],
    ]);
    // Rumi sent the request (its User-Agent), with the token in place of the name of the secret.
    expect(hits).toEqual([
      { method: 'GET', path: '/items/42', auth: `Bearer ${TOKEN}`, agent: 'Rumi' },
    ]);

    // The status, and the time in its real phases (an address of this computer: no name lookup, no secure link).
    expect(await card.locator('.pl-loop-arrive .pl-code').textContent()).toBe('200');
    expect(await card.locator('.pl-loop-arrive .pl-word').textContent()).toBe('OK');
    expect(await card.locator('.pl-loop-size').textContent()).toMatch(
      /^(<0\.1|\d+(\.\d)?) ms · \d+ B$/,
    );
    expect(await card.locator('.pl-lab i').allTextContents()).toEqual([
      'Connect',
      'First byte',
      'Done',
    ]);
    expect(await card.locator('.pl-lab b').allTextContents()).toEqual([
      expect.stringMatching(/ ms$/),
      expect.stringMatching(/ ms$/),
      expect.stringMatching(/ ms$/),
    ]);
    await card.locator('.pl-json').getByText('"Lamp"').waitFor();
    // The checks, after their lines and in their gutter: the status passes, the price fails.
    const pass = editor.locator('.cm-line', { hasText: 'status == 200' }).locator('.pl-got');
    expect(await pass.getAttribute('class')).toContain('is-ok');
    expect(await pass.textContent()).toBe('200');
    const fail = editor.locator('.cm-line', { hasText: 'body.price == 25' }).locator('.pl-got');
    expect(await fail.getAttribute('class')).toContain('is-bad');
    expect(await fail.textContent()).toBe('got 19.5· wanted 25');
    expect(await editor.locator('.pl-picks .pl-pick.is-ok').allTextContents()).toEqual(['1']);
    expect(await editor.locator('.pl-picks .pl-pick.is-bad').allTextContents()).toEqual(['2']);
    expect(await card.getAttribute('class')).toContain('is-bad');
    expect(await moss.getByTestId('pulse-status').textContent()).toBe('Request · local');
    expect(await moss.getByTestId('pulse-status').locator('.pl-req-dot.is-bad').count()).toBe(1);
    expect(await moss.getByTestId('pulse-send').textContent()).toContain('Send again');
    await still(card);
    await shot(page, 'pulse-answer');

    // The host is on the page, with its End, and in the hosts chip of the top bar.
    await moss.getByTestId('pulse-hosts').getByText(host).waitFor();
    await moss.getByTestId(`pulse-end-${host}`).waitFor();
    const chip = moss.getByTestId('pulse-hosts-chip');
    expect(await chip.textContent()).toBe('1');
    await chip.click();
    const sheet = moss.getByTestId('pulse-hosts-sheet');
    await sheet.getByText(host).waitFor();
    await sheet.getByText(/^since today, \d\d:\d\d$/).waitFor();
    await shot(page, 'pulse-hosts');
    await page.keyboard.press('Escape');
    await sheet.waitFor({ state: 'detached' });

    await noSecret(page, true);
    await noProblems(page, problems);
    await close();
  });
});

describe('Pulse: the secret stays in Rumi', () => {
  it('masks the secret in the answer, and Moss, the desktop and the files of Rumi never have it', async () => {
    const { page, problems, close } = await newPage();
    const moss = await openMoss(page, 'soul');
    await goToFile(moss, 'api/get-item.http');
    await moss.getByTestId('pulse-page').waitFor();
    // The host is known now: Rumi does not ask again.
    await moss.getByTestId('pulse-hosts').getByText(host).waitFor();
    await moss
      .getByTestId('code-editor')
      .locator('.pl-inlay', { hasText: `${origin}/items/42` })
      .waitFor();
    expect(await moss.getByTestId('pulse-answer-hold').count()).toBe(0);
    // The editor shows the name of the secret as a masked chip, never a value.
    await moss
      .getByTestId('code-editor')
      .locator('.pl-stok', { hasText: 'secret:shop.token' })
      .waitFor();
    await moss
      .getByTestId('code-editor')
      .locator('.pl-inlay', { hasText: 'from the vault' })
      .waitFor();

    const from = hits.length;
    await moss.getByTestId('pulse-send').click();
    const card = moss.getByTestId('pulse-answer');
    await card.waitFor({ timeout: 30_000 });
    await expect.poll(() => hits.length).toBe(from + 1);
    expect(hits[from]).toEqual({
      method: 'GET',
      path: '/items/42',
      auth: `Bearer ${TOKEN}`,
      agent: 'Rumi',
    });
    // Rumi asks once for each host: no new dialog.
    expect(await auditOf('net.allow')).toHaveLength(1);

    // The headers of the answer: the header with the token shows the mask.
    await card.getByTestId('pulse-headers').click();
    const shown = await card.locator('.pl-headers').evaluate((dl) => {
      const out: Record<string, string> = {};
      for (const dt of dl.querySelectorAll('dt'))
        out[(dt.textContent ?? '').toLowerCase()] = dt.nextElementSibling?.textContent ?? '';
      return out;
    });
    expect(shown['x-seen-auth']).toBe(`Bearer ${MASK}`);
    expect(shown['content-type']).toBe('application/json');
    expect(JSON.stringify(shown)).not.toContain(TOKEN);
    // The body too: the server put the token in it, and Moss got the mask.
    await card.locator('.pl-json').getByText(`"Bearer ${MASK}"`).waitFor();
    await still(card);
    await shot(page, 'pulse-headers');

    await noSecret(page, true);
    // The audit log keeps the host and the path, never a header or a secret.
    await expect.poll(async () => (await auditOf('net.send')).length).toBeGreaterThanOrEqual(2);
    const sends = await auditOf('net.send');
    expect(sends.every((r) => r.meta?.host === origin && r.meta?.repoId === repoId)).toBe(true);
    expect(JSON.stringify(sends)).not.toContain(TOKEN);
    // No file of Rumi has the value: not its store, not its audit log, not the repo.
    expect(filesWith(rumi.base, TOKEN)).toEqual([]);
    await noProblems(page, problems);
    await close();
  });
});

describe('Pulse: the set, the sheet and the room', () => {
  it('runs the set in the order of the file names, sends from the sheet over Gusto, and opens the room', async () => {
    const { page, problems, close } = await newPage();
    const moss = await openMoss(page, 'soul');
    await goToFile(moss, 'api/get-item.http');
    await moss.getByTestId('pulse-page').waitFor();

    // ⇧⌘↩ shows the plan of the set first: each request, its host and where its secret goes.
    const from = hits.length;
    await moss.getByTestId('code-editor').locator('.cm-line', { hasText: 'Get one item' }).click();
    await page.keyboard.press('Meta+Shift+Enter');
    const plan = moss.getByTestId('pulse-plan');
    await plan.waitFor();
    expect(
      await plan
        .locator('.pl-plan-item')
        .evaluateAll((els) =>
          els.map((e) =>
            [
              e.querySelector('.pl-plan-title')?.textContent,
              e.querySelector('.pl-meth')?.textContent,
              e.querySelector('.pl-plan-host')?.textContent,
              e.querySelector('.pl-plan-where')?.textContent,
            ].join(' | '),
          ),
        ),
    ).toEqual([
      `Get one item | GET | ${host} | in the header Authorization`,
      `List the items | GET | ${host} | in the header Authorization`,
    ]);
    await plan.locator('.pl-secret', { hasText: 'shop.token' }).first().waitFor();
    await moss.getByTestId('pulse-plan-send').filter({ hasText: 'Send 2 requests' }).waitFor();
    await still(plan);
    await shot(page, 'pulse-plan');
    // Esc puts the plan away: nothing was sent.
    await page.keyboard.press('Escape');
    await plan.waitFor({ state: 'detached' });
    expect(hits.length).toBe(from);
    // ⇧⌘↩ again, then ↩: the two requests of api/ go, one after the other.
    await moss.getByTestId('code-editor').locator('.cm-line', { hasText: 'Get one item' }).click();
    await page.keyboard.press('Meta+Shift+Enter');
    await plan.waitFor();
    await page.keyboard.press('Enter');
    await plan.waitFor({ state: 'detached' });
    const line = moss.getByTestId('pulse-runline');
    await line.getByText('3 of 4 checks passed').waitFor({ timeout: 30_000 });
    expect(hits.slice(from).map((h) => h.path)).toEqual(['/items/42', '/items']);
    expect(hits.slice(from).every((h) => h.auth === `Bearer ${TOKEN}`)).toBe(true);
    expect(await line.textContent()).toContain('api · the set ran in order');
    expect(
      await line
        .locator('.pl-bead')
        .evaluateAll((els) => els.map((e) => `${e.getAttribute('title')} ${e.className}`)),
    ).toEqual(['1. Get one item pl-bead is-bad', '2. List the items pl-bead is-done']);
    await moss.getByTestId('pulse-run-set').waitFor();
    await moss.getByTestId('pulse-hosts').getByText(host).waitFor();
    await still(moss.getByTestId('pulse-answer'));
    await shot(page, 'pulse-set');

    // ⌃⌘R over another IDE: the sheet finds a request by its title, and ⌘↩ sends it.
    await moss.getByTestId('moss-menu').first().click();
    await moss.getByTestId('moss-menu-gusto').click();
    await moss.getByTestId('moss-gusto').waitFor();
    await moss.getByTestId('moss-app').press('Control+Meta+r');
    const sheet = moss.getByTestId('pulse-sheet');
    await sheet.waitFor();
    await moss.getByTestId('pulse-sheet-input').fill('list items');
    await sheet.getByRole('heading', { name: 'List the items' }).waitFor();
    await sheet.locator('.pl-secret', { hasText: 'shop.token' }).waitFor();
    await sheet.getByTestId('pulse-hosts').getByText(host).waitFor();
    const before = hits.length;
    await moss.getByTestId('pulse-sheet-input').press('Meta+Enter');
    await expect.poll(() => hits.length).toBe(before + 1);
    expect(hits[before]?.path).toBe('/items');
    // The answer of the sheet: its status, its time, the same body as the run of the set, the checks.
    await sheet.getByText(/^Same as the last answer, \d\d:\d\d$/).waitFor({ timeout: 30_000 });
    expect(await sheet.locator('.pl-sahead .pl-code').textContent()).toBe('200');
    expect(await sheet.locator('.pl-sahead .pl-q').first().textContent()).toMatch(/^\d+ ms$/);
    expect(await sheet.locator('.pl-ckrow .pl-got.is-ok').count()).toBe(2);
    await sheet.locator('.pl-json').getByText('"Desk"').waitFor();
    await moss.getByTestId('pulse-sheet-send').filter({ hasText: 'Send again' }).waitFor();
    await still(sheet);
    await shot(page, 'pulse-sheet');
    await page.keyboard.press('Escape');
    await sheet.waitFor({ state: 'detached' });

    // ⌃⌘5: the room of Pulse. The set is one Relay of stations, in the order of the file names.
    await moss.getByTestId('moss-app').press('Control+Meta+5');
    const room = moss.getByTestId('moss-pulse');
    await room.waitFor();
    await room.getByTestId('pulse-rail').getByTestId('pulse-set-api').waitFor();
    expect(
      await room
        .locator('[data-testid^="pulse-station-"]')
        .evaluateAll((els) => els.map((e) => e.getAttribute('data-testid'))),
    ).toEqual(['pulse-station-get-item.http', 'pulse-station-list-items.http']);
    await room.getByRole('heading', { name: 'Api', exact: true }).waitFor();
    await room.locator('.pr-settitle').getByText('3 of 4 checks passed').waitFor();
    // The request with a failed check is in front: its answer shows under the rail.
    await room
      .getByTestId('pulse-station')
      .getByRole('heading', { name: 'Get one item' })
      .waitFor();
    await room
      .getByTestId('pulse-station')
      .locator('[data-testid="pulse-status"][data-status="200"]')
      .waitFor();
    await room.getByTestId('pulse-room-send').waitFor();
    await room.locator('.pl-wfoot').getByTestId('pulse-hosts').getByText(host).waitFor();
    await still(room.getByTestId('pulse-set'));
    await shot(page, 'pulse-room');
    // Where the values come from: the place, the name of the secret and its host.
    await room.getByTestId('pulse-places').click();
    await room.getByRole('heading', { name: 'Where the values come from' }).waitFor();
    await room.getByTestId('pulse-from').locator('.pl-val', { hasText: origin }).waitFor();
    await room.locator('.pl-vfile.is-on').getByText('local.values').waitFor();
    await room.locator('.pl-srow[data-s="shop.token"]').getByText(`Allowed for ${host}`).waitFor();
    await shot(page, 'pulse-places');

    await noSecret(page, false);
    await noProblems(page, problems);
    await close();
  });
});

describe('Pulse: the room', () => {
  it('opens a request of the Relay, shows its views, keeps a check after you write it, and copies it as cURL', async () => {
    const { page, problems, close } = await newPage();
    const moss = await openMoss(page, 'soul');
    await moss.getByTestId('moss-app').press('Control+Meta+5');
    const room = moss.getByTestId('moss-pulse');
    await room.getByTestId('pulse-station-get-item.http').click();
    await room.getByTestId('pulse-open-request').click();
    const req = room.getByTestId('pulse-request');
    await req.waitFor();
    await req.getByTestId('pulse-capsule').waitFor();
    const before = hits.length;
    await req.getByTestId('pulse-send').click();
    await expect.poll(() => hits.length).toBe(before + 1);
    const answer = req.getByTestId('pulse-answer');
    await answer
      .locator('[data-testid="pulse-status"][data-status="200"]')
      .waitFor({ timeout: 30_000 });
    await still(answer);
    await shot(page, 'pulse-request-capsule');

    // The views of the answer: a table, the shape, the stats.
    for (const view of ['table', 'shape', 'raw', 'stats']) {
      await answer.getByTestId(`pulse-view-${view}`).click();
      await answer.locator('.pr-vb').waitFor();
    }
    await shot(page, 'pulse-request-stats');
    await answer.getByTestId('pulse-view-tree').click();

    // The card of a part: the headers, with the secret as a name.
    await req.getByTestId('pulse-chip-headers').click();
    const card = room.getByTestId('pulse-card-headers');
    await card.waitFor();
    await card.getByText('Accept').first().waitFor();
    await shot(page, 'pulse-card-headers');
    await page.keyboard.press('Escape');
    await card.waitFor({ state: 'detached' });

    // A value of the answer under the lens: a check of it waits in Changes to write.
    await answer.locator('[data-path="body.name"]').first().click();
    const lens = room.getByTestId('pulse-lens');
    await lens.waitFor();
    await shot(page, 'pulse-lens');
    await lens.getByTestId('pulse-lens-equals').click();
    await req.getByTestId('pulse-tray').waitFor();
    // Nothing is written yet.
    expect(readFileSync(join(rumi.base, 'shop-api', 'api', 'get-item.http'), 'utf8')).not.toContain(
      'body.name ==',
    );
    await req.getByTestId('pulse-tray').click();
    const tray = room.getByTestId('pulse-tray-sheet');
    await tray.getByText('> body.name == "Lamp"').waitFor();
    await shot(page, 'pulse-tray');
    await tray.getByTestId('pulse-write-all').click();
    await expect
      .poll(() => readFileSync(join(rumi.base, 'shop-api', 'api', 'get-item.http'), 'utf8'))
      .toContain('> body.name == "Lamp"');

    // The tries: each send, the original pinned.
    await answer.getByTestId('pulse-tries').click();
    await room.getByTestId('pulse-tries-card').waitFor();
    await shot(page, 'pulse-tries');
    await page.keyboard.press('Escape');

    // Copy as cURL: the secret stays a name.
    await req.getByTestId('pulse-copy-code').click();
    const copy = room.getByTestId('pulse-copy-text');
    await copy.waitFor();
    expect(await copy.textContent()).toContain(`curl '${origin}/items/42'`);
    expect(await copy.textContent()).toContain('{{secret:shop.token}}');
    await shot(page, 'pulse-copy');
    await page.keyboard.press('Escape');

    await noSecret(page, true);
    await noProblems(page, problems);
    await close();
  });

  it('writes a post-response script in the studio: it tests the answer and keeps a value', async () => {
    const { page, problems, close } = await newPage();
    const moss = await openMoss(page, 'soul');
    await moss.getByTestId('moss-app').press('Control+Meta+5');
    const room = moss.getByTestId('moss-pulse');
    await room.getByTestId('pulse-station-list-items.http').click();
    await room.getByTestId('pulse-open-request').click();
    const req = room.getByTestId('pulse-request');
    await req.getByTestId('pulse-chip-scripts').click();
    const studio = room.getByTestId('pulse-studio');
    await studio.waitFor();
    await studio.getByTestId('pulse-studio-post').click();
    await studio.getByRole('button', { name: /Keep a value/ }).click();
    await studio.getByRole('button', { name: /Status is 2xx/ }).click();
    await studio.getByTestId('pulse-studio-save').click();
    await expect
      .poll(() => readFileSync(join(rumi.base, 'shop-api', 'api', 'list-items.http'), 'utf8'))
      .toContain('pulse.values.set("id", pulse.response.json().id);');
    const before = hits.length;
    await studio.getByTestId('pulse-studio-send').click();
    await expect.poll(() => hits.length).toBe(before + 1);
    await studio.locator('.pr-tr2').getByText('status is 2xx').waitFor({ timeout: 30_000 });
    await studio.locator('.pr-tr2 .pr-pick.is-ok').first().waitFor();
    await still(studio);
    await shot(page, 'pulse-studio');
    await page.keyboard.press('Escape');
    await studio.waitFor({ state: 'detached' });
    await noProblems(page, problems);
    await close();
  });

  it('pastes a cURL: its token goes to the vault, the file names it, and the request goes', async () => {
    const { page, problems, close } = await newPage();
    const moss = await openMoss(page, 'soul');
    await moss.getByTestId('moss-app').press('Control+Meta+5');
    const room = moss.getByTestId('moss-pulse');
    await room.getByTestId('pulse-paste-curl').click();
    const sheet = room.getByTestId('pulse-curl');
    await sheet.waitFor();
    await shot(page, 'pulse-curl-paste');
    await room
      .getByTestId('pulse-curl-input')
      .fill(
        `curl '${origin}/items' -H 'Accept: application/json' -H 'Authorization: Bearer ${TOKEN}' --compressed`,
      );
    await room.getByTestId('pulse-curl-input').press('Meta+Enter');
    const fill = sheet.getByTestId('pulse-curl-fill');
    await fill.getByText('{{baseUrl}}/items').waitFor();
    await fill.getByText('local', { exact: true }).waitFor();
    // The file name of the paste is taken: another one.
    await sheet.getByLabel('File name').fill('all-items.http');
    await sheet.getByLabel('Name of the secret of Authorization').fill('items.token');
    await still(sheet);
    await shot(page, 'pulse-curl');
    await sheet.getByTestId('pulse-curl-save').click();
    await room.getByTestId('pulse-request').waitFor({ timeout: 30_000 });
    const text = readFileSync(join(rumi.base, 'shop-api', 'api', 'all-items.http'), 'utf8');
    expect(text).toContain('GET {{baseUrl}}/items');
    expect(text).toContain('Authorization: Bearer {{secret:items.token}}');
    expect(text).not.toContain(TOKEN);
    // Rumi asked to keep the secret, then the request goes with it.
    await expect.poll(async () => (await auditOf('secret.add')).length).toBe(1);
    const before = hits.length;
    await room.getByTestId('pulse-request').getByTestId('pulse-send').click();
    await expect.poll(() => hits.length).toBe(before + 1);
    expect(hits[before]?.auth).toBe(`Bearer ${TOKEN}`);
    await room
      .getByTestId('pulse-request')
      .locator('[data-testid="pulse-status"][data-status="200"]')
      .waitFor({ timeout: 30_000 });
    await noSecret(page, false);
    await noProblems(page, problems);
    await close();
  });

  it('finds the places of the API in the code, and writes the file of one that you accept', async () => {
    const { page, problems, close } = await newPage();
    const moss = await openMoss(page, 'soul');
    await moss.getByTestId('moss-app').press('Control+Meta+5');
    const room = moss.getByTestId('moss-pulse');
    await room.getByTestId('pulse-places').first().click();
    const found = room.getByTestId('pulse-found');
    await found.getByText('https://staging.api.shopdemo.dev').waitFor({ timeout: 30_000 });
    await found.getByText('https://api.shopdemo.dev').waitFor();
    // Only the web address left the .env file: not its key.
    expect(await found.textContent()).not.toContain('k_9f8e7d6c5b4a');
    await found.scrollIntoViewIfNeeded();
    await still(found);
    await shot(page, 'pulse-found');
    await found
      .getByTestId('pulse-found-row')
      .filter({ hasText: 'https://staging.api.shopdemo.dev' })
      .getByTestId('pulse-found-accept')
      .click();
    await room.getByTestId('pulse-accept').waitFor();
    await shot(page, 'pulse-accept');
    await room.getByTestId('pulse-accept-ok').click();
    await expect
      .poll(() => {
        try {
          return readFileSync(join(rumi.base, 'shop-api', 'api', 'staging.values'), 'utf8');
        } catch {
          return '';
        }
      })
      .toContain('baseUrl = https://staging.api.shopdemo.dev');
    await noProblems(page, problems);
    await close();
  });

  it('shows the other layouts of Settings: a request as a dialogue and as a sentence, a set as a list', async () => {
    const { page, problems, close } = await newPage();
    const moss = await openMoss(page, 'soul');
    const pick = async (row: string, id: string) => {
      await moss.getByTestId('moss-app').press('Meta+,');
      const r = moss.getByTestId(`moss-settings-${row}`);
      await r.waitFor();
      await r.scrollIntoViewIfNeeded();
      await moss.getByTestId(`moss-settings-${row}-${id}`).click();
      await page.keyboard.press('Escape');
      await moss.getByTestId('moss-settings').waitFor({ state: 'detached' });
    };
    await pick('pulse-request', 'pr-dialogue');
    await moss.getByTestId('moss-app').press('Control+Meta+5');
    const room = moss.getByTestId('moss-pulse');
    await room.getByTestId('pulse-station-get-item.http').click();
    await room.getByTestId('pulse-open-request').click();
    // Each send is a turn of the talk: the original first.
    await room.getByTestId('pulse-request').getByTestId('pulse-send').click();
    await room.locator('.pr-dlg .pr-turn').first().waitFor({ timeout: 30_000 });
    await room
      .getByTestId('pulse-request')
      .locator('[data-testid="pulse-status"][data-status="200"]')
      .waitFor({ timeout: 30_000 });
    await still(room.getByTestId('pulse-request'));
    await shot(page, 'pulse-layout-dialogue');
    await pick('pulse-request', 'pr-sentence');
    await room.getByTestId('pulse-sentence').waitFor();
    await still(room.getByTestId('pulse-request'));
    await shot(page, 'pulse-layout-sentence');
    await room.getByTestId('pulse-back').click();
    await pick('pulse-set', 'ps-list');
    await room.locator('[data-testid^="pulse-verse-"]').first().waitFor();
    await shot(page, 'pulse-layout-list');
    // Back to the defaults.
    await pick('pulse-request', 'pr-capsule');
    await pick('pulse-set', 'ps-relay');
    await noProblems(page, problems);
    await close();
  });

  it('makes the loose set a collection with v1, then copies v1 into v2', async () => {
    const { page, problems, close } = await newPage();
    const moss = await openMoss(page, 'soul');
    await moss.getByTestId('moss-app').press('Control+Meta+5');
    const room = moss.getByTestId('moss-pulse');
    await room.getByTestId('pulse-set-api').click();
    await room
      .getByTestId('pulse-make-collection')
      .filter({ hasText: 'Make api a collection' })
      .click();
    const card = room.getByTestId('pulse-newcoll-card');
    await card.waitFor();
    await card.getByTestId('pulse-newcoll-name').fill('Shop');
    await still(card);
    await shot(page, 'pulse-new-collection');
    await card.getByTestId('pulse-newcoll-create').click();
    await room.getByTestId('pulse-ver-Shop-v1').waitFor({ timeout: 30_000 });
    const root = join(rumi.base, 'shop-api');
    expect(readFileSync(join(root, 'api', 'collection.pulse'), 'utf8')).toBe('name = Shop\n');
    expect(readFileSync(join(root, 'api', 'v1', 'get-item.http'), 'utf8')).toContain(
      '# Get one item',
    );
    await expect.poll(() => existsSync(join(root, 'api', 'get-item.http'))).toBe(false);
    // The place stays in the folder of the collection: the requests of v1 still find it.
    expect(existsSync(join(root, 'local.values'))).toBe(true);
    await room.getByTestId('pulse-station-get-item.http').waitFor();
    // A new version: a copy of v1, and v1 becomes previous.
    await room.getByTestId('pulse-newver-Shop').click();
    await room.getByTestId('pulse-newver-card').waitFor();
    await shot(page, 'pulse-new-version');
    await room.getByTestId('pulse-newver-create').click();
    await room.getByTestId('pulse-ver-Shop-v2').waitFor({ timeout: 30_000 });
    expect(readFileSync(join(root, 'api', 'v2', 'version.pulse'), 'utf8')).toContain(
      'basePath = /v2',
    );
    expect(readFileSync(join(root, 'api', 'v1', 'version.pulse'), 'utf8')).toContain(
      'status = previous',
    );
    await still(room.getByTestId('pulse-set'));
    await shot(page, 'pulse-collection');
    await noProblems(page, problems);
    await close();
  });
});
