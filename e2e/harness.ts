/**
 * The harness of the end to end tests of Moss: Moss in system Chrome, on the
 * dev server of Enigma.
 *
 * - `e2e/setup.ts` builds the screens (`pnpm build` into dist) and the dev
 *   server (`enigma-devserver`). Each test starts its own dev server with a
 *   new data folder and a new home for the user, and opens the page of it:
 *   `http://127.0.0.1:<port>/#enigma=<token>`. Moss is the top-level page.
 * - The setup of a test (opening a folder as a project, giving a consent)
 *   goes to the dev server over its WebSocket (e2e/engine.ts).
 * - `mossFrame(page)` is a locator on the whole page, so a test finds the
 *   parts of Moss with `getByTestId` and the like.
 */
import { execFileSync, spawn } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { type Browser, chromium, type Locator, type Page } from 'playwright-core';
import { expect, inject, onTestFailed } from 'vitest';
import { EngineSocket } from './engine.ts';
import { AUDIT, audit, emulate, emulated, LOOK, recordMotion, withLook } from './media.ts';

export const MOSS = fileURLToPath(new URL('..', import.meta.url));

/**
 * The native TypeScript compiler that Moss.app ships as its built-in TypeScript server
 * (`bundle.resources` in app/tauri.conf.json). The dev server gets the same one.
 */
export const TSC = join(
  MOSS,
  'node_modules/.pnpm/@typescript+typescript-darwin-arm64@7.0.2/node_modules/@typescript/typescript-darwin-arm64/lib/tsc',
);
export const CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
export const SHOTS = process.env.MOSS_E2E_SHOTS ?? null;
/** The target folder of the dev server build (e2e/setup.ts). */
export const TARGET = process.env.MOSS_E2E_TARGET ?? join(MOSS, 'target', 'e2e');

declare module 'vitest' {
  export interface ProvidedContext {
    /** The built dev server of this run. */
    devserver: string;
    /** The stand-in for Claude Code (`fake-claude` of enigma-assist): a test never runs a real assistant. */
    fakeClaude: string;
    /** A fake program of the Agent Client Protocol (`fake-acp`), for an assistant of your own. */
    fakeAcp: string;
  }
}

/** A running dev server, a page-less Moss: what a test starts. */
export interface Env {
  /** A temporary folder for this test. It goes away at the end. */
  base: string;
  /** The home folder of the user for the shells of Moss. */
  user: string;
  /** The data folder of Enigma. */
  dataDir: string;
  port: number;
  token: string;
  /** The page address: `http://127.0.0.1:<port>/#enigma=<token>`. */
  url: string;
  /** A client of the dev server for the setup of the test. */
  engine: EngineSocket;
  browser: Browser;
  /** The drafts of Moss in the engine, with no text. */
  drafts(): Promise<Array<{ repoId: string; path: string }>>;
  /**
   * The dialogs that Enigma asked since the start, oldest first (the dev server keeps them for a
   * test: it answers each one with its `--allow`). A dialog never has a secret value.
   */
  dialogs(): Promise<Dialog[]>;
  /** The stand-in for Claude Code of this test: what it plays, and what it logged. */
  claude: FakeClaude;
  /** Stop the browser and the dev server, and remove the temporary files. */
  stop(): Promise<void>;
  /** Stop only the dev server (the page keeps its last screen and goes offline). */
  stopServer(): Promise<void>;
}

/**
 * One step of the script of the stand-in for Claude Code (`enigma-assist/src/bin/fake_claude.rs`): it
 * plays the steps of a turn in order, as the real program would stream them.
 */
export type ClaudeStep = Record<string, unknown>;

/**
 * The stand-in for Claude Code. It is a small program of enigma-assist that speaks the protocol of the
 * real one (stream-json and the control requests of the Agent SDK) and plays a script from the HOME
 * of the test. Enigma runs it with the guards that it puts on the real program: each tool call goes
 * through them, and the stand-in reports what ran. It has no account and no network.
 */
export interface FakeClaude {
  /** Play these steps in the next turn. The account of the stand-in is signed in, unless you say no. */
  play(steps: ClaudeStep[], signedIn?: boolean): void;
  /** What the stand-in logged (its arguments, its environment, what ran), oldest first. */
  log(): Array<Record<string, unknown>>;
}

