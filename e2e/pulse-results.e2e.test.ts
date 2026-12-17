/**
 * The results of Pulse: an answer as JSON, a table, every chart that suits
 * it, a picture, or lines of CSV; the same view large in front; what is like
 * it; and the searches of the web. A search opens the browser of the Mac only
 * after a click, with the words that show, and never with a masked secret.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { crc32, deflateSync } from 'node:zlib';
import type { Locator, Page } from 'playwright-core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type Env, git, noProblems, openMoss, shot, startEnv } from './harness.ts';
import { newPage, still } from './pulse-kit.ts';

const TOKEN = 'shp_results_7c41e09d';

let env: Env;
let server: Server;

/** A picture of 320 × 180 with two bands of color. */
function png(): Buffer {
  const [w, h] = [320, 180];
  const rows = Buffer.alloc(h * (1 + w * 3));
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++)
      rows.set(y < 110 ? [242, 178, 92 + (x >> 2)] : [64, 92, 120], y * (1 + w * 3) + 1 + x * 3);
  const part = (type: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
    const out = Buffer.alloc(body.length + 8);
    out.writeUInt32BE(data.length, 0);
    body.copy(out, 4);
    out.writeUInt32BE(crc32(body), body.length + 4);
    return out;
  };
  const head = Buffer.alloc(13);
  head.writeUInt32BE(w, 0);
  head.writeUInt32BE(h, 4);
  head.set([8, 2, 0, 0, 0], 8);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    part('IHDR', head),
    part('IDAT', deflateSync(rows)),
    part('IEND', Buffer.alloc(0)),
  ]);
}

const STATUS = ['paid', 'paid', 'open', 'paid', 'refunded'];
const ORDERS = Array.from({ length: 10 }, (_, i) => ({
  id: `ord_${101 + i}`,
  // The newest comes first, as many APIs give it: a chart runs from old to new.
  created: new Date(Date.UTC(2026, 9, 28 - i * 2, 9)).toISOString(),
  amount: [1250, 990, 4200, 310, 2780, 1640, 520, 3900, 860, 2100][i],
  tax: [238, 188, 798, 59, 528, 312, 99, 741, 163, 399][i],
  status: STATUS[i % 5],
  picture: `https://cdn.shop.dev/pictures/lamp-${(i % 2) + 1}.png`,
}));

beforeAll(async () => {
  env = await startEnv({ name: 'pulse-results' });
  server = createServer((req, res) => {
    const json = (status: number, data: unknown) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(data));
    };
    const path = (req.url ?? '/').split('?')[0];
    if (path === '/orders') return json(200, { data: ORDERS, total: ORDERS.length });
    if (path === '/order') return json(200, { ...ORDERS[0], customer: 'Ada' });
    if (path === '/refunds') return json(200, { items: [{ code: 'r1', why: 'late', days: 3 }] });
    // A careless server: the token comes back in the answer. Enigma masks it.
    if (path === '/refuse')
      return json(422, {
        error: { message: 'Card declined: no funds', token: req.headers.authorization },
      });
    if (path === '/report') {
      res.writeHead(200, { 'Content-Type': 'text/csv; charset=utf-8' });
      res.end('city,visits\r\nPune,120\r\n"Navi Mumbai, East",95\r\nDelhi,210\r\n');
      return;
    }
    res.writeHead(200, { 'Content-Type': 'image/png' });
    res.end(png());
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const root = join(env.base, 'shop');
  mkdirSync(join(root, 'api'), { recursive: true });
  writeFileSync(join(root, 'local.values'), `baseUrl = ${origin}\n`);
  for (const [file, title, path] of [
    ['orders', 'List the orders', '/orders'],
    ['order', 'Get one order', '/order'],
    ['refunds', 'List the refunds', '/refunds'],
    ['report', 'Visits as CSV', '/report'],
    ['picture', 'The picture of a lamp', '/lamp.png'],
  ])
    writeFileSync(join(root, 'api', `${file}.http`), `# ${title}\nGET {{baseUrl}}${path}\n`);
  writeFileSync(
    join(root, 'api', 'refuse.http'),
    '# Pay\nPOST {{baseUrl}}/refuse\nAuthorization: Bearer {{secret:shop.token}}\n',
  );
  git(root, env.user, 'init', '-q', '-b', 'main');
  git(root, env.user, 'add', '-A');
  git(root, env.user, 'commit', '-q', '-m', 'The requests');
  const repoId = (await env.engine.mount(root)).repo.id;
  await env.engine.grant(repoId, 'write');
  await env.engine.setSecret('shop.token', TOKEN);
});

