/**
 * The note of the bottom bar: one short line that goes away by itself. It
 * shows next to the status chip. Moss says "Reconnected" there when the
 * link to its engine comes back.
 */
import { create } from 'zustand';

interface NoteStore {
  text: string | null;
  /** Changes with each note, so the same words show again. */
  n: number;
}

export const useBarNote = create<NoteStore>(() => ({ text: null, n: 0 }));

let timer: ReturnType<typeof setTimeout> | null = null;

/** Show a note for `ms` milliseconds. A newer note takes the place of the older one. */
export function show(text: string, ms = 2000): void {
  if (timer) clearTimeout(timer);
  useBarNote.setState((s) => ({ text, n: s.n + 1 }));
  timer = setTimeout(() => {
    timer = null;
    useBarNote.setState({ text: null });
  }, ms);
}

/** Take the note away now. */
export function clear(): void {
  if (timer) clearTimeout(timer);
  timer = null;
  useBarNote.setState({ text: null });
}

/**
 * Say "Reconnected" when the link to the engine comes back: it was online, it dropped, and it is
 * online again. A first connection says nothing. `listen` gives the states of the link (kernel.onState).
 */
export function noteReconnects(
  listen: (fn: (state: string) => void) => unknown,
  start: string,
  say: (text: string) => void = show,
): void {
  let before = start;
  let beenOnline = start === 'online';
  listen((state) => {
    if (state === 'online' && before === 'offline' && beenOnline) say('Reconnected');
    if (state === 'online') beenOnline = true;
    before = state;
  });
}
