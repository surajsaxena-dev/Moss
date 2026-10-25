/**
 * The harness of the end to end tests of Moss: Moss in a window of a real
 * Rumi, in system Chrome.
 *
 * - Rumi comes from a checkout: `../Rumi`, or the folder in RUMI_DIR. The
 *   harness starts its kernel in this process, with a mock Claude, a memory
 *   vault and test confirmations. The desktop is the built shell of that
 *   checkout.
 * - e2e/setup.ts builds Moss and signs its installer with a new key. Each
 *   test file installs it into a new Rumi home, as `rumi app install` does.
 * - Moss runs in a frame on its own origin. `openMoss` gives a locator for
 *   the inside of that frame.
 */
import { execFileSync } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { type Browser, chromium, type FrameLocator, type Page } from 'playwright-core';
import { expect, inject, onTestFailed } from 'vitest';
import { AUDIT, audit, emulate, emulated, LOOK, recordMotion, withLook } from './media.ts';

export const MOSS = fileURLToPath(new URL('..', import.meta.url));
export const RUMI = resolve(process.env.RUMI_DIR ?? join(MOSS, '..', 'Rumi'));
export const CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
export const SHOTS = process.env.MOSS_E2E_SHOTS ?? null;

/** The parts of the Rumi kernel that the tests use. */
export interface KernelClient {
  call<T = unknown>(method: string, args?: unknown): Promise<T>;
  close(): void;
}

interface RunningKernel {
  socketPath: string;
  stop(reason: string): Promise<void>;
  api: { store: { listDrafts(appId: string): Array<{ repoId: string; path: string }> } };
}

/** The mock Claude of Rumi: a test sets its script. */
export interface MockDriver {
  script: unknown;
}

/** A module of the Rumi checkout. */
export function rumiModule<T>(path: string): Promise<T> {
  const file = join(RUMI, path);
  if (!existsSync(file))
    throw new Error(`${file} is not there. Set RUMI_DIR to a checkout of Rumi.`);
  return import(pathToFileURL(file).href) as Promise<T>;
}

export interface Rumi {
  base: string;
  /** The home folder of the user for the shells and the kernels of Rumi. */
  user: string;
  cli: KernelClient;
  browser: Browser;
  /** The drafts of Moss in the store of the kernel, with no text (the test reads the kernel itself). */
  drafts(): Array<{ repoId: string; path: string }>;
  /** Stop the browser and the kernel, and remove the temporary files. */
  stop(): Promise<void>;
}

/** What a test may give to the language servers of the kernel: recipes, a download, a finder of Java. */
export interface LspTestDeps {
  recipes?: unknown[];
  download?: unknown;
  npm?: unknown;
  locator?: unknown;
  extraServers?: unknown[];
}

export interface StartOptions {
  /** A short name for the temporary folder. */
  name: string;
  /** The language servers of the kernel for this test. It gets the home of Rumi and the home of the user. */
  lsp?: (where: { home: string; user: string }) => Promise<LspTestDeps> | LspTestDeps;
  /** The Claude driver. A new mock driver when not given. */
  claude?: MockDriver;
  /** False: Rumi starts with no Moss, for a test of the install itself. */
  install?: boolean;
}

