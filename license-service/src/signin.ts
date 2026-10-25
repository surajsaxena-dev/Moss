/**
 * Sign-in with a magic link, in poll style, so it works with no URL scheme:
 *
 * 1. The app sends the email (start). It gets a request id and a poll secret.
 * 2. The service emails a one-time link, only if this email may sign in.
 * 3. The person opens the link, and presses Sign in (confirm).
 * 4. The app polls with the poll secret. Once, it gets a session and a license.
 *
 * The answer of start is the same for each well-formed email, and the email goes
 * out after the answer, so the answer never tells whether an account exists.
 * The service stores only the SHA-256 of the link token, the poll secret and the session.
 */
import {
  accountByEmail,
  confirmRequest,
  createAccount,
  createRequest,
  createSession,
  deleteSession,
  finishRequest,
  type RequestRow,
  requestById,
} from './db.ts';
import type { Ctx } from './env.ts';
import { writeEvent } from './events.ts';
import {
  bearerOf,
  emailOf,
  empty,
  escapeHtml,
  HttpError,
  html,
  json,
  oneOf,
  REQUEST_ID,
  readBody,
  SECRET,
  shaped,
} from './http.ts';
import { issueFor } from './license.ts';
import { appName, sendMail, signinMail } from './mail.ts';
import { hit, rateKey } from './rate.ts';
import { DAY, HOUR, MINUTE, matchesHash, randomSecret, sha256Hex, toBase64Url } from './token.ts';

/** A link works for 15 minutes. */
const REQUEST_LIFE = 15 * MINUTE;
/** After the confirm, the app has 5 more minutes to poll. */
const POLL_GRACE = 5 * MINUTE;
export const SESSION_LIFE = 90 * DAY;
const STARTS_PER_HOUR = 5;

/** The plan of an account that an open sign-up makes. */
const OPEN_PLAN = 'pro';

const expired = () => new HttpError(410, 'E_EXPIRED', 'This sign-in has expired. Start again.');

// POST /v1/signin/start {email, appId}
export async function start(c: Ctx): Promise<Response> {
  const body = await readBody(c.request, ['email', 'appId']);
  const email = emailOf(body.email);
  const appId = oneOf(body.appId, c.config.appIds, 'appId');
  const db = c.env.DB;
  const key = await rateKey(db, 'start', email, c.now);
  if ((await hit(db, key, HOUR, c.now)) > STARTS_PER_HOUR) {
    throw new HttpError(429, 'E_RATE', 'Too many sign-in emails. Try again in an hour.', {
      'retry-after': '3600',
    });
  }
  const may = c.config.signup === 'open' || (await accountByEmail(db, email)) !== null;
  const id = `req_${toBase64Url(crypto.getRandomValues(new Uint8Array(16)))}`;
  const pollSecret = randomSecret();
  const token = may ? randomSecret() : null;
  await createRequest(db, {
    id,
    email,
    app_id: appId,
    token_hash: token ? await sha256Hex(token) : null,
    poll_hash: await sha256Hex(pollSecret),
    created_at: c.now,
    expires_at: c.now + REQUEST_LIFE,
    confirmed_at: null,
    done_at: null,
  });
  if (token) {
    const link = `${c.config.publicUrl}/v1/signin/confirm?r=${id}&t=${token}`;
    c.ctx.waitUntil(sendMail(c.env, { to: email, ...signinMail(appId, link) }));
  }
  return json({ request: id, pollSecret, expiresIn: REQUEST_LIFE / 1000 });
}

/** The request of a confirm link, while it is open; else null. */
async function openRequest(c: Ctx): Promise<RequestRow | null> {
  const r = c.url.searchParams.get('r') ?? '';
  const t = c.url.searchParams.get('t') ?? '';
  if (!REQUEST_ID.test(r) || !SECRET.test(t)) return null;
  const row = await requestById(c.env.DB, r);
  if (!row?.token_hash || row.confirmed_at !== null || c.now > row.expires_at) return null;
  return (await matchesHash(t, row.token_hash)) ? row : null;
}

