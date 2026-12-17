/**
 * The words of an assistant, as Markdown.
 *
 * The reply is parsed to a syntax tree (the same parser as the file preview in
 * `viewers/markdown`), and React builds the elements, so no HTML string from a model reaches the
 * page. HTML in a reply goes through the allow list of `viewers/markdown/safeHtml.tsx`: a script, a
 * style, a frame, a handler or a form is dropped. A link opens only if it is a web address (the
 * desktop opens it) or a file of the repo (Moss opens it); `javascript:` and its kind are text.
 * An image never loads: it shows as its text.
 *
 * JSON in a reply (a block of it, or the whole reply) is indented and colored with no change to
 * any value (json.ts). Other code gets the colors of the file preview.
 */
import { openUrl } from '@engine';
import type { Nodes, Root } from 'mdast';
import { type ReactNode, useEffect, useMemo, useRef, useState } from 'react';
import { openMoss } from '../../nav.ts';
import { highlight } from '../../viewers/code/highlight.ts';
import { renderHtml } from '../../viewers/markdown/safeHtml.tsx';
import { formatJson, isJsonDocument, type JsonToken } from './json.ts';

// ---- the parser, loaded once ----------------------------------------------------------------------

type Parse = (text: string) => Root;
let parser: Parse | null = null;
let loading: Promise<void> | null = null;

/** Load the Markdown parser. It is a module of its own: the panel shows plain text until it is there. */
export function loadMarkdown(): Promise<void> {
  loading ??= (async () => {
    const [{ fromMarkdown }, { gfm }, { gfmFromMarkdown }] = await Promise.all([
      import('mdast-util-from-markdown'),
      import('micromark-extension-gfm'),
      import('mdast-util-gfm'),
    ]);
    parser = (text) =>
      fromMarkdown(text, { extensions: [gfm()], mdastExtensions: [gfmFromMarkdown()] });
  })().catch((error: unknown) => {
    loading = null;
    throw error;
  });
  return loading;
}

export const markdownReady = (): boolean => parser !== null;

/** The syntax tree of a reply, or null while the parser loads (or when the text does not parse). */
export function parseReply(text: string): Root | null {
  if (!parser) return null;
  try {
    return parser(text);
  } catch {
    return null;
  }
}

// ---- links ----------------------------------------------------------------------------------------

/** What a link of a reply is: a web address, a file of the repo, or only text. */
export type LinkKind =
  | { kind: 'web'; href: string }
  | { kind: 'file'; path: string; line: string | null }
  | { kind: 'text' };

/** A scheme that never becomes a link: it could run code, read a file, or open a program. */
const NO_LINK = /^(javascript|data|vbscript|file|blob|about|mailto|tel|sms|x-[\w-]+):/i;