/** The step "say": the text that the assistant streams. */
export const say = (text: string): ClaudeStep => ({ say: text });
/** The step "think". */
export const think = (text: string): ClaudeStep => ({ think: text });
/**
 * The step "tool": the assistant calls a tool. `Read`, `Grep` and `Glob` run at once (Enigma checks
 * the path); `Bash`, `AskUserQuestion`, `Skill` and the tools of an MCP server ask you first.
 */
export const tool = (
  name: string,
  input: Record<string, unknown>,
  id = `t_${name}`,
): ClaudeStep => ({
  tool: { name, id, input, response: { ok: true } },
});
/** The step that the assistant proposes a change to a file (the tool "suggest_change" of Moss). */
export const suggest = (
  path: string,
  edits: Array<{ old: string; new: string }>,
  summary = 'a change',
): ClaudeStep => ({
  mcp: { server: 'moss', tool: 'suggest_change', args: { path, edits, summary } },
});

/** A dialog that Enigma asked (the dev server answers it with `--allow`). */
export interface Dialog {
  title: string;
  message: string;
  action: string;
}

/**
 * The test hooks of the dev server (`--test-hooks <file.json>`, `enigma-devserver/src/hooks.rs`): what a
 * test gives to the modules of Enigma. Moss.app has no such argument. Each key is optional.
 */
export interface TestHooks {
  lsp?: {
    /** More language servers, tried before the built-in ones (a fake server). */
    extraServers?: Array<{
      id: string;
      language: string;
      label: string;
      program: string;
      args?: string[];
      runsRepoCode?: boolean;
      env?: Record<string, string>;
    }>;
    /** Other recipes than the ones of the catalog (the same JSON form as the catalog). */
    recipes?: unknown[];
    /** A download with no network: the file of each address, given in some steps. */
    download?: { files: Record<string, string>; steps?: number; stepMs?: number };
    /** Where servers and Java are looked for. `find` names the programs that the finder knows. */
    locator?: {
      userHome: string;
      home: string;
      env?: Record<string, string>;
      find?: Record<string, string>;
      platform?: string;
      arch?: string;
      applications?: string[];
      javaDirs?: string[];
      brewPrefixes?: string[];
      toolsDirs?: string[];
    };
    maxUnpackBytes?: number;
    maxUnpackFiles?: number;
  };
  /** The gallery of extensions as files, and the key that signs them. */
  ext?: {
    download?: { files: Record<string, string>; steps?: number; stepMs?: number };
    keyId?: string;
    /** 64 hexadecimal digits: the raw Ed25519 public key. */
    key?: string;
  };
  jupyter?: {
    specEnv?: {
      home: string;
      path?: string[];
      jupyterDataDir?: string;
      jupyterPath?: string[];
      xdgDataHome?: string;
    };
    bootMs?: number;
  };
  net?: {
    vscode?: { searchDirs?: string[]; codePaths?: string[]; ports?: number[] };
    tlsRoots?: string[];
  };
  /**
   * Where the programs of the assistants are. `startEnv` sets this one itself (a test cannot):
   * `claude` is the stand-in only with `startEnv({ claude: true })`.
   */
  assist?: {
    home: string;
    claude?: string;
    codex?: string;
    agy?: string;
    pathVar?: string;
    onlyPath?: boolean;
  };
}

/** The folders of a test that a test of hooks needs to name. */
export interface Where {
  /** The temporary folder of the test. */
  base: string;
  /** The home folder of the user for the shells of Moss. */
  user: string;
  /** The data folder of Enigma. */
  dataDir: string;
}

export interface StartOptions {
  /** A short name for the temporary folder. */
  name: string;
  /** The folder of the built screens. By default `dist` of Moss. */
  dist?: string;
  /**
   * True: Enigma finds the stand-in for Claude Code (`env.claude`), and no other assistant. False (the
   * default): Enigma finds no assistant program at all. Either way a test never reaches the Claude Code,
   * Codex or Antigravity of this computer: the hook `assist` limits the search to the programs it names.
   */
  claude?: boolean;
  /** The test hooks for the dev server: they go to it in a file (`--test-hooks`). It gets the folders of the test. */
  hooks?: (where: Where) => Promise<TestHooks> | TestHooks;
  /** More environment variables for the dev server (and so for what it starts), for example PYTHONUSERBASE. */
  env?: Record<string, string>;
}

/** What Moss shows in place of a secret value. */
export const MASK = '••••••';

