/**
 * Moss Desktop: Moss in its own Mac window, with its own Rumi kernel.
 *
 * At the start:
 * 1. One Moss only: a second start brings the first window to the front.
 * 2. The window opens at once with a calm start screen.
 * 3. `rumi up` starts the kernel of Moss in its sandbox, with its own home
 *    (`<data folder>/rumi`) and its own ports. A kernel that already runs stays.
 * 4. At the first start, or when the app has a newer Moss, `rumi app install`
 *    puts the Moss of the app into the kernel.
 * 5. `rumi open --print` gives a one-time link. The window loads it in solo
 *    mode: the Rumi desktop shows only Moss, in the whole window, with the
 *    real window buttons of the Mac over its top bar.
 *
 * File › Open Folder… (or a folder that you drop on the window or on the
 * Dock icon) mounts the folder with `rumi connect`, and Moss shows it.
 * Quit stops the kernel with `rumi close`.
 */
import { createHash, randomBytes } from 'node:crypto';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  app,
  BrowserWindow,
  dialog,
  ipcMain,
  Menu,
  nativeTheme,
  powerMonitor,
  screen,
  session,
  shell,
  systemPreferences,
  WebContentsView,
} from 'electron';
import { fitBounds, loadBounds, MIN_SIZE, saveBounds } from './bounds.js';
import { checkApp } from './integrity.js';
import { Kernel } from './kernel.js';
import {
  isKernelFrame,
  isWebLink,
  kernelServers,
  MOSS_ID,
  onDesktop,
  originOf,
  soloUrl,
  withHostSecret,
} from './links.js';
import { menuTemplate } from './menu.js';
import { addRecent, loadRecent, saveRecent } from './recent.js';
import { bundledMoss, kernelEnv, kernelHome, PORTS, runtimePaths } from './runtime.js';
import { joinPaths, loginPath } from './shellpath.js';
import { refusedArgs, refusedSwitches } from './switches.js';
import { needsInstall } from './versions.js';

const NAME = 'Moss';
/**
 * The window buttons of the Mac sit in the middle of the 52 px top bar of
 * Moss, in the room that Moss leaves at its start: their centers are at 24,
 * 44 and 64 px from the left edge, and 26 px from the top.
 */
const TRAFFIC_LIGHTS = Object.freeze({ x: 17, y: 19 });
/** The backgrounds of the two themes of Rumi: Midnight (dark) and Pastel (light). */
const BACKGROUND = Object.freeze({ dark: '#0B0A10', light: '#F6EEF5' });

/**
 * The settings of the hardened build (scripts/harden.mjs): the key of the
 * sealed Rumi runtime and the public keys of the tamper lock. The build puts
 * them into the main code, which it then turns into V8 bytecode. A start from
 * the source has none of this.
 * The key comes in two random parts: the main code holds no plain copy of it.
 * @type {{ sealKeyParts: [number[], number[]], keys: { ed25519: string, mldsa65: string } } | null}
 */
const BUILD = typeof __MOSS_BUILD__ === 'object' ? __MOSS_BUILD__ : null;

// The hardened app takes no switch: no debugger, no options of V8, no log, no proxy and no
// other host names (switches.js). The check comes before the app adds its own switches.
if (BUILD) {
  const refused = [
    ...refusedArgs(process.argv),
    ...refusedSwitches((name) => app.commandLine.hasSwitch(name)),
  ];
  if (refused.length > 0) {
    process.stderr.write('Moss starts with no switches.\n');
    process.exit(1);
  }
}

app.setName(NAME);
// Chromium never touches the Keychain: the app has no stable signature, so macOS would ask
// for the password of the login keychain at each new build. The app keeps no secret of its own.
app.commandLine.appendSwitch('use-mock-keychain');
// The kernel listens on 127.0.0.1 (and holds [::1]). Chromium can try ::1 first for localhost
// and for the names under it (moss.localhost), so these names go only to 127.0.0.1.
app.commandLine.appendSwitch(
  'host-resolver-rules',
  'MAP localhost 127.0.0.1, MAP *.localhost 127.0.0.1',
);
// No disk cache: the opened code of the sealed runtime never goes to a cache file.
app.commandLine.appendSwitch('disable-http-cache');
// Each page runs in the sandbox of Chromium.
app.enableSandbox();
// "--user-data-dir=<folder>" puts the data of Moss in another folder, for example for a test.
const dataArg = process.argv.find((a) => a.startsWith('--user-data-dir='));
if (dataArg) app.setPath('userData', resolve(dataArg.slice('--user-data-dir='.length)));

