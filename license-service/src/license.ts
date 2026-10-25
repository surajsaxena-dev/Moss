/**
 * The license routes: refresh a license, and take a report from an app.
 *
 * A blocked account still gets a license, signed, with status "blocked". So the
 * app shows the access screen with the true reason, not a network error.
 */
import { type AccountRow, type SessionRow, sessionByHash, touchAccount } from './db.ts';
import { type Ctx, signerFor } from './env.ts';
import { type EventType, writeEvent } from './events.ts';
import { bad, bearerOf, empty, HttpError, json, oneOf, readBody, textOf } from './http.ts';
import { sendAlert } from './mail.ts';
import { hit, rateKey } from './rate.ts';
import { HOUR, isoSeconds, issueLicense, sha256Hex } from './token.ts';

const REPORTS_PER_HOUR = 10;

/** The account and app of the Bearer session, or null. */
export async function sessionOf(c: Ctx): Promise<SessionRow | null> {
  const token = bearerOf(c.request);
  if (!token) return null;
  return sessionByHash(c.env.DB, await sha256Hex(token), c.now);
}

/** Sign a license for an account, note it on the account, and write the event. */
export async function issueFor(
  c: Ctx,
  account: AccountRow,
  appId: string,
  type: 'license.issue' | 'license.refresh',
): Promise<string> {
  const signer = await signerFor(c.env);
  const { token, license } = await issueLicense(
    signer,
    { appId, account: account.id, plan: account.plan, status: account.status },
    c.now,
  );
  await touchAccount(c.env.DB, account.id, c.now, license.expiresAt);
  await writeEvent(
    c.env.DB,
    {
      type,
      account: account.id,
      meta: { appId, plan: account.plan, status: account.status, kid: signer.kid },
    },
    c.now,
  );
  return token;
}

// POST /v1/license/refresh  (Bearer) {appId}
export async function refresh(c: Ctx): Promise<Response> {
  const session = await sessionOf(c);
  if (!session)
    throw new HttpError(401, 'E_SESSION', 'The session is unknown or expired. Sign in again.');
  const body = await readBody(c.request, ['appId']);
  const appId = oneOf(body.appId, c.config.appIds, 'appId');
  if (appId !== session.app_id)
    throw new HttpError(401, 'E_SESSION', 'This session is for another app.');
  // The last license ran out before this refresh: the app was offline past its grace.
  if (session.license_expires_at && session.license_expires_at < isoSeconds(c.now)) {
    await writeEvent(
      c.env.DB,
      { type: 'license.expired', account: session.id, meta: { appId } },
      c.now,
    );
  }
  return json({ license: await issueFor(c, session, appId, 'license.refresh') });
}

const REPORT_TYPES = ['integrity', 'signature'] as const;
const REPORT_EVENT: Record<(typeof REPORT_TYPES)[number], EventType> = {
  integrity: 'integrity.fail',
  signature: 'license.signature',
};

// POST /v1/report  (Bearer optional) {appId, type, detail?}
export async function report(c: Ctx): Promise<Response> {
  const body = await readBody(c.request, ['appId', 'type', 'detail']);
  const appId = oneOf(body.appId, c.config.appIds, 'appId');
  const type = oneOf(body.type, REPORT_TYPES, 'type');
  let detail: string | undefined;
  if (body.detail !== undefined) {
    detail = textOf(body.detail, 'detail', 200);
    // Names and numbers only: no free text, no paths with spaces of a person, no email.
    if (!/^[A-Za-z0-9 ._:/,=+#()-]*$/.test(detail))
      throw bad('The detail may hold names and numbers only.');
  }
  const db = c.env.DB;
  const ip = c.request.headers.get('cf-connecting-ip') ?? 'unknown';
  if ((await hit(db, await rateKey(db, 'report', ip, c.now), HOUR, c.now)) > REPORTS_PER_HOUR) {
    throw new HttpError(429, 'E_RATE', 'Too many reports. Try again later.', {
      'retry-after': '3600',
    });
  }
  // The session is optional. A bad one makes an anonymous report, not an error.
  const account = (await sessionOf(c))?.id ?? null;
  const event = REPORT_EVENT[type];
  await writeEvent(
    db,
    { type: event, account, meta: detail ? { appId, detail } : { appId } },
    c.now,
  );
  if (event === 'integrity.fail') c.ctx.waitUntil(sendAlert(c.env, event, account, c.now));
  return empty(204);
}