/** The dev server prints one JSON line when it is ready. */
function readyLine(child: ReturnType<typeof spawn>): Promise<{ port: number; token: string }> {
  return new Promise((resolve, reject) => {
    let buffer = '';
    const timer = setTimeout(
      () => reject(new Error('The dev server did not start in 30 s.')),
      30_000,
    );
    child.stdout?.on('data', (chunk: Buffer) => {
      buffer += chunk.toString('utf8');
      const line = buffer.split('\n').find((l) => l.trim().startsWith('{'));
      if (!line) return;
      try {
        const v = JSON.parse(line) as { port: number; token: string };
        clearTimeout(timer);
        resolve(v);
      } catch {
        // A partial line: wait for the rest.
      }
    });
    child.once('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`The dev server stopped with code ${code} before it was ready.`));
    });
  });
}

/** Start a dev server with a new data folder and a new home, and start Chrome. */
export async function startEnv(options: StartOptions): Promise<Env> {
  const base = realpathSync(mkdtempSync(join(tmpdir(), `moss-e2e-${options.name}-`)));
  const user = makeUser(base);
  const dataDir = join(base, 'data');
  const given = options.hooks ? await options.hooks({ base, user, dataDir }) : {};
  // The assistants are always limited to the programs of the test (none, or the stand-in for Claude Code):
  // no real Claude Code, Codex or Antigravity runs, and none reads or writes its real config folder.
  const hooks: TestHooks = {
    ...given,
    assist: {
      home: user,
      ...(options.claude ? { claude: inject('fakeClaude') } : {}),
      pathVar: '',
      onlyPath: true,
    },
  };
  const hooksFile = join(base, 'test-hooks.json');
  writeFileSync(hooksFile, JSON.stringify(hooks));
  const claude = fakeClaude(user);
  const child = spawn(
    inject('devserver'),
    [
      '--dist',
      options.dist ?? process.env.MOSS_E2E_DIST ?? join(MOSS, 'dist'),
      '--data-dir',
      dataDir,
      '--home',
      user,
      '--port',
      '0',
      '--allow',
      '--tsc',
      TSC,
      '--test-hooks',
      hooksFile,
    ],
    { stdio: ['ignore', 'pipe', 'inherit'], env: { ...process.env, ...options.env } },
  );
  let stopped = false;
  const stopServer = async () => {
    if (stopped || child.exitCode !== null) return;
    stopped = true;
    const exited = new Promise<void>((done) => child.once('exit', () => done()));
    child.kill('SIGTERM');
    await Promise.race([exited, new Promise<void>((done) => setTimeout(done, 5000))]);
    if (child.exitCode === null) child.kill('SIGKILL');
  };
  let ready: { port: number; token: string };
  try {
    ready = await readyLine(child);
  } catch (error) {
    await stopServer();
    rmSync(base, { recursive: true, force: true });
    throw error;
  }
  const engine = await EngineSocket.connect(ready.port, ready.token);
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
    dataDir,
    port: ready.port,
    token: ready.token,
    url: `http://127.0.0.1:${ready.port}/#enigma=${ready.token}`,
    engine,
    browser,
    stopServer,
    claude,
    async drafts() {
      const r = await engine.call<{ drafts: Array<{ repoId: string; path: string }> }>(
        'drafts.list',
        {},
      );
      return r.drafts.map((d) => ({ repoId: d.repoId, path: d.path }));
    },
    async dialogs() {
      const r = await engine.call<{ dialogs: Dialog[] }>('devserver.dialogs', {});
      return r.dialogs;
    },
    async stop() {
      await browser.close();
      engine.close();
      await stopServer();
      rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    },
  };
}

/** The models that the stand-in for Claude Code lists (the real program lists its own). */
const CLAUDE_MODELS = [
  {
    value: 'default',
    displayName: 'Default',
    description: 'Use the default',
    supportsEffort: true,
    supportedEffortLevels: ['low', 'medium', 'high'],
  },
  {
    value: 'opus',
    displayName: 'Opus',
    description: 'Big',
    supportsEffort: true,
    supportedEffortLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
  },
  { value: 'haiku', displayName: 'Haiku', description: 'Small', supportsEffort: false },
];

