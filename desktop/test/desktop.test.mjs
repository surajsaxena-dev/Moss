/**
 * The parts of Moss Desktop with no Electron: the addresses, the versions,
 * the folders of Open Recent, the PATH of the shell, the environment of the
 * kernel, the rumi command, the place of the window, the menus, the command
 * line of the hardened app and the pinned Node.js.
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { NODE_SHA256, NODE_TARBALL } from '../scripts/stage.mjs';
import { fitBounds, MIN_SIZE, onScreen } from '../src/bounds.js';
import { commandArgs, KernelError, readAnswer } from '../src/kernel.js';
import {
  HOST_HEADER,
  isKernelFrame,
  isKernelServer,
  isWebLink,
  kernelServers,
  onDesktop,
  originOf,
  soloUrl,
  withHostSecret,
} from '../src/links.js';
import { menuTemplate, recentLabel } from '../src/menu.js';
import { addRecent, loadRecent, MAX_RECENT, saveRecent } from '../src/recent.js';
import { kernelEnv, kernelHome, PORTS, runtimePaths } from '../src/runtime.js';
import { joinPaths, pathFromOutput } from '../src/shellpath.js';
import { REFUSED_SWITCHES, refusedArgs, refusedSwitches } from '../src/switches.js';
import { compareVersions, needsInstall } from '../src/versions.js';

/** The servers of a kernel, as `rumi up --json` gives them. */
const SERVERS = kernelServers({ desktop: 7437, preview: 7458, apps: 7477 });

describe('the addresses of the window', () => {
  it('opens the one-time link of the kernel in solo mode for Moss, with the code in the fragment', () => {
    assert.equal(
      soloUrl('http://127.0.0.1:7437/#code=abc123'),
      'http://127.0.0.1:7437/?solo=moss#code=abc123',
    );
    assert.throws(() => soloUrl('http://example.org/#code=abc'), /not on this computer/);
    assert.throws(() => soloUrl('https://127.0.0.1:7437/#code=abc'), /not on this computer/);
    assert.throws(() => soloUrl('http://127.0.0.1:7437/'), /no code/);
  });

  it('shows only the desktop of the kernel in the window', () => {
    const desktop = originOf('http://127.0.0.1:7437/?solo=moss');
    assert.equal(onDesktop('http://127.0.0.1:7437/assets/x.js', desktop), true);
    assert.equal(onDesktop('http://127.0.0.1:7438/', desktop), false);
    assert.equal(onDesktop('http://localhost:7437/', desktop), false);
    assert.equal(onDesktop('http://127.0.0.1:7437/', null), false);
    assert.equal(onDesktop('not a url', desktop), false);
  });

  it('shows in a frame only the pages of the servers of the kernel, VS Code and empty frames', () => {
    for (const ok of [
      'http://moss.localhost:7477/index.html',
      'http://abcdefghjkmnpqrstuvwxyz234.localhost:7458/a.html',
      'http://127.0.0.1:7437/',
      'http://127.0.0.1:7340/',
      'http://127.0.0.1:7349/?folder=/x',
      'about:blank',
      'about:srcdoc',
    ])
      assert.equal(isKernelFrame(ok, SERVERS), true, ok);
    for (const bad of [
      'https://moss.localhost:7477/',
      // Another port of the ranges of Moss: the kernel did not bind it.
      'http://moss.localhost:7478/',
      'http://abc.localhost:7457/',
      'http://localhost:7457/x',
      'http://127.0.0.1:7477/',
      'http://localhost:7340/',
      'http://127.0.0.1:7350/',
      'http://127.0.0.1:8080/',
      'http://example.org/',
      'http://moss.localhost.example.org/',
      'file:///etc/passwd',
      'javascript:alert(1)',
      'data:text/html,x',
    ])
      assert.equal(isKernelFrame(bad, SERVERS), false, bad);
    assert.equal(isKernelFrame('http://moss.localhost:7477/', null), false);
    assert.equal(isKernelFrame('about:blank', null), true);
  });

  it('opens only web pages in the browser', () => {
    assert.equal(isWebLink('https://example.org/a'), true);
    assert.equal(isWebLink('http://example.org/a'), true);
    for (const bad of ['file:///Applications', 'javascript:alert(1)', 'smb://server/x', 'nothing'])
      assert.equal(isWebLink(bad), false, bad);
  });
});