const dev = !app.isPackaged;
/**
 * The secret of this launch (the hardened build): the kernel answers only the
 * requests that carry it, and only this app adds it. It goes to the kernel by
 * IPC with the key of the seal, never in the environment or a file.
 */
const hostSecret = BUILD ? randomBytes(32) : null;
const appDir = app.getAppPath();
const paths = runtimePaths(app.isPackaged ? process.resourcesPath : join(appDir, 'dist', 'stage'));
const dataDir = app.getPath('userData');
const home = kernelHome(dataDir);
const logDir = join(dataDir, 'logs');
const recentFile = join(dataDir, 'recent-folders.json');
const boundsFile = join(dataDir, 'window.json');
/** The id of the seal key of the build that installed Moss into the kernel ("plain" with no seal). */
const sealFile = join(dataDir, 'seal-id');

/** @type {BrowserWindow | null} */
let win = null;
/** @type {WebContentsView | null} */
let splash = null;
/** @type {Kernel | null} */
let kernel = null;
/** The origin of the desktop of the kernel, after the first link. */
let desktop = null;
/** The ports that the servers of the kernel bound (links.js), after `rumi up`. */
let servers = null;
/** Folders that wait for the kernel. */
const waiting = [];
let ready = false;
/** True when the page listens: it said that it is ready to show. */
let pageReady = false;
/** The last repo to show in Moss, while the page is not ready. */
let pendingOpen = null;
let quitting = false;
let stopped = false;
let recent = loadRecent(recentFile);

// ---- the log of the app ------------------------------------------------------------------

/** A line in the log of the app. The log never holds a link, a code or a secret. */
function log(text) {
  try {
    mkdirSync(logDir, { recursive: true, mode: 0o700 });
    const file = join(logDir, 'desktop.log');
    try {
      if (statSync(file).size > 1024 * 1024) renameSync(file, `${file}.1`);
    } catch {
      // No log yet.
    }
    appendFileSync(file, `${new Date().toISOString()} ${text}\n`, { mode: 0o600 });
  } catch {
    // The app works without its log.
  }
}

// ---- one Moss only -----------------------------------------------------------------------

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  // A folder from the Finder or the Dock. It can come before the app is ready.
  app.on('open-file', (event, path) => {
    event.preventDefault();
    void openFolder(path);
  });
  app.on('second-instance', (_event, argv) => {
    showWindow();
    for (const arg of argv.slice(1)) if (arg.startsWith('/')) void openFolder(arg);
  });
  app.whenReady().then(start, (error) => fail(error));
}

async function start() {
  log(`start: Moss ${app.getVersion()}, Electron ${process.versions.electron}`);
  if (BUILD) {
    // The tamper lock: the app checks itself before its kernel starts and before a window loads.
    const r = await checkApp({
      contents: resolve(process.resourcesPath, '..'),
      node: paths.node,
      keys: BUILD.keys,
      // The text of the check comes from the build: this code is bytecode with no source.
      program: BUILD.checkProgram,
    });
    log(`tamper lock: ${r.ok ? 'ok' : 'stopped'} in ${r.ms} ms (${r.why})`);
    if (!r.ok) {
      dialog.showMessageBoxSync({
        type: 'error',
        message: `${NAME} is damaged and cannot start.`,
        detail: `A part of the app changed after its build: ${r.why}.\n\nInstall ${NAME} again from its disk image.`,
        buttons: ['Quit'],
      });
      app.exit(1);
      return;
    }
  }
  app.setAboutPanelOptions({
    applicationName: NAME,
    applicationVersion: app.getVersion(),
    copyright: 'Copyright © 2026 Suraj Saxena',
    credits: 'Four workspaces in one app, with its own kernel.',
  });
  guardSession();
  buildMenu();
  createWindow();
  watchActivity();
  await startKernel();
}