/** Start a Rumi kernel with the desktop of the checkout, install Moss, and start Chrome. */
export async function startRumi(options: StartOptions): Promise<Rumi> {
  const base = realpathSync(mkdtempSync(join(tmpdir(), `moss-e2e-${options.name}-`)));
  const user = makeUser(base);
  const [
    { startKernel },
    { KernelClient },
    { defaultConfig },
    { MemoryClipboard },
    log,
    vault,
    agent,
  ] = await Promise.all([
    rumiModule<{ startKernel(config: unknown, deps: unknown): Promise<RunningKernel> }>(
      'kernel/src/boot.ts',
    ),
    rumiModule<{
      KernelClient: { connect(socket: string, o: { client: string }): Promise<KernelClient> };
    }>('kernel/src/client.ts'),
    rumiModule<{ defaultConfig(o: Record<string, unknown>): unknown }>('kernel/src/config.ts'),
    rumiModule<{ MemoryClipboard: new () => unknown }>('kernel/src/drivers/clipboard.ts'),
    rumiModule<{ silentLogger: unknown }>('kernel/src/log.ts'),
    rumiModule<{ MemoryVault: new () => unknown }>('kernel/src/vault/vault.ts'),
    rumiModule<{ MockDriver: new () => MockDriver }>('services/agent/src/index.ts'),
  ]);
  const lspDeps = options.lsp ? await options.lsp({ home: join(base, 'home'), user }) : undefined;
  const kernel = await startKernel(
    defaultConfig({
      home: join(base, 'home'),
      port: 0,
      portRange: 1,
      shellDir: join(RUMI, 'shell', 'dist'),
      confirm: 'allow-for-tests',
      vault: 'memory',
    }),
    {
      log: log.silentLogger,
      clipboard: new MemoryClipboard(),
      vault: new vault.MemoryVault(),
      claude: options.claude ?? new agent.MockDriver(),
      userHome: user,
      ...(lspDeps ? { lsp: lspDeps } : {}),
    },
  );
  const cli = await KernelClient.connect(kernel.socketPath, { client: 'cli' });
  if (options.install !== false) await installMoss(cli);
  const browser = await chromium.launch({
    executablePath: CHROME,
    headless: true,
    args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'],
  });
  // MOSS_E2E_LOOK: each new context gets its settings (e2e/media.ts).
  if (LOOK) {
    const open = browser.newContext.bind(browser);
    browser.newContext = (o) => open(withLook(o));
  }
  return {
    base,
    user,
    cli,
    browser,
    drafts: () => kernel.api.store.listDrafts('moss'),
    async stop() {
      await browser.close();
      cli.close();
      await kernel.stop('e2e');
      rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    },
  };
}

/** Install the installer of this run: the same two steps as `rumi app install --yes`. */
async function installMoss(cli: KernelClient): Promise<void> {
  const file = inject('mossPackage');
  const seen = await cli.call<{ app: { id: string; version: string }; digest: string }>(
    'apps.inspect',
    { file },
  );
  expect(seen.app.id).toBe('moss');
  await cli.call('apps.install', {
    file,
    expect: { id: seen.app.id, version: seen.app.version, digest: seen.digest },
  });
}

/** A folder for the user of the shells, with a quiet prompt. */
export function makeUser(base: string): string {
  const user = join(base, 'user');
  mkdirSync(user, { recursive: true });
  writeFileSync(join(user, '.zshrc'), "PS1='%~ %# '\n");
  return user;
}

/** The shop repo of the Rumi fixtures, as a git repo with a fixed history. */
export async function makeShopRepo(base: string): Promise<{ root: string }> {
  const m = await rumiModule<{ makeShopRepo(dir: string): { root: string } }>(
    'fixtures/make-repo.ts',
  );
  return m.makeShopRepo(join(base, 'shop'));
}

/** The Python of a Jupyter kernel of this computer, or undefined. */
export async function findPython(): Promise<{ argv: string[] } | undefined> {
  const m = await rumiModule<{
    findKernelSpecs(): Array<{ language: string; argv: string[] }>;
  }>('kernel/src/jupyter/specs.ts');
  return m.findKernelSpecs().find((s) => s.language === 'python');
}

/**
 * Let a new home find the fonts of matplotlib (a cache of this computer makes
 * a plot fast), and the user packages of Python.
 */
export function pythonFor(user: string, python: { argv: string[] } | undefined): () => void {
  const before = process.env.PYTHONUSERBASE;
  const mpl = join(homedir(), '.matplotlib');
  if (existsSync(mpl)) {
    mkdirSync(join(user, '.matplotlib'), { recursive: true });
    for (const f of readdirSync(mpl).filter((n) => n.startsWith('fontlist')))
      copyFileSync(join(mpl, f), join(user, '.matplotlib', f));
  }
  if (python && !before) {
    try {
      process.env.PYTHONUSERBASE = execFileSync(
        python.argv[0] as string,
        ['-m', 'site', '--user-base'],
        { encoding: 'utf8' },
      ).trim();
    } catch {
      // No user site.
    }
  }
  return () => {
    if (before === undefined) delete process.env.PYTHONUSERBASE;
    else process.env.PYTHONUSERBASE = before;
  };
}

