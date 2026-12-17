/**
 * Which transport this page has:
 *
 * - Moss.app (Tauri): the window has `__TAURI_INTERNALS__`.
 * - The dev server and the tests: the address has `#enigma=<token>`.
 * - Neither: none. The client stays closed, and the page asks you to open
 *   Moss from its app.
 */
import { socketTransport } from './socket.ts';
import { tauriTransport } from './tauri.ts';
import type { Transport } from './transport.ts';

interface PageLike {
  __TAURI_INTERNALS__?: unknown;
  location?: { hash?: string };
}

function page(): PageLike | null {
  return typeof window === 'undefined' ? null : (window as unknown as PageLike);
}

/** True in the window of Moss.app. */
export function isTauri(): boolean {
  const w = page();
  return w !== null && typeof w === 'object' && '__TAURI_INTERNALS__' in w;
}

/** The token in a fragment like "#enigma=abc123", or null. */
export function enigmaToken(hash: string | undefined): string | null {
  const match = /(?:^#|&)enigma=([^&\s]{1,1024})(?:&|$)/.exec(hash ?? '');
  const raw = match?.[1];
  if (!raw) return null;
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

export function detectTransport(): Transport | null {
  if (isTauri()) return tauriTransport();
  const token = enigmaToken(page()?.location?.hash);
  return token ? socketTransport({ token }) : null;
}
