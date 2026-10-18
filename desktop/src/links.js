/**
 * The addresses that the window of Moss may show or open. These helpers have
 * no Electron parts, so the tests can check them.
 *
 * - The window shows only the desktop of its own kernel (solo mode, one
 *   origin on 127.0.0.1).
 * - A frame inside the page may show only the pages of the servers that the
 *   kernel bound (Moss on its own origin, the previews), your VS Code servers
 *   and empty frames.
 * - Only the requests to the servers that the kernel bound get the secret of
 *   the launch (the header x-rumi-host). The kernel gives its ports at each
 *   start (`rumi up --json`).
 * - A web page opens in your browser, and only for http and https.
 */

/** The id of Moss as an app of Rumi (rumi.app.json). */
export const MOSS_ID = 'moss';

/** The header with the secret of the launch (Rumi kernel/src/seal.ts). */
export const HOST_HEADER = 'x-rumi-host';

/** The ports of the VS Code servers that the kernel starts (Rumi kernel/src/studio/vscode.ts). */
export const VSCODE_PORTS = Object.freeze(Array.from({ length: 10 }, (_, i) => 7340 + i));

/**
 * The address of the desktop in solo mode, from the one-time link of
 * `rumi open`. The code stays in the fragment: a browser never sends it.
 * @param {string} link
 * @param {string} appId
 */
export function soloUrl(link, appId = MOSS_ID) {
  const url = new URL(link);
  if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1')
    throw new Error('The kernel gave a link that is not on this computer.');
  if (!url.hash.startsWith('#code=')) throw new Error('The link of the kernel has no code.');
  url.searchParams.set('solo', appId);
  return url.href;
}

/**
 * The origin of a link, or null for an address that does not parse.
 * @param {string} link
 */
export function originOf(link) {
  try {
    return new URL(link).origin;
  } catch {
    return null;
  }
}

/**
 * True for an address on the origin of the desktop of the kernel.
 * @param {string} link
 * @param {string | null} desktop
 */
export function onDesktop(link, desktop) {
  return desktop !== null && originOf(link) === desktop;
}

/**
 * @typedef {{ desktop: number | null, preview: number | null, apps: number | null }} Servers
 * The ports of the three servers of the kernel: the desktop, the previews and the apps.
 */

/**
 * The servers that the kernel bound, from its status (`rumi up --json` gives
 * `ports`). A value that is not a port is null.
 * @param {unknown} ports
 * @returns {Servers}
 */
export function kernelServers(ports) {
  const o = /** @type {Record<string, unknown>} */ (
    ports && typeof ports === 'object' ? ports : {}
  );
  const port = (p) =>
    Number.isInteger(p) && p > 0 && p < 65536 ? /** @type {number} */ (p) : null;
  return { desktop: port(o.desktop), preview: port(o.preview), apps: port(o.apps) };
}

/** True for a name with one label under localhost, as an app or a preview has: moss.localhost. */
function isNameUnderLocalhost(host) {
  return /^[a-z0-9-]+\.localhost$/.test(host);
}

/**
 * True for an address of a server that the kernel bound: the desktop on
 * 127.0.0.1 or localhost, an app or a preview on a name under localhost,
 * each on its exact port. The VS Code servers and the other pages of this
 * computer are not servers of the kernel.
 * @param {string} link
 * @param {Servers | null} servers
 */
export function isKernelServer(link, servers) {
  if (!servers) return false;
  let url;
  try {
    url = new URL(link);
  } catch {
    return false;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'ws:') return false;
  const port = Number(url.port);
  if (!port) return false;
  const host = url.hostname;
  if (port === servers.desktop) return host === '127.0.0.1' || host === 'localhost';
  if (port === servers.apps || port === servers.preview) return isNameUnderLocalhost(host);
  return false;
}

/**
 * True for a page that a frame inside the window may show: a page of a
 * server of the kernel, a VS Code server on 127.0.0.1, or an empty frame
 * ("about:blank" and "about:srcdoc").
 * @param {string} link
 * @param {Servers | null} servers
 */
export function isKernelFrame(link, servers) {
  if (link === 'about:blank' || link === 'about:srcdoc') return true;
  let url;
  try {
    url = new URL(link);
  } catch {
    return false;
  }
  if (url.protocol !== 'http:') return false;
  if (url.hostname === '127.0.0.1' && VSCODE_PORTS.includes(Number(url.port))) return true;
  return isKernelServer(link, servers);
}

/**
 * The headers of a request from the window. A header x-rumi-host that a page
 * set itself goes away. Only a request to a server of the kernel gets the
 * secret of this launch.
 * @param {Record<string, string>} headers
 * @param {string} link
 * @param {Servers | null} servers
 * @param {string | null} secret the secret in hex, or null
 */
export function withHostSecret(headers, link, servers, secret) {
  /** @type {Record<string, string>} */
  const out = {};
  for (const [name, value] of Object.entries(headers ?? {}))
    if (name.toLowerCase() !== HOST_HEADER) out[name] = value;
  if (secret && isKernelServer(link, servers)) out[HOST_HEADER] = secret;
  return out;
}

/**
 * True for a web page that may open in the browser of the system: http and https only.
 * @param {string} link
 */
export function isWebLink(link) {
  try {
    const url = new URL(link);
    return url.protocol === 'https:' || url.protocol === 'http:';
  } catch {
    return false;
  }
}