/** Run git in a folder, with a fixed name and no config of this computer. */
export function git(cwd: string, home: string, ...args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      PATH: process.env.PATH ?? '/usr/bin:/bin',
      HOME: home,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_AUTHOR_NAME: 'Fixture',
      GIT_AUTHOR_EMAIL: 'fixture@example.com',
      GIT_COMMITTER_NAME: 'Fixture',
      GIT_COMMITTER_EMAIL: 'fixture@example.com',
    },
  }).trim();
}

/**
 * Open the desktop of a new session. The list that comes back gets each
 * console error and page error of the desktop. The page also keeps each CSP
 * violation of the desktop.
 */
export async function openDesktop(
  rumi: Rumi,
  page: Page,
  theme: 'midnight' | 'pastel' = 'midnight',
  /** Settings of Moss to put in its storage first, for example a look of an IDE. */
  mossStorage: Record<string, string> = {},
): Promise<string[]> {
  const problems: string[] = [];
  // The Mac of a test has the look of its desktop: Moss follows the appearance of macOS ("Follow the system").
  if (!emulated.has(page)) {
    if (LOOK?.pastel) theme = 'pastel';
    await emulate(page, {
      pastel: theme === 'pastel',
      reduceMotion: LOOK?.reduceMotion ?? false,
      reduceTransparency: LOOK?.reduceTransparency ?? false,
    });
  }
  if (AUDIT) await page.addInitScript(recordMotion());
  onTestFailed(async () => {
    if (SHOTS && !page.isClosed()) {
      mkdirSync(SHOTS, { recursive: true });
      await page.screenshot({ path: join(SHOTS, `failed-${Date.now()}.png`) }).catch(() => {});
    }
  });
  page.on('console', (m) => {
    if (m.type() === 'error') problems.push(`console: ${m.text()}`);
  });
  page.on('pageerror', (e) => problems.push(`pageerror: ${e.message}`));
  await page.addInitScript((items: Record<string, string>) => {
    // The init script runs in each frame: the desktop and Moss keep their own lists.
    if (location.hostname === 'moss.localhost') {
      try {
        for (const [k, v] of Object.entries(items))
          if (localStorage.getItem(k) === null) localStorage.setItem(k, v);
      } catch {
        // A frame with no storage keeps the defaults.
      }
    }
    (window as unknown as { csp: string[] }).csp = [];
    document.addEventListener('securitypolicyviolation', (e) => {
      (window as unknown as { csp: string[] }).csp.push(`${e.violatedDirective} ${e.blockedURI}`);
    });
  }, mossStorage);
  const url = (await rumi.cli.call<{ url: string }>('session.launch')).url;
  await page.goto(url.replace('/#', `/?flat=1&theme=${theme}#`));
  await page
    .getByTestId('halo-state')
    .filter({ hasText: 'kernel online' })
    .waitFor({ timeout: 15_000 });
  return problems;
}

/** The inside of the window of Moss. */
export function mossFrame(page: Page): FrameLocator {
  return page.frameLocator('[data-testid="appframe-frame-moss"]');
}

export type Room = 'home' | 'soul' | 'atman' | 'zeal' | 'gusto' | 'vscode';

/**
 * On the start screen of Moss, open the most recent project: it is lit, and
 * ↩ opens its Home. Nothing happens when Moss shows a room already.
 */
export async function openFromStart(moss: FrameLocator): Promise<void> {
  const start = moss.getByTestId('moss-start');
  const home = moss.getByTestId('moss-home');
  const menu = moss.getByTestId('moss-menu').first();
  await start.or(home).or(menu).first().waitFor({ timeout: 30_000 });
  if (!(await start.isVisible())) return;
  await moss.getByTestId('moss-start-row-0').waitFor({ timeout: 30_000 });
  await start.press('Enter');
  await home.waitFor({ timeout: 30_000 });
}

