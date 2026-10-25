/**
 * The email of the service, sent through Resend: the sign-in link, and the
 * alerts to the publisher.
 *
 * An alert names the account id and the event only. It holds no IP, no location
 * and no device detail. At most 20 alerts go out each hour, so a flood of reports
 * cannot flood the inbox of the publisher.
 */
import type { Db } from './db.ts';
import { type EventType, writeEvent } from './events.ts';
import { hit } from './rate.ts';
import { HOUR } from './token.ts';

export interface MailEnv {
  RESEND_API_KEY: string;
  MAIL_FROM: string;
  PUBLISHER_EMAIL: string;
}

export interface Mail {
  to: string;
  subject: string;
  text: string;
}

const RESEND_URL = 'https://api.resend.com/emails';
const ALERTS_PER_HOUR = 20;

/** Send one email. It is false when Resend did not take it. It never throws. */
export async function sendMail(env: MailEnv, mail: Mail): Promise<boolean> {
  try {
    const response = await fetch(RESEND_URL, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${env.RESEND_API_KEY}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        from: env.MAIL_FROM,
        to: [mail.to],
        subject: mail.subject,
        text: mail.text,
      }),
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) console.error(`resend: status ${response.status}`);
    return response.ok;
  } catch (e) {
    console.error(`resend: ${e instanceof Error ? e.name : 'error'}`);
    return false;
  }
}

/** The name of an app for an email: "moss" is "Moss". */
export function appName(appId: string): string {
  return appId.charAt(0).toUpperCase() + appId.slice(1);
}

export function signinMail(appId: string, link: string): { subject: string; text: string } {
  const name = appName(appId);
  return {
    subject: `Sign in to ${name}`,
    text: [
      `Open this link to sign in to ${name}:`,
      '',
      link,
      '',
      'The link works once, for 15 minutes.',
      'If you did not ask to sign in, you can ignore this email.',
    ].join('\n'),
  };
}

export function alertMail(
  type: EventType,
  account: string | null,
  ts: string,
): { subject: string; text: string } {
  return {
    subject: `Moss license alert: ${type}`,
    text: [
      `Event: ${type}`,
      `Account: ${account ?? 'none'}`,
      `Time: ${ts}`,
      '',
      'See the admin panel for the full event log.',
    ].join('\n'),
  };
}

/**
 * Send an alert to the publisher, and write an "alert.sent" event. It does
 * nothing past the hourly cap. It never throws, so an alert cannot break a request.
 */
export async function sendAlert(
  env: MailEnv & { DB: Db },
  type: EventType,
  account: string | null,
  now: number,
): Promise<boolean> {
  try {
    const count = await hit(env.DB, 'alert:all', HOUR, now);
    if (count > ALERTS_PER_HOUR) return false;
    const sent = await sendMail(env, {
      to: env.PUBLISHER_EMAIL,
      ...alertMail(type, account, new Date(now).toISOString()),
    });
    if (sent) await writeEvent(env.DB, { type: 'alert.sent', account, meta: { event: type } }, now);
    return sent;
  } catch (e) {
    console.error(`alert: ${e instanceof Error ? e.name : 'error'}`);
    return false;
  }
}
