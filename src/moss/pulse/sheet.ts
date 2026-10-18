/**
 * The style sheet of Pulse (styles/moss-pulse.css) as one constructed sheet.
 * The page adopts it, and so does the shadow root of each request editor:
 * the parts that Pulse weaves into a file (the chips, the picks, the answer)
 * get the same look as the sheet and the room. A constructed sheet is what
 * the editors use for their own styles, which the CSP of the desktop allows.
 */
import css from '../../styles/moss-pulse.css?inline';

let sheet: CSSStyleSheet | null = null;

function made(): CSSStyleSheet | null {
  if (sheet) return sheet;
  if (typeof CSSStyleSheet === 'undefined' || typeof document === 'undefined') return null;
  try {
    const s = new CSSStyleSheet();
    s.replaceSync(css);
    sheet = s;
  } catch {
    sheet = null;
  }
  return sheet;
}

/** Adopt the sheet of Pulse in a document or a shadow root (once). */
export function adoptPulseSheet(root: Document | ShadowRoot = document): void {
  const s = made();
  if (!s || !('adoptedStyleSheets' in root)) return;
  if (!root.adoptedStyleSheets.includes(s))
    root.adoptedStyleSheets = [...root.adoptedStyleSheets, s];
}