/**
 * Open Moss from the Dock, then a room of it: Moss opens at its start screen,
 * ↩ opens the most recent project in its Home, then the room opens from Moss
 * Home or from the Moss menu. Moss is online when the room shows.
 */
export async function openMoss(page: Page, room: Room = 'home'): Promise<FrameLocator> {
  await page.getByTestId('dock-app-moss').click();
  await page.getByTestId('appframe-frame-moss').waitFor();
  await windowSettled(page);
  const moss = mossFrame(page);
  await moss.getByTestId('moss-app').waitFor({ timeout: 30_000 });
  await openFromStart(moss);
  const home = moss.getByTestId('moss-home');
  if (room === 'home') {
    // Moss shows Home, or the IDE that you used last with its menu.
    const menu = moss.getByTestId('moss-menu').first();
    await home.or(menu).first().waitFor({ timeout: 30_000 });
    if (!(await home.isVisible())) {
      await menu.click();
      await moss.getByTestId('moss-menu-home').click();
    }
    await home.waitFor();
    return moss;
  }
  const target =
    room === 'vscode' ? moss.getByTestId('vscode-app') : moss.getByTestId(`moss-${room}`);
  await home.or(target).first().waitFor({ timeout: 30_000 });
  if (await target.isVisible()) return moss;
  if (await home.isVisible()) await moss.getByTestId(`moss-open-${room}`).click();
  else {
    await moss.getByTestId('moss-menu').first().click();
    await moss.getByTestId(`moss-menu-${room}`).click();
  }
  await target.waitFor();
  return moss;
}

/**
 * Wait for the end of the motion of the window of Moss. Playwright checks
 * that an element stands still inside its own frame, but not the motion of
 * the frame in the desktop: a click during the motion can miss.
 */
export async function windowSettled(page: Page): Promise<void> {
  await page.getByTestId('appframe-frame-moss').evaluate(
    (el) =>
      new Promise<void>((done) => {
        let last = '';
        let still = 0;
        const step = () => {
          const r = el.getBoundingClientRect();
          const now = `${r.x},${r.y},${r.width},${r.height}`;
          still = now === last ? still + 1 : 0;
          last = now;
          if (still >= 6) done();
          else requestAnimationFrame(step);
        };
        requestAnimationFrame(step);
      }),
  );
}

/** The CSP violations of the desktop and of Moss, and the errors of the desktop. */
export async function noProblems(page: Page, problems: string[]): Promise<void> {
  expect(await page.evaluate(() => (window as unknown as { csp: string[] }).csp)).toEqual([]);
  // The page of Moss, not the frame that clears the storage of a removed app (it can have no address yet).
  const frame = page
    .frames()
    .find((f) => /^http:\/\/moss\.localhost:\d+\//.test(f.url()) && !f.url().includes('/__rumi/'));
  if (frame)
    expect(await frame.evaluate(() => (window as unknown as { csp?: string[] }).csp ?? [])).toEqual(
      [],
    );
  expect(problems).toEqual([]);
}

/** A picture of the page, when MOSS_E2E_SHOTS names a folder. */
export async function shot(
  page: Page,
  name: string,
  clip?: { height: number; width?: number },
): Promise<void> {
  if (!SHOTS) return;
  mkdirSync(SHOTS, { recursive: true });
  await page.waitForTimeout(600);
  await page.screenshot({
    path: join(SHOTS, `${name}.png`),
    ...(clip
      ? {
          clip: {
            x: 0,
            y: 0,
            width: Math.min(clip.width ?? 1440, page.viewportSize()?.width ?? 1440),
            height: clip.height,
          },
        }
      : {}),
  });
  if (AUDIT) writeFileSync(join(SHOTS, `${name}.json`), JSON.stringify(await audit(page), null, 1));
}

/** The value of a custom property on the root of Moss. */
export function mossVar(moss: FrameLocator, name: string): Promise<string> {
  return moss
    .getByTestId('moss-app')
    .evaluate((el, n) => getComputedStyle(el).getPropertyValue(n).trim(), name);
}
