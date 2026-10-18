/**
 * The kernel of Moss, through the rumi command of the app.
 *
 * Each step is one run of the command with the official Node.js of the app,
 * with `--home <home of Moss>` and `--json`:
 *
 * - `up`: start the kernel in its sandbox, as a background process, with
 *   the ports of Moss. When it already runs, nothing changes. The answer
 *   gives the ports that the servers of the kernel bound.
 * - `app list` and `app install <file> --yes`: install the Moss of the app at
 *   the first start, and again when the app has a newer Moss.
 * - `open --print`: a one-time link for the desktop. It works once, for 2 minutes.
 * - `connect <folder>`: mount a repo. It stays read-only until you allow changes.
 * - `close`: stop the kernel and wait until it is gone. A kernel of an
 *   earlier launch of the app refuses the rumi command of this launch (the
 *   socket of the kernel needs the secret of its launch): the command then
 *   stops it with a signal.
 *
 * A sealed runtime (the hardened build): the code of Rumi is encrypted at
 * rest. The command starts with the import hook of Rumi, and the key goes to
 * it as the first IPC message, never in the environment. The command gives
 * the key to the kernel in the same way, with the secret of this launch.
 *
 * Each run of Node.js reads only the OpenSSL config of the app (an empty file).
 */
import { execFile, spawn } from 'node:child_process';
import { PORTS } from './runtime.js';

export class KernelError extends Error {
  /**
   * @param {string} message
   * @param {string} code
   */
  constructor(message, code) {
    super(message);
    this.code = code;
  }
}

/**
 * The arguments of one run of the rumi command. With an OpenSSL config,
 * Node.js reads only that file (and never a file that OPENSSL_CONF names).
 * @param {string} cli
 * @param {string} home
 * @param {readonly string[]} args
 * @param {string | null} [opensslConf]
 */
export function commandArgs(cli, home, args, opensslConf = null) {
  return [
    '--disable-warning=ExperimentalWarning',
    ...(opensslConf ? [`--openssl-config=${opensslConf}`] : []),
    cli,
    '--home',
    home,
    ...args,
    '--json',
  ];
}

/**
 * The JSON answer of the command, or the error that it tells.
 * @param {string} stdout
 * @param {string} stderr
 * @param {number} code
 */
export function readAnswer(stdout, stderr, code) {
  const line = stdout.trim().split('\n').filter(Boolean).at(-1) ?? '';
  let value = null;
  try {
    value = JSON.parse(line);
  } catch {
    // No JSON: the error text tells more.
  }
  if (value && typeof value === 'object' && value.ok === false) {
    const e = value.error ?? {};
    throw new KernelError(
      String(e.message ?? 'The rumi command failed.'),
      String(e.code ?? 'E_CLI'),
    );
  }
  if (code !== 0 || value === null) {
    const text = stderr.trim().split('\n').filter(Boolean).at(-1);
    throw new KernelError(text || `The rumi command stopped with code ${code}.`, 'E_CLI');
  }
  return value;
}

export class Kernel {
  /**
   * @param {{
   *   node: string, cli: string, home: string, env: NodeJS.ProcessEnv,
   *   opensslConf?: string | null,
   *   seal?: { hook: string, key: Buffer, host?: Buffer | null } | null,
   *   log?: (text: string) => void,
   * }} options
   */
  constructor(options) {
    this.node = options.node;
    this.cli = options.cli;
    this.home = options.home;
    this.env = options.env;
    this.opensslConf = options.opensslConf ?? null;
    this.seal = options.seal ?? null;
    this.log = options.log ?? (() => {});
  }

  /**
   * Run the rumi command and read its JSON answer.
   * @param {readonly string[]} args
   * @param {number} [timeoutMs]
   */
  run(args, timeoutMs = 60_000) {
    if (this.seal) return this.runSealed(args, timeoutMs);
    const started = Date.now();
    return new Promise((resolve, reject) => {
      execFile(
        this.node,
        commandArgs(this.cli, this.home, args, this.opensslConf),
        { env: this.env, timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024 },
        (error, stdout, stderr) => {
          const code = error ? (typeof error.code === 'number' ? error.code : 1) : 0;
          this.log(`rumi ${args[0]} ${args[1] ?? ''}: code ${code} in ${Date.now() - started} ms`);
          try {
            resolve(readAnswer(String(stdout ?? ''), String(stderr ?? ''), code));
          } catch (e) {
            reject(e);
          }
        },
      );
    });
  }

  /** The same run for a sealed runtime: the hook, and the key by IPC. */
  runSealed(args, timeoutMs) {
    const started = Date.now();
    const seal = /** @type {{ hook: string, key: Buffer, host?: Buffer | null }} */ (this.seal);
    return new Promise((resolve, reject) => {
      const child = spawn(
        this.node,
        ['--import', seal.hook, ...commandArgs(this.cli, this.home, args, this.opensslConf)],
        {
          env: { ...this.env, RUMI_SEAL: 'ipc-once' },
          stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
        },
      );
      let stdout = '';
      let stderr = '';
      child.stdout?.on('data', (d) => {
        stdout += d;
      });
      child.stderr?.on('data', (d) => {
        stderr += d;
      });
      const timer = setTimeout(() => child.kill('SIGTERM'), timeoutMs);
      child.on('error', (e) => {
        clearTimeout(timer);
        reject(new KernelError(e.message, 'E_CLI'));
      });
      child.on('close', (code) => {
        clearTimeout(timer);
        this.log(`rumi ${args[0]} ${args[1] ?? ''}: code ${code} in ${Date.now() - started} ms`);
        try {
          resolve(readAnswer(stdout, stderr, code ?? 1));
        } catch (e) {
          reject(e);
        }
      });
      // The key of the seal, and the secret of this launch for the servers of the kernel.
      child.send({
        rumiSeal: seal.key.toString('base64'),
        ...(seal.host ? { rumiHost: seal.host.toString('base64') } : {}),
      });
    });
  }

  /**
   * Start the kernel, or find it running.
   * @returns {Promise<{ ports?: { desktop: number | null, preview: number | null, apps: number | null } }>}
   */
  up() {
    return this.run(
      [
        'up',
        '--port',
        String(PORTS.desktop),
        '--preview-port',
        String(PORTS.preview),
        '--app-port',
        String(PORTS.apps),
      ],
      45_000,
    );
  }

  /** @returns {Promise<{ apps: Array<{ id: string, version: string }> }>} */
  apps() {
    return this.run(['app', 'list']);
  }

  /** @param {string} file */
  install(file) {
    return this.run(['app', 'install', file, '--yes'], 180_000);
  }

  /** @returns {Promise<{ url: string, expiresAt: string }>} */
  launch() {
    return this.run(['open', '--print']);
  }

  /**
   * @param {string} folder
   * @returns {Promise<{ repo: { id: string, name: string, root: string }, created: boolean }>}
   */
  connect(folder) {
    return this.run(['connect', folder]);
  }

  /** Stop the kernel. The command waits until it is gone (at most 20 seconds). */
  close() {
    return this.run(['close'], 30_000);
  }
}