/** The stand-in for Claude Code reads its script from `.fake-claude` in the HOME of the test. */
function fakeClaude(user: string): FakeClaude {
  const folder = join(user, '.fake-claude');
  const play = (steps: ClaudeStep[], signedIn = true) => {
    mkdirSync(folder, { recursive: true });
    writeFileSync(
      join(folder, 'script.json'),
      JSON.stringify({
        model: 'claude-fake-1',
        auth: signedIn
          ? {
              loggedIn: true,
              authMethod: 'claude.ai',
              apiProvider: 'firstParty',
              email: 'sam@example.com',
              orgName: 'Acme',
              subscriptionType: 'max',
            }
          : { loggedIn: false, authMethod: 'none' },
        account: { email: 'sam@example.com' },
        models: CLAUDE_MODELS,
        steps,
      }),
    );
  };
  play([]);
  return {
    play,
    log() {
      const file = join(folder, 'log.jsonl');
      if (!existsSync(file)) return [];
      return readFileSync(file, 'utf8')
        .split('\n')
        .filter((line) => line.trim())
        .map((line) => JSON.parse(line) as Record<string, unknown>);
    },
  };
}

/** A folder for the user of the shells, with a quiet prompt. */
export function makeUser(base: string): string {
  const user = join(base, 'user');
  mkdirSync(user, { recursive: true });
  writeFileSync(join(user, '.zshrc'), "PS1='%~ %# '\n");
  return user;
}

/** The fixtures of the tests (e2e/fixtures). */
export const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), 'fixtures');

/** The commits of the shop repo, oldest first: a fixed author, date and message for each. */
const SHOP_HISTORY: ReadonlyArray<{ message: string; date: string; paths: readonly string[] }> = [
  {
    message: 'Add the shop API, the payments and the database',
    date: '2026-01-05T09:00:00Z',
    paths: [
      'README.md',
      'package.json',
      'api/auth.ts',
      'api/orders.ts',
      'api/payments.ts',
      'db/schema.sql',
      'db/orders-repo.ts',
    ],
  },
  {
    message: 'Add the email queue and the worker',
    date: '2026-01-07T09:00:00Z',
    paths: ['worker/queue.ts', 'worker/emails.ts'],
  },
  {
    message: 'Add the web cart',
    date: '2026-01-09T09:00:00Z',
    paths: ['web/src/api.ts', 'web/src/cart.tsx'],
  },
  {
    message: 'Add the HTTP server with session checks',
    date: '2026-01-12T09:00:00Z',
    paths: ['api/server.ts'],
  },
  {
    message: 'Add the payments table and the order status',
    date: '2026-01-14T09:00:00Z',
    paths: ['db/migrations/001_payments.sql', 'db/migrations/002_status.sql'],
  },
];

function plainGit(cwd: string, args: string[], env: Record<string, string> = {}): string {
  return execFileSync(
    'git',
    [
      '-c',
      'init.defaultBranch=main',
      '-c',
      'user.name=Shop Team',
      '-c',
      'user.email=team@shop.example',
      '-c',
      'commit.gpgsign=false',
      ...args,
    ],
    {
      cwd,
      encoding: 'utf8',
      env: {
        PATH: '/usr/bin:/bin:/usr/local/bin:/opt/homebrew/bin',
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_CONFIG_GLOBAL: '/dev/null',
        HOME: '/var/empty',
        LC_ALL: 'C',
        ...env,
      },
    },
  ).trim();
}

/**
 * The shop repo of the fixtures, as a git repo with a fixed history (the same
 * commit hashes on each computer). A `.env` file (that git ignores) is in it too.
 */
export function makeShopRepo(base: string): { root: string; head: string; commits: string[] } {
  const target = join(base, 'shop');
  mkdirSync(target, { recursive: true });
  plainGit(target, ['init', '-q']);
  writeFileSync(join(target, '.gitignore'), '.env\nshop.db\n');
  const commits: string[] = [];
  SHOP_HISTORY.forEach((step, i) => {
    for (const path of step.paths) {
      const to = join(target, ...path.split('/'));
      mkdirSync(dirname(to), { recursive: true });
      copyFileSync(join(FIXTURES, 'shop', ...path.split('/')), to);
    }
    plainGit(target, ['add', ...(i === 0 ? ['.gitignore'] : []), ...step.paths]);
    plainGit(target, ['commit', '-q', '-m', step.message], {
      GIT_AUTHOR_DATE: step.date,
      GIT_COMMITTER_DATE: step.date,
    });
    commits.push(plainGit(target, ['rev-parse', 'HEAD']));
  });
  writeFileSync(join(target, '.env'), 'PAY_KEY=sk_test_shop_fixture_never_read\n');
  return { root: target, head: commits[commits.length - 1] ?? '', commits };
}