// ---- the kernel --------------------------------------------------------------------------

/** Start the kernel, put the Moss of the app into it, and load the desktop in solo mode. */
async function startKernel() {
  try {
    const path = joinPaths(await loginPath(), process.env.PATH);
    kernel = new Kernel({
      node: paths.node,
      cli: paths.cli,
      home,
      env: kernelEnv(process.env, { home, path }),
      opensslConf: paths.opensslConf,
      seal: BUILD
        ? {
            hook: pathToFileURL(paths.hook).href,
            key: sealKey(BUILD.sealKeyParts),
            host: hostSecret,
          }
        : null,
      log,
    });
    // A kernel of an earlier launch does not know the secret of this launch: it stops first.
    if (hostSecret && existsSync(join(home, 'run', 'rumid.lock'))) {
      log('a kernel of an earlier launch runs: it stops first');
      await kernel.close().catch((e) => log(`close: ${e.message}`));
    }
    servers = serversOf(await kernel.up());
    const moss = bundledMoss(paths.mossInfo);
    const [list, first] = await Promise.all([kernel.apps(), kernel.launch()]);
    let link = first;
    const installed = list.apps.find((a) => a.id === moss.id)?.version ?? null;
    // Each protected build seals the files of Moss in the kernel with its own key. A build with
    // another key installs its Moss again, so the kernel can open the files.
    const sealId = BUILD
      ? createHash('sha256').update(sealKey(BUILD.sealKeyParts)).digest('hex').slice(0, 16)
      : 'plain';
    const sealedBy = existsSync(sealFile) ? readFileSync(sealFile, 'utf8').trim() : null;
    if (needsInstall(installed, moss.version) || (installed !== null && sealedBy !== sealId)) {
      log(`install Moss ${moss.version} (kernel has ${installed ?? 'none'})`);
      await kernel.install(moss.file);
      writeFileSync(sealFile, `${sealId}\n`, { mode: 0o600 });
      link = await kernel.launch();
    }
    await loadDesktop(link.url);
    ready = true;
    for (const folder of waiting.splice(0)) void openFolder(folder);
  } catch (error) {
    await fail(error);
  }
}

/**
 * The ports of the servers of the kernel, from its answer to `rumi up`. Only
 * these servers get the secret of the launch. The hardened app needs them. An
 * app from the source with an older stage uses the first port of each server.
 * @param {{ ports?: unknown }} status
 */
function serversOf(status) {
  const found = kernelServers(status?.ports);
  if (found.desktop && found.preview && found.apps) return found;
  if (BUILD) throw new Error('The kernel did not give the ports of its servers.');
  log('the kernel did not give its ports: the app uses the first port of each server');
  return { desktop: PORTS.desktop, preview: PORTS.preview, apps: PORTS.apps };
}

/** The key of the sealed runtime, from its two parts. */
function sealKey([a, b]) {
  return Buffer.from(a.map((x, i) => x ^ b[i]));
}

/** Load the desktop of the kernel in solo mode for Moss. */
async function loadDesktop(link) {
  if (!win) return;
  const url = soloUrl(link, MOSS_ID);
  if (BUILD && Number(new URL(url).port) !== servers?.desktop)
    throw new Error('The link of the kernel is not on the port of its desktop.');
  desktop = originOf(url);
  pageReady = false;
  await win.webContents.loadURL(url);
}

/** Start again: a new session, and the kernel again when it stopped. */
let reopening = null;
function reopen() {
  if (reopening) return reopening;
  reopening = (async () => {
    showSplash();
    try {
      if (!kernel) return startKernel();
      servers = serversOf(await kernel.up());
      const link = await kernel.launch();
      await loadDesktop(link.url);
    } catch (error) {
      await fail(error);
    } finally {
      reopening = null;
    }
  })();
  return reopening;
}

