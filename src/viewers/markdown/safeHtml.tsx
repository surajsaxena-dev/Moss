/**
 * HTML inside Markdown, made safe. A small parser reads the tags, and React
 * builds only the elements and attributes on an allow list. Scripts, styles,
 * event handlers and frames are dropped. A remote image shows as its text.
 */
import type { ReactNode } from 'react';

interface HNode {
  tag: string;
  attrs: Record<string, string>;
  children: Array<HNode | string>;
}

const VOID = new Set([
  'br',
  'img',
  'hr',
  'input',
  'source',
  'meta',
  'link',
  'col',
  'wbr',
  'area',
  'base',
  'embed',
  'param',
  'track',
]);
const DROP = new Set([
  'script',
  'style',
  'iframe',
  'object',
  'embed',
  'form',
  'input',
  'button',
  'select',
  'textarea',
  'template',
  'noscript',
  'svg',
  'math',
  'link',
  'meta',
  'base',
]);
const ALLOW = new Set([
  'a',
  'abbr',
  'b',
  'blockquote',
  'br',
  'center',
  'code',
  'dd',
  'del',
  'details',
  'div',
  'dl',
  'dt',
  'em',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'hr',
  'i',
  'img',
  'ins',
  'kbd',
  'li',
  'mark',
  'ol',
  'p',
  'pre',
  'q',
  's',
  'samp',
  'small',
  'span',
  'strike',
  'strong',
  'sub',
  'summary',
  'sup',
  'table',
  'tbody',
  'td',
  'tfoot',
  'th',
  'thead',
  'tr',
  'u',
  'ul',
  'var',
]);

const ENTITY: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  copy: '©',
  reg: '®',
  hellip: '…',
  mdash: '—',
  ndash: '–',
};

function decode(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|\w+);/gi, (m, e: string) => {
    if (e[0] === '#') {
      const code =
        e[1] === 'x' || e[1] === 'X' ? Number.parseInt(e.slice(2), 16) : Number(e.slice(1));
      return Number.isFinite(code) && code > 0 && code < 0x110000 ? String.fromCodePoint(code) : m;
    }
    return ENTITY[e.toLowerCase()] ?? m;
  });
}

export function parseHtml(text: string): HNode {
  const root: HNode = { tag: '#root', attrs: {}, children: [] };
  const stack: HNode[] = [root];
  let i = 0;
  while (i < text.length) {
    const top = stack[stack.length - 1] as HNode;
    const lt = text.indexOf('<', i);
    if (lt < 0) {
      top.children.push(decode(text.slice(i)));
      break;
    }
    if (lt > i) top.children.push(decode(text.slice(i, lt)));
    if (text.startsWith('<!--', lt)) {
      const end = text.indexOf('-->', lt);
      i = end < 0 ? text.length : end + 3;
      continue;
    }
    const close = /^<\/([a-zA-Z][\w-]*)\s*>/.exec(text.slice(lt, lt + 40));
    if (close) {
      const name = (close[1] as string).toLowerCase();
      for (let k = stack.length - 1; k > 0; k--) {
        if ((stack[k] as HNode).tag === name) {
          stack.length = k;
          break;
        }
      }
      i = lt + close[0].length;
      continue;
    }
    const open = /^<([a-zA-Z][\w-]*)/.exec(text.slice(lt, lt + 40));
    if (!open) {
      top.children.push('<');
      i = lt + 1;
      continue;
    }
    const name = (open[1] as string).toLowerCase();
    let j = lt + open[0].length;
    const attrs: Record<string, string> = {};
    while (j < text.length && text[j] !== '>') {
      const m = /^\s*([^\s=/>]+)(?:\s*=\s*("[^"]*"|'[^']*'|[^\s>]+))?/.exec(
        text.slice(j, j + 2048),
      );
      if (!m || m[0].length === 0) {
        j++;
        continue;
      }
      if (m[1])
        attrs[(m[1] as string).toLowerCase()] = decode((m[2] ?? '').replace(/^["']|["']$/g, ''));
      j += m[0].length;
    }
    const selfClosing = text[j - 1] === '/';
    i = j + 1;
    const node: HNode = { tag: name, attrs, children: [] };
    top.children.push(node);
    if (!VOID.has(name) && !selfClosing) stack.push(node);
  }
  return root;
}

export interface HtmlContext {
  link(href: string, children: ReactNode[]): ReactNode;
  image(src: string, alt: string, key: string): ReactNode;
}

const ALIGN = new Set(['left', 'right', 'center', 'justify']);

export function renderHtml(text: string, ctx: HtmlContext): ReactNode {
  let n = 0;
  const key = () => `h${n++}`;
  const render = (node: HNode | string): ReactNode => {
    if (typeof node === 'string') return node;
    if (DROP.has(node.tag)) return null;
    const kids = node.children.map(render);
    if (!ALLOW.has(node.tag)) return kids.length ? <span key={key()}>{kids}</span> : null;
    const a = node.attrs;
    if (node.tag === 'a')
      return a.href ? (
        <span key={key()}>{ctx.link(a.href, kids)}</span>
      ) : (
        <span key={key()}>{kids}</span>
      );
    if (node.tag === 'img') return ctx.image(a.src ?? '', a.alt ?? a.title ?? '', key());
    if (node.tag === 'br') return <br key={key()} />;
    if (node.tag === 'hr') return <hr key={key()} className="rumi-md-hr" />;
    const align = a.align && ALIGN.has(a.align.toLowerCase()) ? a.align.toLowerCase() : null;
    const style =
      node.tag === 'center' || align ? { textAlign: (align ?? 'center') as 'center' } : undefined;
    const Tag = (node.tag === 'center' ? 'div' : node.tag) as 'div';
    const extra: Record<string, unknown> = {};
    if ((node.tag === 'td' || node.tag === 'th') && a.colspan)
      extra.colSpan = Number(a.colspan) || undefined;
    if ((node.tag === 'td' || node.tag === 'th') && a.rowspan)
      extra.rowSpan = Number(a.rowspan) || undefined;
    if (node.tag === 'details' && 'open' in a) extra.open = true;
    const cls = /^h[1-6]$/.test(node.tag)
      ? `rumi-md-${node.tag}`
      : node.tag === 'table'
        ? 'rumi-md-table'
        : undefined;
    return (
      <Tag key={key()} style={style} className={cls} {...extra}>
        {kids}
      </Tag>
    );
  };
  return <>{parseHtml(text).children.map(render)}</>;
}