/**
 * The Python of a Jupyter kernel of this computer, or undefined: the first `python3` or `python` (on the
 * PATH, in Homebrew or in /usr/local) that has ipykernel. It is the Python that the dev server uses for
 * a kernel too, because Enigma looks for kernel specs in the install of each Python on the PATH.
 */
export async function findPython(): Promise<{ argv: string[] } | undefined> {
  const dirs = [
    ...(process.env.PATH ?? '').split(':'),
    '/opt/homebrew/bin',
    '/usr/local/bin',
    '/usr/bin',
  ].filter((d) => d.length > 0);
  for (const dir of dirs) {
    for (const bin of ['python3', 'python']) {
      const path = join(dir, bin);
      if (!existsSync(path)) continue;
      try {
        execFileSync(path, ['-c', 'import ipykernel'], { stdio: 'ignore', timeout: 20_000 });
        return { argv: [path] };
      } catch {
        // This Python has no ipykernel: look at the next one.
      }
    }
  }
  return undefined;
}

/**
 * The environment that a Python kernel of the dev server needs to find the user packages of this
 * computer (numpy, matplotlib): the dev server gives PYTHONUSERBASE to the kernel as it is (the home of
 * the test is another folder, so the user site would move with it). Give it to `startEnv({ env })`.
 */
export function pythonEnv(python: { argv: string[] } | undefined): Record<string, string> {
  if (!python || process.env.PYTHONUSERBASE) return {};
  try {
    return {
      PYTHONUSERBASE: execFileSync(python.argv[0] as string, ['-m', 'site', '--user-base'], {
        encoding: 'utf8',
      }).trim(),
    };
  } catch {
    // No user site.
    return {};
  }
}

/** Let a new home find the font cache of matplotlib of this computer (a plot is fast with it). */
export function matplotlibCache(user: string): void {
  const mpl = join(homedir(), '.matplotlib');
  if (!existsSync(mpl)) return;
  mkdirSync(join(user, '.matplotlib'), { recursive: true });
  for (const f of readdirSync(mpl).filter((n) => n.startsWith('fontlist')))
    copyFileSync(join(mpl, f), join(user, '.matplotlib', f));
}

/**
 * Let a new home find the fonts of matplotlib (a cache of this computer makes
 * a plot fast), and the user packages of Python. This changes the environment
 * of this process: only a child that starts after it (a dev server) gets it. The
 * function that it gives back puts the environment as it was. A test that starts
 * the dev server itself gives `pythonEnv` to `startEnv` instead.
 */