/** A start that failed: a dialog with the reason, and Try Again or Quit. */
async function fail(error) {
  // A one-time link must never go to the log or to a dialog.
  const message = (error instanceof Error ? error.message : String(error)).replace(
    /#code=[^\s'"]*/g,
    '#code=<hidden>',
  );
  log(`error: ${message}`);
  if (quitting) return;
  showSplash(message);
  const options = {
    type: 'error',
    message: `${NAME} could not start its kernel.`,
    detail: `${message}\n\nThe logs are in ${logDir} and in ${join(home, 'logs')}.`,
    buttons: ['Try Again', 'Show the Logs', 'Quit'],
    defaultId: 0,
    cancelId: 2,
  };
  const { response } = win
    ? await dialog.showMessageBox(win, options)
    : await dialog.showMessageBox(options);
  if (response === 0) void reopen();
  else if (response === 1) {
    void shell.openPath(join(home, 'logs'));
    void fail(error);
  } else app.quit();
}

// ---- the window --------------------------------------------------------------------------

function backgroundColor() {
  return nativeTheme.shouldUseDarkColors ? BACKGROUND.dark : BACKGROUND.light;
}

function createWindow() {
  const displays = screen.getAllDisplays().map((d) => d.workArea);
  const rect = fitBounds(loadBounds(boundsFile), displays, screen.getPrimaryDisplay().workArea);
  win = new BrowserWindow({
    x: rect.x,
    y: rect.y,
    width: rect.width,
    height: rect.height,
    minWidth: MIN_SIZE.width,
    minHeight: MIN_SIZE.height,
    show: false,
    title: NAME,
    titleBarStyle: 'hidden',
    trafficLightPosition: TRAFFIC_LIGHTS,
    backgroundColor: backgroundColor(),
    webPreferences: {
      preload: join(appDir, 'src', 'preload.cjs'),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      // No code cache of V8 on the disk: the sealed code of Rumi stays only in memory.
      v8CacheOptions: 'none',
      // The preload also runs in the frames (in the sandbox, with no Node): it reports a folder
      // that you drop there. Only the top frame gets the bridge of the desktop.
      nodeIntegrationInSubFrames: true,
      webviewTag: false,
      navigateOnDragDrop: false,
      spellcheck: false,
      devTools: dev,
    },
  });
  if (rect.maximized) win.maximize();
  guardContents(win.webContents);

  // The start screen covers the page until the page has something to show.
  splash = new WebContentsView({
    webPreferences: { sandbox: true, contextIsolation: true, devTools: false, javascript: false },
  });
  splash.setBackgroundColor(backgroundColor());
  win.contentView.addChildView(splash);
  const fit = () => {
    if (!win || !splash) return;
    const [width, height] = win.getContentSize();
    splash.setBounds({ x: 0, y: 0, width, height });
  };
  fit();
  win.on('resize', fit);
  void splash.webContents.loadURL(splashUrl());
  win.once('ready-to-show', () => win?.show());
  // The window shows at once: the page of the start screen is small.
  setTimeout(() => win?.show(), 300);

  win.on('close', (event) => {
    rememberBounds();
    // Close Window hides the window. Moss still runs, and the Dock icon brings it back.
    if (!quitting && process.platform === 'darwin') {
      event.preventDefault();
      if (win?.isFullScreen()) {
        win.once('leave-full-screen', () => win?.hide());
        win.setFullScreen(false);
      } else win?.hide();
    }
  });
  win.on('closed', () => {
    win = null;
    splash = null;
  });
  for (const e of /** @type {const} */ (['resized', 'moved'])) win.on(e, rememberBounds);
  win.webContents.on('page-title-updated', (_event, title) => {
    // The page of the start screen and the desktop name the window "Moss".
    if (!title) win?.setTitle(NAME);
  });
  win.webContents.on('render-process-gone', (_event, details) => {
    log(`the page stopped: ${details.reason}`);
    if (!quitting && details.reason !== 'clean-exit') void reopen();
  });
  win.webContents.on('did-fail-load', (_event, code, text, url, isMainFrame) => {
    if (isMainFrame && code !== -3 && onDesktop(url, desktop)) {
      log(`the desktop did not load: ${code} ${text}`);
      void fail(new Error(`The desktop of the kernel did not load (${text}).`));
    }
  });
  nativeTheme.on('updated', () => win?.setBackgroundColor(backgroundColor()));
}

