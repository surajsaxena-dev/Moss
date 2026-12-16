/**
 * The transport of Moss.app: the window of Tauri calls the command
 * "enigma_call" and listens to the event "enigma://event".
 */
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { toCallError } from './errors.ts';
import type { KernelEvent, Transport } from './transport.ts';

/** The name of the event that carries the events of Enigma. */
export const TAURI_EVENT = 'enigma://event';

function asEvent(payload: unknown): KernelEvent | null {
  if (typeof payload !== 'object' || payload === null) return null;
  const p = payload as Record<string, unknown>;
  if (typeof p.event !== 'string') return null;
  return { event: p.event, seq: typeof p.seq === 'number' ? p.seq : 0, data: p.data };
}

export function tauriTransport(): Transport {
  return {
    async open(events) {
      const unlisten = await listen<unknown>(TAURI_EVENT, (e) => {
        const event = asEvent(e.payload);
        if (event) events.event(event);
      });
      return {
        call: (call, args) =>
          invoke('enigma_call', { call, args }).catch((error: unknown) => {
            throw toCallError(error);
          }),
        close: () => unlisten(),
      };
    },
  };
}
