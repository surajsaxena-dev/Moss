/**
 * The state of the Languages sheet: open or not, and the language that it
 * shows first (the one of the file in front, when you open it from the chip).
 */
import { create } from 'zustand';

interface LanguagesUi {
  open: boolean;
  focus: string | null;
}

export const useLanguagesUi = create<LanguagesUi>(() => ({ open: false, focus: null }));

export function openLanguages(focus: string | null = null): void {
  useLanguagesUi.setState({ open: true, focus });
}

export function closeLanguages(): void {
  useLanguagesUi.setState({ open: false, focus: null });
}
