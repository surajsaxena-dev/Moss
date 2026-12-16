/**
 * What the screens ask of the world around Moss: open a web address in the
 * browser, and open "another app" of the old desktop.
 *
 * Moss was an app inside another desktop, and it asked that desktop to open
 * its Git, Terminal, Run, Docs and Explorer apps. Those apps are now parts
 * of Moss itself: the page registers what each name means (moss/appmap.ts).
 */
import { kernel } from './client.ts';

/** Open a web address (http or https) in the browser. Anything else is ignored. */
export function openUrl(url: string): void {
  if (!/^https?:\/\//i.test(url)) return;
  void kernel.call('app.openUrl', { url: url.slice(0, 2000) }).catch(() => {});
}

export type AppParams = Record<string, string | number>;
type AppOpener = (app: string, params: AppParams) => void;

let opener: AppOpener | null = null;

/** Say what `openApp` does. The page sets it once, at its start. */
export function setAppOpener(fn: AppOpener | null): void {
  opener = fn;
}

/** Open a part of Moss that used to be an app of the old desktop, for example "git" or "terminal". */
export function openApp(app: string, params: AppParams = {}): void {
  opener?.(app, params);
}
