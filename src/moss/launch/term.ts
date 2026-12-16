/**
 * Wait for the end of a terminal that a call opened (a compose command, for
 * example). A terminal sends "term.data" and "term.exit" to the page; they can
 * come before the call answers, so the watch starts before the call and keeps
 * what it sees.
 */
import { kernel } from '@engine';
import type { Started } from './contract.ts';

export interface TermEnd {
  exit: number | null;
  /** The last part of the output, as text with no colors. */
  out: string;
}

export interface Watch {
  /** Wait for the terminal of the answer to end. */
  until(started: Started, maxMs?: number): Promise<TermEnd>;
  stop(): void;
}

const CAP = 60_000;

export function watchTerms(): Watch {
  const seen = new Map<
    string,
    { chunks: Array<{ seq: number; data: string }>; exit?: number | null }
  >();
  const waiting = new Map<string, () => void>();
  const off = kernel.onEvent((e) => {
    if (e.event !== 'term.data' && e.event !== 'term.exit' && e.event !== 'term.stopped') return;
    const d = e.data as { id?: string; seq?: number; data?: string; exitCode?: number | null };
    if (typeof d.id !== 'string') return;
    let s = seen.get(d.id);
    if (!s) {
      s = { chunks: [] };
      seen.set(d.id, s);
    }
    if (e.event === 'term.data') {
      if (typeof d.data === 'string' && s.chunks.length < 2000)
        s.chunks.push({ seq: d.seq ?? e.seq, data: d.data });
    } else s.exit = typeof d.exitCode === 'number' ? d.exitCode : null;
    if (e.event !== 'term.data') waiting.get(d.id)?.();
  });
  return {
    until(started, maxMs = 120_000) {
      return new Promise<TermEnd>((resolve) => {
        const id = started.terminalId;
        let timer: ReturnType<typeof setTimeout> | null = null;
        const done = () => {
          if (timer) clearTimeout(timer);
          waiting.delete(id);
          // The last output can come a moment after the exit.
          setTimeout(() => {
            const s = seen.get(id);
            const text = [
              started.scrollback,
              ...(s?.chunks ?? [])
                .filter((c) => c.seq > started.seq)
                .sort((a, b) => a.seq - b.seq)
                .map((c) => c.data),
            ].join('');
            resolve({ exit: s?.exit ?? null, out: text.slice(-CAP) });
          }, 100);
        };
        if (seen.get(id) && 'exit' in (seen.get(id) ?? {})) return done();
        waiting.set(id, () => {
          if (seen.get(id) && 'exit' in (seen.get(id) ?? {})) done();
        });
        timer = setTimeout(done, maxMs);
      });
    },
    stop() {
      off();
      waiting.clear();
      seen.clear();
    },
  };
}