/**
 * The start screen as a data address. A page from file:// gets no extra rights
 * in the hardened app, so the start screen needs none. With a reason, the mark
 * rests and the reason shows under it.
 * @param {string | null} [why]
 */
function splashUrl(why = null) {
  const html = readFileSync(join(appDir, 'src', 'splash.html'), 'utf8')
    .replace('{{state}}', why === null ? 'opening' : 'failed')
    .replace('{{title}}', why === null ? 'Opening Moss' : `${NAME} could not start its kernel.`)
    .replace('{{text}}', why === null ? '' : escapeHtml(why));
  return `data:text/html;charset=utf-8,${encodeURIComponent(html)}`;
}

/** @param {string} text */
function escapeHtml(text) {
  return text.replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] ?? c,
  );
}

/** Show the state of the start on the start screen, while it still covers the window. */
function showSplash(why = null) {
  void splash?.webContents.loadURL(splashUrl(why)).catch(() => {});
}

/** Take away the start screen with a short fade. */
function hideSplash() {
  const view = splash;
  if (!view || !win) return;
  splash = null;
  void view.webContents
    .insertCSS('body { opacity: 0; transition: opacity 160ms ease-out; }')
    .catch(() => {});
  setTimeout(() => {
    win?.contentView.removeChildView(view);
    view.webContents.close();
  }, 180);
}

function showWindow() {
  if (!win) return;
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
}

let boundsTimer = null;
function rememberBounds() {
  clearTimeout(boundsTimer);
  boundsTimer = setTimeout(() => {
    if (!win || win.isFullScreen() || win.isMinimized()) return;
    try {
      saveBounds(boundsFile, { ...win.getNormalBounds(), maximized: win.isMaximized() });
    } catch {
      // The next start uses the default place.
    }
  }, 300);
}

// ---- the messages of the page ------------------------------------------------------------

/** True for a message from the desktop page in the window, on the origin of the kernel. */
function fromDesktop(event) {
  return (
    win !== null &&
    event.sender === win.webContents &&
    event.senderFrame === win.webContents.mainFrame &&
    onDesktop(event.senderFrame?.url ?? '', desktop)
  );
}

/** The window moves with the pointer, from the place where the drag started. */
let dragFrom = null;
ipcMain.on('moss:drag', (event, phase) => {
  if (!fromDesktop(event) || !win || win.isFullScreen()) return;
  // The place of the pointer comes from the system, so a zoom of the page cannot change it.
  const pointer = screen.getCursorScreenPoint();
  if (phase === 'start') {
    const [x, y] = win.getPosition();
    dragFrom = { x, y, px: pointer.x, py: pointer.y };
    return;
  }
  if (!dragFrom || (phase !== 'move' && phase !== 'end')) return;
  win.setPosition(
    Math.round(dragFrom.x + pointer.x - dragFrom.px),
    Math.round(dragFrom.y + pointer.y - dragFrom.py),
  );
  if (phase === 'end') {
    dragFrom = null;
    rememberBounds();
  }
});

/** A double-click on the top bar does what your Mac does for a title bar: zoom, minimize or nothing. */
ipcMain.on('moss:zoom', (event) => {
  if (!fromDesktop(event) || !win || win.isFullScreen()) return;
  const action =
    process.platform === 'darwin'
      ? systemPreferences.getUserDefault('AppleActionOnDoubleClick', 'string')
      : 'Maximize';
  if (action === 'Minimize') win.minimize();
  else if (action !== 'None') {
    if (win.isMaximized()) win.unmaximize();
    else win.maximize();
  }
});

