/** Short notes at the bottom of Moss, for example "Saved". */
import { create } from 'zustand';

export interface Toast {
  id: number;
  text: string;
  tone: 'info' | 'error';
  action: { label: string; run(): void } | null;
}

interface ToastStore {
  toasts: Toast[];
}

export const useToasts = create<ToastStore>(() => ({ toasts: [] }));

let next = 1;

export function toast(
  text: string,
  options: { tone?: 'info' | 'error'; action?: Toast['action'] } = {},
): void {
  const id = next++;
  useToasts.setState((s) => ({
    toasts: [
      ...s.toasts.slice(-3),
      { id, text, tone: options.tone ?? 'info', action: options.action ?? null },
    ],
  }));
  window.setTimeout(
    () => useToasts.setState((s) => ({ toasts: s.toasts.filter((t) => t.id !== id) })),
    7000,
  );
}

export function dismiss(id: number): void {
  useToasts.setState((s) => ({ toasts: s.toasts.filter((t) => t.id !== id) }));
}
