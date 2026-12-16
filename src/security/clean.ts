/**
 * HTML from outside Moss (DevDocs pages, HTML output of a Jupyter kernel),
 * cleaned with DOMPurify before it goes into the page: no script, no style,
 * no image, no form, no frame, no dialog and no popover. The box of the
 * HTML holds all of it (styles/shell.css: position, overflow and contain).
 * DOMPurify puts the clean HTML in the page through its own Trusted Types
 * policy ("dompurify"), which the CSP of the app allows.
 */
import DOMPurify, { type Config } from 'dompurify';

const CONFIG: Config = {
  RETURN_TRUSTED_TYPE: true,
  FORBID_TAGS: [
    'style',
    'img',
    'svg',
    'math',
    'form',
    'input',
    'button',
    'iframe',
    'video',
    'audio',
    'source',
    'picture',
    // An open dialog floats over the page.
    'dialog',
  ],
  // No class and no id: a class of Moss (for example a sheet) must not dress up an output.
  // No popover: it goes above the parts of Moss.
  FORBID_ATTR: [
    'style',
    'srcset',
    'class',
    'id',
    'popover',
    'popovertarget',
    'popovertargetaction',
  ],
  ALLOW_DATA_ATTR: false,
  // Names get the prefix "user-content-", so a page cannot hide a name of Moss.
  SANITIZE_NAMED_PROPS: true,
};

/** The largest HTML that the cleaner reads (an output of a notebook can be large). */
export const MAX_HTML = 2 * 1024 * 1024;

/** A style attribute: its value has a size limit, so a long text with no end quote stays fast. */
const STYLE_ATTR = /\sstyle\s*=\s*(?:"[^"]{0,65536}"|'[^']{0,65536}'|[^\s>]{1,65536})/gi;

/**
 * Style elements and style attributes go away before the parse. DOMPurify
 * removes them too, but the parse alone makes the browser report each one
 * against the CSP of the app (for example the tables of pandas).
 *
 * The scan is linear: it looks for each "<style" and its end with indexOf,
 * so an output with many style tags and no end tags cannot stop the page.
 * A style element with no end tag takes the rest of the text with it.
 */
export function withoutStyles(html: string): string {
  const lower = html.toLowerCase();
  let out = '';
  let at = 0;
  for (;;) {
    const open = lower.indexOf('<style', at);
    if (open < 0) {
      out += html.slice(at);
      break;
    }
    const next = lower.charAt(open + 6);
    if (next !== '' && !/[\s>/]/.test(next)) {
      // "<styles" or "<stylex": not a style element.
      out += html.slice(at, open + 6);
      at = open + 6;
      continue;
    }
    out += html.slice(at, open);
    const close = lower.indexOf('</style', open + 6);
    if (close < 0) break;
    const end = lower.indexOf('>', close);
    if (end < 0) break;
    at = end + 1;
  }
  return out.replace(STYLE_ATTR, '');
}

/** Put cleaned HTML into an element. A very large HTML shows as a short note. */
export function setCleanHtml(el: HTMLElement, html: string): void {
  if (html.length > MAX_HTML) {
    el.textContent = `This HTML is too large to show (${Math.round(html.length / 1024)} KB).`;
    return;
  }
  el.innerHTML = DOMPurify.sanitize(withoutStyles(html), CONFIG) as unknown as string;
}
