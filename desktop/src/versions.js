/**
 * Versions of Moss: the version in the app, and the version in the kernel.
 * The app installs its Moss at the first start, and again when it has a newer one.
 */

/**
 * Compare two versions such as "0.2.0" and "0.10.1". Returns a negative
 * number, zero or a positive number. A pre-release part ("-beta") counts as older.
 * @param {string} a
 * @param {string} b
 */
export function compareVersions(a, b) {
  const parse = (v) => {
    const [core = '', pre = ''] = String(v).trim().replace(/^v/, '').split('-', 2);
    return { parts: core.split('.').map((n) => Number.parseInt(n, 10) || 0), pre };
  };
  const x = parse(a);
  const y = parse(b);
  for (let i = 0; i < Math.max(x.parts.length, y.parts.length); i++) {
    const d = (x.parts[i] ?? 0) - (y.parts[i] ?? 0);
    if (d !== 0) return d;
  }
  if (x.pre === y.pre) return 0;
  if (!x.pre) return 1;
  if (!y.pre) return -1;
  return x.pre < y.pre ? -1 : 1;
}

/**
 * True when the kernel needs the Moss of the app: it has no Moss, or an older one.
 * @param {string | null} installed
 * @param {string} bundled
 */
export function needsInstall(installed, bundled) {
  return installed === null || compareVersions(bundled, installed) > 0;
}