/** A folder that you dropped on the window: from the desktop page or a frame of the kernel. */
ipcMain.on('moss:drop', (event, paths) => {
  if (!win || event.sender !== win.webContents || !Array.isArray(paths)) return;
  const url = event.senderFrame?.url ?? '';
  if (!onDesktop(url, desktop) && !isKernelFrame(url, servers)) return;
  for (const path of paths.slice(0, 4))
    if (typeof path === 'string' && path.startsWith('/')) void openFolder(path);
});

ipcMain.on('moss:reopen', (event) => {
  if (fromDesktop(event)) void reopen();
});

let shown = false;
ipcMain.on('moss:ready', (event) => {
  if (!fromDesktop(event)) return;
  if (!shown)
    log(`ready: Moss shows ${Math.round(performance.now())} ms after the start of the app`);
  shown = true;
  hideSplash();
  pageReady = true;
  if (pendingOpen) showInMoss(pendingOpen);
});

/** Show a repo in Moss: now, or when the page is ready. */
function showInMoss(params) {
  if (!win || !pageReady) {
    pendingOpen = params;
    return;
  }
  pendingOpen = null;
  win.webContents.send('moss:open', params);
}

/**
 * Your input in the window, from the system: while Moss is in front and you
 * used the keyboard or the pointer in the last 20 seconds. The idle lock of
 * the desktop counts it, because the desktop cannot see the input in Moss.
 */
function watchActivity() {
  setInterval(() => {
    if (!win?.isVisible() || !win.isFocused() || !ready) return;
    if (powerMonitor.getSystemIdleTime() > 20) return;
    win.webContents.send('moss:activity');
  }, 15_000).unref();
}

// ---- folders -----------------------------------------------------------------------------

/** Mount a folder and show it in Moss. A folder that comes before the kernel waits for it. */
async function openFolder(path) {
  const folder = resolve(path);
  if (!ready || !kernel) {
    if (!waiting.includes(folder)) waiting.push(folder);
    return;
  }
  showWindow();
  let isFolder = false;
  try {
    isFolder = statSync(folder).isDirectory();
  } catch {
    // Not there.
  }
  if (!isFolder) {
    await notice(
      `${NAME} opens folders.`,
      `${folder} is not a folder. Open the folder of a project.`,
    );
    return;
  }
  try {
    const r = await kernel.connect(folder);
    log(`${r.created ? 'connected' : 'opened'} a repo (${r.repo.id})`);
    recent = addRecent(recent, folder);
    saveRecent(recentFile, recent);
    app.addRecentDocument(folder);
    buildMenu();
    showInMoss({ repoId: r.repo.id, room: 'home' });
  } catch (error) {
    await notice(
      `${NAME} could not open the folder.`,
      error instanceof Error ? error.message : String(error),
    );
  }
}

async function chooseFolder() {
  showWindow();
  const options = {
    title: 'Open Folder',
    buttonLabel: 'Open',
    properties: /** @type {const} */ (['openDirectory', 'createDirectory']),
  };
  const r = win ? await dialog.showOpenDialog(win, options) : await dialog.showOpenDialog(options);
  if (!r.canceled && r.filePaths[0]) await openFolder(r.filePaths[0]);
}

function notice(message, detail) {
  const options = { type: 'info', message, detail, buttons: ['OK'] };
  return win ? dialog.showMessageBox(win, options) : dialog.showMessageBox(options);
}

// ---- menus -------------------------------------------------------------------------------

