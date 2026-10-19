/**
 * The names of a new request from a pasted cURL: a title from its method and
 * path, and a file name from its title. Pure functions.
 */

const VERBS: Record<string, string> = {
  GET: 'Get',
  POST: 'Create',
  PUT: 'Replace',
  PATCH: 'Change',
  DELETE: 'Delete',
};

/** A title from the path: "POST /payment-links" → "Create payment link", "GET /payments" → "List payments". */
export function titleFromPath(method: string, url: string): string {
  let path = url;
  try {
    path = new URL(url).pathname;
  } catch {
    path = url.replace(/^\{\{[^}]+\}\}/g, '').split(/[?#]/)[0] ?? '';
  }
  const parts = path.split('/').filter((p) => p && !/^v\d+$/i.test(p) && !/^\{\{.*\}\}$/.test(p));
  const isId = (p: string) => /^\d+$|^[0-9a-f-]{16,}$|^[a-z]+_[A-Za-z0-9]{6,}$/i.test(p);
  const last = parts[parts.length - 1] ?? 'root';
  const noun = (isId(last) ? (parts[parts.length - 2] ?? 'item') : last).replace(/[-_]+/g, ' ');
  const one = noun.endsWith('ies')
    ? `${noun.slice(0, -3)}y`
    : noun.endsWith('s') && !noun.endsWith('ss')
      ? noun.slice(0, -1)
      : noun;
  const m = method.toUpperCase();
  const text =
    m === 'GET'
      ? isId(last)
        ? `Get ${one}`
        : `List ${noun}`
      : m === 'DELETE'
        ? `Delete ${one}`
        : `${VERBS[m] ?? m} ${one}`;
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/** The file name of a title: "Create payment link" → "create-payment-link.http". */
export function fileOfTitle(title: string): string {
  const slug = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60);
  return `${slug || 'request'}.http`;
}
