/**
 * The parts of Moss Desktop and the environment of its kernel.
 *
 * - In the app, the parts are in the Resources folder: `node/bin/node` (the
 *   official Node.js), `rumi/` (the Rumi runtime: the kernel, the rumi
 *   command, the services and the built desktop) and `moss/` (the installer
 *   of Moss with its version in `moss.json`).
 * - From the source (`pnpm start`), the same parts are in `dist/stage`, where
 *   `pnpm stage` puts them.
 * - The home of the kernel is `<data folder of Moss>/rumi`, for example
 *   `~/Library/Application Support/Moss/rumi`. It is never `~/.rumi`, the home
 *   of your own Rumi.
 */
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve, sep } from 'node:path';

/**
 * The first ports of the kernel of Moss: the desktop, the previews and the
 * apps. They differ from the ports of your own Rumi (7337, 7357 and 7377),
 * so the two never take the ports of each other. The app port stays the
 * same from start to start, so Moss keeps its storage.
 */
export const PORTS = Object.freeze({ desktop: 7437, preview: 7457, apps: 7477 });

/** Each server of the kernel takes the first free port of 10 from its first port. */
export const PORT_RANGE = 10;

/**
 * The files of the runtime in a folder (Resources, or dist/stage).
 * @param {string} base
 */
export function runtimePaths(base) {
  return {
    base,
    node: join(base, 'node', 'bin', 'node'),
    cli: join(base, 'rumi', 'cli', 'bin', 'rumi.mjs'),
    /** The import hook of a sealed Rumi runtime (the hardened build). */
    hook: join(base, 'rumi', 'kernel', 'bin', 'seal-hook.mjs'),
    /**
     * An empty OpenSSL config. Each Node.js process of the app reads this
     * file (--openssl-config), never a file that a variable names.
     */
    opensslConf: join(base, 'node', 'openssl.cnf'),
    mossInfo: join(base, 'moss', 'moss.json'),
  };
}

/**
 * The installer of Moss in the app, with its version.
 * @param {string} infoFile
 * @returns {{ id: string, version: string, file: string }}
 */
export function bundledMoss(infoFile) {
  const info = JSON.parse(readFileSync(infoFile, 'utf8'));
  if (typeof info?.version !== 'string' || typeof info?.file !== 'string')
    throw new Error('The installer of Moss in the app has no version.');
  return { id: info.id ?? 'moss', version: info.version, file: join(infoFile, '..', info.file) };
}

/**
 * The home of the kernel of Moss, in the data folder of the app. A home in
 * the folder of your own Rumi (~/.rumi) is an error: Moss never uses it.
 * @param {string} userData
 */
export function kernelHome(userData) {
  const home = resolve(userData, 'rumi');
  const yours = resolve(homedir(), '.rumi');
  if (home === yours || home.startsWith(`${yours}${sep}`) || yours.startsWith(`${home}${sep}`))
    throw new Error('Moss never uses the home of your Rumi.');
  return home;
}

/**
 * The variables of the environment that reach the kernel. All other variables
 * stay out. A variable can change how Node.js, OpenSSL or dyld work, for
 * example NODE_OPTIONS, NODE_TLS_REJECT_UNAUTHORIZED, OPENSSL_CONF or
 * DYLD_INSERT_LIBRARIES, and another program can set a variable for each app
 * that you start (launchctl setenv).
 */
const KEEP = new Set([
  'HOME',
  'USER',
  'LOGNAME',
  'SHELL',
  'PATH',
  'TMPDIR',
  'LANG',
  'TZ',
  // git over ssh uses your ssh agent.
  'SSH_AUTH_SOCK',
  // The text encoding of macOS for the tools of the system.
  '__CF_USER_TEXT_ENCODING',
  // git and other tools behind a proxy of your network. Node.js in the kernel does not use them
  // (NODE_USE_ENV_PROXY stays out), and no variable for certificates comes through.
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'ALL_PROXY',
  'NO_PROXY',
  'http_proxy',
  'https_proxy',
  'all_proxy',
  'no_proxy',
  // The developer tools that xcrun uses, and the folders of the settings of your tools.
  'DEVELOPER_DIR',
  'XDG_CONFIG_HOME',
  'XDG_DATA_HOME',
  'XDG_CACHE_HOME',
  // Where the kernel finds the Jupyter kernels of your Python.
  'JUPYTER_PATH',
  'JUPYTER_DATA_DIR',
  'JUPYTER_CONFIG_DIR',
]);
/** The variables of the language: LC_ALL, LC_CTYPE and the others. */
const KEEP_LOCALE = /^LC_[A-Z]+$/;

/**
 * The environment of the rumi command and of its kernel.
 *
 * - Only the variables in KEEP and the LC_ variables come through from the
 *   environment of the app. No test switch of Rumi (RUMI_TEST, VITEST), no
 *   option of Node.js, OpenSSL or dyld comes through (the proxies of your
 *   network do, for git and the other tools): the
 *   kernel of the app always asks you with the dialogs of your Mac, and
 *   keeps its keys in the Keychain.
 * - RUMI_HOME is the home of Moss.
 * - PATH is the PATH of your login shell, so the kernel finds your tools.
 * @param {NodeJS.ProcessEnv} env
 * @param {{ home: string, path?: string | null }} options
 * @returns {NodeJS.ProcessEnv}
 */
export function kernelEnv(env, options) {
  /** @type {NodeJS.ProcessEnv} */
  const out = {};
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined || !(KEEP.has(key) || KEEP_LOCALE.test(key))) continue;
    out[key] = value;
  }
  out.RUMI_HOME = options.home;
  if (options.path) out.PATH = options.path;
  out.NO_COLOR = '1';
  return out;
}