describe('the versions of Moss', () => {
  it('compares versions as numbers, with a pre-release as older', () => {
    assert.ok(compareVersions('0.10.0', '0.9.9') > 0);
    assert.ok(compareVersions('0.2.0', '0.2.0') === 0);
    assert.ok(compareVersions('v1.0.0', '1.0.0') === 0);
    assert.ok(compareVersions('1.0.0-beta', '1.0.0') < 0);
    assert.ok(compareVersions('1.0.0-beta.2', '1.0.0-beta.1') > 0);
  });

  it('installs the Moss of the app when the kernel has none, or an older one', () => {
    assert.equal(needsInstall(null, '0.2.0'), true);
    assert.equal(needsInstall('0.1.2', '0.2.0'), true);
    assert.equal(needsInstall('0.2.0', '0.2.0'), false);
    assert.equal(needsInstall('0.3.0', '0.2.0'), false);
  });
});

describe('Open Recent', () => {
  it('keeps each folder once, the last one first, and at most ten', () => {
    let list = [];
    for (let i = 0; i < 14; i++) list = addRecent(list, `/r/${i}`);
    assert.equal(list.length, MAX_RECENT);
    assert.equal(list[0], '/r/13');
    list = addRecent(list, '/r/10');
    assert.deepEqual(list.slice(0, 2), ['/r/10', '/r/13']);
    assert.equal(list.filter((f) => f === '/r/10').length, 1);
  });

  it('reads and writes its file, and ignores a broken file', () => {
    const dir = mkdtempSync(join(tmpdir(), 'moss-recent-'));
    try {
      const file = join(dir, 'a', 'recent.json');
      assert.deepEqual(loadRecent(file), []);
      saveRecent(file, ['/x', '/y']);
      assert.deepEqual(loadRecent(file), ['/x', '/y']);
      writeFileSync(file, '{"not": "a list"}');
      assert.deepEqual(loadRecent(file), []);
      writeFileSync(file, '["/ok", 3, "relative"]');
      assert.deepEqual(loadRecent(file), ['/ok']);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('names a folder with its place in your home', () => {
    assert.equal(recentLabel('/Users/me/code/shop', '/Users/me'), 'shop — ~/code/shop');
    assert.equal(recentLabel('/srv/shop', '/Users/me'), 'shop — /srv/shop');
  });
});

describe('the PATH of the login shell', () => {
  it('reads the PATH between its marks, also with other output of the shell', () => {
    assert.equal(
      pathFromOutput('hello\n__MOSS_PATH__/opt/homebrew/bin:/usr/bin__MOSS_PATH__'),
      '/opt/homebrew/bin:/usr/bin',
    );
    assert.equal(pathFromOutput('no marks'), null);
    assert.equal(pathFromOutput('__MOSS_PATH____MOSS_PATH__'), null);
  });

  it('joins two PATH values with each folder once', () => {
    assert.equal(joinPaths('/a:/b', '/b:/c'), '/a:/b:/c');
    assert.equal(joinPaths(null, '/usr/bin'), '/usr/bin');
  });

  it('keeps only absolute folders: a relative folder would find tools in the current folder', () => {
    assert.equal(joinPaths('.:/a:bin::./node_modules/.bin', '/b:~/x:/a'), '/a:/b');
    assert.equal(joinPaths('', ''), '');
  });
});

describe('the kernel of Moss', () => {
  it('has its own home in the data folder of Moss, never ~/.rumi', () => {
    assert.equal(
      kernelHome('/Users/me/Library/Application Support/Moss'),
      '/Users/me/Library/Application Support/Moss/rumi',
    );
    assert.throws(() => kernelHome(join(homedir(), '.rumi')), /never uses the home of your Rumi/);
    assert.throws(
      () => kernelHome(join(homedir(), '.rumi', 'x')),
      /never uses the home of your Rumi/,
    );
  });

  it('uses ports other than those of your Rumi', () => {
    assert.deepEqual(PORTS, { desktop: 7437, preview: 7457, apps: 7477 });
    for (const p of Object.values(PORTS)) assert.ok(![7337, 7357, 7377].includes(p));
  });

  it('gives the kernel a clean environment: its home, your PATH, and only known variables', () => {
    const env = kernelEnv(
      {
        HOME: '/Users/me',
        USER: 'me',
        SHELL: '/bin/zsh',
        TMPDIR: '/var/folders/x/T/',
        PATH: '/usr/bin',
        LANG: 'en_US.UTF-8',
        LC_ALL: 'en_US.UTF-8',
        SSH_AUTH_SOCK: '/private/tmp/agent',
        RUMI_TEST: '1',
        RUMI_HOME: '/Users/me/.rumi',
        VITEST: 'true',
        NODE_OPTIONS: '--require /tmp/x.js',
        NODE_TLS_REJECT_UNAUTHORIZED: '0',
        NODE_EXTRA_CA_CERTS: '/tmp/ca.pem',
        NODE_COMPILE_CACHE: '/tmp/cache',
        NODE_USE_ENV_PROXY: '1',
        HTTPS_PROXY: 'http://proxy.example:8080',
        OPENSSL_CONF: '/tmp/openssl.cnf',
        OPENSSL_MODULES: '/tmp/ossl',
        UV_THREADPOOL_SIZE: '1',
        ELECTRON_RUN_AS_NODE: '1',
        DYLD_INSERT_LIBRARIES: '/tmp/x.dylib',
        LC_x: 'not a locale variable',
      },
      { home: '/data/Moss/rumi', path: '/opt/homebrew/bin:/usr/bin' },
    );
    assert.deepEqual(env, {
      HOME: '/Users/me',
      USER: 'me',
      SHELL: '/bin/zsh',
      TMPDIR: '/var/folders/x/T/',
      PATH: '/opt/homebrew/bin:/usr/bin',
      LANG: 'en_US.UTF-8',
      LC_ALL: 'en_US.UTF-8',
      SSH_AUTH_SOCK: '/private/tmp/agent',
      HTTPS_PROXY: 'http://proxy.example:8080',
      RUMI_HOME: '/data/Moss/rumi',
      NO_COLOR: '1',
    });
  });

  it('runs each command with the home of Moss, JSON output and the OpenSSL config of the app', () => {
    const paths = runtimePaths('/R');
    assert.equal(paths.node, '/R/node/bin/node');
    assert.equal(paths.cli, '/R/rumi/cli/bin/rumi.mjs');
    assert.equal(paths.hook, '/R/rumi/kernel/bin/seal-hook.mjs');
    assert.equal(paths.opensslConf, '/R/node/openssl.cnf');
    assert.deepEqual(commandArgs(paths.cli, '/H', ['up', '--port', '7437'], paths.opensslConf), [
      '--disable-warning=ExperimentalWarning',
      '--openssl-config=/R/node/openssl.cnf',
      '/R/rumi/cli/bin/rumi.mjs',
      '--home',
      '/H',
      'up',
      '--port',
      '7437',
      '--json',
    ]);
    assert.deepEqual(commandArgs(paths.cli, '/H', ['close']), [
      '--disable-warning=ExperimentalWarning',
      '/R/rumi/cli/bin/rumi.mjs',
      '--home',
      '/H',
      'close',
      '--json',
    ]);
  });

  it('reads the JSON answer of the command, or its error', () => {
    assert.deepEqual(readAnswer('{"url":"x"}\n', '', 0), { url: 'x' });
    assert.throws(
      () => readAnswer('{"ok":false,"error":{"code":"E_USAGE","message":"Give a folder."}}', '', 2),
      (e) => e instanceof KernelError && e.code === 'E_USAGE' && e.message === 'Give a folder.',
    );
    assert.throws(
      () => readAnswer('', 'The kernel did not start.\n', 2),
      /The kernel did not start/,
    );
    assert.throws(() => readAnswer('not json', '', 0), /stopped with code 0/);
  });
});

describe('the place of the window', () => {
  const main = { x: 0, y: 25, width: 1512, height: 920 };

  it('opens where you left it when that place is on a screen', () => {
    const r = fitBounds({ x: 100, y: 80, width: 1300, height: 820, maximized: true }, [main], main);
    assert.deepEqual(r, { x: 100, y: 80, width: 1300, height: 820, maximized: true });
  });

  it('opens in the middle of the main screen when the place is gone or broken', () => {
    const away = fitBounds({ x: 5000, y: 80, width: 1300, height: 820 }, [main], main);
    assert.deepEqual(away, { x: 116, y: 85, width: 1280, height: 800, maximized: false });
    assert.equal(fitBounds(null, [main], main).width, 1280);
    assert.equal(fitBounds({ x: 'a' }, [main], main).height, 800);
  });

  it('keeps the smallest size, and fits a small screen', () => {
    const r = fitBounds({ x: 10, y: 30, width: 200, height: 100 }, [main], main);
    assert.equal(r.width, MIN_SIZE.width);
    assert.equal(r.height, MIN_SIZE.height);
    const small = { x: 0, y: 0, width: 1024, height: 700 };
    assert.deepEqual(fitBounds(null, [small], small), {
      x: 0,
      y: 0,
      width: 1024,
      height: 700,
      maximized: false,
    });
    assert.equal(onScreen({ x: 1000, y: 0, width: 100, height: 100 }, [small]), false);
  });
});

describe('the menus', () => {
  const actions = {
    openFolder: () => {},
    openRecent: () => {},
    clearRecent: () => {},
    showLogs: () => {},
    showHome: () => {},
  };

  it('has the menus of a Mac app, with Open Folder and Open Recent', () => {
    const t = menuTemplate({
      name: 'Moss',
      home: '/Users/me',
      recent: ['/Users/me/shop'],
      dev: false,
      mac: true,
      actions,
    });
    assert.deepEqual(
      t.map((m) => m.label ?? m.role),
      ['Moss', 'File', 'Edit', 'View', 'windowMenu', 'help'],
    );
    const file = t[1].submenu;
    assert.equal(file[0].label, 'Open Folder…');
    assert.equal(file[0].accelerator, 'CmdOrCtrl+O');
    assert.equal(file[1].submenu[0].label, 'shop — ~/shop');
    assert.equal(file.at(-1).role, 'close');
    const edit = t[2].submenu.map((i) => i.role).filter(Boolean);
    for (const role of ['undo', 'redo', 'cut', 'copy', 'paste', 'selectAll'])
      assert.ok(edit.includes(role), role);
    const app = t[0].submenu.map((i) => i.role).filter(Boolean);
    assert.deepEqual(app, ['about', 'services', 'hide', 'hideOthers', 'unhide', 'quit']);
  });

  it('shows the developer tools only in a build for development', () => {
    const roles = (dev) =>
      menuTemplate({
        name: 'Moss',
        home: '/h',
        recent: [],
        dev,
        mac: true,
        actions,
      })[3].submenu.map((i) => i.role);
    assert.ok(!roles(false).includes('toggleDevTools'));
    assert.ok(roles(true).includes('toggleDevTools'));
    const view = roles(false);
    for (const role of ['reload', 'resetZoom', 'zoomIn', 'zoomOut', 'togglefullscreen'])
      assert.ok(view.includes(role), role);
  });

  it('has an empty Open Recent with no folders', () => {
    const t = menuTemplate({
      name: 'Moss',
      home: '/h',
      recent: [],
      dev: false,
      mac: true,
      actions,
    });
    assert.deepEqual(
      t[1].submenu[1].submenu.map((i) => i.label),
      ['Clear Menu'],
    );
    assert.equal(t[1].submenu[1].submenu[0].enabled, false);
  });
});

describe('the servers of the kernel', () => {
  it('take their ports from the answer of the kernel', () => {
    assert.deepEqual(SERVERS, { desktop: 7437, preview: 7458, apps: 7477 });
    assert.deepEqual(kernelServers({ desktop: '7437', preview: 0, apps: 70000 }), {
      desktop: null,
      preview: null,
      apps: null,
    });
    assert.deepEqual(kernelServers(undefined), { desktop: null, preview: null, apps: null });
  });

  it('get the secret of the launch only on the exact ports that the kernel bound', () => {
    for (const ok of [
      'http://127.0.0.1:7437/?solo=moss',
      'ws://127.0.0.1:7437/sys/ws',
      'http://localhost:7437/',
      'http://moss.localhost:7477/index.html',
      'ws://moss.localhost:7477/sys/ws',
      'http://abcdefghjkmnpqrstuvwxyz234.localhost:7458/a.html',
    ])
      assert.equal(isKernelServer(ok, SERVERS), true, ok);
    for (const bad of [
      // The other ports of the ranges of Moss, and the VS Code servers.
      'http://127.0.0.1:7446/',
      'http://127.0.0.1:7438/',
      'http://abcdefghjkmnpqrstuvwxyz234.localhost:7457/a.html',
      'http://moss.localhost:7478/',
      'http://127.0.0.1:7340/',
      'http://127.0.0.1:7337/',
      // A name under localhost on the port of the desktop, and 127.0.0.1 on the port of the apps.
      'http://moss.localhost:7437/',
      'http://127.0.0.1:7477/',
      'http://a.b.localhost:7477/',
      'https://moss.localhost:7477/',
      'http://example.org:7437/',
      'http://moss.localhost.example.org:7477/',
      'file:///etc/hosts',
      'not a url',
    ])
      assert.equal(isKernelServer(bad, SERVERS), false, bad);
    assert.equal(isKernelServer('http://127.0.0.1:7437/', null), false);
  });

  it('get the header from the app only: a header of a page goes away', () => {
    const secret = 'ab'.repeat(32);
    assert.deepEqual(
      withHostSecret(
        { Accept: '*/*', 'X-Rumi-Host': 'from a page' },
        'http://moss.localhost:7477/',
        SERVERS,
        secret,
      ),
      { Accept: '*/*', [HOST_HEADER]: secret },
    );
    assert.deepEqual(
      withHostSecret(
        { Accept: '*/*', 'x-rumi-host': 'from a page' },
        'http://127.0.0.1:7340/',
        SERVERS,
        secret,
      ),
      { Accept: '*/*' },
    );
    assert.deepEqual(withHostSecret({}, 'https://example.org/', SERVERS, secret), {});
    assert.deepEqual(withHostSecret({ a: '1' }, 'http://127.0.0.1:7437/', SERVERS, null), {
      a: '1',
    });
  });
});

describe('the command line of the hardened app', () => {
  it('refuses each argument that starts with "-", also with one dash', () => {
    assert.deepEqual(refusedArgs(['/Applications/Moss.app/Contents/MacOS/Moss']), []);
    assert.deepEqual(
      refusedArgs([
        'Moss',
        '-psn_0_12345',
        '-NSDocumentRevisionsDebugMode',
        'YES',
        '-AppleLanguages',
        '(en)',
        '--user-data-dir=/tmp/moss-test',
        '/Users/me/shop',
      ]),
      [],
    );
    const bad = [
      '-remote-debugging-port=9222',
      '--inspect',
      '--log-net-log=/tmp/n.json',
      '--proxy-server=127.0.0.1:8080',
      '--host-resolver-rules=MAP * 1.2.3.4',
      '--host-rules=MAP * 1.2.3.4',
      '--no-sandbox',
      '--disable-web-security',
      '--ignore-certificate-errors',
      '-js-flags=--allow-natives-syntax',
      '--user-data-dir',
      '--',
      '-',
    ];
    assert.deepEqual(refusedArgs(['Moss', ...bad]), bad);
  });

  it('refuses the switches that Chromium found, with the names that Chromium uses', () => {
    const found = new Set(['remote-debugging-port', 'allow-file-access-from-files']);
    assert.deepEqual(
      refusedSwitches((name) => found.has(name)),
      ['remote-debugging-port'],
    );
    assert.deepEqual(
      refusedSwitches(() => false),
      [],
    );
    for (const name of [
      'inspect',
      'js-flags',
      'enable-logging',
      'log-net-log',
      'proxy-server',
      'host-resolver-rules',
      'host-rules',
      'no-sandbox',
      'disable-web-security',
      'ignore-certificate-errors',
    ])
      assert.ok(REFUSED_SWITCHES.includes(name), name);
    // Electron adds these itself, so the app must not refuse them.
    for (const name of ['allow-file-access-from-files', 'enable-avfoundation', 'user-data-dir'])
      assert.ok(!REFUSED_SWITCHES.includes(name), name);
  });
});

describe('the Node.js of the app', () => {
  it('has a pinned SHA-256, and the tarball in the cache has it', () => {
    assert.match(NODE_SHA256, /^[0-9a-f]{64}$/);
    const cached = new URL(`../dist/cache/${NODE_TARBALL}`, import.meta.url);
    if (existsSync(cached))
      assert.equal(createHash('sha256').update(readFileSync(cached)).digest('hex'), NODE_SHA256);
  });
});
