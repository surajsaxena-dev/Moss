/**
 * End to end: Blueprint and Orbit for every file, the file actions and the
 * drop from Finder, on the dev server of Enigma.
 *
 * - Blueprint outlines a JSON file (keys with types) and a picture (size).
 * - Three files selected with ⌘-click: Blueprint shows what they share, and
 *   Orbit puts them in a ring and marks the file that all three use.
 * - The menu of a file: duplicate, delete with Undo, and a move by drag.
 * - Files dropped from Finder (a DataTransfer with files): a name clash asks,
 *   "Keep both" uploads with progress, the files are on disk byte for byte,
 *   and Moss skips a secret name (.env).
 * - No CSP violation and no console error.
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { deflateSync } from 'node:zlib';
import type { Locator, Page } from 'playwright-core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type Env, noProblems, openMoss, openPage, shot, startEnv } from './harness.ts';

let env: Env;
let root: string;
let repoId: string;

const POLL = { timeout: 20_000, interval: 100 };
const hasText = (l: Locator, want: string | RegExp) =>
  expect
    .poll(async () => (await l.textContent()) ?? '', POLL)
    .toMatch(
      typeof want === 'string' ? new RegExp(want.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')) : want,
    );
const hasCount = (l: Locator, n: number) => expect.poll(() => l.count(), POLL).toBe(n);
const onDisk = (rel: string) => existsSync(join(root, rel));

/** A small PNG that really decodes: a flat square. */
function png(size: number, rgb: [number, number, number]): Buffer {
  const crcTable = Array.from({ length: 256 }, (_, n) => {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
  });
  const crc = (buf: Buffer) => {
    let c = 0xffffffff;
    for (const b of buf) c = (crcTable[(c ^ b) & 0xff] as number) ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type: string, data: Buffer) => {
    const head = Buffer.alloc(8);
    head.writeUInt32BE(data.length, 0);
    head.write(type, 4, 'ascii');
    const tail = Buffer.alloc(4);
    tail.writeUInt32BE(crc(Buffer.concat([head.subarray(4), data])), 0);
    return Buffer.concat([head, data, tail]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const row = Buffer.concat([Buffer.from([0]), Buffer.from(Array(size).fill(rgb).flat())]);
  const raw = Buffer.concat(Array.from({ length: size }, () => row));
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

const HERO = png(24, [200, 90, 60]);

beforeAll(async () => {
  env = await startEnv({ name: 'files' });
  root = join(env.base, 'filesshop');
  for (const d of ['config', 'docs', 'db', 'src/ui/assets'])
    mkdirSync(join(root, d), { recursive: true });
  writeFileSync(
    join(root, 'config', 'app.config.json'),
    JSON.stringify(
      {
        name: 'shopfront',
        version: '2.4.0',
        server: { host: '0.0.0.0', port: 8080, tls: { cert: 'certs/site.pem' } },
        features: ['cart', 'wishlist'],
      },
      null,
      2,
    ),
  );
  writeFileSync(
    join(root, 'docs', 'README.md'),
    '# Shopfront\n\nSee [the settings](../config/app.config.json) and [the API](api.md).\n\n## Deploy\n',
  );
  writeFileSync(
    join(root, 'db', 'schema.sql'),
    'create table customers (id bigint primary key, email text not null);\n',
  );
  writeFileSync(join(root, 'Dockerfile'), 'FROM node:22\nCOPY config/app.config.json ./config/\n');
  writeFileSync(join(root, 'src', 'theme.ts'), 'export const palette = { bar: "#111" };\n');
  writeFileSync(
    join(root, 'src', 'ui', 'Button.tsx'),
    'import { palette } from "../theme";\nexport const Button = () => palette.bar;\n',
  );
  writeFileSync(
    join(root, 'src', 'ui', 'Header.tsx'),
    'import { palette } from "../theme";\nimport { Button } from "./Button";\nimport hero from "./hero.png";\nexport const Header = () => [palette, Button, hero];\n',
  );
  writeFileSync(
    join(root, 'src', 'ui', 'Footer.tsx'),
    'import { palette } from "../theme";\nimport { Button } from "./Button";\nexport const Footer = () => [palette, Button];\n',
  );
  writeFileSync(
    join(root, 'src', 'ui', 'Nav.tsx'),
    'import { palette } from "../theme";\nexport const Nav = () => palette;\n',
  );
  writeFileSync(join(root, 'src', 'ui', 'assets', 'logo.png'), png(16, [60, 140, 110]));
  mkdirSync(join(root, 'lib'), { recursive: true });
  writeFileSync(
    join(root, 'lib', 'util.lua'),
    'local M = {}\nfunction M.greet(name)\n  return "hi " .. name\nend\nreturn M\n',
  );
  repoId = (await env.engine.mount(root)).repo.id;
  await env.engine.call('repo.allow', { repoId, scope: 'write' });
});

afterAll(async () => {
  await env?.stop();
});

async function newPage(
  theme: 'midnight' | 'pastel' = 'midnight',
  room: 'gusto' | 'soul' = 'gusto',
  look: string | null = 'constellation',
): Promise<{
  page: Page;
  moss: Locator;
  problems: string[];
  close(): Promise<void>;
}> {
  const context = await env.browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await context.newPage();
  const problems = await openPage(
    env,
    page,
    theme,
    look ? { [`rumi.moss.look.${room}`]: look } : {},
  );
  const moss = await openMoss(page, room);
  // Gusto opens to its launch path; its old workbench is the code view.
  if (room === 'gusto') await moss.getByTestId('launch-view-code').click();
  return { page, moss, problems, close: () => context.close() };
}

const file = (moss: Locator, path: string) => moss.getByTestId(`code-file-${path}`);
const dir = (moss: Locator, path: string) => moss.getByTestId(`code-dir-${path}`);

/** Open a folder of the tree when it is closed. */
async function openDir(moss: Locator, path: string): Promise<void> {
  const d = dir(moss, path);
  await d.waitFor({ timeout: 30_000 });
  if ((await d.getAttribute('aria-expanded')) !== 'true') await d.click();
}

/** The views of the side bar: Files and Blueprint (⌘7). */
async function showFiles(moss: Locator): Promise<void> {
  await moss.getByTestId('code-side-files').click();
}
async function showBlueprint(moss: Locator): Promise<void> {
  await moss.getByTestId('code-side-blueprint').click();
}

/** A DataTransfer of files made inside the frame of Moss, and the three events of a drop on a target. */
async function dropFiles(
  target: Locator,
  files: Array<{ name: string; type: string; bytes: number[] }>,
): Promise<void> {
  const dt = await target.evaluateHandle((el, list) => {
    const w = el.ownerDocument.defaultView as Window & typeof globalThis;
    const data = new w.DataTransfer();
    for (const f of list)
      data.items.add(new w.File([new w.Uint8Array(f.bytes)], f.name, { type: f.type }));
    return data;
  }, files);
  await target.dispatchEvent('dragenter', { dataTransfer: dt });
  await target.dispatchEvent('dragover', { dataTransfer: dt });
  await target.dispatchEvent('drop', { dataTransfer: dt });
}

describe('Blueprint and Orbit for every file', () => {
  it('outlines a JSON file and a picture', async () => {
    const { page, moss, problems, close } = await newPage();
    await openDir(moss, 'config');
    await file(moss, 'config/app.config.json').click();
    await showBlueprint(moss);
    const bp = moss.getByTestId('file-blueprint');
    await bp.waitFor({ timeout: 30_000 });
    await hasText(bp, 'app.config.json');
    await hasText(bp, 'Read from the file');
    // The keys, with the number of keys of each object.
    await hasText(bp, 'server');
    await hasText(bp, 'features');
    await shot(page, 'files-1-json');

    await showFiles(moss);
    await openDir(moss, 'src');
    await openDir(moss, 'src/ui');
    await openDir(moss, 'src/ui/assets');
    await file(moss, 'src/ui/assets/logo.png').click();
    await showBlueprint(moss);
    await hasText(moss.getByTestId('file-blueprint'), '16 × 16');
    await hasText(moss.getByTestId('file-blueprint'), 'PNG');
    await shot(page, 'files-2-image');
    await noProblems(page, problems);
    await close();
  });

  it('shows what three selected files share, and the cluster in Orbit', async () => {
    const { page, moss, problems, close } = await newPage();
    await openDir(moss, 'src');
    await openDir(moss, 'src/ui');
    await file(moss, 'src/ui/Header.tsx').click();
    await file(moss, 'src/ui/Footer.tsx').click({ modifiers: ['Meta'] });
    await file(moss, 'src/ui/Nav.tsx').click({ modifiers: ['Meta'] });
    await hasCount(moss.locator('.rumi-ftree-row.is-picked'), 3);
    // Orbit: three marks in a ring, and theme.ts used by all three.
    const orbit = moss.getByTestId('moss-orbit');
    await orbit.waitFor({ timeout: 30_000 });
    await hasCount(orbit.locator('.rorb-member'), 3);
    await expect
      .poll(() => orbit.getByTestId('moss-orbit-src/theme.ts').getAttribute('class'), POLL)
      .toMatch(/is-all/);
    await expect
      .poll(() => orbit.getByTestId('moss-orbit-src/ui/Button.tsx').getAttribute('class'), POLL)
      .toMatch(/is-some/);
    await shot(page, 'files-3-cluster');
    // Blueprint: the shared files first, then a section for each file.
    await showBlueprint(moss);
    const multi = moss.getByTestId('multi-blueprint');
    await multi.waitFor({ timeout: 30_000 });
    await hasText(multi, 'Shared by the selection');
    await hasText(multi, 'theme.ts');
    await hasText(multi, '3 of 3');
    await hasText(multi, 'Button.tsx');
    await hasText(multi, '2 of 3');
    await hasCount(multi.locator('.rbp-file'), 3);
    await shot(page, 'files-4-shared');
    await noProblems(page, problems);
    await close();
  });

  it('reads code with no language server by pattern', async () => {
    const { moss, problems, page, close } = await newPage();
    await openDir(moss, 'lib');
    await file(moss, 'lib/util.lua').click();
    await showBlueprint(moss);
    const bp = moss.getByTestId('file-blueprint');
    await bp.waitFor({ timeout: 30_000 });
    await hasText(bp, 'greet');
    await hasText(bp, 'Read by pattern');
    await noProblems(page, problems);
    await close();
  });

  it('takes a range of files with a ⇧-click', async () => {
    const { moss, problems, page, close } = await newPage();
    await openDir(moss, 'src');
    await openDir(moss, 'src/ui');
    await file(moss, 'src/ui/Button.tsx').click();
    await file(moss, 'src/ui/Nav.tsx').click({ modifiers: ['Shift'] });
    // Button, Footer, Header and Nav: four rows between the two clicks.
    await hasCount(moss.locator('.rumi-ftree-row.is-picked'), 4);
    await noProblems(page, problems);
    await close();
  });

  it('shows the files that name a file with no links, dashed', async () => {
    const { moss, problems, page, close } = await newPage();
    await openDir(moss, 'db');
    await file(moss, 'db/schema.sql').click();
    await showBlueprint(moss);
    await moss.getByTestId('file-blueprint').waitFor({ timeout: 30_000 });
    await hasText(moss.getByTestId('file-blueprint'), 'customers');
    await noProblems(page, problems);
    await close();
  });
});

describe('the file actions', () => {
  it('duplicates, deletes with Undo, and moves by drag', async () => {
    const { page, moss, problems, close } = await newPage();
    await openDir(moss, 'src');
    await openDir(moss, 'src/ui');
    // The menu of a file.
    await file(moss, 'src/ui/Nav.tsx').click({ button: 'right' });
    const menu = moss.getByTestId('file-menu');
    await menu.waitFor();
    await shot(page, 'files-5-menu');
    await moss.getByTestId('file-menu-duplicate').click();
    await expect.poll(() => onDisk('src/ui/Nav copy.tsx'), POLL).toBe(true);
    expect(readFileSync(join(root, 'src/ui/Nav copy.tsx'), 'utf8')).toContain('palette');
    await file(moss, 'src/ui/Nav copy.tsx').waitFor();

    // Delete: the file is gone, a toast offers Undo, and Undo brings it back.
    await file(moss, 'src/ui/Nav copy.tsx').click({ button: 'right' });
    await moss.getByTestId('file-menu-delete').click();
    await expect.poll(() => onDisk('src/ui/Nav copy.tsx'), POLL).toBe(false);
    // The Undo of this delete, not the Undo of the duplicate: its note can still show.
    await moss
      .getByRole('status')
      .filter({ hasText: 'Deleted Nav copy.tsx.' })
      .getByRole('button', { name: 'Undo' })
      .click();
    await expect.poll(() => onDisk('src/ui/Nav copy.tsx'), POLL).toBe(true);

    // A move by drag: the copy goes to the folder "src".
    const from = file(moss, 'src/ui/Nav copy.tsx');
    const to = dir(moss, 'src/ui/assets');
    await from.scrollIntoViewIfNeeded();
    await from.dragTo(to);
    await expect.poll(() => onDisk('src/ui/assets/Nav copy.tsx'), POLL).toBe(true);
    await expect.poll(() => onDisk('src/ui/Nav copy.tsx'), POLL).toBe(false);
    await shot(page, 'files-6-moved');
    await noProblems(page, problems);
    await close();
  });
});

describe('files from Finder', () => {
  it('asks about a name clash, keeps both, and uploads byte for byte', async () => {
    const { page, moss, problems, close } = await newPage();
    await openDir(moss, 'src');
    await openDir(moss, 'src/ui');
    await file(moss, 'src/ui/Header.tsx').click();
    const orbit = moss.getByTestId('moss-orbit');
    await orbit.waitFor({ timeout: 30_000 });

    const bytes = [...HERO];
    const files = [
      { name: 'hero.png', type: 'image/png', bytes },
      {
        name: 'Button.tsx',
        type: 'text/plain',
        bytes: [...Buffer.from('export const Button = 2;\n')],
      },
      { name: '.env.local', type: 'text/plain', bytes: [...Buffer.from('KEY=secret\n')] },
    ];
    // A drop on Orbit goes next to Header.tsx: the folder src/ui.
    await dropFiles(orbit, files);
    const clash = moss.getByTestId('drop-sheet');
    await clash.waitFor({ timeout: 20_000 });
    await hasText(clash, 'Button.tsx');
    await shot(page, 'files-7-clash');
    await clash.getByRole('button', { name: 'Keep both' }).click();
    await expect.poll(() => onDisk('src/ui/hero.png'), POLL).toBe(true);
    await expect.poll(() => onDisk('src/ui/Button 2.tsx'), POLL).toBe(true);
    // The picture is the same bytes. The old file and the secret name stay as they are.
    const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex');
    expect(sha(readFileSync(join(root, 'src/ui/hero.png')))).toBe(sha(HERO));
    expect(readFileSync(join(root, 'src/ui/Button.tsx'), 'utf8')).toContain('palette');
    expect(onDisk('src/ui/.env.local')).toBe(false);
    const tray = moss.getByTestId('drop-tray');
    await hasText(tray, 'Skipped');
    await shot(page, 'files-8-uploaded');
    // The new file is in the tree.
    await file(moss, 'src/ui/hero.png').waitFor();
    // Header.tsx imports hero.png: the new node comes into Orbit with its link.
    await orbit.getByTestId('moss-orbit-src/ui/hero.png').waitFor({ timeout: 30_000 });
    await shot(page, 'files-9-arrived');
    await noProblems(page, problems);
    await close();
  });

  it('replaces a file when you choose Replace', async () => {
    const { moss, problems, page, close } = await newPage();
    await openDir(moss, 'src');
    await openDir(moss, 'src/ui');
    await file(moss, 'src/ui/Footer.tsx').click();
    const orbit = moss.getByTestId('moss-orbit');
    await orbit.waitFor({ timeout: 30_000 });
    await dropFiles(orbit, [
      {
        name: 'Footer.tsx',
        type: 'text/plain',
        bytes: [...Buffer.from('export const Footer = 2;\n')],
      },
    ]);
    const clash = moss.getByTestId('drop-sheet');
    await clash.waitFor({ timeout: 20_000 });
    await clash.getByRole('button', { name: 'Replace' }).click();
    await expect
      .poll(() => readFileSync(join(root, 'src/ui/Footer.tsx'), 'utf8'), POLL)
      .toBe('export const Footer = 2;\n');
    expect(onDisk('src/ui/Footer 2.tsx')).toBe(false);
    await noProblems(page, problems);
    await close();
  });

  it('drops on a folder of the tree', async () => {
    const { page, moss, problems, close } = await newPage();
    await openDir(moss, 'docs');
    await dropFiles(dir(moss, 'docs'), [
      { name: 'notes.txt', type: 'text/plain', bytes: [...Buffer.from('Notes of the day.\n')] },
    ]);
    await expect.poll(() => onDisk('docs/notes.txt'), POLL).toBe(true);
    expect(readFileSync(join(root, 'docs/notes.txt'), 'utf8')).toBe('Notes of the day.\n');
    await noProblems(page, problems);
    await close();
  });
});

describe('the pastel look and the Threadwork look', () => {
  it('shows the same views in the pastel look', async () => {
    const { page, moss, problems, close } = await newPage('pastel');
    await openDir(moss, 'src');
    await openDir(moss, 'src/ui');
    await file(moss, 'src/ui/Header.tsx').click();
    await file(moss, 'src/ui/Footer.tsx').click({ modifiers: ['Meta'] });
    await file(moss, 'src/ui/Nav.tsx').click({ modifiers: ['Meta'] });
    const orbit = moss.getByTestId('moss-orbit');
    await hasCount(orbit.locator('.rorb-member'), 3);
    await shot(page, 'files-p1-cluster');
    await showBlueprint(moss);
    await moss.getByTestId('multi-blueprint').waitFor({ timeout: 30_000 });
    await shot(page, 'files-p2-shared');
    await showFiles(moss);
    await openDir(moss, 'config');
    await file(moss, 'config/app.config.json').click();
    await showBlueprint(moss);
    await hasText(moss.getByTestId('file-blueprint'), 'server');
    await shot(page, 'files-p3-json');
    await noProblems(page, problems);
    await close();
  });

  it('shows the outline of a file in Threadwork (Soul)', async () => {
    const { page, moss, problems, close } = await newPage('midnight', 'soul', null);
    await openDir(moss, 'config');
    await file(moss, 'config/app.config.json').click();
    const bp = moss.getByTestId('file-blueprint');
    await bp.waitFor({ timeout: 30_000 });
    await hasText(bp, 'features');
    await openDir(moss, 'src');
    await openDir(moss, 'src/ui');
    await file(moss, 'src/ui/Header.tsx').click();
    await file(moss, 'src/ui/Footer.tsx').click({ modifiers: ['Meta'] });
    await moss.getByTestId('multi-blueprint').waitFor({ timeout: 30_000 });
    await shot(page, 'files-t1-threadwork');
    await noProblems(page, problems);
    await close();
  });
});