afterAll(async () => {
  await env?.stop();
  server?.closeAllConnections();
  await new Promise<void>((done) => (server ? server.close(() => done()) : done()));
});

/** The addresses that the page gives to the browser of the Mac (the dev server opens none). */
function opened(page: Page): string[] {
  const out: string[] = [];
  page.on('websocket', (ws) =>
    ws.on('framesent', ({ payload }) => {
      const text = String(payload);
      if (text.includes('app.openUrl'))
        out.push((/"url":\s*"([^"]+)"/.exec(text)?.[1] ?? '').replaceAll('\\/', '/'));
    }),
  );
  return out;
}

/** Open a request from its station in the Relay, and send it. */
async function sendFrom(room: Locator, file: string): Promise<Locator> {
  await room.getByTestId(`pulse-station-${file}`).click();
  await room.getByTestId('pulse-open-request').click();
  const req = room.getByTestId('pulse-request');
  await req.getByTestId('pulse-send').click();
  const answer = req.getByTestId('pulse-answer');
  await answer.getByTestId('pulse-status').waitFor({ timeout: 30_000 });
  await still(answer);
  return answer;
}

const back = (room: Locator) => room.locator('.pr-crumb .pr-link').first().click();

describe('Pulse: the results', () => {
  it('shows a list as JSON, a table and every chart that suits it, also large in front', async () => {
    const { page, problems, close } = await newPage(env);
    const web = opened(page);
    const moss = await openMoss(page, 'soul');
    await moss.getByTestId('moss-app').press('Control+Meta+5');
    const room = moss.getByTestId('moss-pulse');
    const answer = await sendFrom(room, 'orders.http');

    // JSON first. The lens of a value searches the web for it, in the browser of the Mac.
    const view = (id: string) => room.getByTestId(`pulse-view-${id}`);
    expect(await view('tree').textContent()).toBe('JSON');
    expect(await view('tree').getAttribute('aria-selected')).toBe('true');
    const lens = room.getByTestId('pulse-lens');
    await answer.locator('[data-path="body.data[0].status"]').click();
    await lens.getByTestId('pulse-lens-search').click();
    await expect.poll(() => web).toEqual(['https://www.google.com/search?q=paid']);
    await page.keyboard.press('Escape');
    // A picture on the web has pictures like it there.
    await answer.locator('[data-path="body.data[0].picture"]').click();
    await lens.getByTestId('pulse-lens-picture').click();
    await expect
      .poll(() => web[1])
      .toBe(
        'https://lens.google.com/uploadbyurl?url=https%3A%2F%2Fcdn.shop.dev%2Fpictures%2Flamp-1.png',
      );
    await page.keyboard.press('Escape');
    await lens.waitFor({ state: 'detached' });

    // The table: a cell is a value for the lens too, also after a sort.
    await view('table').click();
    await answer
      .getByTestId('pulse-table')
      .getByRole('button', { name: 'amount', exact: true })
      .click();
    const small = answer.locator('tbody tr').first().locator('[data-path$=".amount"]');
    expect(await small.textContent()).toBe('310');
    await small.click();
    await lens.getByText('body.data[3].amount', { exact: true }).waitFor();
    await shot(page, 'results-table');
    await page.keyboard.press('Escape');

    // The chart that suits the data best is a line: the records have a date.
    await view('chart').click();
    const chart = room.getByTestId('pulse-chart');
    expect(await chart.getAttribute('data-kind')).toBe('line');
    // The arrows read the values, from old to new.
    await chart.focus();
    await page.keyboard.press('ArrowRight');
    await chart.getByRole('status').getByText('2,100').waitFor();
    await still(answer);
    await shot(page, 'results-line');
    for (const kind of ['bar', 'area', 'pie', 'scatter']) {
      await room.getByTestId(`pulse-chart-kind-${kind}`).click();
      await expect.poll(() => chart.getAttribute('data-kind')).toBe(kind);
      await still(answer);
      await shot(page, `results-${kind}`);
    }
    // The parts of the pie go by the status, the largest sum first.
    await room.getByTestId('pulse-chart-kind-pie').click();
    expect(await chart.locator('li span').allTextContents()).toEqual(['open', 'paid', 'refunded']);

    // Large in front: the same view, the same bar. Esc closes the lens first, then the sheet.
    await room.getByTestId('pulse-chart-kind-bar').click();
    const before = await chart.boundingBox();
    await room.getByTestId('pulse-expand').click();
    const front = room.getByTestId('pulse-front');
    await front.waitFor();
    await still(front);
    const after = await chart.boundingBox();
    expect(after?.height ?? 0).toBeGreaterThan((before?.height ?? 0) * 1.6);
    await shot(page, 'results-front-chart');
    await front.getByTestId('pulse-view-table').click();
    await shot(page, 'results-front-table');
    await front.getByTestId('pulse-view-tree').click();
    await front.locator('[data-path="body.data[1].status"]').click();
    await front.getByTestId('pulse-lens').waitFor();
    await still(front);
    // The card stays whole in the sheet.
    const [card, sheet] = [await lens.boundingBox(), await front.boundingBox()];
    expect((card?.y ?? 0) + (card?.height ?? 0)).toBeLessThanOrEqual(
      (sheet?.y ?? 0) + (sheet?.height ?? 0),
    );
    await shot(page, 'results-front-lens');
    await page.keyboard.press('Escape');
    await lens.waitFor({ state: 'detached' });
    await page.keyboard.press('Escape');
    await front.waitFor({ state: 'detached' });
    expect(
      await room.getByTestId('pulse-expand').evaluate((el) => el === document.activeElement),
    ).toBe(true);
    await noProblems(page, problems);
    await close();
  });

  it('finds what is like an answer: other charts, other requests, earlier answers, pictures', async () => {
    const { page, problems, close } = await newPage(env);
    const web = opened(page);
    const moss = await openMoss(page, 'soul');
    await moss.getByTestId('moss-app').press('Control+Meta+5');
    const room = moss.getByTestId('moss-pulse');
    for (const file of ['order.http', 'refunds.http', 'orders.http']) {
      await sendFrom(room, file);
      if (file !== 'orders.http') await back(room);
    }
    const req = room.getByTestId('pulse-request');
    await req.getByTestId('pulse-send').click();
    await room.getByTestId('pulse-view-similar').click();
    const similar = room.getByTestId('pulse-similar');
    // One order is like the list of orders; the refunds are not.
    const rows = similar.getByTestId('pulse-similar-row');
    await rows.filter({ hasText: 'Get one order' }).waitFor();
    expect(await similar.getByText('List the refunds').count()).toBe(0);
    await similar.getByText('Earlier answers of this request').waitFor();
    await still(similar);
    await shot(page, 'results-similar');
    await rows.filter({ hasText: 'Get one order' }).click();
    await similar.getByText('customer', { exact: true }).waitFor();
    // Each picture once; the search gets only its address.
    const pictures = similar.getByTestId('pulse-similar-pictures');
    expect(await pictures.count()).toBe(2);
    await pictures.last().click();
    await expect.poll(() => web.length).toBe(1);
    expect(web[0]).toContain('lens.google.com/uploadbyurl?url=https%3A%2F%2Fcdn.shop.dev');
    // The row that you opened stays open after the motion of the new answer ends.
    await page.waitForTimeout(1800);
    await similar.getByText('customer', { exact: true }).waitFor({ timeout: 1000 });
    await shot(page, 'results-similar-open');
    // A small chart opens large in the Chart view.
    await similar.getByTestId('pulse-similar-chart-scatter').click();
    expect(await room.getByTestId('pulse-chart').getAttribute('data-kind')).toBe('scatter');
    await room.getByTestId('pulse-view-similar').click();
    await rows.filter({ hasText: 'Get one order' }).click();
    await similar.getByRole('button', { name: 'Open the request' }).click();
    await req.locator('.pr-crumb').getByText('Get one order').waitFor();
    await noProblems(page, problems);
    await close();
  });

  it('shows a picture and CSV as what they are, and searches for an error with no secret', async () => {
    const { page, problems, close } = await newPage(env);
    const web = opened(page);
    const moss = await openMoss(page, 'soul');
    await moss.getByTestId('moss-app').press('Control+Meta+5');
    const room = moss.getByTestId('moss-pulse');

    // A picture shows at once. Only this Mac can open its address, so the web does not get it.
    let answer = await sendFrom(room, 'picture.http');
    expect(await room.getByTestId('pulse-view-preview').getAttribute('aria-selected')).toBe('true');
    await answer.getByText(/^320 × 180 · PNG/).waitFor();
    expect(await answer.getByTestId('pulse-similar-pictures').isDisabled()).toBe(true);
    await answer.getByText(/^Only your network can open/).waitFor();
    await shot(page, 'results-picture');
    await room.getByTestId('pulse-expand').click();
    await still(room.getByTestId('pulse-front'));
    await shot(page, 'results-front-picture');
    // A click beside the sheet closes it.
    await page.mouse.click((await room.boundingBox())?.x ?? 0, 400);
    await room.getByTestId('pulse-front').waitFor({ state: 'detached' });
    await back(room);

    // CSV: a table first, and charts.
    answer = await sendFrom(room, 'report.http');
    const cells = answer.getByTestId('pulse-table').locator('tbody tr').nth(1).locator('td');
    expect(await cells.allTextContents()).toEqual(['Navi Mumbai, East', '95']);
    expect(await room.getByTestId('pulse-view-tree').textContent()).toBe('Text');
    await room.getByTestId('pulse-view-chart').click();
    expect(await room.getByTestId('pulse-chart').getAttribute('data-kind')).toBe('bar');
    await back(room);

    // An error: its words, and a search that you can change before it goes.
    answer = await sendFrom(room, 'refuse.http');
    const line = answer.getByTestId('pulse-error-line');
    await line.getByText('Card declined: no funds').waitFor();
    await shot(page, 'results-error');
    await line.getByTestId('pulse-search-error').click();
    const field = line.getByLabel('Words to search for on the web');
    expect(await field.inputValue()).toBe('422 Unprocessable Entity Card declined: no funds');
    await shot(page, 'results-error-search');
    await field.fill('card declined');
    await field.press('Enter');
    await expect.poll(() => web).toEqual(['https://www.google.com/search?q=card%20declined']);
    // The token that the server put in its answer is masked: the lens offers no search for it.
    await answer.locator('[data-path="body.error.token"]').click();
    const lens = room.getByTestId('pulse-lens');
    await lens.getByTestId('pulse-lens-equals').waitFor();
    expect(await lens.getByTestId('pulse-lens-search').count()).toBe(0);
    expect(await room.textContent()).not.toContain(TOKEN);
    await noProblems(page, problems);
    await close();
  });

  it('keeps its words and its charts in a narrow window', async () => {
    const { page, problems, close } = await newPage(env);
    const moss = await openMoss(page, 'soul');
    await moss.getByTestId('moss-app').press('Control+Meta+5');
    const room = moss.getByTestId('moss-pulse');
    const answer = await sendFrom(room, 'orders.http');
    for (const width of [1000, 680]) {
      await page.setViewportSize({ width, height: 700 });
      for (const id of ['chart', 'similar', 'table']) {
        await room.getByTestId(`pulse-view-${id}`).click();
        await still(answer);
        // Nothing is wider than the answer.
        expect(
          await answer.evaluate((el) => el.scrollWidth - el.clientWidth),
          `${id} at ${width}`,
        ).toBeLessThanOrEqual(0);
        await shot(page, `results-${id}-${width}`);
      }
    }
    await noProblems(page, problems);
    await close();
  });
});
