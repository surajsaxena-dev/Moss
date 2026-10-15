/**
 * Trusted Types for Moss. The CSP of an app allows two policy names: "app"
 * and "dompurify". The SDK makes the "app" policy once (for the script URLs
 * of the workers of the app), so Moss uses it and makes no policy of its own.
 * DOMPurify makes the "dompurify" policy for clean HTML (security/clean.ts).
 */
import { workerUrl } from '@rumi/app-sdk';

/** A script URL of Moss for a worker: same origin only, as Trusted Types want it. */
export function trustedWorkerUrl(url: string | URL): string {
  return workerUrl(url);
}
