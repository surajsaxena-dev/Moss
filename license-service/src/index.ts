/**
 * The license service of Moss: a Cloudflare Worker with D1 (protocol v1).
 *
 * A plain fetch handler and a tiny router. Each route checks its own input. Each
 * error is { error: { code, message } }. An error that is not planned is E_SERVER,
 * and the log holds only its name and message, never a key, a token or a body.
 *
 * The daily cron drops the rows that are past their use.
 */
import { admin } from './admin.ts';
import { cleanUp } from './db.ts';
import { type Ctx, configOf, type Env, type Waiter } from './env.ts';
import { errorResponse, HttpError } from './http.ts';
import { refresh, report } from './license.ts';
import { confirm, confirmPage, poll, signout, start } from './signin.ts';

export type { Env } from './env.ts';

interface Route {
  method: 'GET' | 'POST';
  path: string;
  run: (c: Ctx) => Promise<Response>;
}

const ROUTES: Route[] = [
  { method: 'POST', path: '/v1/signin/start', run: start },
  { method: 'GET', path: '/v1/signin/confirm', run: confirmPage },
  { method: 'POST', path: '/v1/signin/confirm', run: confirm },
  { method: 'POST', path: '/v1/signin/poll', run: poll },
  { method: 'POST', path: '/v1/license/refresh', run: refresh },
  { method: 'POST', path: '/v1/signout', run: signout },
  { method: 'POST', path: '/v1/report', run: report },
];

const ADMIN = '/v1/admin';

/** Answer one request. `now` is a parameter so that a test can set the clock. */
export async function handle(
  request: Request,
  env: Env,
  ctx: Waiter,
  now: number = Date.now(),
): Promise<Response> {
  try {
    const url = new URL(request.url);
    const c: Ctx = { request, url, env, ctx, config: configOf(env), now };
    if (url.pathname.startsWith(`${ADMIN}/`))
      return await admin(c, url.pathname.slice(ADMIN.length));
    const routes = ROUTES.filter((r) => r.path === url.pathname);
    if (routes.length === 0) throw new HttpError(404, 'E_NOT_FOUND', 'There is no such route.');
    const route = routes.find((r) => r.method === request.method);
    if (!route) {
      const allow = routes.map((r) => r.method).join(', ');
      throw new HttpError(405, 'E_METHOD', `Use ${allow} here.`, { allow });
    }
    return await route.run(c);
  } catch (e) {
    if (e instanceof HttpError) return errorResponse(e);
    console.error(e instanceof Error ? `${e.name}: ${e.message}` : 'error');
    return errorResponse(new HttpError(500, 'E_SERVER', 'Something went wrong. Try again later.'));
  }
}

export default {
  fetch(request: Request, env: Env, ctx: Waiter): Promise<Response> {
    return handle(request, env, ctx);
  },
  scheduled(_controller: unknown, env: Env, ctx: Waiter): void {
    ctx.waitUntil(cleanUp(env.DB, Date.now()));
  },
};
