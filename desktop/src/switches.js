/**
 * The command line of the hardened app. These helpers have no Electron
 * parts, so the tests can check them.
 *
 * Chromium reads a switch with two dashes or with one dash
 * ("-remote-debugging-port=9222"), and many switches open the app: a
 * debugger, a log of the network, a proxy, other host names, no sandbox or
 * no web security. So the hardened app takes no argument that starts with
 * "-", with these exceptions:
 *
 * - the arguments that macOS adds: "-psn_…" (an old start from the Finder),
 *   "-NS…" and "-Apple…" (settings of the system for one start);
 * - "--user-data-dir=<folder>", the data folder of Moss, for example for a test.
 *
 * A second check asks Chromium for the switches that it found
 * (app.commandLine.hasSwitch). Electron itself adds some switches, for
 * example allow-file-access-from-files and enable-avfoundation: they are not
 * in the list.
 */

/** The arguments that macOS adds. */
const SYSTEM_ARG = /^-(psn_|NS|Apple)/;
/** The one switch of Moss itself. */
const OWN_ARG = /^--user-data-dir=./;

/**
 * Switches that the hardened app never runs with. app.commandLine.hasSwitch
 * finds each of them, with one dash or two.
 */
export const REFUSED_SWITCHES = Object.freeze([
  // Debuggers and the options of V8.
  'inspect',
  'inspect-brk',
  'inspect-port',
  'remote-debugging-port',
  'remote-debugging-pipe',
  'remote-debugging-address',
  'remote-allow-origins',
  'auto-open-devtools-for-tabs',
  'wait-for-debugger',
  'wait-for-debugger-children',
  'js-flags',
  // Logs that can hold pages, requests or keys.
  'enable-logging',
  'log-file',
  'v',
  'vmodule',
  'log-net-log',
  'net-log-capture-mode',
  'ssl-key-log-file',
  'trace-startup',
  // Other ways to the network.
  'proxy-server',
  'proxy-pac-url',
  'proxy-bypass-list',
  'proxy-auto-detect',
  'host-rules',
  'host-resolver-rules',
  // Fewer protections.
  'no-sandbox',
  'disable-gpu-sandbox',
  'no-zygote',
  'single-process',
  'in-process-gpu',
  'disable-web-security',
  'disable-site-isolation-trials',
  'disable-features',
  'enable-features',
  'enable-blink-features',
  'force-fieldtrials',
  'ignore-certificate-errors',
  'ignore-certificate-errors-spki-list',
  'allow-insecure-localhost',
  'unsafely-treat-insecure-origin-as-secure',
  'allow-running-insecure-content',
  // Other code in the processes of the app.
  'load-extension',
  'renderer-cmd-prefix',
  'gpu-launcher',
  'utility-cmd-prefix',
  'browser-subprocess-path',
]);

/**
 * The arguments of a start that the hardened app refuses: each argument
 * after the program that starts with "-", except the ones of macOS and of Moss.
 * @param {readonly string[]} argv process.argv
 */
export function refusedArgs(argv) {
  return argv
    .slice(1)
    .filter((a) => typeof a === 'string' && a.startsWith('-'))
    .filter((a) => !SYSTEM_ARG.test(a) && !OWN_ARG.test(a));
}

/**
 * The switches in REFUSED_SWITCHES that Chromium found on the command line.
 * @param {(name: string) => boolean} hasSwitch app.commandLine.hasSwitch
 */
export function refusedSwitches(hasSwitch) {
  return REFUSED_SWITCHES.filter((name) => hasSwitch(name));
}