function buildMenu() {
  const template = menuTemplate({
    name: NAME,
    home: homedir(),
    recent,
    dev,
    mac: process.platform === 'darwin',
    actions: {
      openFolder: () => void chooseFolder(),
      openRecent: (folder) => void openFolder(folder),
      clearRecent: () => {
        recent = [];
        saveRecent(recentFile, recent);
        app.clearRecentDocuments();
        buildMenu();
      },
      showLogs: () => void shell.openPath(logDir),
      showHome: () => void shell.openPath(dataDir),
    },
  });
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

app.on('activate', () => showWindow());

// ---- security of the pages ---------------------------------------------------------------

/** The permissions that Moss uses: clipboard writes and full screen, on the pages of the kernel only. */
const PERMISSIONS = new Set(['clipboard-sanitized-write', 'fullscreen']);

function guardSession() {
  const s = session.defaultSession;
  // The secret of this launch goes with each request of the app to the servers that its kernel
  // bound, and to no other address. A header that a page set itself goes away first.
  if (hostSecret) {
    const value = hostSecret.toString('hex');
    s.webRequest.onBeforeSendHeaders((details, done) => {
      done({ requestHeaders: withHostSecret(details.requestHeaders, details.url, servers, value) });
    });
  }
  s.setPermissionRequestHandler((_wc, permission, done, details) =>
    done(PERMISSIONS.has(permission) && isKernelFrame(details.requestingUrl ?? '', servers)),
  );
  s.setPermissionCheckHandler(
    (_wc, permission, origin) =>
      PERMISSIONS.has(permission) && isKernelFrame(`${origin}/`, servers),
  );
  // A download of a page (for example a plot of Moss) asks where to save it.
  s.on('will-download', (_event, item) => {
    item.setSaveDialogOptions({ title: 'Save' });
  });
}

/**
 * The pages that the app guards itself (the window). Each other page of the
 * app (the start screen) gets the strict guard of `web-contents-created`.
 * @type {WeakSet<Electron.WebContents>}
 */
const guarded = new WeakSet();

// Each page of the app: no new window, no webview and no navigation, unless the window guards it.
app.on('web-contents-created', (_event, contents) => {
  contents.setWindowOpenHandler(() => ({ action: 'deny' }));
  contents.on('will-attach-webview', (event) => event.preventDefault());
  contents.on('will-navigate', (event) => {
    if (!guarded.has(contents)) event.preventDefault();
  });
  contents.on('will-frame-navigate', (details) => {
    if (!guarded.has(contents)) details.preventDefault();
  });
});

/** @param {Electron.WebContents} contents */
function guardContents(contents) {
  guarded.add(contents);
  // The window shows only the desktop of its kernel. A dropped folder comes by IPC (moss:drop).
  contents.on('will-navigate', (event, url) => {
    if (!onDesktop(url, desktop)) event.preventDefault();
  });
  contents.on('will-redirect', (event, url) => {
    if (!onDesktop(url, desktop)) event.preventDefault();
  });
  // A frame shows only the pages of the servers of the kernel, your VS Code and empty frames.
  contents.on('will-frame-navigate', (details) => {
    if (!details.isMainFrame && !isKernelFrame(details.url, servers)) details.preventDefault();
  });
  // A web page opens in your browser. The desktop asks you first.
  contents.setWindowOpenHandler(({ url }) => {
    if (isWebLink(url))
      shell.openExternal(url).catch(() => log('a web page did not open in the browser'));
    return { action: 'deny' };
  });
  contents.on('will-attach-webview', (event) => event.preventDefault());
  // A short menu for text, as in the other apps of the Mac.
  contents.on('context-menu', (_event, p) => {
    const items = [];
    if (p.isEditable) {
      items.push(
        { role: 'undo', enabled: p.editFlags.canUndo },
        { role: 'redo', enabled: p.editFlags.canRedo },
        { type: 'separator' },
        { role: 'cut', enabled: p.editFlags.canCut },
        { role: 'copy', enabled: p.editFlags.canCopy },
        { role: 'paste', enabled: p.editFlags.canPaste },
        { type: 'separator' },
        { role: 'selectAll' },
      );
    } else if (p.selectionText.trim()) items.push({ role: 'copy' });
    if (items.length && win) Menu.buildFromTemplate(items).popup({ window: win });
  });
}

// ---- quit --------------------------------------------------------------------------------

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

/** Quit stops the kernel first. The window goes away at once. */
app.on('before-quit', (event) => {
  if (stopped) return;
  event.preventDefault();
  if (quitting) return;
  quitting = true;
  rememberBounds();
  win?.hide();
  const stop = kernel ? kernel.close().catch((e) => log(`close: ${e.message}`)) : Promise.resolve();
  const limit = new Promise((r) => setTimeout(r, 25_000));
  void Promise.race([stop, limit]).finally(() => {
    log('quit');
    stopped = true;
    app.quit();
  });
});