// GET /v1/signin/confirm?r&t
// The link only shows a page with a button. A mail scanner that opens each link
// must not sign anyone in, so only the button (a POST) confirms.
export async function confirmPage(c: Ctx): Promise<Response> {
  const row = await openRequest(c);
  if (!row) return html(page('This link does not work', deadText(c)), 410);
  const name = appName(row.app_id);
  return html(
    page(
      `Sign in to ${name}`,
      `Press the button to sign in as ${row.email}. Do this only if you asked to sign in just now.`,
      `<form method="post"><button type="submit">Sign in</button></form>`,
    ),
  );
}

// POST /v1/signin/confirm?r&t
export async function confirm(c: Ctx): Promise<Response> {
  const row = await openRequest(c);
  if (!row) return html(page('This link does not work', deadText(c)), 410);
  const db = c.env.DB;
  if (c.config.signup === 'open' && !(await accountByEmail(db, row.email))) {
    await createAccount(db, row.email, OPEN_PLAN, c.now);
  }
  if (!(await accountByEmail(db, row.email)) || !(await confirmRequest(db, row.id, c.now))) {
    return html(page('This link does not work', deadText(c)), 410);
  }
  const name = appName(row.app_id);
  return html(page('You are signed in', `Return to ${name}.`));
}

function deadText(c: Ctx): string {
  const name = appName(c.config.appIds[0] ?? 'the app');
  return `The link is old, or it was used. Start again in ${name}.`;
}

// POST /v1/signin/poll {request, pollSecret}
export async function poll(c: Ctx): Promise<Response> {
  const body = await readBody(c.request, ['request', 'pollSecret']);
  const id = shaped(body.request, REQUEST_ID, 'request');
  const secret = shaped(body.pollSecret, SECRET, 'pollSecret');
  const db = c.env.DB;
  const row = await requestById(db, id);
  if (!row || !(await matchesHash(secret, row.poll_hash)) || row.done_at !== null) throw expired();
  if (row.confirmed_at === null) {
    if (c.now > row.expires_at) throw expired();
    return json({ pending: true }, 202);
  }
  if (c.now > row.expires_at + POLL_GRACE) throw expired();
  const account = await accountByEmail(db, row.email);
  if (!account || !(await finishRequest(db, row.id, c.now))) throw expired();
  const session = randomSecret();
  await createSession(db, await sha256Hex(session), account.id, row.app_id, c.now, SESSION_LIFE);
  await writeEvent(db, { type: 'signin', account: account.id, meta: { appId: row.app_id } }, c.now);
  const license = await issueFor(c, account, row.app_id, 'license.issue');
  return json({
    session,
    license,
    account: { id: account.id, email: account.email, plan: account.plan },
  });
}

// POST /v1/signout  (Bearer)
export async function signout(c: Ctx): Promise<Response> {
  const token = bearerOf(c.request);
  if (!token) throw new HttpError(401, 'E_SESSION', 'There is no session.');
  await deleteSession(c.env.DB, await sha256Hex(token));
  return empty(204);
}

/** A small page in the plain style of Moss. It loads nothing from outside. */
function page(title: string, text: string, extra = ''): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">
<title>${escapeHtml(title)}</title>
<style>
:root{--bg:#f2f3ef;--card:#fff;--ink:#1c1d1a;--muted:#686b63;--accent:#3d7a55}
@media (prefers-color-scheme:dark){:root{--bg:#0d0e0c;--card:#1b1c19;--ink:#f1f2ee;--muted:#a3a69d;--accent:#62b07f}}
body{margin:0;min-height:100vh;display:grid;place-items:center;background:var(--bg);color:var(--ink);font:17px/1.47 -apple-system,BlinkMacSystemFont,system-ui,sans-serif}
main{background:var(--card);border-radius:20px;padding:40px 32px;max-width:340px;margin:16px;text-align:center;box-shadow:0 1px 2px rgb(0 0 0/.06),0 8px 24px rgb(0 0 0/.06)}
h1{font-size:22px;font-weight:600;margin:0 0 8px}
p{margin:0;color:var(--muted)}
button{margin-top:24px;font:inherit;font-weight:600;color:#fff;background:var(--accent);border:0;border-radius:12px;padding:12px 32px;cursor:pointer}
button:focus-visible{outline:3px solid var(--accent);outline-offset:3px}
</style>
</head>
<body><main><h1>${escapeHtml(title)}</h1><p>${escapeHtml(text)}</p>${extra}</main></body>
</html>`;
}