export function linkOf(href: string): LinkKind {
  const h = href.trim();
  if (/^https?:\/\/[^/\s]/i.test(h)) return { kind: 'web', href: h };
  if (!h || h.startsWith('#') || h.startsWith('//') || NO_LINK.test(h)) return { kind: 'text' };
  // A path of the repo, with a line: "src/a.ts:12", "src/a.ts#L12".
  const m = /^(.*?)(?::(\d+)(?::\d+)?|#L(\d+))?$/.exec(h);
  const path = (m?.[1] ?? '').replace(/^\.\//, '').replace(/^\/+/, '').split(/[?#]/)[0];
  if (!path || path.split('/').includes('..') || /^[a-z][a-z0-9+.-]*:/i.test(path))
    return { kind: 'text' };
  return { kind: 'file', path, line: m?.[2] ?? m?.[3] ?? null };
}

// ---- code -----------------------------------------------------------------------------------------

function JsonView({ tokens }: { tokens: readonly JsonToken[] }) {
  return (
    <code>
      {tokens.map((t, i) =>
        t.kind === 'space' || t.kind === 'punct' ? (
          // biome-ignore lint/suspicious/noArrayIndexKey: the tokens of one fixed text.
          <span key={i} className={t.kind === 'punct' ? 'ai-j-p' : undefined}>
            {t.text}
          </span>
        ) : (
          // biome-ignore lint/suspicious/noArrayIndexKey: the tokens of one fixed text.
          <span key={i} className={`ai-j-${t.kind}`}>
            {t.text}
          </span>
        ),
      )}
    </code>
  );
}

/** A block of code of a reply: its language, Copy, and the colors. JSON is indented first. */
export function ReplyCode({
  code,
  lang,
  live = false,
}: {
  code: string;
  lang: string | null;
  live?: boolean;
}) {
  const box = useRef<HTMLDivElement | null>(null);
  const [tokens, setTokens] = useState<Array<Array<{ content: string; color?: string }>> | null>(
    null,
  );
  const [copied, setCopied] = useState(false);
  const isJson = lang === null || lang === '' || /^jsonc?$/i.test(lang);
  // JSON is indented as far as it is there; a block with no language needs the whole of it.
  const json = useMemo(() => {
    if (!isJson) return null;
    if (lang === null || lang === '') return isJsonDocument(code) ? formatJson(code.trim()) : null;
    return formatJson(code, live);
  }, [code, lang, isJson, live]);
  const shown = json ? json.map((t) => t.text).join('') : code;

  useEffect(() => {
    if (json) return;
    let alive = true;
    const dark = box.current?.closest('.is-dark') != null;
    const wait = window.setTimeout(
      () => {
        void highlight(code, lang, dark).then((t) => alive && setTokens(t));
      },
      live ? 250 : 0,
    );
    return () => {
      alive = false;
      window.clearTimeout(wait);
    };
  }, [code, lang, live, json]);
  useEffect(() => {
    if (!copied) return;
    const t = window.setTimeout(() => setCopied(false), 1400);
    return () => window.clearTimeout(t);
  }, [copied]);

  const lines = shown.replace(/\n$/, '').split('\n');
  return (
    <div className="ai-code" ref={box}>
      <header>
        <span>{json ? 'JSON' : lang || 'Code'}</span>
        <button
          type="button"
          onClick={() => {
            void navigator.clipboard?.writeText(shown.replace(/\n$/, ''));
            setCopied(true);
          }}
        >
          {copied ? 'Copied' : 'Copy'}
        </button>
      </header>
      <pre>
        {json ? (
          <JsonView tokens={json} />
        ) : (
          <code>
            {lines.map((line, i) => (
              // biome-ignore lint/suspicious/noArrayIndexKey: the lines of one fixed block.
              <span key={i} className="ai-line">
                {tokens?.[i]
                  ? tokens[i].map((t, k) => (
                      // biome-ignore lint/suspicious/noArrayIndexKey: the tokens of one line.
                      <span key={k} style={t.color ? { color: t.color } : undefined}>
                        {t.content}
                      </span>
                    ))
                  : line}
                {i < lines.length - 1 ? '\n' : ''}
              </span>
            ))}
          </code>
        )}
      </pre>
    </div>
  );
}

// ---- the tree -------------------------------------------------------------------------------------

export interface ReplyContext {
  /** The repo that a file link opens in, or null: then a file link is text. */
  repoId: string | null;
  live: boolean;
  /** Leave the images out, with no words in their place (the badges of a README). */
  noImages?: boolean;
}

function Anchor({ link, children }: { link: LinkKind; children: ReactNode }) {
  if (link.kind === 'web')
    return (
      <a
        className="ai-md-link"
        href={link.href}
        target="_blank"
        rel="noreferrer noopener"
        onClick={(e) => {
          // The desktop opens web links for an app.
          e.preventDefault();
          openUrl(link.href);
        }}
      >
        {children}
      </a>
    );
  return <>{children}</>;
}

function FileLink({
  repoId,
  link,
  children,
}: {
  repoId: string;
  link: Extract<LinkKind, { kind: 'file' }>;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      className="ai-md-link"
      title={link.path}
      onClick={() =>
        openMoss({ repoId, path: link.path, ...(link.line ? { line: link.line } : {}) })
      }
    >
      {children}
    </button>
  );
}

/** A tag that holds code or a frame: inline, its text between the two tags is not words. */
const OPEN_DROP =
  /^<(script|style|iframe|noscript|template|object|textarea|svg|math)\b[^>]*(?<!\/)>$/i;

/**
 * The children of a node, without what lies between an opening `<script>` (or `<style>`, `<iframe>`
 * and the like) and its closing tag. A parser gives such a tag and its text as separate nodes inside
 * a line; the text of a script is not words for a person.
 */
export function withoutDropped(children: Nodes[]): Nodes[] {
  const out: Nodes[] = [];
  let until: string | null = null;
  for (const c of children) {
    if (until) {
      if (c.type === 'html' && c.value.trim().toLowerCase() === `</${until}>`) until = null;
      continue;
    }
    const open = c.type === 'html' ? OPEN_DROP.exec(c.value.trim()) : null;
    if (open) until = (open[1] ?? '').toLowerCase();
    out.push(c);
  }
  return out;
}

/** The elements of a syntax tree. A key counts up: the tree is built again for each new text. */
export function renderReply(tree: Root, ctx: ReplyContext): ReactNode {
  let key = 0;
  const k = () => `r${key++}`;
  const kids = (node: Nodes): ReactNode[] =>
    'children' in node && Array.isArray(node.children)
      ? withoutDropped(node.children as Nodes[]).map(render)
      : [];

  const link = (href: string, children: ReactNode[]): ReactNode => {
    const l = linkOf(href);
    if (l.kind === 'file' && ctx.repoId)
      return (
        <FileLink key={k()} repoId={ctx.repoId} link={l}>
          {children}
        </FileLink>
      );
    return (
      <Anchor key={k()} link={l.kind === 'web' ? l : { kind: 'text' }}>
        {children}
      </Anchor>
    );
  };
  // An image never loads here: the text says what it was.
  const image = (alt: string, k2: string): ReactNode =>
    ctx.noImages ? null : (
      <span key={k2} className="ai-md-img">
        {alt ? `Image: ${alt}` : 'Image'}
      </span>
    );

  function render(node: Nodes): ReactNode {
    switch (node.type) {
      case 'root':
        return <>{kids(node)}</>;
      case 'heading': {
        const Tag = `h${Math.min(6, node.depth + 2)}` as 'h3';
        return (
          <Tag key={k()} className="ai-md-h">
            {kids(node)}
          </Tag>
        );
      }
      case 'paragraph':
        return <p key={k()}>{kids(node)}</p>;
      case 'text':
        return node.value;
      case 'emphasis':
        return <em key={k()}>{kids(node)}</em>;
      case 'strong':
        return <strong key={k()}>{kids(node)}</strong>;
      case 'delete':
        return <del key={k()}>{kids(node)}</del>;
      case 'inlineCode':
        return <code key={k()}>{node.value}</code>;
      case 'code':
        return <ReplyCode key={k()} code={node.value} lang={node.lang ?? null} live={ctx.live} />;
      case 'break':
        return <br key={k()} />;
      case 'thematicBreak':
        return <hr key={k()} className="ai-md-hr" />;
      case 'blockquote':
        return (
          <blockquote key={k()} className="ai-md-quote">
            {kids(node)}
          </blockquote>
        );
      case 'list': {
        const Tag = node.ordered ? 'ol' : 'ul';
        return (
          <Tag
            key={k()}
            start={node.ordered ? (node.start ?? 1) : undefined}
            className="ai-md-list"
          >
            {kids(node)}
          </Tag>
        );
      }
      case 'listItem': {
        const task = node.checked === null || node.checked === undefined ? null : node.checked;
        return (
          <li key={k()} className={task === null ? undefined : 'ai-md-task'}>
            {task === null ? null : (
              <input
                type="checkbox"
                checked={task}
                readOnly
                disabled
                aria-label={task ? 'Done' : 'Not done'}
              />
            )}
            {(node.children as Nodes[]).map((c) =>
              c.type === 'paragraph' && node.spread !== true ? (
                <span key={k()}>{kids(c)}</span>
              ) : (
                render(c)
              ),
            )}
          </li>
        );
      }
      case 'link': {
        // A badge is a link around an image: with no images, nothing is left to press.
        if (ctx.noImages && node.children.every((c) => c.type === 'image')) return null;
        return link(node.url, kids(node));
      }
      case 'image':
        return image(node.alt ?? '', k());
      case 'table': {
        const [head, ...body] = node.children;
        const align = node.align ?? [];
        return (
          <div key={k()} className="ai-md-table">
            <table>
              {head ? (
                <thead>
                  <tr>
                    {head.children.map((c, i) => (
                      <th key={k()} style={align[i] ? { textAlign: align[i] } : undefined}>
                        {kids(c)}
                      </th>
                    ))}
                  </tr>
                </thead>
              ) : null}
              <tbody>
                {body.map((r) => (
                  <tr key={k()}>
                    {r.children.map((c, i) => (
                      <td key={k()} style={align[i] ? { textAlign: align[i] } : undefined}>
                        {kids(c)}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        );
      }
      case 'html': {
        // HTML from a model goes through an allow list. No script, style, frame or handler gets in.
        const v = node.value.trim();
        if (v.startsWith('<!--')) return null;
        if (/^<br\s*\/?>$/i.test(v)) return <br key={k()} />;
        return (
          <span key={k()} className="ai-md-html">
            {renderHtml(node.value, {
              link: (href, children) => link(href, children),
              image: (_src, alt, k2) => image(alt, k2),
            })}
          </span>
        );
      }
      case 'footnoteReference':
        return <sup key={k()}>{node.label ?? node.identifier}</sup>;
      case 'footnoteDefinition':
        return (
          <div key={k()} className="ai-md-note">
            <sup>{node.label ?? node.identifier}</sup> {kids(node)}
          </div>
        );
      case 'definition':
        return null;
      default:
        return 'children' in node ? <span key={k()}>{kids(node as Nodes)}</span> : null;
    }
  }
  return render(tree);
}

// ---- the reply ------------------------------------------------------------------------------------

/** The text of a reply before the parser is there: paragraphs and fenced code, all as text. */
function Plain({ text }: { text: string }) {
  return (
    <>
      {text
        .split(/\n{2,}/)
        .filter((p) => p.trim())
        .map((p, i) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: the paragraphs of one fixed text.
          <p key={i}>{p}</p>
        ))}
    </>
  );
}

/** The words of an assistant: Markdown, with JSON indented and colored. */
export function Reply({
  text,
  live = false,
  repoId = null,
  noImages = false,
}: {
  text: string;
  live?: boolean;
  repoId?: string | null;
  noImages?: boolean;
}) {
  const [ready, setReady] = useState(markdownReady());
  useEffect(() => {
    if (ready) return;
    let alive = true;
    void loadMarkdown().then(
      () => alive && setReady(true),
      () => {},
    );
    return () => {
      alive = false;
    };
  }, [ready]);
  const body = useMemo(() => {
    if (isJsonDocument(text)) return <ReplyCode code={text.trim()} lang="json" live={live} />;
    const tree = ready ? parseReply(text) : null;
    return tree ? renderReply(tree, { repoId, live, noImages }) : <Plain text={text} />;
  }, [text, ready, repoId, live, noImages]);
  return (
    <div className="ai-said">
      {body}
      {live ? <span className="ai-caret" aria-hidden /> : null}
    </div>
  );
}
