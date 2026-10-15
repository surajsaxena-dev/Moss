/**
 * Styles of xterm.js under the CSP of the app.
 *
 * xterm writes a few `<style>` elements: the colors of its scroll bar, and
 * the sizes and colors of its DOM renderer. The CSP of the app allows no
 * inline style, so the browser would block them. While xterm builds its parts,
 * Moss gives it inert elements instead of `<style>` elements, and moves their
 * CSS text into constructable style sheets (document.adoptedStyleSheets),
 * which the CSP allows.
 */

const sheets = new Map<HTMLElement, CSSStyleSheet>();

function adopt(el: HTMLElement, css: string): void {
  let sheet = sheets.get(el);
  if (!sheet) {
    sheet = new CSSStyleSheet();
    sheets.set(el, sheet);
    document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet];
  }
  try {
    sheet.replaceSync(css);
  } catch {
    // A rule that the browser does not know stays out.
  }
}

/** Remove the sheets of the elements in a root, and of the elements that are gone. */
export function dropSheets(root: HTMLElement): void {
  const gone = new Set<CSSStyleSheet>();
  for (const [el, sheet] of sheets) {
    if (!el.isConnected || root.contains(el)) {
      gone.add(sheet);
      sheets.delete(el);
    }
  }
  if (gone.size > 0) {
    document.adoptedStyleSheets = document.adoptedStyleSheets.filter((s) => !gone.has(s));
  }
}

/** Run a function of xterm that can make `<style>` elements. */
export function withInertStyles<T>(fn: () => T): T {
  const proto = Document.prototype as unknown as {
    createElement: (this: Document, tag: string, options?: ElementCreationOptions) => HTMLElement;
  };
  const original = proto.createElement;
  proto.createElement = function (this: Document, tag: string, options?: ElementCreationOptions) {
    if (typeof tag !== 'string' || tag.toLowerCase() !== 'style')
      return original.call(this, tag, options);
    const el = original.call(this, 'rumi-style', options);
    el.hidden = true;
    let text = '';
    const property = {
      configurable: true,
      get: () => text,
      set: (value: unknown) => {
        text = String(value ?? '');
        adopt(el, text);
      },
    };
    Object.defineProperty(el, 'textContent', property);
    Object.defineProperty(el, 'innerText', property);
    return el;
  };
  try {
    return fn();
  } finally {
    proto.createElement = original;
  }
}
