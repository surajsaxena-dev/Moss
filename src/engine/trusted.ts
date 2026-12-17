/**
 * Trusted Types for Moss. The CSP of Moss allows two policy names: "app" and
 * "dompurify". This module makes the "app" policy once. It gives only script
 * URLs of the page itself, for its workers. DOMPurify makes its own policy
 * for clean HTML (security/clean.ts).
 */

type Policy = { createScriptURL(url: string): unknown };

let policy: Policy | null | undefined;

function appPolicy(): Policy | null {
  if (policy !== undefined) return policy;
  const tt = (
    globalThis as { trustedTypes?: { createPolicy(name: string, rules: object): Policy } }
  ).trustedTypes;
  policy = tt
    ? tt.createPolicy('app', {
        createScriptURL: (url: string) => {
          const u = new URL(url, window.location.href);
          if (u.origin !== window.location.origin)
            throw new TypeError('A worker of another origin.');
          return u.href;
        },
      })
    : null;
  return policy;
}

/** A script URL of Moss for a worker, as Trusted Types want it. */
export function workerUrl(url: string | URL): string {
  const p = appPolicy();
  return (p ? p.createScriptURL(String(url)) : String(url)) as string;
}