export function pythonFor(user: string, python: { argv: string[] } | undefined): () => void {
  const before = process.env.PYTHONUSERBASE;
  matplotlibCache(user);
  Object.assign(process.env, pythonEnv(python));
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
 * The panes beside the code start hidden in Moss (layout/hide.ts). A test starts with them open, so
 * it finds its parts; panes.e2e.test.ts checks the first start, with `{ [PANES]: '{}' }`.
 */
export const PANES = 'rumi.moss.thread.tools';
const PANES_OPEN = JSON.stringify({
  soul: false,
  gusto: false,
  atman: false,
  'atman:panel': false,
  zeal: false,
});

/**
 * Open the page of Moss on the dev server of `env`. The list that comes back
 * gets each console error and page error. The page also keeps each CSP
 * violation (`noProblems` reads them).
 */
export async function openPage(
  env: Env,
  page: Page,
  theme: 'midnight' | 'pastel' = 'midnight',
  /** Settings of Moss to put in its storage first, for example a look of an IDE. */
  mossStorage: Record<string, string> = {},
  /** The address of the page, when it is not the page of the dev server (a page with no token). */
  url: string = env.url,
): Promise<string[]> {
  const problems: string[] = [];
  // The Mac of a test has the look of its system: Moss follows the appearance of macOS.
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
  // MOSS_E2E_TRACE=1: print each call that Enigma refused, with its code (to find the call that failed).
  if (process.env.MOSS_E2E_TRACE === '1') {
    page.on('websocket', (ws) => {
      const names = new Map<string, string>();
      ws.on('framesent', (f) => {
        try {
          const v = JSON.parse(String(f.payload)) as { id?: string; call?: string };
          if (v.id && v.call) names.set(v.id, v.call);
        } catch {
          // Not a request.
        }
      });
      ws.on('framereceived', (f) => {
        try {
          const v = JSON.parse(String(f.payload)) as {
            id?: string;
            ok?: boolean;
            error?: { code: string; message: string };
          };
          if (v.ok === false && v.id)
            console.log(
              `[trace] ${names.get(v.id) ?? v.id} -> ${v.error?.code}: ${v.error?.message}`,
            );
        } catch {
          // Not an answer.
        }
      });
    });
  }
  page.on('console', (m) => {
    if (m.type() === 'error') problems.push(`console: ${m.text()}`);
  });
  page.on('pageerror', (e) => problems.push(`pageerror: ${e.message}`));
  await page.addInitScript(
    (items: Record<string, string>) => {
      try {
        for (const [k, v] of Object.entries(items))
          if (localStorage.getItem(k) === null) localStorage.setItem(k, v);
      } catch {
        // A page with no storage keeps the defaults.
      }
      (window as unknown as { csp: string[] }).csp = [];
      document.addEventListener('securitypolicyviolation', (e) => {
        (window as unknown as { csp: string[] }).csp.push(`${e.violatedDirective} ${e.blockedURI}`);
      });
    },
    { [PANES]: PANES_OPEN, ...mossStorage },
  );
  await page.goto(url);
  return problems;
}

/** Moss is the page: its parts are inside the whole page. */
export function mossFrame(page: Page): Locator {
  return page.locator('html');
}

export type Room = 'home' | 'soul' | 'atman' | 'zeal' | 'gusto' | 'vscode';

/**
 * On the start screen of Moss, open the most recent project: it is lit, and
 * ↩ opens its Home. Nothing happens when Moss shows a room already.
 */
export async function openFromStart(moss: Locator): Promise<void> {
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
 * Wait for Moss to be online, then go to a room of it: Moss opens at its
 * start screen or in the place where it was; ↩ opens the most recent project
 * in its Home, then the room opens from Moss Home or from the Moss menu.
 */
export async function openMoss(page: Page, room: Room = 'home'): Promise<Locator> {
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
  // Moss can open in the place where it was (any room), so the menu of an IDE counts too.
  const menu = moss.getByTestId('moss-menu').first();
  await home.or(target).or(menu).first().waitFor({ timeout: 30_000 });
  if (await target.isVisible()) return moss;
  if (await home.isVisible()) await moss.getByTestId(`moss-open-${room}`).click();
  else {
    await menu.click();
    await moss.getByTestId(`moss-menu-${room}`).click();
  }
  await target.waitFor();
  return moss;
}

/**
 * The text of the language server chip of the front file ("Java · ready"). The chip is in the status
 * popover of the bottom bar: this opens the popover when it is closed, and leaves it open.
 */
export async function lspChipText(moss: Locator): Promise<string | null> {
  if (!(await moss.getByTestId('moss-status-pop').isVisible()))
    await moss.getByTestId('moss-status-more').click();
  return moss.getByTestId('code-lsp').textContent();
}

/**
 * Whether the front file has changes that are not saved: the status chip of the bottom bar shows a
 * dot with the label "Not saved".
 */
export async function unsaved(moss: Locator): Promise<boolean> {
  return (
    (await moss.getByTestId('moss-status-more').locator('[aria-label="Not saved"]').count()) > 0
  );
}

/**
 * The "File" row of the status popover of the front file: "Saved", "Not saved" or "Saving…". It opens
 * the popover, reads it, and closes it again.
 */
export async function fileState(moss: Locator): Promise<string> {
  const pop = moss.getByTestId('moss-status-pop');
  await moss.getByTestId('moss-status-more').click();
  await pop.waitFor();
  const text = await pop.locator('.moss-status-row', { hasText: 'File' }).first().innerText();
  await moss.page().keyboard.press('Escape');
  await pop.waitFor({ state: 'detached' });
  return text.replace(/^File\s*/, '').trim();
}

/** The CSP violations of the page, and its console and page errors. */
export async function noProblems(page: Page, problems: string[]): Promise<void> {
  expect(await page.evaluate(() => (window as unknown as { csp?: string[] }).csp ?? [])).toEqual(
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
export function mossVar(moss: Locator, name: string): Promise<string> {
  return moss
    .getByTestId('moss-app')
    .evaluate((el, n) => getComputedStyle(el).getPropertyValue(n).trim(), name);
}
