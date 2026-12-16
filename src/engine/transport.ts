/**
 * How the screens reach Enigma. A transport opens one link. The link sends a
 * call and gives its answer. Events come back through `LinkEvents`.
 *
 * - Moss.app (Tauri): `tauri.ts`, with the command "enigma_call".
 * - The dev server and the tests: `socket.ts`, with a WebSocket.
 * - Neither: `detect.ts` finds none, and the client stays closed.
 */

/** An event of Enigma: "fs.changed", "git.changed" ... */
export interface KernelEvent {
  event: string;
  seq: number;
  data: unknown;
}

export interface LinkEvents {
  /** An event arrived. */
  event(e: KernelEvent): void;
  /** The link dropped by itself. It is not called after `close()`. */
  dropped(): void;
}

export interface Link {
  /** Send a call. A refusal rejects with `{ code, message, details }`. */
  call(name: string, args: unknown): Promise<unknown>;
  close(): void;
}

export interface Transport {
  /** Open a link. It rejects when the engine does not answer. */
  open(events: LinkEvents): Promise<Link>;
}
